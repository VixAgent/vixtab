// ticket merge in 2 phases: the test command first WITHOUT the merge-main lock (pre), then under it a push, with a second run
// only when main or the branch moved; the VIXTAB_* variables the tests get, the test timeout, the timings. Through the CLI,
// in throwaway repositories; the "test command" is a small script (gate.ts) that records what it saw.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER, addRow, boardReadme, renderTicket } from "../src/core/board.ts";
import { readEvents } from "../src/core/events.ts";
import { Locks } from "../src/core/locks.ts";
import { fmtLimit, fmtSec, isInside, parseDurationSec } from "../src/core/util.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-mergepre-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cli = join(import.meta.dir, "..", "src", "cli.ts");
writeFileSync(join(root, "empty.gitconfig"), "");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_MERGE_HEAVY: "0", // merges start their tests without a heavy slot of the machine (merge-heavy.test.ts tests those)
};
for (const k of [
  "VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_HEADLESS", "VIXTAB_HEADLESS_MERGE",
  "VIXTAB_PHASE", "VIXTAB_BASE", "VIXTAB_TESTED", "VIXTAB_CHANGED_FILES", "VIXTAB_MERGE_TEST_TIMEOUT",
])
  delete env[k];

type Out = { code: number; out: string; err: string };
const sh = (cmd: string[], cwd: string, more: Record<string, string> = {}): Out => {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = (cwd: string, ...a: string[]) => {
  const r = sh(["git", ...a], cwd);
  if (r.code !== 0) throw new Error(`git ${a.join(" ")}: ${r.err}`);
  return r.out;
};
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
/** The CLI in the background. */
function vtLater(cwd: string, ...a: string[]) {
  const p = Bun.spawn([process.execPath, cli, ...a], { cwd, env, stdout: "pipe", stderr: "pipe" });
  let exited = false;
  const result: Promise<Out> = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => {
    exited = true;
    return { code, out, err };
  });
  return { result, exited: () => exited, kill: () => p.kill() };
}
async function until(ok: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (ok()) return true;
  return ok();
}
/** stderr without the lock queue's progress lines (a merge that waits a few seconds for merge-main says so there). */
const problems = (err: string) => err.split("\n").filter((l) => l.trim() && !/^\s*… waiting for lock merge-main /.test(l)).join("\n");
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The test command: records its phase, VIXTAB_* and the changed-files list to <log> (one JSON line per run), then acts by mode.
const gate = join(root, "gate.ts");
writeFileSync(
  gate,
  `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [log, mode, ...args] = process.argv.slice(2);
const e = process.env, phase = e.VIXTAB_PHASE ?? null;
const head = Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim();
appendFileSync(log, JSON.stringify({
  mode, args, phase, base: e.VIXTAB_BASE ?? null, tested: e.VIXTAB_TESTED ?? null, head, cwd: process.cwd(),
  changedFile: e.VIXTAB_CHANGED_FILES ?? null, changed: e.VIXTAB_CHANGED_FILES ? readFileSync(e.VIXTAB_CHANGED_FILES, "utf8") : null,
}) + "\\n");
const git = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) { console.error("git " + a.join(" ") + ": " + r.stderr.toString()); process.exit(70); }
};
if (mode === "red") process.exit(phase === "pre" ? 3 : 0);
if (mode === "meet" && phase === "pre") {
  // Both merges' pre phases must run at the same time: each waits for the other's marker.
  const [me, other, dir] = args;
  writeFileSync(join(dir, me), "");
  for (const end = Date.now() + 60_000; Date.now() < end; await Bun.sleep(50)) if (existsSync(join(dir, other))) process.exit(0);
  process.exit(1);
}
if (mode === "move" && phase === "pre") {
  // Someone else pushes to main while this merge tests.
  const [clone] = args;
  git(clone, "pull", "-q", "--ff-only", "origin", "main");
  writeFileSync(join(clone, "other.txt"), "other\\n");
  git(clone, "add", "other.txt");
  git(clone, "commit", "-q", "-m", "someone else");
  git(clone, "push", "-q", "origin", "HEAD:main");
}
if (mode === "hang") {
  // A child that started a grandchild, and neither ever ends.
  const [pids] = args;
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
  writeFileSync(pids, process.pid + " " + child.pid);
  setInterval(() => {}, 1000);
} else process.exit(0);
`,
);
type GateRun = { mode: string; args: string[]; phase: string | null; base: string | null; tested: string | null; head: string; cwd: string; changedFile: string | null; changed: string | null };
const runsIn = (log: string): GateRun[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const gateCmd = (log: string, mode: string, ...args: string[]) => ["--", process.execPath, gate, log, mode, ...args];

/** <dir>/origin.git (bare) + <dir>/project with one commit on main holding `files`; a private board unless `legacy`. */
function project(name: string, files: Record<string, string> = {}, legacy = false) {
  const dir = join(root, name), P = join(dir, "project");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "project");
  git(P, "checkout", "-q", "-B", "main");
  git(P, "config", "user.name", "Test");
  git(P, "config", "user.email", "test@example.invalid");
  for (const [p, t] of Object.entries({ "README.md": "# Demo\n", ...files })) {
    mkdirSync(join(P, p, ".."), { recursive: true });
    writeFileSync(join(P, p), t);
  }
  git(P, "add", "-A");
  git(P, "commit", "-q", "-m", "initial");
  git(P, "push", "-q", "-u", "origin", "main");
  if (!legacy) expect(vt(P, "init").code).toBe(0);
  const H = `${P}.vixtab`, origin = join(dir, "origin.git");
  const L = new Locks(join(H, "locks"));
  return {
    dir, P, H, origin, L,
    mainHead: () => git(origin, "rev-parse", "main").trim(),
    onMain: (file: string) => sh(["git", "cat-file", "-e", `main:${file}`], origin).code === 0,
    lockFree: () => !existsSync(join(H, "locks", "merge-main.lock")),
    events: (id: string) => readEvents(H).filter((e) => e.id === id),
  };
}
type Project = ReturnType<typeof project>;

