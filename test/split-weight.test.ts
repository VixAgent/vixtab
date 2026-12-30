// The CPUs a test run holds in the machine's heavy pool (src/core/heavy.ts usedClaim): when its project declares nothing, what its
// steps used in their recent runs (src/core/testcache.ts stepCpus: CPU time / run time, measured by platform.cpuMeter), counted
// like a declaration, also by an older vixtab; split "auto" runs fewer parts when fewer CPUs are free (runSplit), a fixed split
// waits. The verification of main holds its parts' CPUs too (YieldingSlot, src/core/verify.ts). The machine has 32 CPUs here
// (VIXTAB_MACHINE_CPUS) and its own lock folder; nothing depends on the machine's speed or load.
import { afterAll, beforeAll, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Config, type TestStep, loadConfig } from "../src/core/config.ts";
import { YieldingSlot, cpuAdmission, heavySlotLines, heavySlots, machineLocks, takeHeavySlot, usedClaim } from "../src/core/heavy.ts";
import { gateTests } from "../src/core/mainline.ts";
import { readSlotLines } from "../src/core/phaselog.ts";
import { runBounded } from "../src/core/run.ts";
import { Planner, StepRuns, cachePreview, cpuShare, runCachedTests, splitChoice, stepClaim, stepRunsFile, usedCpus } from "../src/core/testcache.ts";
import { verifyMain } from "../src/core/verify.ts";
import { readVerify } from "../src/core/verifystate.ts";
import { platform } from "../src/platform/index.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-weight-"));
const saved: Record<string, string | undefined> = {};
const ENV = {
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_MACHINE_CPUS: "32", VIXTAB_HEAVY_POLL_MS: "100", VIXTAB_CPU_GROUP: "off",
  VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined, VIXTAB_TEST_BATCH_CHARS: undefined,
  VIXTAB_HEAVY_SLOT: undefined, VIXTAB_HEAVY_CPUS: undefined, VIXTAB_TEST_PART: undefined,
};
beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

// Uses `ms` of CPU time, however long that takes.
const BURN = (ms: number) => `while (process.cpuUsage().user + process.cpuUsage().system < ${ms}000);`;
// A stand-in test runner: logs its part (VIXTAB_TEST_PART), its CPUs and how many files it got. TC_RED: the part with that file
// fails, the others hang; TC_BURN: every part uses 200 ms of CPU time.
const RUNNER = `import { appendFileSync } from "node:fs";
if (process.env.TC_BURN) { ${BURN(200)} }
if (process.env.TC_RED) {
  if (process.argv.some((a) => a.includes(process.env.TC_RED))) process.exit(1);
  await Bun.sleep(60_000);
}
appendFileSync(process.env.TC_LOG, JSON.stringify([process.env.VIXTAB_TEST_PART ?? "", process.env.VIXTAB_HEAVY_CPUS ?? null, process.argv.length - 2]) + "\\n");
`;
const git = gitWith({ set: TESTER });
let n = 0;
/** A committed repository of 4 test files with these steps and heavy settings (any load admits: only the CPUs held decide). */
function repo(steps: object[], heavy: object = {}) {
  const dir = join(root, `r${++n}`), log = join(root, `r${n}.log`);
  const files = { "runner.mjs": RUNNER, ...Object.fromEntries(["a", "b", "c", "d"].map((x) => [`test/${x}.test.ts`, "// ok\n"])) };
  for (const [p, text] of Object.entries(files)) mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), text);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  mkdirSync(join(root, `r${n}.vixtab`));
  writeFileSync(
    join(root, `r${n}.vixtab`, "vixtab.config.json"),
    JSON.stringify({ heavy: { slots: 8, mem: "512M", ...heavy }, merge: { mem: "512M" }, tests: { steps } }),
  );
  writeFileSync(log, "");
  return { c: loadConfig(dir), dir, runs: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).sort(), env: { TC_LOG: log } };
}
const unit = (extra: object = {}) => ({ name: "unit", run: "bun runner.mjs {files}", files: "test/**/*.test.ts", inputs: ["runner.mjs"], ...extra });
/** Record a run of a step that used `cpus` CPUs in `parts` parts. */
const used = (c: Config, step: string, cpus: number, parts?: number) => new StepRuns(stepRunsFile(c)).add(step, { at: new Date().toISOString(), ms: 1000, ok: true, cpus, parts });
/** Hold `cpus` of the machine's CPUs with a run of another project. */
const hold = (c: Config, cpus: number) => takeHeavySlot(c, { capMB: 1, note: "another run", claim: { cpus } });

