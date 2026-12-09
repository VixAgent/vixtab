// Heavy slots are machine-wide: runs of two projects share one pool in the machine's lock folder (VIXTAB_MACHINE_LOCKS).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { heavySlotLines, heavySlots, machineLocksDir, parseSlotNote, takeHeavySlot } from "../src/core/heavy.ts";
import { native } from "../src/core/util.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-heavy-"));
const machine = join(root, "machine-locks");
const before = process.env.VIXTAB_MACHINE_LOCKS;
process.env.VIXTAB_MACHINE_LOCKS = machine;
afterAll(() => {
  if (before === undefined) delete process.env.VIXTAB_MACHINE_LOCKS;
  else process.env.VIXTAB_MACHINE_LOCKS = before;
  rmSync(root, { recursive: true, force: true });
});

/** A repo whose heavy gate always admits (1 MB cap, no headroom, any CPU/commit load): only the slot count decides. */
function repo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const r = Bun.spawnSync(["git", "init", "-q"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  writeFileSync(join(dir, "vixtab.config.json"), JSON.stringify({ heavy: { slots: 1, headroomMB: 0, maxCpu: 1, maxCommit: 1 } }));
  return dir;
}
async function deadPid(): Promise<number> {
  const p = Bun.spawn([process.execPath, "-e", ""]);
  await p.exited;
  return p.pid;
}

describe("machine-wide heavy slots", () => {
  test("the slot folder is VIXTAB_MACHINE_LOCKS, else <prefs folder>/locks", () => {
    expect(machineLocksDir()).toBe(machine);
    const saved = process.env.VIXTAB_MACHINE_LOCKS, prefs = process.env.VIXTAB_PREFS;
    try {
      delete process.env.VIXTAB_MACHINE_LOCKS;
      process.env.VIXTAB_PREFS = join(root, "prefs", "config.json");
      expect(machineLocksDir()).toBe(join(root, "prefs", "locks"));
    } finally {
      process.env.VIXTAB_MACHINE_LOCKS = saved;
      if (prefs === undefined) delete process.env.VIXTAB_PREFS;
      else process.env.VIXTAB_PREFS = prefs;
    }
  });

  test("a run of repo B waits while repo A holds the only slot, and starts once A ends", async () => {
    const A = loadConfig(repo("a")), B = loadConfig(repo("b"));
    expect(A.heavy.slots).toBe(1);
    const relA = await takeHeavySlot(A, { capMB: 1, note: "bun test (A)", pollMs: 100 });
    expect(heavySlots().map((h) => [h.name, h.project, h.command])).toEqual([["heavy-1", native(A.repo), "bun test (A)"]]);

    const reasons: string[] = [];
    let startedB = false;
    const b = takeHeavySlot(B, { capMB: 1, note: "bun test (B)", pollMs: 100, onWait: (r) => reasons.push(r) }).then((r) => ((startedB = true), r));
    await Bun.sleep(1500);
    expect(startedB).toBe(false);
    expect(reasons.length).toBeGreaterThan(1);
    expect(reasons[0]).toContain("all 1 slot(s) of this machine busy");
    expect(reasons[0]).toContain(native(A.repo));
    // The lines of status / heavy --show name the project that holds the slot.
    expect(heavySlotLines().join("\n")).toContain(`heavy-1: ${native(A.repo)}`);

    relA();
    const relB = await b; // the gate measures the machine (CPU over 1.5 s) before it hands out the slot
    expect(startedB).toBe(true);
    expect(heavySlots().map((h) => [h.name, h.project])).toEqual([["heavy-1", native(B.repo)]]);
    relB();
    expect(heavySlots()).toEqual([]);
  }, 30_000);

  test("a slot whose owner died is taken over", async () => {
    const B = loadConfig(repo("b2"));
    const d = join(machine, "heavy-1.lock");
    mkdirSync(d, { recursive: true });
    const pid = await deadPid();
    writeFileSync(join(d, "owner.json"), JSON.stringify({ pid, host: hostname(), at: new Date().toISOString(), note: "cap=6144 in elsewhere: bun run build" }));
    expect(heavySlots()).toEqual([]); // a dead owner does not count
    const rel = await takeHeavySlot(B, { capMB: 1, note: "bun test", pollMs: 100, onWait: (r) => { throw new Error(`waited: ${r}`); } });
    expect(heavySlots().map((h) => [h.name, h.owner.pid, h.project])).toEqual([["heavy-1", process.pid, native(B.repo)]]);
    rel();
  }, 30_000);

  test("slot notes: the cap, the project and the command; an older CLI's note has no project", () => {
    expect(parseSlotNote("cap=2048 in C:\\work\\app: bun run e2e -- --grep a: b")).toEqual({ capMB: 2048, project: "C:\\work\\app", command: "bun run e2e -- --grep a: b" });
    expect(parseSlotNote("cap=1024 in /home/u/app: bun test")).toEqual({ capMB: 1024, project: "/home/u/app", command: "bun test" });
    expect(parseSlotNote("cap=512 bun test test/")).toEqual({ capMB: 512, project: "", command: "bun test test/" });
    expect(parseSlotNote("something else").capMB).toBe(6144);
  });

  test("vixtab lock and heavy --show look in the machine's folder", () => {
    const B = loadConfig(repo("b3"));
    const cli = join(import.meta.dir, "..", "src", "cli.ts");
    const env = { ...process.env, VIXTAB_MACHINE_LOCKS: machine };
    const held = Bun.spawnSync([process.execPath, cli, "lock", "heavy-3", "--", process.execPath, cli, "heavy", "--show"], { cwd: B.repo, env, stdout: "pipe", stderr: "pipe" });
    const out = held.stdout.toString();
    expect(held.exitCode).toBe(0);
    expect(out).toContain(`heavy slots of this machine (${native(machine)}): 1 busy`);
    expect(out).toMatch(/heavy-3: \(project unknown: an older vixtab\) · pid \d+/);
    const free = Bun.spawnSync([process.execPath, cli, "lock", "heavy-3", "--show"], { cwd: B.repo, env, stdout: "pipe", stderr: "pipe" });
    expect(free.stdout.toString().trim()).toBe("heavy-3: free");
  });
});
