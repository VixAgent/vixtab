// The tests of a merge run in a heavy slot of the machine (merge.heavy): they wait while the pool is full, holding no lock, release
// the slot after green, red and timed-out runs, --no-heavy starts at once, a merge inside another run's slot (VIXTAB_HEAVY_SLOT)
// takes no second one, merge.mem caps the run without breaking the timeout, and heavy.cpus reaches the tests as their grant
// (VIXTAB_HEAVY_CPUS), in a shared and an inherited slot.
// Through the CLI, in throwaway repositories, each test with a project and a pool of its own (VIXTAB_MACHINE_LOCKS) of 1
// slot, side by side.
import { afterAll, describe, expect } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { readEvents } from "../src/core/events.ts";
import { heavySlots, inheritedSlot, lockedSlots } from "../src/core/heavy.ts";
import { Locks } from "../src/core/locks.ts";
import { readSlotLines } from "../src/core/phaselog.ts";
import { platform } from "../src/platform/index.ts";
import { cli, concurrent, e2e } from "./e2e.ts";
import { STAY } from "./temp.ts";
import { until } from "./wait.ts";
import { DUR, re } from "./duration.ts";
import { printed } from "./printed.ts";

const { root, env, sh: run, repo } = e2e("vixtab-mergeheavy-", {
  set: {
    VIXTAB_HEAVY_POLL_MS: "200",
    VIXTAB_MACHINE_CPUS: "8", // the pool counts 8 CPUs
  },
  drop: [
    "VIXTAB_MERGE_HEAVY", "VIXTAB_MERGE_MEM", "VIXTAB_HEAVY_SLOTS", "VIXTAB_HEAVY_MEM", "VIXTAB_HEAVY_HEADROOM_MB", "VIXTAB_MAX_CPU",
    "VIXTAB_MAX_COMMIT", "VIXTAB_HEAVY_CAP",
  ],
});
// The pool of this process (heavySlots(), inheritedSlot() here): the one test that reads it in-process uses it alone.
const machine = join(root, "machine-locks");
const before = process.env.VIXTAB_MACHINE_LOCKS;
process.env.VIXTAB_MACHINE_LOCKS = machine;
afterAll(() => {
  if (before === undefined) delete process.env.VIXTAB_MACHINE_LOCKS;
  else process.env.VIXTAB_MACHINE_LOCKS = before;
});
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
  cpusEnv: e.VIXTAB_HEAVY_CPUS ?? null,
}) + "\\n");
if (mode === "red") process.exit(3);
if (mode === "hang") {
  // A child that started a grandchild, and neither ever ends.
  const [pids] = args;
  const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(STAY)}], { stdio: ["ignore", "ignore", "ignore"] });
  writeFileSync(pids, process.pid + " " + child.pid);
  ${STAY}
} else process.exit(0);
`,
);
type GateRun = { mode: string; phase: string | null; base: string | null; changed: string | null; slotEnv: string | null; slotNote: string | null; priority: number; cpusEnv: string | null };
const runsIn = (log: string): GateRun[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const gateCmd = (log: string, mode: string, ...args: string[]) => ["--", process.execPath, gate, log, mode, ...args];

/**
 * <dir>/origin.git (bare) + <dir>/project on a private board, whose heavy gate always admits: only the 1 slot decides; its
 * pool <dir>/machine-locks (or `pool`) for every process it starts.
 */
async function project(name: string, pool?: string) {
  const dir = join(root, name), machine = pool ?? join(dir, "machine-locks");
  const sh = (cmd: string[], cwd: string, more: Record<string, string> = {}) => run(cmd, cwd, { VIXTAB_MACHINE_LOCKS: machine, ...more });
  const git = async (cwd: string, ...a: string[]) => {
    const r = await sh(["git", ...a], cwd);
    if (r.code !== 0) throw new Error(`git ${a.join(" ")}: ${r.err}`);
    return r.out;
  };
  const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
  const P = await repo(dir, { "README.md": "# Demo\n" });
  expect((await vt(P, "init")).code).toBe(0);
  const H = `${P}.vixtab`, origin = join(dir, "origin.git"), cfg = join(H, "vixtab.config.json");
  const base = JSON.parse(readFileSync(cfg, "utf8"));
  const config = (merge: Record<string, unknown> = {}, heavy: Record<string, unknown> = {}) =>
    writeFileSync(cfg, JSON.stringify({ ...base, heavy: { slots: 1, mem: "16M", headroomMB: 0, maxCpu: 1, maxCommit: 1, ...heavy }, merge }));
  config();
  const slots = new Locks(machine);
  /** The CLI in the background; out(): its stdout so far. */
  const vtLater = (cwd: string, args: string[], more: Record<string, string> = {}) => {
    const p = Bun.spawn([process.execPath, cli, ...args], { cwd, env: { ...env, VIXTAB_MACHINE_LOCKS: machine, ...more }, stdout: "pipe", stderr: "pipe" });
    let exited = false, out = "";
    const dec = new TextDecoder();
    const read = (async () => {
      for await (const chunk of p.stdout) out += dec.decode(chunk, { stream: true });
    })();
    const result = Promise.all([read, new Response(p.stderr).text(), p.exited]).then(([, err, code]) => {
      exited = true;
      return { code, out, err };
    });
    return { result, exited: () => exited, kill: () => p.kill(), out: () => out };
  };
  /** A ticket claimed by a session that added one file in one commit and wrote its Answer. */
  const worked = async (id: string): Promise<string> => {
    expect((await vt(P, "ticket", "new", `Work ${id}`, "--id", id)).code).toBe(0);
    expect((await vt(P, "ticket", "claim", id, "--as", `S-${id}`)).code).toBe(0);
    const W = join(H, `wt-${id}`);
    writeFileSync(join(W, `${id}.txt`), `${id}\n`);
    await git(W, "add", `${id}.txt`);
    await git(W, "commit", "-q", "-m", `work of ${id}`);
    const board = join(H, "board"), tf = join(board, readdirSync(board).find((x) => x.startsWith(`${id}-`))!);
    writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
    return W;
  };
  return {
    dir, P, H, origin, config, machine, sh, vt, vtLater, worked,
    L: new Locks(join(H, "locks")),
    mainHead: async () => (await git(origin, "rev-parse", "main")).trim(),
    onMain: async (file: string) => (await sh(["git", "cat-file", "-e", `main:${file}`], origin)).code === 0,
    events: (id: string) => readEvents(H).filter((e) => e.id === id),
    /** What the merge worker has written so far. */
    log: () => (existsSync(join(H, "logs", "merge.log")) ? readFileSync(join(H, "logs", "merge.log"), "utf8") : ""),
    /** Another run holds the pool's only slot (a live owner: this test process). */
    holdSlot: (note = "cap=1 in another project: holder") => slots.tryTake("heavy-1", note)!,
    slotsHeld: () => heavySlots(slots).map((h) => h.name),
    lockedHeld: () => lockedSlots(slots),
  };
}

/** The waitSlot of a merged event's timings (seconds; null: no slot asked for). */
const waitSlotOf = (e: object | undefined) => (e as { timings?: { waitSlot?: number | null } } | undefined)?.timings?.waitSlot;

describe("ticket merge: test runs in a heavy slot of the machine", () => {
  concurrent("(a, d) the pre phase waits while another run holds the only slot, without a lock; starts once it is released", async () => {
    const p = await project("a");
    await p.worked("T-001");
    const log = join(p.dir, "a.log"), before = await p.mainHead();
    let hold: (() => void) | null = p.holdSlot();
    try {
      const m = p.vtLater(p.P, ["ticket", "merge", "T-001", ...gateCmd(log, "ok")]);
      // It waits for the slot (under load the fetch and rebase before it take a while), then keeps waiting while it is held.
      await until("the merge waits for the slot", () => p.log().includes("== Waiting for a heavy slot") || m.exited(), { dir: p.dir });
      await Bun.sleep(2500);
      expect([m.exited(), runsIn(log).length, p.L.owner("merge-main")]).toEqual([false, 0, null]);
      hold();
      hold = null;
      const r = await m.result;
      expect(r.code).toBe(0);
      expect(p.log()).toContain("== Waiting for a heavy slot of this machine (no lock held): all 1 slot(s) of this machine busy (heavy-1 another project)");
      expect(p.log().match(/== Waiting for a heavy slot/g)?.length).toBe(1);
      expect(r.err).toMatch(/\[merge T-001\] wait-slot .*all 1 slot\(s\) of this machine busy/); // the merge says what it waits for
      expect(r.out).toMatch(re`merge timings: wait-batch ${DUR}, wait-slot ${DUR}, tests-pre ${DUR}, push ${DUR}, total ${DUR}`);
      const merged = p.events("T-001").find((e) => e.type === "merged");
      expect(waitSlotOf(merged)).toBeGreaterThanOrEqual(2);
      // (d) the T-027 variables still reach the command; it runs in the slot, which VIXTAB_HEAVY_SLOT names, at low priority.
      const [run] = runsIn(log);
      expect(run).toMatchObject({ phase: "pre", base: before, changed: "T-001.txt\n" });
      // Nothing declared: the default weight (8 CPUs / 1 slot) in the note, no VIXTAB_HEAVY_CPUS.
      expect(run.slotNote).toMatch(/^cap=16 in .+: cpus=~8 merge tests of T-001$/);
      expect(run.cpusEnv).toBeNull();
      expect(run.slotEnv).toMatch(/^heavy-1 \d+ /);
      expect(run.slotEnv!.endsWith(p.machine)).toBe(true);
      expect(run.priority).toBeGreaterThanOrEqual(10);
      expect([p.slotsHeld(), await p.onMain("T-001.txt")]).toEqual([[], true]);
      expect(readSlotLines(p.machine).map((l) => l.ok)).toEqual([true]);
    } finally {
      hold?.();
    }
    expect((await p.vt(p.P, "ticket", "done", "T-001")).code).toBe(0);
  });

  concurrent("(b) --no-heavy and VIXTAB_MERGE_HEAVY=0 start at once while the pool is full; no wait-slot", async () => {
    const p = await project("b");
    await p.worked("T-002");
    await p.worked("T-003");
    const log = join(p.dir, "b.log");
    const hold = p.holdSlot();
    try {
      const r2 = await p.vt(p.P, "ticket", "merge", "T-002", "--no-heavy", ...gateCmd(log, "ok"));
      expect(r2.code).toBe(0);
      expect(p.log()).not.toContain("Waiting for a heavy slot");
      expect(r2.out).toMatch(re`merge timings: wait-batch ${DUR}, tests-pre ${DUR}, push`);
      expect(waitSlotOf(p.events("T-002").find((e) => e.type === "merged"))).toBeNull();
      const r3 = await p.sh([process.execPath, cli, "ticket", "merge", "T-003", ...gateCmd(log, "ok")], p.P, { VIXTAB_MERGE_HEAVY: "0" });
      expect(r3.code).toBe(0);
      expect(runsIn(log).map((x) => [x.phase, x.slotEnv])).toEqual([["pre", null], ["pre", null]]);
      expect(p.slotsHeld()).toEqual(["heavy-1"]); // still the holder's
    } finally {
      hold();
    }
    for (const id of ["T-002", "T-003"]) expect((await p.vt(p.P, "ticket", "done", id)).code).toBe(0);
  });

  concurrent("(c) the slot is released after red tests and after a timeout that stops the whole tree", async () => {
    const p = await project("c");
    await p.worked("T-004");
    const log = join(p.dir, "c.log"), pids = join(p.dir, "c.pids"), before = await p.mainHead();
    const red = await p.vt(p.P, "ticket", "merge", "T-004", ...gateCmd(log, "red"));
    expect(red.code).toBe(3);
    expect(p.slotsHeld()).toEqual([]);
    const hung = await p.vt(p.P, "ticket", "merge", "T-004", "--test-timeout", "3s", ...gateCmd(log, "hang", pids));
    expect(hung.code).toBe(124);
    expect(hung.err).toContain("Tests timed out after 3s — NOT pushed to main");
    const [gatePid, childPid] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
    await until("the test and what it started are stopped", () => !alive(gatePid) && !alive(childPid));
    expect([p.slotsHeld(), await p.mainHead()]).toEqual([[], before]);
    expect(readSlotLines(p.machine).map((l) => l.ok)).toEqual([false, false]); // what they took is not what a whole run takes
  });

  concurrent("(c) merge.mem: the run is capped by heavy.cap's mechanism; the timeout still stops the whole tree, the slot is released", async () => {
    const p = await project("c-mem");
    await p.worked("T-004");
    const log = join(p.dir, "m.log"), pids = join(p.dir, "m.pids"), before = await p.mainHead();
    p.config({ mem: "4G" });
    try {
      const hung = await p.vt(p.P, "ticket", "merge", "T-004", "--test-timeout", "3s", ...gateCmd(log, "hang", pids));
      expect(hung.code).toBe(124);
      const [gatePid, childPid] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
      await until("the test and what it started are stopped", () => !alive(gatePid) && !alive(childPid));
      expect(runsIn(log)[0].slotNote).toMatch(/^cap=4096 /);
      expect([p.slotsHeld(), await p.mainHead()]).toEqual([[], before]);
      // A run that needs more than the cap fails (where this machine has a cap at all).
      p.config({ mem: "256M" });
      const hog = await p.vt(p.P, "ticket", "merge", "T-004", "--", process.execPath, cli, "playground", "hog", "1536M", "1");
      if (!platform.memoryCapKind().startsWith("none")) expect(hog.code).not.toBe(0);
      expect([p.slotsHeld(), await p.mainHead()]).toEqual([[], before]);
    } finally {
      p.config();
    }
    expect((await p.vt(p.P, "ticket", "merge", "T-004", ...gateCmd(log, "ok"))).code).toBe(0);
    expect((await p.vt(p.P, "ticket", "done", "T-004")).code).toBe(0);
  });

  concurrent("a slot that an older vixtab reserved for its merge lock counts as held; heavy --show lists it", async () => {
    // The pool of this process (inheritedSlot and lockedSlots read VIXTAB_MACHINE_LOCKS here): no other test uses it.
    const p = await project("reserved", machine);
    const L = new Locks(machine);
    const release = L.tryTake("heavy-locked-2", "cap=512 in a project: merge tests (locked, holding merge-main) in wt-T-9: x")!;
    try {
      expect(inheritedSlot({ VIXTAB_HEAVY_SLOT: `heavy-locked-2 ${process.pid} ${machine}` })).toBe("heavy-locked-2");
      expect(inheritedSlot({ VIXTAB_HEAVY_SLOT: `heavy-locked-3 ${process.pid} ${machine}` })).toBeNull();
      expect(lockedSlots().map((h) => [h.name, h.capMB])).toEqual([["heavy-locked-2", 512]]);
      expect(heavySlots().map((h) => h.name)).toEqual([]); // not one of the shared slots
      const show = await p.vt(p.P, "heavy", "--show");
      expect(show.out).toContain("(+ 1 of merges by an older vixtab)");
      expect(show.out).toMatch(/heavy-locked-2: a project · pid \d+ /);
    } finally {
      release();
    }
  });

  concurrent("inside a run that holds a slot (VIXTAB_HEAVY_SLOT): merge takes no second one; a stale marker counts for nothing", async () => {
    const p = await project("inside");
    await p.worked("T-007");
    const log = join(p.dir, "f.log");
    const hold = p.holdSlot();
    try {
      const dead = Bun.spawn([process.execPath, "-e", ""]);
      await dead.exited;
      const stale = p.vtLater(p.P, ["ticket", "merge", "T-007", ...gateCmd(log, "ok")], { VIXTAB_HEAVY_SLOT: `heavy-1 ${dead.pid} ${p.machine}` });
      await Bun.sleep(1500);
      expect([stale.exited(), runsIn(log).length]).toEqual([false, 0]);
      stale.kill();
      await stale.result;
      const marker = `heavy-1 ${process.pid} ${p.machine}`;
      const r = await p.sh([process.execPath, cli, "ticket", "merge", "T-007", ...gateCmd(log, "ok")], p.P, { VIXTAB_HEAVY_SLOT: marker });
      expect(r.code).toBe(0);
      expect(r.out).toContain("inside heavy slot heavy-1, held by the run that started this merge: no second slot");
      expect(r.out).not.toMatch(/wait-slot/);
      expect(runsIn(log).map((x) => x.slotEnv)).toEqual([marker]);
      expect(p.slotsHeld()).toEqual(["heavy-1"]);
    } finally {
      hold();
    }
    expect((await p.vt(p.P, "ticket", "done", "T-007")).code).toBe(0);
  });

  concurrent("vixtab heavy names its slot for the command; inside it, another vixtab heavy takes no second slot", async () => {
    const p = await project("nested");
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
    const r = await p.sh([process.execPath, cli, "heavy", "--mem", "4G", "--", process.execPath, nested, cli], p.P);
    expect(r.code).toBe(0);
    const outer = /outer=(heavy-1 \d+ .+)/.exec(r.out)?.[1];
    expect(outer?.endsWith(p.machine)).toBe(true);
    expect(r.out).toContain(`inner=${outer}`);
    expect(r.out).toContain("heavy run inside heavy-1, held by the run that started it: no second slot");
    expect(p.slotsHeld()).toEqual([]);
  });

  concurrent("(g) heavy.cpus: the tests hold the CPUs they were granted and read them in VIXTAB_HEAVY_CPUS", async () => {
    const p = await project("g");
    await p.worked("T-008");
    const log = join(p.dir, "g.log");
    p.config({}, { cpus: 3, maxCpu: 1000 });
    try {
      const r = await p.vt(p.P, "ticket", "merge", "T-008", ...gateCmd(log, "ok"));
      expect(r.code).toBe(0);
      expect(r.out).toContain("heavy slot heavy-1: 3 CPUs (VIXTAB_HEAVY_CPUS)");
    } finally {
      p.config();
    }
    const [run] = runsIn(log);
    expect(run.cpusEnv).toBe("3");
    expect(run.slotNote).toMatch(/^cap=16 in .+: cpus=3 merge tests of T-008$/);
    expect((await p.vt(p.P, "ticket", "done", "T-008")).code).toBe(0);
  });

  concurrent("(g) declaring nothing, a stale VIXTAB_HEAVY_CPUS the merge inherited is removed from its tests", async () => {
    const p = await project("g1");
    await p.worked("T-009");
    const log = join(p.dir, "g1.log");
    const stale = await p.sh([process.execPath, cli, "ticket", "merge", "T-009", ...gateCmd(log, "ok")], p.P, { VIXTAB_HEAVY_CPUS: "7" });
    expect(stale.code).toBe(0);
    const [run] = runsIn(log);
    expect(run.cpusEnv).toBeNull();
    expect(run.slotNote).toMatch(/: cpus=~8 merge tests of T-009$/);
    expect((await p.vt(p.P, "ticket", "done", "T-009")).code).toBe(0);
  });

  concurrent("(g) a merge inside `vixtab heavy --cpus 5` takes no second slot; its tests read VIXTAB_HEAVY_CPUS=5", async () => {
    const p = await project("g3");
    await p.worked("T-011");
    const log = join(p.dir, "g3.log");
    const r = await p.vt(p.P, "heavy", "--mem", "4G", "--cpus", "5", "--", process.execPath, cli, "ticket", "merge", "T-011", ...gateCmd(log, "ok"));
    expect(r.code).toBe(0);
    expect(r.out).toContain("inside heavy slot heavy-1, held by the run that started this merge: no second slot");
    const [run] = runsIn(log);
    expect([run.cpusEnv, run.slotEnv?.split(" ")[0]]).toEqual(["5", "heavy-1"]);
    expect(run.slotNote).toMatch(/: cpus=5 /); // the note of the vixtab heavy's slot
    expect([p.slotsHeld(), p.lockedHeld()]).toEqual([[], []]);
    expect((await p.vt(p.P, "ticket", "done", "T-011")).code).toBe(0);
  });
});

concurrent("config: merge.heavy (VIXTAB_MERGE_HEAVY) and merge.mem (VIXTAB_MERGE_MEM)", async () => {
  const p = await project("config");
  const config = JSON.stringify(join(import.meta.dir, "..", "src", "core", "config.ts"));
  const show = (more: Record<string, string> = {}) => p.sh([process.execPath, "-e", `const { loadConfig } = await import(${config}); console.log(JSON.stringify(loadConfig().merge))`], p.P, more);
  const merge = async (more: Record<string, string> = {}) => printed(await show(more));
  expect(await merge()).toMatchObject({ heavy: true, memMB: null });
  expect((await merge({ VIXTAB_MERGE_HEAVY: "0" })).heavy).toBe(false);
  p.config({ heavy: false, mem: "8G" });
  expect(await merge()).toMatchObject({ heavy: false, memMB: 8192 });
  expect(await merge({ VIXTAB_MERGE_HEAVY: "1", VIXTAB_MERGE_MEM: "512M" })).toMatchObject({ heavy: true, memMB: 512 });
  p.config({ mem: "lots" });
  const bad = await p.vt(p.P, "ticket", "list");
  expect([bad.code, bad.err]).toEqual([2, expect.stringContaining("merge.mem must be a size")]);
});