test("usedClaim: what the steps used, rounded up once, at least the default weight, at most the machine; not known or no more than the default ⇒ none; a declaration wins", () => {
  const c = (heavy: object) => ({ heavy: { slots: 8, cpus: null, minCpus: null, ...heavy } }) as unknown as Config; // default weight 32 / 8 = 4
  expect(usedClaim(c({}), 15.2)).toEqual({ cpus: 16, minCpus: 16, used: true });
  expect(usedClaim(c({}), 15.2, 3.8)).toEqual({ cpus: 16, minCpus: 4, used: true }); // split "auto": starts with 1 part's
  expect(usedClaim(c({ slots: 32 }), 4 * 0.87)).toEqual({ cpus: 4, minCpus: 4, used: true }); // not 4 × 1 rounded up part by part, nor 16
  expect(usedClaim(c({}), 4 * 0.87)).toBeNull(); // less than the default weight
  expect(usedClaim(c({}), 50)).toEqual({ cpus: 32, minCpus: 32, used: true });
  expect(usedClaim(c({ slots: 2 }), 20, 5)).toEqual({ cpus: 20, minCpus: 16, used: true });
  expect(usedClaim(c({ slots: 2 }), 16)).toBeNull(); // the default weight
  expect(usedClaim(c({}), null)).toBeNull();
  expect(usedClaim(c({ cpus: 6, minCpus: 2 }), 20)).toEqual({ cpus: 6, minCpus: 2 });
});

test("a step's CPUs: the highest of its recent runs, by its number of parts; not known ⇒ the default weight; cpusPerPart wins", () => {
  const { c } = repo([unit()]), runs = new StepRuns(stepRunsFile(c)), step = (split?: TestStep["split"]) => ({ ...c.tests!.steps[0], split });
  const run = (cpus?: number, parts?: number) => ({ at: "2026-01-01T00:00:00Z", ms: 1000, ok: true, cpus, parts });
  expect(usedCpus([])).toBeNull();
  expect(usedCpus([run()])).toBeNull(); // recorded by an older vixtab, or not measured
  expect(usedCpus([run(2), run(9), run(), run(3)])).toBe(9);
  expect([usedCpus([run(8, 4)], 2), usedCpus([run(8, 4)], 4), usedCpus([run(8, 4)], 8), usedCpus([run(8, 4)])]).toEqual([4, 8, 8, 2]);
  expect(stepClaim(c, step(4), 4, runs)).toBeNull();
  expect(stepClaim(c, step({ max: null, cpusPerPart: 3 }), 4, runs)).toEqual({ cpus: 12, minCpus: 4, used: true });
  runs.add("unit", run(10, 4));
  expect(stepClaim(c, step(4), 4, runs)).toEqual({ cpus: 10, minCpus: 10, used: true });
  expect(stepClaim(c, step({ max: null, cpusPerPart: null }), 4, runs)).toEqual({ cpus: 10, minCpus: 4, used: true });
  expect(stepClaim(c, step({ max: null, cpusPerPart: 3 }), 4, runs)).toEqual({ cpus: 12, minCpus: 4, used: true });
  for (let i = 0; i < 20; i++) runs.add("unit", run(6, 4)); // the odd run leaves the history
  expect(stepClaim(c, step(4), 4, runs)).toEqual({ cpus: 6, minCpus: 6, used: true });
}, LIMIT);

