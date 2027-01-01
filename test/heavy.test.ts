// Heavy slots are machine-wide: runs of two projects share one pool in the machine's lock folder (VIXTAB_MACHINE_LOCKS), and
// the pool counts the machine's CPUs (8 here: VIXTAB_MACHINE_CPUS).
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { heavyClaim } from "../src/commands/heavy.ts";
import { loadConfig } from "../src/core/config.ts";
import {
  cpuAdmission, heavySlotLines, heavySlots, lockedSlots, machineLocks, parseSlotNote, takeHeavySlot,
  youngDeclaredCpus,
} from "../src/core/heavy.ts";
import { defaultCpus, machineLocksDir } from "../src/core/heavyenv.ts";
import { Locks } from "../src/core/locks.ts";
import { cpuOver } from "../src/core/resources.ts";
import { readProgress } from "../src/core/progress.ts";
import { native } from "../src/core/util.ts";
import { printed } from "./printed.ts";
import { LIMIT, until } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-heavy-"));
const machine = join(root, "machine-locks");
const saved = { locks: process.env.VIXTAB_MACHINE_LOCKS, cpus: process.env.VIXTAB_MACHINE_CPUS, grant: process.env.VIXTAB_HEAVY_CPUS };
process.env.VIXTAB_MACHINE_LOCKS = machine;
process.env.VIXTAB_MACHINE_CPUS = "8";
delete process.env.VIXTAB_HEAVY_CPUS; // the grant of a run this test may run inside
const restore = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
afterAll(() => {
  restore("VIXTAB_MACHINE_LOCKS", saved.locks);
  restore("VIXTAB_MACHINE_CPUS", saved.cpus);
  restore("VIXTAB_HEAVY_CPUS", saved.grant);
  rmSync(root, { recursive: true, force: true });
});

/**
 * A repo whose heavy gate always admits (1 MB cap, no headroom, any CPU/commit load): only the slot count decides — and the
 * CPUs, with `heavy` declaring some (maxCpu 2: the CPUs of young declared runs never fail the CPU sample).
 */