/** A ticket claimed by a session that changed files (path → text, null deletes) in one commit and wrote its Answer. */
function worked(p: Project, id: string, changes: Record<string, string | null>): string {
  expect(vt(p.P, "ticket", "new", `Work ${id}`).code).toBe(0);
  expect(vt(p.P, "ticket", "claim", id, "--as", `S-${id}`).code).toBe(0);
  const W = join(p.H, `wt-${id}`);
  for (const [f, t] of Object.entries(changes)) {
    if (t === null) git(W, "rm", "-q", f);
    else {
      mkdirSync(join(W, f, ".."), { recursive: true });
      writeFileSync(join(W, f), t);
      git(W, "add", f);
    }
  }
  git(W, "commit", "-q", "-m", `work of ${id}`);
  const board = join(p.H, "board"), tf = join(board, readdirSync(board).find((x) => x.startsWith(`${id}-`))!);
  writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
  return W;
}

test("durations: seconds, 45m, 2h, 900s, 1h30m; printed as 4s, 12m04s, 1h02m03s and 30m, 1h30m", () => {
  expect(["900", 900, "45m", "2h", "900s", "1h30m", "0", " 90S "].map((x) => parseDurationSec(x))).toEqual([900, 900, 2700, 7200, 900, 5400, 0, 90]);
  expect(["", "m", "-5", "5d", "abc", -1].map((x) => parseDurationSec(x))).toEqual([null, null, null, null, null, null]);
  expect([4, 724, 3723].map(fmtSec)).toEqual(["4s", "12m04s", "1h02m03s"]);
  expect([1800, 5400, 45, 7200, 0].map(fmtLimit)).toEqual(["30m", "1h30m", "45s", "2h", "0s"]);
});