test("cpuMeter counts the CPU time of a run and of what it starts; runBounded returns it", async () => {
  const child = join(root, "burn.mjs"), top = join(root, "top.mjs");
  writeFileSync(child, BURN(400));
  writeFileSync(top, `${BURN(200)}\nawait Bun.spawn([process.execPath, ${JSON.stringify(child)}]).exited;\n`);
  const r = await runBounded([process.execPath, top], root, process.env, false, 0, {}, undefined, { meter: (p) => platform.cpuMeter(p) });
  expect(r.code).toBe(0);
  expect(r.cpuMs).toBeGreaterThan(500); // both, less what ran before the meter was on and the clock's steps
  expect((await runBounded([process.execPath, "-e", ""], root, process.env, false, 0)).cpuMs).toBeNull(); // not asked for
}, LIMIT);

test("a step's run is recorded with the CPUs it used, over all its parts; a run with a part cut short says nothing about them", async () => {
  const r = repo([unit({ split: 2, stopOnRed: true }), { name: "types", run: "bun runner.mjs" }]), last = (step: string) => new StepRuns(stepRunsFile(r.c)).get(step).at(-1)!;
  expect((await runCachedTests(r.c, r.dir, { onLine: () => {}, env: { ...r.env, TC_BURN: "1" } })).code).toBe(0);
  for (const [step, parts] of [["unit", 2], ["types", undefined]] as const) {
    const x = last(step);
    expect(x.parts).toBe(parts);
    expect((x.cpus! + 0.01) * x.ms).toBeGreaterThan(150 * (parts ?? 1)); // 200 ms each, less what ran before the meter was on
  }
  expect((await runCachedTests(r.c, r.dir, { onLine: () => {}, env: r.env })).ran).toBe(0);
  expect(new StepRuns(stepRunsFile(r.c)).get("unit").length).toBe(1); // all from the cache: nothing recorded
  expect((await runCachedTests(r.c, r.dir, { onLine: () => {}, env: { ...r.env, TC_RED: "a.test.ts" }, noCache: true })).code).toBe(1);
  expect([last("unit").ok, last("unit").cpus]).toEqual([false, undefined]);
}, LIMIT);

test("the CPUs a run is known to use are counted although its project declares none: other runs wait for them; its parts are told their share of the machine, as without a record", () => {
  const claim = { cpus: 24, minCpus: 24, used: true }, ask = (holders: { cpus: number | null; declared: boolean }[], k: typeof claim | null) =>
    cpuAdmission({ machine: 32, holders, defaultCpus: 4, claim: k });
  expect(ask([], claim)).toMatchObject({ admit: true, cpus: 24, declared: false, used: true, want: 24 });
  expect(ask([{ cpus: 24, declared: true }], claim)).toMatchObject({ admit: false, reason: "CPUs: 24/32 held, this run needs 24" });
  expect(ask([{ cpus: 24, declared: true }, { cpus: 8, declared: false }], null)).toMatchObject({ admit: false, reason: "CPUs: 32/32 held, this run needs 4" });
  const c = { heavy: { slots: 8 } } as Config;
  const share = (cpus: object) => cpuShare(c, { marker: null, release: () => {}, cpus: cpus as never }, 4, {});
  expect(share({ cpus: 16, declared: false, used: true })).toEqual({ budget: 32, share: 8, weight: 4 });
  expect(share({ cpus: 4, declared: false })).toMatchObject({ budget: 32, share: 8 }); // the default weight
  expect(share({ cpus: 16, declared: true })).toEqual({ budget: 16, share: 4, weight: 4 });
});