function repo(name: string, heavy: Record<string, unknown> = {}): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const r = Bun.spawnSync(["git", "init", "-q"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  writeFileSync(join(dir, "vixtab.config.json"), JSON.stringify({ heavy: { slots: 1, ...heavy } }));
  return dir;
}
async function deadPid(): Promise<number> {
  const p = Bun.spawn([process.execPath, "-e", ""]);
  await p.exited;
  return p.pid;
}
const cli = join(import.meta.dir, "..", "src", "cli.ts");
/** The CLI in `cwd`, on this file's pool of 8 CPUs; `more` adds to (or, undefined, removes from) its environment. */
function vt(cwd: string, args: string[], more: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, VIXTAB_MACHINE_LOCKS: machine, VIXTAB_MACHINE_CPUS: "8", VIXTAB_HEAVY_POLL_MS: "100", ...more };
  for (const k of ["VIXTAB_HEAVY_SLOT", "VIXTAB_HEAVY_CPUS"]) if (!(k in more)) delete env[k];
  const r = Bun.spawnSync([process.execPath, cli, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
}
/** Poll `ok` every 50 ms for up to `ms`. */
/** A command for vixtab heavy that prints the VIXTAB_HEAVY_CPUS it got. */
const printCpus = ["--", process.execPath, "-e", "console.log('cpus=' + process.env.VIXTAB_HEAVY_CPUS)"];

describe("vixtab test waiting for a heavy slot", () => {
  const cases = [
    { kind: "a step", phase: "unit", steps: [{ name: "unit", run: "bun wait.js" }] },
    { kind: "a group", phase: "both", steps: ["a", "b"].map((name) => ({ name, run: "bun wait.js", group: "both" })) },
    { kind: "a split step", phase: "unit", steps: [{ name: "unit", run: "bun wait.js {files}", files: ["t/*.txt"], split: 2 }] },
  ];
  for (const [k, x] of cases.entries())
    test(`${x.kind}: the progress says wait-slot with the reason, and the step's time starts once it has the slot`, async () => {
      const dir = repo(`wait-${k}`);
      writeFileSync(join(dir, "vixtab.config.json"), JSON.stringify({ heavy: { slots: 1 }, tests: { steps: x.steps } }));
      // Each command says nothing and runs until the file `go` is there.
      writeFileSync(join(dir, "wait.js"), `const fs = require("node:fs"); while (!fs.existsSync("go")) Bun.sleepSync(50);`);
      mkdirSync(join(dir, "t"));
      for (const f of ["one", "two"]) writeFileSync(join(dir, "t", `${f}.txt`), f);
      const c = loadConfig(dir), record = () => readProgress(c.home).find((r) => r.kind === "test");
      const release = await takeHeavySlot(c, { capMB: 1, note: "another command", pollMs: 100 });
      const env: Record<string, string | undefined> = { ...process.env, VIXTAB_MACHINE_LOCKS: machine, VIXTAB_MACHINE_CPUS: "8", VIXTAB_HEAVY_POLL_MS: "100" };
      delete env.VIXTAB_HEAVY_SLOT;
      delete env.VIXTAB_HEAVY_CPUS;
      const run = Bun.spawn([process.execPath, cli, "test"], { cwd: dir, env, stdout: "ignore", stderr: "ignore" });
      let released = false;
      try {
        const by = { pids: () => [run.pid] };
        await until("the run waits for the slot", () => record()?.phase === "wait-slot", by);
        expect(record()!.detail).toContain("all 1 slot(s) of this machine busy");
        const freed = Date.now();
        release();
        released = true;
        await until("the step runs", () => record()?.phase === x.phase, by);
        expect(Date.parse(record()!.phaseStartedAt)).toBeGreaterThanOrEqual(freed);
        writeFileSync(join(dir, "go"), "");
        expect(await run.exited).toBe(0);
      } finally {
        if (!released) release();
        writeFileSync(join(dir, "go"), "");
        await run.exited;
      }
    }, LIMIT);
});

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
  }, LIMIT);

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
  }, LIMIT);

  test("slot notes: the cap, the project, the CPUs and the command; older CLIs wrote no CPUs (0.12) or no project", () => {
    expect(parseSlotNote("cap=2048 in C:\\work\\app: cpus=20 bun run e2e -- --grep a: b")).toEqual({ capMB: 2048, project: "C:\\work\\app", command: "bun run e2e -- --grep a: b", cpus: 20, declared: true });
    expect(parseSlotNote("cap=1024 in /home/u/app: cpus=~4 bun test")).toEqual({ capMB: 1024, project: "/home/u/app", command: "bun test", cpus: 4, declared: false });
    expect(parseSlotNote("cap=1024 in /home/u/app: bun test")).toEqual({ capMB: 1024, project: "/home/u/app", command: "bun test", cpus: null, declared: false });
    expect(parseSlotNote("cap=512 bun test test/")).toEqual({ capMB: 512, project: "", command: "bun test test/", cpus: null, declared: false });
    expect(parseSlotNote("something else")).toMatchObject({ capMB: 6144, cpus: null });
    // A 0.12 CLI next to this one still reads the cap and the project of the new notes (its pattern).
    const old = /^cap=(\d+) (?:in (.+?): )?([\s\S]*)$/.exec("cap=6144 in C:\\work\\app: cpus=20 bun test")!;
    expect([old[1], old[2]]).toEqual(["6144", "C:\\work\\app"]);
  });

  test("vixtab lock and heavy --show look in the machine's folder", () => {
    const B = loadConfig(repo("b3"));
    const env = { ...process.env, VIXTAB_MACHINE_LOCKS: machine };
    const held = Bun.spawnSync([process.execPath, cli, "lock", "heavy-3", "--", process.execPath, cli, "heavy", "--show"], { cwd: B.repo, env, stdout: "pipe", stderr: "pipe" });
    const out = held.stdout.toString();
    expect(held.exitCode).toBe(0);
    expect(out).toContain(`heavy slots of this machine (${native(machine)}): 1 busy`);
    expect(out).toMatch(/heavy-3: \(project unknown: an older vixtab\) · pid \d+/);
    const free = Bun.spawnSync([process.execPath, cli, "lock", "heavy-3", "--show"], { cwd: B.repo, env, stdout: "pipe", stderr: "pipe" });
    expect(free.stdout.toString().trim()).toBe("heavy-3: free");
  }, LIMIT);
});