describe("ticket merge: tests before the lock", () => {
  const p = project("main", { "a.txt": "a\n", "b.txt": "b\n", "c.txt": "c\n" });
  const lockOwner = () => p.L.owner("merge-main")?.note;

  test("(b, d) main unchanged after pre: one test run (pre), pushed without a second; VIXTAB_* and the changed files", () => {
    const W = worked(p, "T-001", { "new.txt": "new\n", "a.txt": "a changed\n", "b.txt": null, "sub/d.txt": "c\n", "c.txt": null });
    const log = join(p.dir, "b.log"), before = p.mainHead();
    const r = vt(p.P, "ticket", "merge", "T-001", ...gateCmd(log, "ok"));
    expect([r.code, problems(r.err)]).toEqual([0, ""]);
    const runs = runsIn(log);
    expect(runs.map((x) => x.phase)).toEqual(["pre"]);
    expect(runs[0]).toMatchObject({ base: before, tested: null, head: p.mainHead() });
    // Added, modified, deleted, and a renamed file as its old and new path; outside the worktree's tracked tree.
    expect(runs[0].changed!.split("\n").filter(Boolean).sort()).toEqual(["a.txt", "b.txt", "c.txt", "new.txt", "sub/d.txt"]);
    expect(isInside(runs[0].changedFile!, W)).toBe(false);
    expect(git(W, "status", "--porcelain")).toBe("");
    expect(r.out).toContain("== Tests (pre: before the merge lock");
    expect(r.out).toMatch(/merge timings: tests-pre \d+s, wait-lock \d+s, tests-locked skipped \(main unchanged\), push \d+s, total \d+s/);
    const merged = p.events("T-001").find((e) => e.type === "merged");
    expect(merged?.timings).toEqual({ waitSlot: null, pre: expect.any(Number), waitLock: expect.any(Number), locked: null, push: expect.any(Number), total: expect.any(Number) });
    expect([p.onMain("new.txt"), p.onMain("b.txt"), p.lockFree()]).toEqual([true, false, true]);
    expect(vt(p.P, "ticket", "done", "T-001").code).toBe(0);
  }, 90_000);

  test("(c) main moved during pre: the locked phase rebases and tests again, VIXTAB_TESTED = the pre commit, VIXTAB_BASE = new main", () => {
    worked(p, "T-002", { "two.txt": "two\n" });
    const clone = join(p.dir, "clone");
    git(p.dir, "clone", "-q", "origin.git", "clone");
    git(clone, "config", "user.name", "Other");
    git(clone, "config", "user.email", "other@example.invalid");
    const log = join(p.dir, "c.log");
    const r = vt(p.P, "ticket", "merge", "T-002", ...gateCmd(log, "move", clone));
    expect([r.code, problems(r.err)]).toEqual([0, ""]);
    const runs = runsIn(log), moved = git(clone, "rev-parse", "HEAD").trim();
    expect(runs.map((x) => x.phase)).toEqual(["pre", "locked"]);
    expect(runs[1].base).toBe(moved);
    expect(runs[1].tested).toBe(runs[0].head);
    expect(runs[1].head).not.toBe(runs[0].head);
    expect(runs[1].changed).toBe("two.txt\n"); // the other push's file is main's, not the ticket's
    expect(git(p.origin, "rev-parse", "main~1").trim()).toBe(moved);
    expect(r.out).toMatch(/merge timings: tests-pre \d+s, wait-lock \d+s, tests-locked \d+s, push \d+s, total \d+s/);
    expect(p.events("T-002").find((e) => e.type === "merged")?.timings).toMatchObject({ locked: expect.any(Number) });
    expect(vt(p.P, "ticket", "done", "T-002").code).toBe(0);
  }, 90_000);

  test("(e) red pre: the tests' exit code, nothing pushed, the lock never taken (merge ends while another holds it)", async () => {
    worked(p, "T-003", { "three.txt": "three\n" });
    const log = join(p.dir, "e.log"), before = p.mainHead();
    const hold = p.L.tryTake("merge-main", "test holder")!;
    try {
      const m = vtLater(p.P, "ticket", "merge", "T-003", ...gateCmd(log, "red"));
      const ended = await until(m.exited, 60_000);
      if (!ended) m.kill();
      const r = await m.result;
      expect(ended).toBe(true);
      expect(r.code).toBe(3);
      expect(r.err).toContain("Tests failed (exit 3) — NOT pushed to main.");
      expect(r.out).toMatch(/merge timings: tests-pre \d+s, total \d+s/);
      expect([p.mainHead(), lockOwner(), p.L.waiters("merge-main")]).toEqual([before, "test holder", []]);
      expect(runsIn(log).map((x) => x.phase)).toEqual(["pre"]);
      const failed = p.events("T-003").filter((e) => e.type === "failed").at(-1);
      expect(failed).toMatchObject({ step: "merge", reason: "tests-failed", code: 3, timings: { pre: expect.any(Number), waitLock: null, push: null } });
    } finally {
      hold();
    }
  }, 90_000);

  test("(a) the pre phases of 2 merges run at the same time while neither holds the lock; both get pushed", async () => {
    worked(p, "T-004", { "four.txt": "four\n" });
    worked(p, "T-005", { "five.txt": "five\n" });
    const log = join(p.dir, "a.log"), marks = join(p.dir, "marks");
    mkdirSync(marks);
    // The lock is held here the whole time the pre phases run: they meet without it.
    let hold: (() => void) | null = p.L.tryTake("merge-main", "test holder")!;
    try {
      const m4 = vtLater(p.P, "ticket", "merge", "T-004", ...gateCmd(log, "meet", "T-004", "T-005", marks));
      const m5 = vtLater(p.P, "ticket", "merge", "T-005", ...gateCmd(log, "meet", "T-005", "T-004", marks));
      expect(await until(() => p.L.waiters("merge-main").length === 2 || m4.exited() || m5.exited(), 60_000)).toBe(true);
      expect([m4.exited(), m5.exited()]).toEqual([false, false]);
      expect(runsIn(log).map((x) => `${x.args[0]} ${x.phase}`).sort()).toEqual(["T-004 pre", "T-005 pre"]);
      hold();
      hold = null;
      const [r4, r5] = await Promise.all([m4.result, m5.result]);
      expect([r4.code, r5.code, problems(r4.err), problems(r5.err)]).toEqual([0, 0, "", ""]);
      // The first in line pushes at once; the second finds main moved and tests again under the lock.
      const outs = [r4.out, r5.out];
      expect(outs.filter((o) => o.includes("tests-locked skipped (main unchanged)")).length).toBe(1);
      expect(runsIn(log).filter((x) => x.phase === "locked").length).toBe(1);
      expect([p.onMain("four.txt"), p.onMain("five.txt"), p.lockFree()]).toEqual([true, true, true]);
    } finally {
      hold?.();
    }
    expect(vt(p.P, "ticket", "done", "T-004").code).toBe(0);
    expect(vt(p.P, "ticket", "done", "T-005").code).toBe(0);
  }, 120_000);

  test("(f) timeout: the test, its child and grandchild are stopped, exit 124, the lock free, failed event reason timeout", async () => {
    const W = worked(p, "T-006", { "six.txt": "six\n" });
    const log = join(p.dir, "f.log"), pids = join(p.dir, "f.pids"), before = p.mainHead();
    const r = vt(p.P, "ticket", "merge", "T-006", "--test-timeout", "3s", ...gateCmd(log, "hang", pids));
    expect(r.code).toBe(124);
    expect(r.err).toContain("Tests timed out after 3s (pre) — NOT pushed to main.");
    const [gatePid, childPid] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
    expect(await until(() => !alive(gatePid) && !alive(childPid), 15_000)).toBe(true);
    expect([p.mainHead(), p.lockFree()]).toEqual([before, true]);
    expect(p.events("T-006").filter((e) => e.type === "failed").at(-1)).toMatchObject({ step: "merge", reason: "timeout", code: 124 });
    expect(existsSync(W)).toBe(true);
  }, 90_000);

  test("(f) ticket finish: a timeout counts as red tests — tests-failed, timed_out, exit 3, the branch pushed for a look", () => {
    const log = join(p.dir, "f2.log"), pids = join(p.dir, "f2.pids");
    const r = sh([process.execPath, cli, "ticket", "finish", "T-006", "--json", ...gateCmd(log, "hang", pids)], p.P, { VIXTAB_MERGE_TEST_TIMEOUT: "2" });
    expect(r.code).toBe(3);
    const j = JSON.parse(r.out);
    expect(j).toMatchObject({ result: "tests-failed", timed_out: true, branch_pushed: true });
    expect(j.message).toMatch(/^Tests timed out after 2s \(pre\) — NOT pushed to main\./);
    expect(j.commits.map((x: { title: string }) => x.title)).toEqual(["work of T-006"]);
    const [gatePid, childPid] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
    expect([alive(gatePid), alive(childPid)]).toEqual([false, false]);
    // A fix later: --no-pre merges in one locked phase (VIXTAB_TESTED never set).
    const log2 = join(p.dir, "f3.log");
    const ok = vt(p.P, "ticket", "finish", "T-006", "--no-pre", ...gateCmd(log2, "ok"));
    expect(ok.code).toBe(0);
    expect(runsIn(log2).map((x) => [x.phase, x.tested])).toEqual([["locked", null]]);
    expect(ok.out).toMatch(/merge timings: wait-lock \d+s, tests-locked \d+s, push \d+s, total \d+s/);
  }, 90_000);

  test("(g) no test command: one locked phase as before, no VIXTAB_* run, timings without tests", () => {
    worked(p, "T-007", { "seven.txt": "seven\n" });
    const r = vt(p.P, "ticket", "merge", "T-007");
    expect([r.code, problems(r.err)]).toEqual([0, ""]);
    expect(r.out).not.toContain("== Tests");
    expect(r.out).toMatch(/merge timings: wait-lock \d+s, push \d+s, total \d+s/);
    expect(p.events("T-007").find((e) => e.type === "merged")?.timings).toMatchObject({ pre: null, locked: null });
    expect(p.onMain("seven.txt")).toBe(true);
    expect(vt(p.P, "ticket", "done", "T-007").code).toBe(0);
  }, 60_000);

  test("config merge.pre: false and merge.testTimeout; a bad duration exits 2", () => {
    const cfg = join(p.H, "vixtab.config.json"), saved = readFileSync(cfg, "utf8");
    try {
      worked(p, "T-008", { "eight.txt": "eight\n" });
      writeFileSync(cfg, JSON.stringify({ ...JSON.parse(saved), merge: { pre: false, testTimeout: "1h" } }));
      const log = join(p.dir, "g.log");
      expect(vt(p.P, "ticket", "merge", "T-008", ...gateCmd(log, "ok")).code).toBe(0);
      expect(runsIn(log).map((x) => x.phase)).toEqual(["locked"]);
      writeFileSync(cfg, JSON.stringify({ ...JSON.parse(saved), merge: { testTimeout: "soon" } }));
      const bad = vt(p.P, "ticket", "list");
      expect([bad.code, bad.err]).toEqual([2, expect.stringContaining("merge.testTimeout must be a duration")]);
      const flag = vt(p.P, "ticket", "merge", "T-008", "--test-timeout", "soon");
      expect(flag.code).toBe(2);
    } finally {
      writeFileSync(cfg, saved);
    }
    expect(vt(p.P, "ticket", "done", "T-008").code).toBe(0);
  }, 60_000);
});