test('splitChoice with fewer CPUs granted than asked for: no more parts than they serve, whatever "max" says', () => {
  const auto = { max: null, cpusPerPart: 4 }, four = [1000, 1000, 1000, 1000];
  expect(splitChoice(auto, four, 32, { cpus: 9, per: 4 })).toEqual({ n: 2, note: "auto: 4.0 s / slowest 1.0 s ⇒ 4, capped at 2 by the 9 CPUs granted / 4 per part" });
  expect(splitChoice({ max: 4, cpusPerPart: 4 }, four, 32, { cpus: 8, per: 4 }).n).toBe(2);
  expect(splitChoice(auto, four, 32, { cpus: 5, per: 1.75 })).toEqual({ n: 2, note: "auto: 4.0 s / slowest 1.0 s ⇒ 4, capped at 2 by the 5 CPUs granted / 1.8 per part" });
  expect(splitChoice(auto, four, 32, { cpus: 3, per: 4 }).n).toBe(1);
  expect(splitChoice(auto, four, 32, { cpus: 20, per: 4 })).toEqual({ n: 4, note: "auto: 4.0 s / slowest 1.0 s ⇒ 4" });
  expect(splitChoice(4, four, 32, { cpus: 4, per: 4 }).n).toBe(4);
});

test("the slot note and heavy --show say the CPUs held; an older vixtab reads them as counted CPUs", async () => {
  const { c } = repo([unit()]), claim = usedClaim(c, 16, 4);
  const rel = await takeHeavySlot(c, { capMB: 512, note: "vixtab test unit (up to 4 parts)", claim });
  expect([rel.cpus, rel.declared, rel.used, rel.want]).toEqual([16, false, true, 16]);
  // The patterns of 0.13 to 1.0.0 (parseSlotNote): cap, project, CPUs; no "~" ⇒ declared, so its own gate counts them.
  const note = heavySlots()[0].owner.note, old = /^cap=(\d+) (?:in (.+?): )?([\s\S]*)$/.exec(note)!;
  expect([old[1], /^cpus=(~?)(\d+) ([\s\S]*)$/.exec(old[3])!.slice(1)]).toEqual(["512", ["", "16", "vixtab test unit (up to 4 parts)"]]);
  expect(heavySlotLines()[0]).toContain("16/32 CPUs held");
  expect(heavySlotLines()[1]).toMatch(/ · cpus 16 · vixtab test unit \(up to 4 parts\)$/);
  rel();
}, LIMIT);

test("split auto starts at once with the parts the free CPUs serve, by what a part used; with all it asked for, all of them; with no record it weighs one slot's", async () => {
  const fresh = repo([unit({ split: "auto" })]), r = repo([unit({ split: "auto" })]), lines: string[] = [];
  const run = async (x = r) => (lines.splice(0), await runCachedTests(x.c, x.dir, { onLine: (l) => lines.push(l), env: x.env, noCache: true }));
  let other = await hold(r.c, 28); // 4 free, the default weight
  expect((await run(fresh)).code).toBe(0);
  expect(lines).toContain("split unit: 4 parts at the same time, 8 of 32 CPUs each (VIXTAB_HEAVY_CPUS)");
  other();
  used(r.c, "unit", 16, 4);
  other = await hold(r.c, 23); // 9 free: 2 parts
  expect((await run()).code).toBe(0);
  expect(lines).toContain("unit: 4 files to run in 4 parts by count (no run time known yet; auto: 4 files by count): #1 1 file, #2 1 file, #3 1 file, #4 1 file");
  expect(lines).toContain("unit: 4 files to run in 2 parts by count (no run time known yet; auto: 4 files by count, capped at 2 by the 9 CPUs granted / 4 per part): #1 2 files, #2 2 files");
  expect(lines).toContain("split unit: 2 parts at the same time, 16 of 32 CPUs each (VIXTAB_HEAVY_CPUS)");
  expect(r.runs()).toEqual([["1/2", "16", 2], ["2/2", "16", 2]]);
  other();
  other = await hold(r.c, 28); // 4 free: 1 part, in one run
  expect((await run()).code).toBe(0);
  expect(lines.some((l) => /^unit: 1 part \(auto: .*, capped at 1 by the 4 CPUs granted \/ 4 per part\): its files run in one run$/.test(l))).toBe(true);
  expect(r.runs()[0]).toEqual(["", null, 4]);
  other();
  expect((await run()).code).toBe(0);
  expect(lines).toContain("split unit: 4 parts at the same time, 8 of 32 CPUs each (VIXTAB_HEAVY_CPUS)");
  expect(heavySlots()).toEqual([]);
}, LIMIT);