describe("the pool's CPU accounting (cpuAdmission, pure)", () => {
  const h = (cpus: number | null, declared = cpus !== null) => ({ cpus, declared });

  test("no heavy.cpus anywhere: it never binds — every run admitted at the default weight, the slot count decides as before", () => {
    for (let M = 1; M <= 48; M++)
      for (let slots = 1; slots <= M + 2; slots++) {
        const w = defaultCpus(M, slots);
        expect(w).toBe(Math.max(1, Math.floor(M / slots)));
        expect(w * Math.min(slots, M)).toBeLessThanOrEqual(M); // why: fewer than `slots` holders of w never fill the machine
        for (let n = 0; n < slots; n++) {
          const d = cpuAdmission({ machine: M, holders: Array.from({ length: n }, () => h(w, false)), defaultCpus: w, claim: null });
          expect([d.admit, d.cpus, d.declared]).toEqual([true, w, false]);
        }
      }
    // Other projects' heavy.slots (other default weights) and 0.12 notes without CPUs: still only the count decides.
    expect(cpuAdmission({ machine: 8, holders: [h(8, false), h(8, false), h(null)], defaultCpus: 2, claim: null }).admit).toBe(true);
  }, LIMIT);

  test("a declared run starts while its minimum is free and gets what is free up to what it wants", () => {
    // 8 CPUs, A holds a declared 6.
    expect(cpuAdmission({ machine: 8, holders: [h(6)], defaultCpus: 2, claim: { cpus: 4 } })).toMatchObject({ admit: false, held: 6, want: 4, min: 4, reason: "CPUs: 6/8 held, this run needs 4" });
    expect(cpuAdmission({ machine: 8, holders: [h(6)], defaultCpus: 2, claim: { cpus: 4, minCpus: 2 } })).toMatchObject({ admit: true, cpus: 2, declared: true });
    expect(cpuAdmission({ machine: 8, holders: [h(2)], defaultCpus: 2, claim: { cpus: 4, minCpus: 2 } })).toMatchObject({ admit: true, cpus: 4 });
    expect(cpuAdmission({ machine: 44, holders: [h(20), h(20)], defaultCpus: 4, claim: { cpus: 20, minCpus: 8 } }).reason).toBe("CPUs: 40/44 held, this run needs 8 (wants 20)");
    // Nothing held: always admitted, at what it wants clamped to the machine; minCpus is clamped to 1…cpus.
    expect(cpuAdmission({ machine: 8, holders: [], defaultCpus: 2, claim: { cpus: 20, minCpus: 30 } })).toMatchObject({ admit: true, cpus: 8, want: 8, min: 8 });
    // A run that declares nothing, next to a declared holder, weighs the default and needs all of it.
    expect(cpuAdmission({ machine: 8, holders: [h(6)], defaultCpus: 4, claim: null })).toMatchObject({ admit: false, reason: "CPUs: 6/8 held, this run needs 4" });
    expect(cpuAdmission({ machine: 8, holders: [h(6)], defaultCpus: 2, claim: null })).toMatchObject({ admit: true, cpus: 2, declared: false });
    // A 0.12 note (no CPUs) counts at the admitting project's default weight.
    expect(cpuAdmission({ machine: 8, holders: [h(null), h(4)], defaultCpus: 3, claim: { cpus: 2 } })).toMatchObject({ admit: false, held: 7 });
  });

  test("young runs: the CPUs of declared holders younger than 90 s are added to the CPU sample", () => {
    const now = Date.parse("2026-12-22T10:00:00Z");
    const at = (s: number) => ({ pid: 1, host: "h", at: new Date(now - s * 1000).toISOString(), note: "" });
    const holders = [
      { owner: at(10), cpus: 6, declared: true },
      { owner: at(89), cpus: 2, declared: true },
      { owner: at(91), cpus: 20, declared: true }, // busy by now: in the sample already
      { owner: at(5), cpus: 4, declared: false }, // declared nothing: adds nothing, as before
      { owner: at(5), cpus: null, declared: false },
    ];
    expect(youngDeclaredCpus(holders, now)).toBe(8);
    expect(cpuOver(0.3, 8 / 16, 0.85)).toBeNull();
    expect(cpuOver(0.4, 8 / 16, 0.85)).toBe("CPU 40% + 50% reserved > maxCpu 85%");
    expect(cpuOver(0.9, 0, 0.85)).toBe("CPU 90% > maxCpu 85%");
    expect(cpuOver(0.85, 0, 0.85)).toBeNull();
  });

  test("vixtab heavy --cpus / --min-cpus against heavy.cpus / heavy.minCpus", () => {
    const project = { cpus: 20, minCpus: 8 };
    expect(heavyClaim(null, null, null)).toBeNull();
    expect(heavyClaim(project, null, null)).toEqual(project);
    expect(heavyClaim(project, 10, null)).toEqual({ cpus: 10, minCpus: null }); // --cpus alone: its own minimum
    expect(heavyClaim(project, null, 4)).toEqual({ cpus: 20, minCpus: 4 });
    expect(heavyClaim(null, 6, 2)).toEqual({ cpus: 6, minCpus: 2 });
    expect(() => heavyClaim(null, null, 4)).toThrow("--min-cpus needs --cpus or heavy.cpus");
  });
});

