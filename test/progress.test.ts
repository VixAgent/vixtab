// Progress of long waits (src/core/progress.ts): the record (written, updated, removed — also when the process exits without
// ending it), records of dead processes ignored, the line with and without an estimate, the 99 % clamp and "longer than
// usual", the periodic lines and interval 0, the step protocol and its history; then one merge through the CLI, its phases and
// lines, vixtab progress / gate status / ticket show while it runs, and nothing left when it ends.
import { afterAll, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import type { Config } from "../src/core/config.ts";
import { fmtDur, ordinal } from "../src/core/format.ts";
import {
  type ProgressPart, type ProgressRecord, gateLine, labelOf, machineProgress, parseStepLine, partFraction, phaseTiming, progress, progressDir,
  progressFraction, progressLine, readProgress, readStepHistory, remainingMs,
} from "../src/core/progress.ts";
import { gitWith } from "./git.ts";
import { NoRoomError, lackOf, writeLack } from "../src/core/room.ts";
import { WAIT } from "./temp.ts";
import { LIMIT, until } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-progress-"));
// In-process calls read the machine's lock folder (the index of homes) from the environment: a throwaway one, given back after.
const saved = { locks: process.env.VIXTAB_MACHINE_LOCKS, sec: process.env.VIXTAB_PROGRESS_SEC };
process.env.VIXTAB_MACHINE_LOCKS = join(root, "machine-locks");
delete process.env.VIXTAB_PROGRESS_SEC;
afterAll(() => {
  for (const [k, v] of [["VIXTAB_MACHINE_LOCKS", saved.locks], ["VIXTAB_PROGRESS_SEC", saved.sec]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

/** A config with only what progress reads. */
const fakeConfig = (name: string): Config => {
  const home = join(root, name, "home");
  return { repo: join(root, name, "repo"), home, locks: join(home, "locks"), progress: { intervalSec: 30 } } as Config;
};
const records = (c: Config) => (existsSync(progressDir(c.home)) ? readdirSync(progressDir(c.home)) : []);
const rec = (more: Partial<ProgressRecord> = {}): ProgressRecord => ({
  v: 1, kind: "merge", label: "T-035", project: null, home: null, worktree: null, note: "", pid: 1, host: "h", startedAt: new Date(0).toISOString(),
  phase: "tests-pre", phaseStartedAt: new Date(0).toISOString(), expectedMs: null, done: null, total: null, unit: null, detail: "", step: null,
  place: null, updatedAt: new Date(0).toISOString(), ...more,
});

describe("the line", () => {
  test("durations, ordinals, timing with and without an estimate, the 99 % clamp, longer than usual", () => {
    expect([fmtDur(42_000), fmtDur(360_000), fmtDur(150_000), fmtDur(65 * 60_000)]).toEqual(["42s", "6m", "2m30s", "1h05m"]);
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 101].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "101st"]);
    expect(phaseTiming(70_000, null)).toBe("1m10s");
    expect(phaseTiming(150_000, 360_000)).toBe("2m30s of ~6m (42%), eta 3m30s");
    expect(phaseTiming(359_000, 360_000)).toBe("5m59s of ~6m (99%), eta 1s"); // never 100 % before the phase ends
    expect(phaseTiming(440_000, 360_000)).toBe("7m20s of ~6m, longer than usual (+1m20s)");
    const at = 1_000_000;
    const started = new Date(at - 150_000).toISOString();
    expect(progressLine(rec({ phaseStartedAt: started, expectedMs: 360_000, done: 12, total: 29, unit: "files" }), at)).toBe(
      "[merge T-035] tests-pre 2m30s of ~6m (42%), eta 3m30s · 12/29 files",
    );
    expect(progressLine(rec({ phase: "wait-slot", phaseStartedAt: new Date(at - 70_000).toISOString(), detail: "all 11 slots busy" }), at)).toBe(
      "[merge T-035] wait-slot 1m10s (all 11 slots busy)",
    );
    expect(progressLine(rec({ phase: "wait-lock", phaseStartedAt: started, place: { position: 2, waiting: 3 } }), at)).toBe("[merge T-035] wait-lock 2m30s · 2nd of 3 in line");
    const step = { i: 7, n: 19, name: "cargo-test-b", startedAt: started };
    expect(gateLine(rec({ phaseStartedAt: new Date(at - 12 * 60_000).toISOString(), expectedMs: 30 * 60_000, step }), at)).toBe(
      "tests 7/19 cargo-test-b, 12m elapsed, ~18m left",
    );
    expect(gateLine(rec({ phase: "tests-locked", phaseStartedAt: started }), at)).toBe("tests under the merge lock, 2m30s elapsed");
  });
});

/**
 * Waits for a state that a timer or another process brings, never for a guessed time (a loaded machine runs both late):
 * until `ok`, `stop` (give up at once: what should bring it has ended) or `ms`. Whether it came.
 */

describe("the record", () => {
  test("written at a phase change, updated, removed at the end; labels of ticket worktrees", async () => {
    const c = fakeConfig("basic");
    const lines: string[] = [];
    const p = progress(c, { kind: "merge", label: "T-001", worktree: "w", print: (l) => lines.push(l) });
    expect(records(c)).toEqual([]); // nothing written before the first phase
    p.phase("tests-pre", { expectedMs: 60_000 });
    expect(records(c)).toEqual([`${process.pid}.json`]);
    const r = readProgress(c.home);
    expect(r.length).toBe(1);
    expect(r[0]).toMatchObject({ kind: "merge", label: "T-001", phase: "tests-pre", expectedMs: 60_000, pid: process.pid, worktree: "w", project: c.repo });
    expect(lines).toEqual(["[merge T-001] tests-pre: started, expected ~1m"]);
    p.detail("busy");
    p.place(2, 4);
    // Writes are at most every 2 s: the last change lands after that.
    const last = () => readProgress(c.home)[0];
    await until("the last change is written", () => last()?.detail === "busy" && last()?.place?.position === 2);
    expect(last()).toMatchObject({ detail: "busy", place: { position: 2, waiting: 4 } });
    // The machine's index knows the home (vixtab progress --all).
    expect(machineProgress().some((x) => x.home === c.home && x.pid === process.pid)).toBe(true);
    p.end();
    expect(records(c)).toEqual([]);
    expect(labelOf(c, join(c.home, "wt-T-007", "src"))).toBe("T-007");
    expect(labelOf(c, join(root, "elsewhere"))).toBe("elsewhere");
  }, LIMIT);

  test("counts within a phase without a new phase (a merge's files of the step that runs)", () => {
    const p = progress(fakeConfig("counts"), { kind: "merge", label: "T-002", print: () => {} });
    p.phase("tests-pre");
    p.counts(0, 3, "files");
    p.tick(2);
    const bar = process.env.VIXTAB_PROGRESS_BAR;
    delete process.env.VIXTAB_PROGRESS_BAR;
    try {
      expect(p.text()).toMatch(/^\[merge T-002\] tests-pre █{13}─{7} 67% \d+s · 2\/3 files$/); // the bar from the counts (progress-bars.test.ts)
      p.counts(null, null);
      expect(p.text()).not.toContain("files");
      expect(p.text()).not.toContain("█");
    } finally {
      if (bar !== undefined) process.env.VIXTAB_PROGRESS_BAR = bar;
      p.end();
    }
  });

  test("removed when the process exits without ending it (an error), and a record of a dead process is ignored and removed", async () => {
    const c = fakeConfig("exit");
    const script = join(root, "exits.ts");
    writeFileSync(
      script,
      `import { progress } from ${JSON.stringify(join(import.meta.dir, "..", "src", "core", "progress.ts"))};
const c = { repo: process.argv[2], home: process.argv[3], locks: process.argv[3] + "/locks", progress: { intervalSec: 0 } };
const p = progress(c, { kind: "heavy", label: "x" });
p.phase("run");
console.log("written");
await Bun.sleep(200);
throw new Error("boom"); // the CLI turns this into process.exit(1)
`,
    );
    const wrapper = join(root, "wrap.ts");
    writeFileSync(wrapper, `try { await import(${JSON.stringify(script)}); } catch { process.exit(1); }\n`);
    const r = Bun.spawnSync([process.execPath, wrapper, c.repo, c.home], { env: process.env, stdout: "pipe", stderr: "pipe" });
    expect(r.stdout.toString()).toContain("written");
    expect(r.exitCode).toBe(1);
    expect(records(c)).toEqual([]);
    // A record left by a process killed hard: its pid is gone.
    const dead = Bun.spawnSync([process.execPath, "-e", "console.log(process.pid)"], { stdout: "pipe" });
    const pid = Number(dead.stdout.toString().trim());
    mkdirSync(progressDir(c.home), { recursive: true });
    writeFileSync(join(progressDir(c.home), `${pid}.json`), JSON.stringify(rec({ pid, host: require("node:os").hostname() })));
    expect(readProgress(c.home)).toEqual([]);
    expect(records(c)).toEqual([]);
  }, LIMIT);

  test("periodic lines every intervalSec; interval 0: only the phase lines", async () => {
    const c = fakeConfig("interval");
    const lines: string[] = [];
    const p = progress(c, { kind: "heavy", label: "T-002", print: (l) => lines.push(l), intervalSec: 0.2 });
    p.phase("run");
    const periodic = () => lines.filter((l) => /^\[heavy T-002\] run \d+s$/.test(l)).length;
    await until("2 periodic lines", () => periodic() >= 2); // every 0.2 s
    p.end();
    expect(lines[0]).toBe("[heavy T-002] run: started");
    expect(periodic(), lines.join("\n")).toBeGreaterThanOrEqual(2);
    const quiet: string[] = [];
    process.env.VIXTAB_PROGRESS_SEC = "0";
    try {
      const q = progress(c, { kind: "heavy", label: "T-003", print: (l) => quiet.push(l) });
      q.phase("wait-slot", { detail: "all 2 slots busy" });
      q.phase("run", { quiet: true });
      await Bun.sleep(300);
      q.end();
    } finally {
      delete process.env.VIXTAB_PROGRESS_SEC;
    }
    expect(quiet).toEqual(["[heavy T-003] wait-slot: started (all 2 slots busy)"]);
  }, LIMIT);
});

describe("steps", () => {
  test("the protocol's lines; the history gives the expected rest of a run", () => {
    expect(parseStepLine("::vixtab-step 7/19 cargo-test-b")).toEqual({ i: 7, n: 19, name: "cargo-test-b" });
    expect(parseStepLine("::vixtab-step-done unit 12.5 ok\r")).toEqual({ name: "unit", ms: 12_500, status: "ok" });
    expect(parseStepLine("::vixtab-step-done types 0.0 cached")).toEqual({ name: "types", ms: 0, status: "cached" });
    expect(parseStepLine("::vixtab-step 3/2 x")).toBeNull();
    expect(parseStepLine("some output")).toBeNull();
    const h = { steps: { types: [10_000, 12_000, 14_000], unit: [60_000], lint: [] }, last: { n: 3, names: ["types", "unit", "lint"] } };
    expect(remainingMs(h, 1, 3, "types", 0)).toBe(12_000 + 60_000); // lint has no median: left out
    expect(remainingMs(h, 1, 3, "types", 20_000)).toBe(60_000); // past its median: nothing left of it
    expect(remainingMs(h, 1, 3, "types", 0, true)).toBe(60_000);
    expect(remainingMs(h, 3, 3, "lint", 0)).toBeNull();
    expect(remainingMs({ ...h, last: { n: 5, names: [] } }, 1, 3, "types", 0)).toBe(12_000); // another list: only this step
  });

  test("a run's step lines move the record's step and estimate and fill the history (cached steps left out)", async () => {
    const c = fakeConfig("steps");
    const p = progress(c, { kind: "merge", label: "T-004", print: () => {}, intervalSec: 0 });
    p.phase("tests-pre");
    p.line("::vixtab-step 1/2 types");
    p.line("::vixtab-step-done types 3.0 ok");
    p.line("::vixtab-step 2/2 unit");
    p.line("::vixtab-step-done unit 9.0 fail");
    p.end();
    const q = progress(c, { kind: "merge", label: "T-005", print: () => {}, intervalSec: 0 });
    q.phase("tests-pre");
    q.line("::vixtab-step 1/2 types");
    const r = readProgress(c.home)[0];
    expect(r.step).toMatchObject({ i: 1, n: 2, name: "types" });
    expect(r.expectedMs).toBeGreaterThanOrEqual(12_000); // the medians of types (3 s) and unit (9 s)
    expect(r.expectedMs).toBeLessThan(13_000);
    q.line("::vixtab-step-done types 0.1 cached");
    q.end();
    const h = readStepHistory(c);
    expect(h.steps).toEqual({ types: [3000], unit: [9000] });
    expect(h.last).toEqual({ n: 2, names: ["types", "unit"] });
  });
});

/**
 * The extension loaded anew, with the vscode mock just set and this file's VIXTAB_MACHINE_LOCKS (read when it loads): another
 * test file run in the same process (a part of a split step) may have loaded it before, with its own mock and folder.
 */
const freshExtension = () => {
  delete require.cache[require.resolve("../extension/extension.js")];
  return require("../extension/extension.js");
};

describe("the VS Code extension's status bar", () => {
  test("reads the records of the window's project (not another's), with the CLI's line; the short form", () => {
    const c = fakeConfig("ext"), other = fakeConfig("ext-other");
    mkdirSync(c.repo, { recursive: true });
    mock.module("vscode", () => ({
      workspace: { workspaceFolders: [{ uri: { scheme: "file", fsPath: c.repo } }], workspaceFile: undefined, getConfiguration: () => ({ get: () => true }) },
      window: {}, commands: {}, StatusBarAlignment: { Left: 1 }, ConfigurationTarget: { Global: 1 },
    }));
    const ext = freshExtension().progress;
    const p = progress(c, { kind: "merge", label: "T-035", print: () => {}, intervalSec: 0 });
    const q = progress(other, { kind: "merge", label: "T-099", print: () => {}, intervalSec: 0 });
    try {
      p.phase("tests-pre", { expectedMs: 360_000 });
      p.line("::vixtab-step 1/3 unit");
      q.phase("tests-pre");
      const seen = ext.readProgressRecords();
      expect(seen.map((r: ProgressRecord) => r.label)).toEqual(["T-035"]);
      const at = Date.parse(seen[0].phaseStartedAt) + 150_000;
      expect(ext.progressLine(seen[0], at)).toBe(progressLine(seen[0], at));
      expect(ext.progressShort(seen[0], at)).toBe("T-035 tests-pre 42%");
      const waits = rec({ phase: "wait-lock", place: { position: 2, waiting: 3 }, label: "T-036", expectedMs: 1000, detail: "x", total: 4, done: 1, unit: "files" });
      for (const t of [0, 500, 5000]) expect(ext.progressLine(waits, t)).toBe(progressLine(waits, t));
      // In line: its place, and the time left while its estimate has not passed.
      expect([0, 5000].map((t) => ext.progressShort(waits, t))).toEqual(["T-036 wait-lock 2nd 1s", "T-036 wait-lock 2nd"]);
      expect(ext.progressShort(rec({ expectedMs: 60_000 }), 140_000)).toBe("T-035 tests-pre +1m20s");
      expect(ext.progressShort(rec({ phase: "run", label: "T-038" }), 150_000)).toBe("T-038 run 2m30s");
    } finally {
      p.end();
      q.end();
    }
    expect(ext.readProgressRecords()).toEqual([]);
    // A record from before the machine started: whoever has that pid now did not write it.
    const old = new Date(Date.now() - (uptime() + 60) * 1000).toISOString();
    writeFileSync(join(progressDir(c.home), `${process.pid}.json`), JSON.stringify({ ...rec(), pid: process.pid, host: hostname(), startedAt: old, updatedAt: old }));
    expect(ext.readProgressRecords()).toEqual([]);
  });

  test("a batch belongs to the tab of each of its tickets; the tickets the merge worker returned are read from the project's folder", () => {
    const c = fakeConfig("ext-back"), dir = join(c.home, "handover");
    mkdirSync(c.repo, { recursive: true });
    mock.module("vscode", () => ({
      workspace: { workspaceFolders: [{ uri: { scheme: "file", fsPath: c.repo } }], workspaceFile: undefined, getConfiguration: () => ({ get: () => true }) },
      window: {}, commands: {}, StatusBarAlignment: { Left: 1 }, ConfigurationTarget: { Global: 1 },
    }));
    const ext = freshExtension().progress;
    const batch = rec({ label: "T-001 +1", id: null, ids: ["T-001", "T-002"] }), other = rec({ label: "T-003", id: "T-003" });
    expect(ext.orderByActive([other, batch], "P-T-002", () => "P").runs).toEqual([batch, other]);
    expect(ext.orderByActive([batch, other], "P-T-004", () => "P").active.size).toBe(0);
    progress(c, { kind: "merge", label: "T-001", print: () => {}, intervalSec: 0 }).end(); // the project is on the list of this machine's
    expect(ext.readReturned()).toEqual([]);
    mkdirSync(dir, { recursive: true });
    const back = { v: 1, id: "T-002", head: "a", at: new Date(0).toISOString(), result: "returned", reason: "tests-failed", code: 1, message: "Tests failed (exit 1): test/c.test.ts — NOT pushed to main. Output: /x/T-002.log\nmore" };
    writeFileSync(join(dir, "T-002.result.json"), JSON.stringify(back));
    writeFileSync(join(dir, "T-001.result.json"), JSON.stringify({ v: 1, id: "T-001", head: "b", at: back.at, result: "merged", start: "x", end: "y", batch: ["T-001"] }));
    writeFileSync(join(dir, "T-004.json"), JSON.stringify({ v: 1, id: "T-004" }));
    expect(ext.readReturned().map((o: any) => [o.id, o.home, o.project])).toEqual([["T-002", c.home, c.repo]]);
    expect(ext.returnedText(ext.readReturned()[0])).toBe("VixTab: T-002 came back from the merge — Tests failed (exit 1): test/c.test.ts — NOT pushed to main.");
    // A full drive that the merge worker waits for.
    expect(ext.readNoRoom()).toEqual([]);
    writeLack(c, lackOf(new NoRoomError({ drive: "D:", at: "/", low: 1, began: 9e9, batch: 9e9, left: 312 * 1024 ** 2, size: 1e12 }), null, ["T-001", "T-002"], []));
    expect(ext.readNoRoom()).toEqual([]); // nothing of it is handed over any more
    writeFileSync(join(c.home, "handover", "T-002.json"), "{}");
    expect(ext.readNoRoom().map((l: any) => [l.home, l.project, ext.noRoomText(l)])).toEqual([[c.home, c.repo, "VixTab: no room on D: (312M free) — the merge of T-001, T-002 waits, and goes on by itself with 624M free"]]);
  });

  test("its fraction is the CLI's: progressFraction / partFraction on records and parts (time, counts, past the estimate, none, a place in line, ended parts)", () => {
    mock.module("vscode", () => ({
      workspace: { workspaceFolders: [], workspaceFile: undefined, getConfiguration: () => ({ get: () => true }) },
      window: {}, commands: {}, StatusBarAlignment: { Left: 1 }, ConfigurationTarget: { Global: 1 },
    }));
    const ext = freshExtension().progress;
    const at = (ms: number) => new Date(ms).toISOString();
    const records = [
      rec({ expectedMs: 360_000 }), // time
      rec({ expectedMs: 360_000, done: 1, total: 29, unit: "files" }), // time before counts
      rec({ done: 2, total: 5, unit: "files" }), // counts
      rec({ done: 5, total: 5, unit: "files" }), // all counted, not ended: 0.99
      rec({ done: null, total: 5 }), // counts without done: none
      rec({ expectedMs: 60_000 }), // past the estimate from 60 s on
      rec(), // nothing to go by
      rec({ phase: "wait-lock", expectedMs: 300_000, place: { position: 2, waiting: 3 } }), // a place in line: words
      rec({ phaseStartedAt: "not a time", expectedMs: 300_000, done: 1, total: 4 }), // no clock: the counts
    ];
    const part = (o: Partial<ProgressPart>): ProgressPart => ({ name: "unit#1", done: null, total: null, expectedMs: null, startedAt: at(10_000), state: "running", ...o });
    const parts = [
      part({ expectedMs: 200_000, done: 1, total: 9 }), // its own start, time first
      part({ done: 4, total: 9 }),
      part({}),
      part({ done: 9, total: 9, state: "ok" }),
      part({ done: 3, total: 9, state: "fail" }),
      part({ state: "stopped" }),
    ];
    for (const t of [0, 10_000, 59_000, 150_000, 359_000, 900_000]) {
      for (const r of records) expect([t, ext.progressFraction(r, t)]).toEqual([t, progressFraction(r, t)]);
      for (const p of parts) expect([t, ext.progressFraction(p, t)]).toEqual([t, partFraction(p, t)]);
    }
  });
});

// ── One merge through the CLI ────────────────────────────────────────────────────────────────────────────────────────────

const cli = join(import.meta.dir, "..", "src", "cli.ts");
writeFileSync(join(root, "empty.gitconfig"), "");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  VIXTAB_VERIFY: "0", // no verification of main in the background
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"),
  VIXTAB_MERGE_HEAVY: "0",
  VIXTAB_PROGRESS_SEC: "1",
};
for (const k of [
  "VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_HEADLESS", "VIXTAB_HEADLESS_MERGE", "VIXTAB_PHASE",
  "VIXTAB_BASE", "VIXTAB_TESTED", "VIXTAB_CHANGED_FILES", "VIXTAB_MERGE_TEST_TIMEOUT", "VIXTAB_HEAVY_SLOT", "VIXTAB_LOCKED_ESTIMATE",
])
  delete env[k];
const sh = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = gitWith({ env });
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);