test("a fixed split waits for the CPUs of all its parts; a group for its steps'", async () => {
  const r = repo([unit({ split: 4 }), { name: "x", run: "bun runner.mjs", group: "g" }, { name: "y", run: "bun runner.mjs", group: "g" }]);
  used(r.c, "unit", 15.1, 4), used(r.c, "x", 4.2), used(r.c, "y", 4.2);
  const group = r.c.tests!.steps.slice(1);
  expect(cachePreview(new Planner(r.c, r.dir), group).claim).toEqual({ cpus: 9, minCpus: 9, used: true }); // rounded up once
  const other = await hold(r.c, 20), lines: string[] = [];
  const onLine = (l: string) => {
    lines.push(l);
    if (l.includes("waiting for a heavy slot")) other(); // 12 free is not enough: seen waiting, then the other run ends
  };
  expect((await runCachedTests(r.c, r.dir, { onLine, env: r.env })).code).toBe(0);
  expect(lines).toContain("  … waiting for a heavy slot of this machine: CPUs: 20/32 held, this run needs 16");
  expect(lines).toContain("split unit: 4 parts at the same time, 8 of 32 CPUs each (VIXTAB_HEAVY_CPUS)");
  expect(lines).toContain("group g: x, y at the same time, 16 of 32 CPUs each (VIXTAB_HEAVY_CPUS)");
}, LIMIT);

test("a slot is given back with whether its run was green, and how many of its files ran: a step, its parts, a group", async () => {
  const run = "bun runner.mjs", all = [[{ name: "types", run }], [unit({ split: 2 })], [{ name: "x", run, group: "g" }, { name: "y", run, group: "g" }]];
  for (const [i, steps] of all.entries()) {
    const r = repo(steps), before = readSlotLines(ENV.VIXTAB_MACHINE_LOCKS).length;
    const go = async (red: string, noCache: boolean) => (await runCachedTests(r.c, r.dir, { onLine: () => {}, env: { ...r.env, TC_RED: red }, noCache })).code;
    expect(await go("", true)).toBe(0);
    writeFileSync(join(r.dir, "test/a.test.ts"), "// changed\n");
    expect([await go("", false), await go("runner.mjs", true)]).toEqual([0, 1]);
    const whole = [1, 4, 2][i], some = [1, 1, 2][i]; // of the step with files 1 has changed
    expect(readSlotLines(ENV.VIXTAB_MACHINE_LOCKS).slice(before).map((l) => [l.files, l.of, l.ok])).toEqual([[whole, whole, true], [some, whole, true], [whole, whole, false]]);
  }
}, LIMIT);