test("(h) legacy board: merge with tests before the lock, then done pushes ✅ DONE", () => {
  const c = { prefix: "T-", digits: 3, branch: "main" } as any;
  const p = project(
    "legacy",
    {
      "vixtab.config.json": JSON.stringify({ board: "tickets", branch: "main" }),
      "tickets/README.md": addRow(boardReadme(c), { id: "T-001", file: "T-001-old.md", title: "Old", after: [] }),
      "tickets/T-001-old.md": renderTicket("T-001", "Old", { area: "x.md" }),
    },
    true,
  );
  expect(vt(p.P, "ticket", "claim", "T-001", "--as", "S-1").code).toBe(0);
  const W = join(p.H, "wt-T-001");
  writeFileSync(join(W, "x.md"), "x\n");
  const tf = join(W, "tickets", "T-001-old.md");
  writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, "Added x.md."));
  git(W, "add", "x.md", "tickets/T-001-old.md");
  git(W, "commit", "-q", "-m", "add x.md");
  const log = join(p.dir, "h.log");
  const r = vt(p.P, "ticket", "merge", "T-001", ...gateCmd(log, "ok"));
  expect(r.code).toBe(0);
  expect(runsIn(log).map((x) => x.phase)).toEqual(["pre"]);
  expect(vt(p.P, "ticket", "done", "T-001").code).toBe(0);
  expect(git(p.origin, "show", "main:tickets/README.md")).toContain("✅ DONE (S-1)");
  expect([p.onMain("x.md"), p.lockFree(), existsSync(W)]).toEqual([true, true, false]);
}, 90_000);