describe("a merge reports its progress", () => {
  test("phase lines and periodic lines with the step; vixtab progress, gate status and ticket show see it; nothing left after", async () => {
    const dir = join(root, "merge"), P = join(dir, "project");
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(dir, "clone", "-q", "origin.git", "project");
    git(P, "checkout", "-q", "-B", "main");
    git(P, "config", "user.name", "Test");
    git(P, "config", "user.email", "test@example.invalid");
    writeFileSync(join(P, "a.txt"), "a\n");
    git(P, "add", "a.txt");
    git(P, "commit", "-q", "-m", "initial");
    git(P, "push", "-q", "-u", "origin", "main");
    expect(vt(P, "init").code).toBe(0);
    const H = `${P}.vixtab`;
    expect(vt(P, "ticket", "new", "Work").code).toBe(0);
    expect(vt(P, "ticket", "claim", "T-001", "--as", "S-1").code).toBe(0);
    const W = join(H, "wt-T-001");
    writeFileSync(join(W, "b.txt"), "b\n");
    git(W, "add", "b.txt");
    git(W, "commit", "-q", "-m", "work");
    const board = join(H, "board"), tf = join(board, readdirSync(board).find((x) => x.startsWith("T-001-"))!);
    writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, "Done."));
    // The test command: 2 steps by the protocol, the pre phase long enough for a few periodic lines and a look from outside.
    const gate = join(root, "steps-gate.ts"), go = join(root, "go");
    writeFileSync(
      gate,
      `import { existsSync } from "node:fs";
const go = process.argv[2];
console.log("::vixtab-step 1/2 types");
console.log("::vixtab-step-done types 0.2 ok");
console.log("::vixtab-step 2/2 unit");
${WAIT}
await waitWhile(() => process.env.VIXTAB_PHASE === "pre" && !existsSync(go), 50);
console.log("::vixtab-step-done unit 2.0 ok");
`,
    );
    const p = Bun.spawn([process.execPath, cli, "ticket", "merge", "T-001", "--", process.execPath, gate, go], { cwd: W, env, stdout: "pipe", stderr: "pipe" });
    // Its output as it comes: for the waits below, and for the message of a failed one.
    const read = (stream: ReadableStream<Uint8Array>) => {
      const o = { text: "", done: Promise.resolve() };
      o.done = (async () => {
        const d = new TextDecoder();
        for await (const c of stream) o.text += d.decode(c, { stream: true });
      })();
      return o;
    };
    const out = read(p.stdout), err = read(p.stderr);
    let exited = false;
    void p.exited.then(() => (exited = true));
    /**
     * A state of the running merge, waited for until it shows, or the merge exits (a failure at once). A failure says what the merge printed and what
     * the records held.
     */
    const whileRunning = async (what: string, ok: () => boolean) => {
      const came = await until(what, () => ok() || exited, { dir: P }).then(ok, () => false);
      const why = exited ? `before the merge exited (code ${p.exitCode})` : "and nothing moves";
      expect(came, `${what}: not seen ${why}\n--- stdout\n${out.text}\n--- stderr\n${err.text}\n--- readProgress\n${JSON.stringify(readProgress(H), null, 1)}`).toBe(true);
    };
    const dirOf = progressDir(H);
    try {
      await whileRunning("phase tests-pre with step unit", () => readProgress(H).some((r) => r.label === "T-001" && r.phase === "tests-pre" && r.step?.name === "unit"));
      await whileRunning("a periodic line with the step (VIXTAB_PROGRESS_SEC=1)", () => /^\[merge T-001\] tests-pre \d+s · step 2\/2 unit$/m.test(err.text));
      const live = vt(P, "progress");
      const status = vt(P, "gate", "status");
      const show = vt(P, "ticket", "show", "T-001");
      writeFileSync(go, "");
      expect(await p.exited).toBe(0);
      await Promise.all([out.done, err.done]);
      const [o, e] = [out.text, err.text];
      expect(live.out).toMatch(/^\[merge T-001\] tests-pre \d+s · step 2\/2 unit$/m);
      expect(status.out).toMatch(/^T-001 merge: tests 2\/2 unit, \d+s elapsed/m);
      expect(status.out).toMatch(/^merge worker: pid \d+ for \d+s$/m);
      expect(status.out).toMatch(/^handed over: T-001 \(\d+s, its ticket merge waits\)$/m);
      expect(show.out).toMatch(/^merge: tests 2\/2 unit, \d+s elapsed/m);
      // The tests' output is in the worker's log; the merge that waits shows the worker's progress on stderr.
      expect(readFileSync(join(H, "logs", "merge.log"), "utf8")).toContain("::vixtab-step 2/2 unit");
      expect(e).toMatch(/^\[merge T-001\] tests-pre \d+s · step 2\/2 unit$/m);
      expect(o).toContain("Pushed to main");
      await until("the worker's record is gone", () => !readdirSync(dirOf).length); // removed when the worker ends
      expect(vt(P, "progress").out.trim()).toBe("nothing running in this project");
      // The history now knows the pre phase and both steps (the next merge's estimates).
      const hist = JSON.parse(readFileSync(join(H, "locks", "merge-main.history.json"), "utf8"));
      expect(typeof hist.at(-1).preMs).toBe("number");
      expect(Object.keys(JSON.parse(readFileSync(join(H, "locks", "gate-steps.history.json"), "utf8")).steps).sort()).toEqual(["types", "unit"]);
    } finally {
      // Whatever failed: the merge's gate script ends, the merge ends (stopped when it does not), and afterAll finds the folder free.
      writeFileSync(go, "");
      await until("the merge ends", () => exited, { dir: P }).catch(() => p.kill());
      await p.exited;
    }
  }, LIMIT);
});