test("a merge's test run holds the most any of its steps needs, in its one slot; a declared heavy.cpus wins", async () => {
  const steps = [{ name: "types", run: "bun runner.mjs" }, unit({ split: { cpusPerPart: 5 } })];
  const r = repo(steps), planner = new Planner(r.c, r.dir), preview = cachePreview(planner, r.c.tests!.steps);
  expect(preview.claim).toEqual({ cpus: 20, minCpus: 5, used: true });
  const d = repo(steps, { cpus: 10, minCpus: 5 });
  expect(cachePreview(new Planner(d.c, d.dir), d.c.tests!.steps).claim).toEqual({ cpus: 10, minCpus: 5 });
  // The gate run of a merge (its pre phase) next to a run that holds 20: 12 free, so 2 parts of 5 CPUs.
  const other = await hold(r.c, 20), log = process.env.TC_LOG;
  process.env.TC_LOG = r.env.TC_LOG;
  try {
    const g = await gateTests(r.c, r.dir, [], { phase: "pre", base: "HEAD", timeoutSec: 0 }, { heavy: true, cached: { steps: r.c.tests!.steps, noCache: false, planner, preview } });
    expect([g.code, g.ran]).toEqual([0, 5]);
  } finally {
    if (log === undefined) delete process.env.TC_LOG;
    else process.env.TC_LOG = log;
    other();
  }
  // The step alone: no VIXTAB_HEAVY_CPUS, as for any project that declares none; the parts: their share of the machine.
  expect(r.runs()).toEqual([["", null, 0], ["1/2", "16", 2], ["2/2", "16", 2]]);
  // Measured under a merge's memory cap too (Windows: a job object inside the cap's).
  const x = new StepRuns(stepRunsFile(r.c)).get("unit").at(-1)!;
  expect([x.parts, x.cpus! > 0]).toEqual([2, true]);
  used(r.c, "types", 24); // a step that runs alone weighs what it used, too
  expect(cachePreview(new Planner(r.c, r.dir), r.c.tests!.steps, true).claim).toEqual({ cpus: 24, minCpus: 24, used: true });
}, LIMIT);

test("a run that gives way holds the CPUs of the work it is taken for: another slot for other work; it gives way when an older vixtab's merge takes more than the machine has left", async () => {
  const { c } = repo([unit()]), s = new YieldingSlot(c, { capMB: 1, note: "verify", waited: () => false, onWait: () => {} });
  const claim = usedClaim(c, 16), held = () => heavySlots().map((h) => [h.cpus, h.declared]);
  await s.take();
  expect(held()).toEqual([[4, false]]);
  const got = await s.take(claim);
  expect([held(), got!.used]).toEqual([[[16, true]], true]);
  expect(await s.take(usedClaim(c, 16))).toBe(got); // the same work: the same slot
  const other = await hold(c, 16);
  expect(s.needed()).toBeNull(); // 32 of 32
  const locked = machineLocks().tryTake("heavy-locked-1", "cap=1 in elsewhere: cpus=16 locked")!;
  expect(s.needed()).toBe("gives way: 48 CPUs held of the machine's 32");
  s.release();
  for (const x of [locked, other]) x();
  expect(heavySlots()).toEqual([]);
}, LIMIT);

test("the verification of main runs its parts on the CPUs its slot holds for them; split auto runs fewer when fewer are free", async () => {
  for (const [split, busy, parts] of [[2, 0, 2], ["auto", 0, 4], ["auto", 23, 2]] as const) {
    const r = repo([unit({ split })]);
    used(r.c, "unit", 16, 4);
    const other = busy ? await hold(r.c, busy) : () => {}, log = process.env.TC_LOG;
    process.env.TC_LOG = r.env.TC_LOG;
    git(r.dir, "update-ref", "refs/remotes/origin/main", "HEAD"); // no remote: main as last fetched
    try {
      await verifyMain(r.c, { waited: () => false });
    } finally {
      if (log === undefined) delete process.env.TC_LOG;
      else process.env.TC_LOG = log;
      other();
    }
    // Files never timed: 1 per part and piece. Each part is told its share of the machine.
    expect(r.runs()).toEqual(Array.from({ length: 4 }, (_, i) => [`${Math.floor((i * parts) / 4) + 1}/${parts}`, String(32 / parts), 1]));
    expect(readVerify(r.c).verified?.sha).toBe(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: r.dir }).stdout.toString().trim());
  }
  expect(heavySlots()).toEqual([]);
}, LIMIT);