describe("CPUs of the pool: config, slots, the variable and --show (8 CPUs)", () => {
  test("config: heavy.cpus and heavy.minCpus (whole numbers; minCpus needs cpus); VIXTAB_HEAVY_CPUS is no declaration", () => {
    expect(loadConfig(repo("cfg-none")).heavy).toMatchObject({ cpus: null, minCpus: null });
    expect(loadConfig(repo("cfg-both", { cpus: 20, minCpus: 8 })).heavy).toMatchObject({ cpus: 20, minCpus: 8 });
    expect(() => loadConfig(repo("cfg-zero", { cpus: 0 }))).toThrow("heavy.cpus must be a whole number of CPUs above 0, got '0'");
    expect(() => loadConfig(repo("cfg-text", { cpus: "20" }))).toThrow("heavy.cpus must be a whole number");
    expect(() => loadConfig(repo("cfg-half", { cpus: 4, minCpus: 1.5 }))).toThrow("heavy.minCpus must be a whole number");
    expect(() => loadConfig(repo("cfg-min", { minCpus: 4 }))).toThrow("heavy.minCpus needs heavy.cpus");
    process.env.VIXTAB_HEAVY_CPUS = "12";
    try {
      expect(loadConfig(repo("cfg-env")).heavy.cpus).toBeNull();
    } finally {
      delete process.env.VIXTAB_HEAVY_CPUS;
    }
    // The heavy.slots default comes from the same machine CPUs: max(2, CPUs / 4).
    expect(loadConfig(repo("cfg-slots", { slots: undefined })).heavy.slots).toBe(2);
  }, LIMIT);

  test("A holds a declared 6: B wanting 4 waits until A releases; wanting 4 with min 2 it starts at once with VIXTAB_HEAVY_CPUS=2", async () => {
    const A = loadConfig(repo("cpu-a", { slots: 4, cpus: 6 })), B = loadConfig(repo("cpu-b", { slots: 4, cpus: 4 }));
    const relA = await takeHeavySlot(A, { capMB: 1, note: "A", pollMs: 100 });
    expect([relA.cpus, relA.declared]).toEqual([6, true]);
    expect(heavySlots().map((x) => [x.name, x.cpus, x.declared, x.command])).toEqual([["heavy-1", 6, true, "A"]]);
    const reasons: string[] = [];
    let startedB = false;
    const b = takeHeavySlot(B, { capMB: 1, note: "B", pollMs: 100, onWait: (r) => reasons.push(r) }).then((r) => ((startedB = true), r));
    await until("its first wait round", () => reasons.length > 0); // its first wait round (a loaded machine is slow)
    expect(startedB).toBe(false);
    expect(reasons[0]).toBe("CPUs: 6/8 held, this run needs 4");
    // The same project with --min-cpus 2 starts next to A at once; the command reads its grant.
    const r = vt(B.repo, ["heavy", "--min-cpus", "2", ...printCpus]);
    expect([r.code, r.out.trim()]).toEqual([0, "cpus=2"]);
    expect(r.err).toContain("2 CPUs: VIXTAB_HEAVY_CPUS=2");
    expect(startedB).toBe(false);
    relA();
    const relB = await b;
    expect([relB.cpus, relB.declared]).toEqual([4, true]);
    expect(heavySlots().map((x) => x.cpus)).toEqual([4]);
    relB();
  }, LIMIT);

  test("a merge's own slot by an older vixtab (heavy-locked-1) counts: a run that wants 4 CPUs waits until it ends", async () => {
    const B = loadConfig(repo("cpu-m", { slots: 4, cpus: 4, minCpus: 2 }));
    const locked = machineLocks().tryTake("heavy-locked-1", `cap=1 in ${native(B.repo)}: cpus=6 locked`)!;
    expect(lockedSlots().map((x) => [x.cpus, x.declared, x.command])).toEqual([[6, true, "locked"]]);
    const reasons: string[] = [];
    let started = false;
    const c = takeHeavySlot(B, { capMB: 1, note: "C", claim: { cpus: 4 }, pollMs: 100, onWait: (r) => reasons.push(r) }).then((r) => ((started = true), r));
    await until("its first wait round", () => reasons.length > 0);
    expect([started, reasons[0]]).toEqual([false, "CPUs: 6/8 held, this run needs 4"]);
    locked();
    const relC = await c;
    expect(relC.cpus).toBe(4);
    relC();
  }, LIMIT);

  test("VIXTAB_HEAVY_CPUS: set when declared, removed (stale) when not, passed through unchanged inside an inherited slot", () => {
    const D = repo("var-d", { slots: 4, cpus: 3 }), U = repo("var-u", { slots: 4 });
    expect(vt(D, ["heavy", ...printCpus]).out.trim()).toBe("cpus=3");
    expect(vt(U, ["heavy", "--cpus", "5", ...printCpus]).out.trim()).toBe("cpus=5");
    expect(vt(U, ["heavy", "--cpus", "50", ...printCpus]).out.trim()).toBe("cpus=8"); // clamped to the machine
    expect(vt(U, ["heavy", ...printCpus], { VIXTAB_HEAVY_CPUS: "7" }).out.trim()).toBe("cpus=undefined");
    const bad = vt(U, ["heavy", "--min-cpus", "2", ...printCpus]);
    expect([bad.code, bad.err]).toEqual([2, expect.stringContaining("--min-cpus needs --cpus or heavy.cpus")]);
    // A vixtab heavy inside a run that holds a slot: no second slot, the parent's VIXTAB_HEAVY_CPUS unchanged.
    const nested = join(root, "nested-cpus.ts");
    writeFileSync(
      nested,
      `const [cli] = process.argv.slice(2);
const r = Bun.spawnSync([process.execPath, cli, "heavy", "--cpus", "2", "--", process.execPath, "-e", "console.log('inner=' + process.env.VIXTAB_HEAVY_CPUS)"], { stdout: "pipe", stderr: "pipe" });
console.log(r.stdout.toString() + r.stderr.toString());
process.exit(r.exitCode ?? 1);
`,
    );
    const r = vt(U, ["heavy", "--cpus", "5", "--", process.execPath, nested, cli]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("inner=5");
    expect(r.out).toContain("no second slot (cap 6.0G, VIXTAB_HEAVY_CPUS=5 of the run that started it)");
    expect([heavySlots(), lockedSlots()]).toEqual([[], []]);
  }, LIMIT);

  test("heavy --show and status --json: each run's CPUs and the CPUs held of the machine's", () => {
    const L = new Locks(machine);
    const held = [
      L.tryTake("heavy-1", "cap=1024 in proj-x: cpus=20 bun test")!,
      L.tryTake("heavy-2", "cap=1024 in proj-y: cpus=~4 cargo build")!,
      L.tryTake("heavy-3", "cap=512 in proj-z: bun run e2e")!, // a 0.12 note
      L.tryTake("heavy-locked-1", "cap=2048 in proj-x: cpus=8 merge tests")!,
    ];
    try {
      const B = repo("show");
      const show = vt(B, ["heavy", "--show"], { VIXTAB_MACHINE_CPUS: "44" });
      expect(show.out).toContain(`(${native(machine)}): 3 busy (+ 1 of merges by an older vixtab) · 32/44 CPUs held (+ 1 run(s) of an older vixtab, CPUs unknown)`);
      expect(show.out).toMatch(/heavy-1: proj-x · pid \d+ for \S+ · cap 1\.0G · cpus 20 · bun test\n/);
      expect(show.out).toContain("· cpus 4 (default) · cargo build");
      expect(show.out).toContain("· cpus ? · bun run e2e");
      expect(show.out).toMatch(/heavy-locked-1: proj-x · .* · cpus 8 · merge tests/);
      expect(heavySlotLines()[0]).toContain("· 32/8 CPUs held"); // in this process: 8 CPUs
      const js = printed(vt(B, ["status", "--headless", "--offline", "--json"], { VIXTAB_MACHINE_CPUS: "44" })).heavy;
      expect([js.cpus, js.cpusHeld]).toEqual([44, 32]);
      expect(js.slots.map((s: { cpus: number | null; cpusDeclared: boolean }) => [s.cpus, s.cpusDeclared])).toEqual([[20, true], [4, false], [null, false]]);
      expect(js.locked[0]).toMatchObject({ name: "heavy-locked-1", cpus: 8, cpusDeclared: true, command: "merge tests" });
    } finally {
      for (const r of held) r();
    }
  }, LIMIT);
});
