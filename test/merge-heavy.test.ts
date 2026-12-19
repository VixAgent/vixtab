// ticket merge runs each test phase in a heavy slot of the machine (merge.heavy): it waits while the pool is full, releases the
// slot after green, red and timed-out runs, --no-heavy starts at once, the locked phase takes a reserved slot at once and runs
// at normal priority (merge.lockedSlot: false: it waits holding merge-main), a run inside another run's slot
// (VIXTAB_HEAVY_SLOT, a reserved one too) takes no second one, and merge.mem caps the run without breaking the timeout.
// Through the CLI, in throwaway repositories, with a pool of their own (VIXTAB_MACHINE_LOCKS) of 1 slot.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { readEvents } from "../src/core/events.ts";
import { heavySlots, inheritedSlot, lockedSlots } from "../src/core/heavy.ts";
import { Locks } from "../src/core/locks.ts";
import { IS_WIN } from "../src/core/util.ts";
import { platform } from "../src/platform/index.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-mergeheavy-"));
const machine = join(root, "machine-locks");
const before = process.env.VIXTAB_MACHINE_LOCKS;
process.env.VIXTAB_MACHINE_LOCKS = machine; // heavySlots() here reads the same pool as the merges
afterAll(() => {
  if (before === undefined) delete process.env.VIXTAB_MACHINE_LOCKS;
  else process.env.VIXTAB_MACHINE_LOCKS = before;
  rmSync(root, { recursive: true, force: true });
});
const cli = join(import.meta.dir, "..", "src", "cli.ts");
writeFileSync(join(root, "empty.gitconfig"), "");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_MACHINE_LOCKS: machine,
  VIXTAB_HEAVY_POLL_MS: "200",
};
for (const k of [
  "VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_HEADLESS", "VIXTAB_HEADLESS_MERGE",
  "VIXTAB_PHASE", "VIXTAB_BASE", "VIXTAB_TESTED", "VIXTAB_CHANGED_FILES", "VIXTAB_MERGE_TEST_TIMEOUT", "VIXTAB_MERGE_HEAVY",
  "VIXTAB_MERGE_MEM", "VIXTAB_HEAVY_SLOT", "VIXTAB_HEAVY_SLOTS", "VIXTAB_HEAVY_MEM", "VIXTAB_HEAVY_HEADROOM_MB", "VIXTAB_MAX_CPU",
  "VIXTAB_MAX_COMMIT", "VIXTAB_HEAVY_CAP",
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
/** The CLI in the background; out(): its stdout so far. */
function vtLater(cwd: string, args: string[], more: Record<string, string> = {}) {
  const p = Bun.spawn([process.execPath, cli, ...args], { cwd, env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" });
  let exited = false, out = "";
  const dec = new TextDecoder();
  const read = (async () => {
    for await (const chunk of p.stdout) out += dec.decode(chunk, { stream: true });
  })();
  const result: Promise<Out> = Promise.all([read, new Response(p.stderr).text(), p.exited]).then(([, err, code]) => {
    exited = true;
    return { code, out, err };
  });
  return { result, exited: () => exited, kill: () => p.kill(), out: () => out };
}
async function until(ok: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (ok()) return true;
  return ok();
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The test command: records its phase, VIXTAB_*, its CPU priority and the owner of its slot (VIXTAB_HEAVY_SLOT, else
// heavy-1) to <log>, then acts by mode.
const gate = join(root, "gate.ts");
writeFileSync(
  gate,
  `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { getPriority } from "node:os";
import { join } from "node:path";
const [log, mode, ...args] = process.argv.slice(2);
const e = process.env, owner = join(e.VIXTAB_MACHINE_LOCKS ?? "", (e.VIXTAB_HEAVY_SLOT ?? "heavy-1").split(" ")[0] + ".lock", "owner.json");
appendFileSync(log, JSON.stringify({
  mode, phase: e.VIXTAB_PHASE ?? null, base: e.VIXTAB_BASE ?? null, changed: e.VIXTAB_CHANGED_FILES ? readFileSync(e.VIXTAB_CHANGED_FILES, "utf8") : null,
  slotEnv: e.VIXTAB_HEAVY_SLOT ?? null, slotNote: existsSync(owner) ? JSON.parse(readFileSync(owner, "utf8")).note : null, priority: getPriority(),
}) + "\\n");
if (mode === "red") process.exit(3);
if (mode === "hang") {
  // A child that started a grandchild, and neither ever ends.
  const [pids] = args;
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
  writeFileSync(pids, process.pid + " " + child.pid);
  setInterval(() => {}, 1000);
} else process.exit(0);
`,
);
type GateRun = { mode: string; phase: string | null; base: string | null; changed: string | null; slotEnv: string | null; slotNote: string | null; priority: number };
const runsIn = (log: string): GateRun[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const gateCmd = (log: string, mode: string, ...args: string[]) => ["--", process.execPath, gate, log, mode, ...args];

/** <dir>/origin.git (bare) + <dir>/project on a private board, whose heavy gate always admits: only the 1 slot decides. */
function project(name: string) {
  const dir = join(root, name), P = join(dir, "project");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "project");
  git(P, "checkout", "-q", "-B", "main");
  git(P, "config", "user.name", "Test");
  git(P, "config", "user.email", "test@example.invalid");
  writeFileSync(join(P, "README.md"), "# Demo\n");
  git(P, "add", "README.md");
  git(P, "commit", "-q", "-m", "initial");
  git(P, "push", "-q", "-u", "origin", "main");
  expect(vt(P, "init").code).toBe(0);
  const H = `${P}.vixtab`, origin = join(dir, "origin.git"), cfg = join(H, "vixtab.config.json");
  const base = JSON.parse(readFileSync(cfg, "utf8"));
  const config = (merge: Record<string, unknown> = {}) =>
    writeFileSync(cfg, JSON.stringify({ ...base, heavy: { slots: 1, mem: "16M", headroomMB: 0, maxCpu: 1, maxCommit: 1 }, merge }));
  config();
  return {
    dir, P, H, origin, config,
    L: new Locks(join(H, "locks")),
    mainHead: () => git(origin, "rev-parse", "main").trim(),
    onMain: (file: string) => sh(["git", "cat-file", "-e", `main:${file}`], origin).code === 0,
    events: (id: string) => readEvents(H).filter((e) => e.id === id),
  };
}
type Project = ReturnType<typeof project>;

/** A ticket claimed by a session that added one file in one commit and wrote its Answer. */
function worked(p: Project, id: string): string {
  expect(vt(p.P, "ticket", "new", `Work ${id}`).code).toBe(0);
  expect(vt(p.P, "ticket", "claim", id, "--as", `S-${id}`).code).toBe(0);
  const W = join(p.H, `wt-${id}`);
  writeFileSync(join(W, `${id}.txt`), `${id}\n`);
  git(W, "add", `${id}.txt`);
  git(W, "commit", "-q", "-m", `work of ${id}`);
  const board = join(p.H, "board"), tf = join(board, readdirSync(board).find((x) => x.startsWith(`${id}-`))!);
  writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
  return W;
}

/** Another run holds the pool's only slot (a live owner: this test process). */
const holdSlot = () => new Locks(machine).tryTake("heavy-1", "cap=1 in another project: holder")!;
const slotsHeld = () => heavySlots().map((h) => h.name);
/** The waitSlot of a merged event's timings (seconds; null: no slot asked for). */
const waitSlotOf = (e: object | undefined) => (e as { timings?: { waitSlot?: number | null } } | undefined)?.timings?.waitSlot;

describe("ticket merge: test runs in a heavy slot of the machine", () => {
  const p = project("main");

  test("(a, d) the pre phase waits while another run holds the only slot, without a lock; starts once it is released", async () => {
    worked(p, "T-001");
    const log = join(p.dir, "a.log"), before = p.mainHead();
    let hold: (() => void) | null = holdSlot();
    try {
      const m = vtLater(p.P, ["ticket", "merge", "T-001", ...gateCmd(log, "ok")]);
      await Bun.sleep(2500);
      expect([m.exited(), runsIn(log).length, p.L.owner("merge-main")]).toEqual([false, 0, null]);
      hold();
      hold = null;
      const r = await m.result;
      expect(r.code).toBe(0);
      expect(r.out).toContain("== Waiting for a heavy slot of this machine (no lock held): all 1 slot(s) of this machine busy (heavy-1 another project)");
      expect(r.out.match(/== Waiting for a heavy slot/g)?.length).toBe(1);
      expect(r.out).toMatch(/merge timings: wait-slot \d+s, tests-pre \d+s, wait-lock \d+s, tests-locked skipped \(main unchanged\), push \d+s, total \d+s/);
      const merged = p.events("T-001").find((e) => e.type === "merged");
      expect(waitSlotOf(merged)).toBeGreaterThanOrEqual(2);
      // (d) the T-027 variables still reach the command; it runs in the slot, which VIXTAB_HEAVY_SLOT names, at low priority.
      const [run] = runsIn(log);
      expect(run).toMatchObject({ phase: "pre", base: before, changed: "T-001.txt\n" });
      expect(run.slotNote).toMatch(/^cap=16 in .+: merge tests \(pre\) in wt-T-001: /);
      expect(run.slotEnv).toMatch(/^heavy-1 \d+ /);
      expect(run.slotEnv!.endsWith(machine)).toBe(true);
      expect(run.priority).toBeGreaterThanOrEqual(10);
      expect([slotsHeld(), p.onMain("T-001.txt")]).toEqual([[], true]);
    } finally {
      hold?.();
    }
    expect(vt(p.P, "ticket", "done", "T-001").code).toBe(0);
  }, 90_000);

  test("(b) --no-heavy and VIXTAB_MERGE_HEAVY=0 start at once while the pool is full; no wait-slot", async () => {
    worked(p, "T-002");
    worked(p, "T-003");
    const log = join(p.dir, "b.log");
    const hold = holdSlot();
    try {
      const r2 = vt(p.P, "ticket", "merge", "T-002", "--no-heavy", ...gateCmd(log, "ok"));
      expect(r2.code).toBe(0);
      expect(r2.out).not.toContain("Waiting for a heavy slot");
      expect(r2.out).toMatch(/merge timings: tests-pre \d+s, wait-lock/);
      expect(waitSlotOf(p.events("T-002").find((e) => e.type === "merged"))).toBeNull();
      const r3 = sh([process.execPath, cli, "ticket", "merge", "T-003", ...gateCmd(log, "ok")], p.P, { VIXTAB_MERGE_HEAVY: "0" });
      expect(r3.code).toBe(0);
      expect(runsIn(log).map((x) => [x.phase, x.slotEnv])).toEqual([["pre", null], ["pre", null]]);
      expect(slotsHeld()).toEqual(["heavy-1"]); // still the holder's
    } finally {
      hold();
    }
    for (const id of ["T-002", "T-003"]) expect(vt(p.P, "ticket", "done", id).code).toBe(0);
  }, 90_000);

  test("(c) the slot is released after red tests and after a timeout that stops the whole tree", async () => {
    worked(p, "T-004");
    const log = join(p.dir, "c.log"), pids = join(p.dir, "c.pids"), before = p.mainHead();
    const red = vt(p.P, "ticket", "merge", "T-004", ...gateCmd(log, "red"));
    expect(red.code).toBe(3);
    expect(slotsHeld()).toEqual([]);
    const hung = vt(p.P, "ticket", "merge", "T-004", "--test-timeout", "3s", ...gateCmd(log, "hang", pids));
    expect(hung.code).toBe(124);
    expect(hung.err).toContain("Tests timed out after 3s (pre)");
    const [gatePid, childPid] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
    expect(await until(() => !alive(gatePid) && !alive(childPid), 15_000)).toBe(true);
    expect([slotsHeld(), p.mainHead()]).toEqual([[], before]);
  }, 90_000);

  test("(c) merge.mem: the run is capped by heavy.cap's mechanism; the timeout still stops the whole tree, the slot is released", async () => {
    const log = join(p.dir, "m.log"), pids = join(p.dir, "m.pids"), before = p.mainHead();
    p.config({ mem: "4G" });
    try {
      const hung = vt(p.P, "ticket", "merge", "T-004", "--test-timeout", "3s", ...gateCmd(log, "hang", pids));
      expect(hung.code).toBe(124);
      const [gatePid, childPid] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
      expect(await until(() => !alive(gatePid) && !alive(childPid), 15_000)).toBe(true);
      expect(runsIn(log)[0].slotNote).toMatch(/^cap=4096 /);
      expect([slotsHeld(), p.mainHead()]).toEqual([[], before]);
      // A run that needs more than the cap fails (where this machine has a cap at all).
      p.config({ mem: "256M" });
      const hog = vt(p.P, "ticket", "merge", "T-004", "--", process.execPath, cli, "playground", "hog", "1536M", "1");
      if (!platform.memoryCapKind().startsWith("none")) expect(hog.code).not.toBe(0);
      expect([slotsHeld(), p.mainHead()]).toEqual([[], before]);
    } finally {
      p.config();
    }
    expect(vt(p.P, "ticket", "merge", "T-004", ...gateCmd(log, "ok")).code).toBe(0);
    expect(vt(p.P, "ticket", "done", "T-004").code).toBe(0);
  }, 120_000);

  test("(e) the locked phase takes a reserved slot at once while every shared slot is busy, at normal priority (the pre phase stays low)", async () => {
    worked(p, "T-005");
    const log = join(p.dir, "e.log");
    const hold = holdSlot();
    try {
      const r = vt(p.P, "ticket", "merge", "T-005", "--no-pre", ...gateCmd(log, "ok"));
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("Waiting for a heavy slot");
      expect(r.out).toContain("reserved slot heavy-locked-1 (the merge lock's holder does not wait for the shared slots)");
      expect(r.out).toMatch(/merge timings: wait-lock \d+s, tests-locked \d+s, push \d+s, total/);
      const [run] = runsIn(log);
      expect(run.phase).toBe("locked");
      expect(run.slotEnv).toMatch(/^heavy-locked-1 \d+ /);
      expect(run.slotNote).toMatch(/^cap=16 in .+: merge tests \(locked, holding merge-main\) in wt-T-005: /);
      // Windows: NORMAL set on the started process; Linux: no nice, so the priority of the process that started the merge.
      expect(run.priority).toBe(IS_WIN ? 0 : getPriority());
      expect([slotsHeld(), lockedSlots().length]).toEqual([["heavy-1"], 0]); // the reserved slot released, the shared one still the holder's
    } finally {
      hold();
    }
    expect(vt(p.P, "ticket", "done", "T-005").code).toBe(0);
  }, 90_000);

  test("(e) merge.lockedPriority: low keeps the locked run low; merge.lockedSlot: false waits for a shared slot holding merge-main, and says so", async () => {
    worked(p, "T-006");
    const log = join(p.dir, "e2.log");
    p.config({ lockedPriority: "low", lockedSlot: false });
    let hold: (() => void) | null = holdSlot();
    try {
      const m = vtLater(p.P, ["ticket", "merge", "T-006", "--no-pre", ...gateCmd(log, "ok")]);
      // It waits for the slot holding the lock (under load the fetch and rebase before it take a while).
      expect(await until(() => m.out().includes("== Waiting for a heavy slot") || m.exited(), 30_000)).toBe(true);
      expect([m.exited(), runsIn(log).length]).toEqual([false, 0]);
      expect(p.L.owner("merge-main")?.note).toContain("merge ");
      hold();
      hold = null;
      const r = await m.result;
      expect(r.code).toBe(0);
      expect(r.out).toContain('== Waiting for a heavy slot of this machine, holding the merge lock "merge-main" (later merges of this project wait behind it): all 1 slot(s)');
      expect(r.out).toMatch(/merge timings: wait-slot \d+s, wait-lock \d+s, tests-locked \d+s, push/);
      const [run] = runsIn(log);
      expect([run.phase, run.slotEnv?.split(" ")[0]]).toEqual(["locked", "heavy-1"]);
      expect(run.priority).toBeGreaterThanOrEqual(10);
    } finally {
      hold?.();
      p.config();
    }
    expect(vt(p.P, "ticket", "done", "T-006").code).toBe(0);
  }, 90_000);

  test("a reserved slot counts as held: a vixtab heavy inside the locked run takes no second slot; heavy --show lists it", () => {
    const L = new Locks(machine);
    const release = L.tryTake("heavy-locked-2", "cap=512 in a project: merge tests (locked, holding merge-main) in wt-T-9: x")!;
    try {
      expect(inheritedSlot({ VIXTAB_HEAVY_SLOT: `heavy-locked-2 ${process.pid} ${machine}` })).toBe("heavy-locked-2");
      expect(inheritedSlot({ VIXTAB_HEAVY_SLOT: `heavy-locked-3 ${process.pid} ${machine}` })).toBeNull();
      expect(lockedSlots().map((h) => [h.name, h.capMB])).toEqual([["heavy-locked-2", 512]]);
      expect(slotsHeld()).toEqual([]); // not one of the shared slots
      const show = vt(p.P, "heavy", "--show");
      expect(show.out).toContain("(+ 1 reserved for merge-lock holders)");
      expect(show.out).toMatch(/heavy-locked-2: a project · pid \d+ /);
    } finally {
      release();
    }
  });

  test("inside a run that holds a slot (VIXTAB_HEAVY_SLOT): merge takes no second one; a stale marker counts for nothing", async () => {
    worked(p, "T-007");
    const log = join(p.dir, "f.log");
    const hold = holdSlot();
    try {
      const dead = Bun.spawn([process.execPath, "-e", ""]);
      await dead.exited;
      const stale = vtLater(p.P, ["ticket", "merge", "T-007", ...gateCmd(log, "ok")], { VIXTAB_HEAVY_SLOT: `heavy-1 ${dead.pid} ${machine}` });
      await Bun.sleep(1500);
      expect([stale.exited(), runsIn(log).length]).toEqual([false, 0]);
      stale.kill();
      await stale.result;
      const marker = `heavy-1 ${process.pid} ${machine}`;
      const r = sh([process.execPath, cli, "ticket", "merge", "T-007", ...gateCmd(log, "ok")], p.P, { VIXTAB_HEAVY_SLOT: marker });
      expect(r.code).toBe(0);
      expect(r.out).toContain("inside heavy slot heavy-1, held by the run that started this merge: no second slot");
      expect(r.out).not.toMatch(/wait-slot/);
      expect(runsIn(log).map((x) => x.slotEnv)).toEqual([marker]);
      expect(slotsHeld()).toEqual(["heavy-1"]);
    } finally {
      hold();
    }
    expect(vt(p.P, "ticket", "done", "T-007").code).toBe(0);
  }, 90_000);

  test("vixtab heavy names its slot for the command; inside it, another vixtab heavy takes no second slot", () => {
    // The outer command prints the marker it got, then runs a vixtab heavy of its own while the only slot is the outer run's.
    const nested = join(root, "nested.ts");
    writeFileSync(
      nested,
      `const [cli] = process.argv.slice(2);
console.log("outer=" + process.env.VIXTAB_HEAVY_SLOT);
const r = Bun.spawnSync([process.execPath, cli, "heavy", "--mem", "4G", "--", process.execPath, "-e", "console.log('inner=' + process.env.VIXTAB_HEAVY_SLOT)"], { stdout: "pipe", stderr: "pipe" });
console.log(r.stdout.toString() + r.stderr.toString());
process.exit(r.exitCode ?? 1);
`,
    );
    const r = sh([process.execPath, cli, "heavy", "--mem", "4G", "--", process.execPath, nested, cli], p.P);
    expect(r.code).toBe(0);
    const outer = /outer=(heavy-1 \d+ .+)/.exec(r.out)?.[1];
    expect(outer?.endsWith(machine)).toBe(true);
    expect(r.out).toContain(`inner=${outer}`);
    expect(r.out).toContain("heavy run inside heavy-1, held by the run that started it: no second slot");
    expect(slotsHeld()).toEqual([]);
  }, 60_000);
});

test("config: merge.heavy (VIXTAB_MERGE_HEAVY) and merge.mem (VIXTAB_MERGE_MEM)", () => {
  const p = project("config");
  const config = JSON.stringify(join(import.meta.dir, "..", "src", "core", "config.ts"));
  const show = (more: Record<string, string> = {}) => sh([process.execPath, "-e", `const { loadConfig } = await import(${config}); console.log(JSON.stringify(loadConfig().merge))`], p.P, more);
  const merge = (more: Record<string, string> = {}) => JSON.parse(show(more).out);
  expect(merge()).toMatchObject({ heavy: true, memMB: null });
  expect(merge({ VIXTAB_MERGE_HEAVY: "0" }).heavy).toBe(false);
  p.config({ heavy: false, mem: "8G" });
  expect(merge()).toMatchObject({ heavy: false, memMB: 8192 });
  expect(merge({ VIXTAB_MERGE_HEAVY: "1", VIXTAB_MERGE_MEM: "512M" })).toMatchObject({ heavy: true, memMB: 512 });
  p.config({ mem: "lots" });
  const bad = vt(p.P, "ticket", "list");
  expect([bad.code, bad.err]).toEqual([2, expect.stringContaining("merge.mem must be a size")]);
}, 60_000);
