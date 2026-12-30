// Incremental tests (src/core/testcache.ts): real per-unit times from a JUnit report on green runs (unitTimes), and `split`:
// a step whose units to run are dealt into parts by their last green times (dealParts) that run at the same time. No test
// here depends on the machine's speed: parts meet at a barrier of files, a red part waits for the green parts' records, and
// times are injected into the records.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Config, loadConfig, parseTests } from "../src/core/config.ts";
import type { ProgressPart } from "../src/core/progress.ts";
import { Planner, StepRuns, TestStore, cachePreview, dealParts, explainTests, runCachedTests, uncoveredTestFiles, unitTimes } from "../src/core/testcache.ts";
import { saidOf } from "../src/core/redrun.ts";
import { VixError } from "../src/core/util.ts";
import { TESTER, gitWith } from "./git.ts";
import { CAPS, HOARD } from "./hoard.ts";
import { test } from "./quiet.ts";
import { WAIT } from "./temp.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-split-"));
const saved: Record<string, string | undefined> = {};
const ENV = {
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined,
  VIXTAB_TEST_BATCH_CHARS: undefined, VIXTAB_RETRY_CPU: undefined, VIXTAB_HEAVY_SLOT: undefined,
  VIXTAB_OBSERVE_ISOLATE: undefined,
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

const git = gitWith({ set: TESTER });
const put = (dir: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
};

// A stand-in test runner. Logs its part (VIXTAB_TEST_PART), CPUs and files. With TC_BARRIER, a part says it started and waits
// until every part has (so the parts must run at the same time). Per file: TIME:<s> is its test case's time, FAIL fails it,
// WAITRECORDS:<n> first waits until the store holds n green records, WAITGO until the file TC_GO exists, HANG never ends,
// EXIT:<n> ends the runner at once with that code and no report, TIMEOUT_ONCE times out the first time only, TIMEOUT_ALWAYS each time,
// NOCASE has no test in the report, LATE passes and makes the runner end red all the same. Writes a JUnit report like bun's with --report, and prints bun's summary.
const RUNNER = String.raw`import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
let report = null;
if (args[0] === "--report") { report = args[1]; args.splice(0, 2); }
const part = process.env.VIXTAB_TEST_PART ?? "";
appendFileSync(process.env.TC_LOG, JSON.stringify({ part, cpus: process.env.VIXTAB_HEAVY_CPUS ?? null, files: args.map((f) => f.replace(/^\.\//, "")) }) + "\n");
${WAIT}
const count = (dir, re) => (dir && existsSync(dir) ? readdirSync(dir).filter((f) => re.test(f)).length : 0);
if (process.env.TC_BARRIER && part) {
  writeFileSync(join(process.env.TC_BARRIER, "started-" + part.split("/")[0]), "");
  await waitWhile(() => count(process.env.TC_BARRIER, /^started-/) < Number(part.split("/")[1]));
}
const cases = [];
let late = false;
for (const f of args) {
  const text = readFileSync(f, "utf8"), name = f.replace(/^\.\//, "");
  const wait = /WAITRECORDS:(\d+)/.exec(text);
  if (wait) await waitWhile(() => count(process.env.TC_STORE, /^[0-9a-f]{64}\.json$/) < Number(wait[1]));
  if (text.includes("WAITGO")) await waitWhile(() => !existsSync(process.env.TC_GO));
  if (/EXIT:\d/.test(text)) process.exit(Number(/EXIT:(\d+)/.exec(text)[1]));
  if (text.includes("HANG")) await waitWhile(() => true);
  late ||= text.includes("LATE");
  if (text.includes("NOCASE")) continue;
  const seen = process.env.TC_LOG + ".seen-" + name.replace(/[\\/.]/g, "_");
  let kind = text.includes("FAIL") ? "fail" : "ok";
  if (text.includes("TIMEOUT_ONCE") && !existsSync(seen)) { kind = "timeout"; writeFileSync(seen, "1"); }
  if (text.includes("TIMEOUT_ALWAYS")) kind = "timeout";
  if (kind === "timeout") console.log("(fail) t [5200.00ms]\n  ^ this test timed out after 5000ms.");
  cases.push([name, kind, kind === "timeout" ? "5.2" : (/TIME:([\d.]+)/.exec(text)?.[1] ?? "0.001")]);
}
const reds = cases.filter(([, k]) => k !== "ok").length;
console.log(" " + (cases.length - reds) + " pass\n " + reds + " fail");
const bad = (k) => (k === "fail" ? '<failure message="x"/>' : k === "timeout" ? '<failure type="TimeoutError" message="test timed out"/>' : "");
if (report) writeFileSync(report, "<testsuites>" + cases.map(([f, k, t]) => '<testsuite name="' + f + '" file="' + f + '"><testcase name="t" file="' + f + '" time="' + t + '">' + bad(k) + "</testcase></testsuite>").join("") + "</testsuites>");
process.exit(late || cases.some(([, k]) => k !== "ok") ? 1 : 0);
`;

let n = 0;
/** A committed repository with the runner, its home config (tests: the given steps), a log the runner writes, the store. */
function repo(files: Record<string, string>, steps: object[]) {
  const dir = join(root, `r${++n}`), home = join(root, `r${n}.vixtab`), log = join(root, `r${n}.log`);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  put(dir, { "runner.mjs": RUNNER, ...files });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  const config = (s: object[]) => put(home, { "vixtab.config.json": JSON.stringify({ heavy: { slots: 4, mem: "512M" }, tests: { steps: s } }) });
  config(steps);
  writeFileSync(log, "");
  const store = join(home, "test-cache");
  return {
    dir, log, store, config,
    runs: (): { part: string; cpus: string | null; files: string[] }[] => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    /** The unit → ms of the green records. */
    times: () => Object.fromEntries(new TestStore(store).list().map((r) => [r.unit, r.ms])),
  };
}
/** A fresh folder for the parts' barrier. */
const barrier = () => mkdtempSync(join(root, "barrier-"));
/** process.env without an inherited VIXTAB_HEAVY_CPUS (the suite may run under vixtab heavy). */
const baseEnv = () => {
  const e: Record<string, string | undefined> = { ...process.env };
  delete e.VIXTAB_HEAVY_CPUS;
  return e;
};
const unit = (extra: object = {}) => ({ name: "unit", run: "bun runner.mjs --report {report} {files}", files: "test/**/*.test.ts", inputs: ["runner.mjs"], ...extra });
const FOUR = { "test/a.test.ts": "// ok\n", "test/b.test.ts": "// ok\n", "test/c.test.ts": "// ok\n", "test/d.test.ts": "// ok\n" };

describe("per-unit times", () => {
  test("unitTimes: JUnit times scaled to the run's wall time; a unit missing from the report, times summing to 0, no report ⇒ the equal share", () => {
    const ab = ["test/a.test.ts", "test/b.test.ts"];
    expect([...unitTimes(8000, ab, new Map([["test/a.test.ts", 1000], ["test/b.test.ts", 3000]]))]).toEqual([["test/a.test.ts", 2000], ["test/b.test.ts", 6000]]);
    // c is missing: it gets 9000 / 3, a and b share the other 6000 by their times.
    expect([...unitTimes(9000, [...ab, "test/c.test.ts"], new Map([["test/a.test.ts", 1000], ["test/b.test.ts", 2000]]))]).toEqual([
      ["test/a.test.ts", 2000], ["test/b.test.ts", 4000], ["test/c.test.ts", 3000],
    ]);
    expect([...unitTimes(8000, ab, new Map([["test/a.test.ts", 0], ["test/b.test.ts", 0]]))]).toEqual([["test/a.test.ts", 4000], ["test/b.test.ts", 4000]]);
    expect([...unitTimes(8000, ab, null)]).toEqual([["test/a.test.ts", 4000], ["test/b.test.ts", 4000]]);
    expect([...unitTimes(8000, ab, new Map())]).toEqual([["test/a.test.ts", 4000], ["test/b.test.ts", 4000]]);
  });

  test("a green run with {report} records each unit's JUnit time scaled to the run; without {report} an equal share", async () => {
    const files = { "test/a.test.ts": "// TIME:1\n", "test/b.test.ts": "// TIME:3\n" };
    const r = repo(files, [unit()]);
    expect((await runCachedTests(loadConfig(r.dir), r.dir, { onLine: () => {}, heavy: false, env: { TC_LOG: r.log } })).code).toBe(0);
    const t = r.times();
    expect(Math.abs(t["test/b.test.ts"] - 3 * t["test/a.test.ts"])).toBeLessThanOrEqual(2); // 1 : 3, rounded

    const r2 = repo(files, [unit({ run: "bun runner.mjs {files}" })]);
    expect((await runCachedTests(loadConfig(r2.dir), r2.dir, { onLine: () => {}, heavy: false, env: { TC_LOG: r2.log } })).code).toBe(0);
    const t2 = r2.times();
    expect(t2["test/a.test.ts"]).toBe(t2["test/b.test.ts"]);
  }, LIMIT);
});

describe("split", () => {
  test("dealParts: longest first into the lightest part, ties by unit name; fewer units than parts; no known time ⇒ by count; never an empty part", () => {
    const deal = (u: [string, number | null][], k: number) => dealParts(u.map(([unit, ms]) => ({ unit, ms })), k);
    const sorted = (d: ReturnType<typeof dealParts>) => d.parts.map((p) => [[...p.units].sort().join(" "), p.ms]);
    const five: [string, number][] = [["a", 50], ["b", 40], ["c", 30], ["d", 20], ["e", 10]];
    // a→1, b→2, c→2 (40 < 50), d→1 (50 < 70), e→1 (70 = 70, 2 units each: the lower number).
    expect(sorted(deal(five, 2))).toEqual([["a d e", 80], ["b c", 70]]);
    expect(sorted(deal([...five].reverse(), 2))).toEqual([["a d e", 80], ["b c", 70]]); // the input order does not matter
    expect(deal([["z", 10], ["x", 10], ["y", 10]], 2).parts.map((p) => p.units)).toEqual([["z", "x"], ["y"]]); // x, y, z: x→1, y→2, z→1; kept in input order
    expect(deal([["a", 5], ["b", 7]], 4).parts.map((p) => p.units)).toEqual([["b"], ["a"]]);
    const none = deal([["e", null], ["d", null], ["c", null], ["b", null], ["a", null]], 2);
    expect([none.known, none.parts.map((p) => p.units)]).toEqual([0, [["e", "c", "a"], ["d", "b"]]]);
    // c never green: the mean of a and b (200). b→1, c→2, a→2.
    const mean = deal([["a", 100], ["b", 300], ["c", null]], 2);
    expect([mean.known, mean.est.get("c"), sorted(mean)]).toEqual([2, 200, [["b", 300], ["a c", 300]]]);
    expect(deal([["a", 0], ["b", 0], ["c", 0]], 3).parts.map((p) => p.units)).toEqual([["a"], ["b"], ["c"]]);
    expect(deal([], 4).parts).toEqual([]);
  });

  test("config: split is a whole number from 2 to 32, on a step with files and without group (exit 2); its files count for the test files in no step", () => {
    const err = (raw: unknown) => {
      try {
        parseTests(raw);
      } catch (e) {
        expect(e).toBeInstanceOf(VixError);
        expect((e as VixError).code).toBe(2);
        return (e as Error).message;
      }
      return "";
    };
    const st = (extra: object) => ({ steps: [{ name: "u", run: "t {files}", files: "test/**", ...extra }] });
    expect(err({ steps: [{ name: "a", run: "a", split: 2 }] })).toContain('tests.steps[0].split needs "files"');
    for (const bad of [1, 33, 2.5, "4", null]) expect(err(st({ split: bad }))).toContain("tests.steps[0].split must be a whole number of parts from 2 to 32");
    expect(err(st({ split: 4, group: "g" }))).toContain("tests.steps[0].split: a step with split cannot be in a group");
    expect(err(st({ nope: 1 }))).toContain("a step has name, run, files, inputs, deps, group, after, split, stopOnRed");
    expect(err(st({ stopOnRed: true }))).toContain('tests.steps[0].stopOnRed needs "split" or "group"');
    expect(err(st({ split: 2, stopOnRed: "yes" }))).toContain("tests.steps[0].stopOnRed must be true or false");
    expect(parseTests(st({ split: 2, stopOnRed: true }))!.steps[0].stopOnRed).toBe(true);
    const t = parseTests({ steps: [{ name: "types", run: "tsc" }, { name: "u", run: "t {files}", files: "test/**", split: 4, after: "types" }] });
    expect(t!.steps[1]).toEqual({ name: "u", run: "t {files}", files: ["test/**"], inputs: null, deps: [], after: ["types"], split: 4 });
    expect(uncoveredTestFiles({ tests: t } as Config, { files: ["test/a.test.ts", "other/b.test.ts", "src/x.ts"] })).toEqual([]);
    expect(uncoveredTestFiles({ tests: parseTests({ ...st({ split: 2 }), testFiles: ["**/*.test.ts"] }) } as Config, { files: ["test/a.test.ts", "other/b.test.ts"] })).toEqual(["other/b.test.ts"]);
  });

  test("the parts run at the same time with a share of the CPUs; the step's result, done line and step run are the step's; keys stay per unit across deals", async () => {
    const r = repo(FOUR, [unit({ split: 2 })]);
    let c = loadConfig(r.dir);
    expect(explainTests(c, r.dir).slice(-3)).toEqual([
      "  in 2 parts by count, no run time known yet (split 2):",
      "  unit#1, 2 files: test/a.test.ts, test/c.test.ts",
      "  unit#2, 2 files: test/b.test.ts, test/d.test.ts",
    ]);
    const lines: string[] = [], seen: unknown[] = [];
    const progress = { step: (s: object) => void seen.push(["step", s]), done: (k: number) => void seen.push(["done", k]) };
    const env = { TC_LOG: r.log, TC_BARRIER: barrier(), VIXTAB_HEAVY_CPUS: "7" };
    const res = await runCachedTests(c, r.dir, { onLine: (l) => lines.push(l), heavy: false, baseEnv: baseEnv(), env, progress });
    expect(res.code).toBe(0);
    // No time known yet: dealt by count, ties by name (a→1, b→2, c→1, d→2); each part has its own VIXTAB_TEST_PART and 3 of 7 CPUs.
    expect(r.runs().map((x) => [x.part, x.cpus, x.files]).sort()).toEqual([
      ["1/2", "3", ["test/a.test.ts", "test/c.test.ts"]],
      ["2/2", "3", ["test/b.test.ts", "test/d.test.ts"]],
    ]);
    expect(lines).toContain("unit: 4/4 files to run (0 already green on identical inputs)");
    expect(lines).toContain("unit: 4 files to run in 2 parts by count (no run time known yet): #1 2 files, #2 2 files");
    expect(lines).toContain("split unit: 2 parts at the same time, 3 of 7 CPUs each (VIXTAB_HEAVY_CPUS)");
    expect(lines.filter((l) => /^unit#\d: /.test(l)).sort()).toEqual([expect.stringMatching(/^unit#1: ok — 2 files in \d+s$/), expect.stringMatching(/^unit#2: ok — 2 files in \d+s$/)]);
    expect(lines.filter((l) => l.startsWith("::vixtab-step"))).toEqual(["::vixtab-step 1/1 unit", expect.stringMatching(/^::vixtab-step-done unit \d+\.\d ok$/)]);
    expect(res.steps.map((s) => [s.name, s.status, s.ran, s.cached])).toEqual([["unit", "ok", 4, 0]]);
    expect(seen).toEqual([["step", { i: 1, n: 1, name: "unit", toRun: 4, units: 4, files: true, expectedMs: null }], ["done", 2], ["done", 4]]);
    expect(new StepRuns(join(r.store, "step-runs.json")).get("unit").map((x) => x.ok)).toEqual([true]);
    const store = new TestStore(r.store), keys = store.list().map((x) => x.key).sort();
    expect(store.list().map((x) => [x.step, x.unit]).sort()).toEqual(Object.keys(FOUR).map((f) => ["unit", f]));

    // Other times (injected): another deal, by time. --explain shows it; keys do not change.
    const ms: Record<string, number> = { "test/a.test.ts": 4000, "test/b.test.ts": 3000, "test/c.test.ts": 2000, "test/d.test.ts": 1000 };
    for (const { key, ...rec } of store.list()) store.put(key, { ...rec, ms: ms[rec.unit!] });
    expect(explainTests(c, r.dir, { noCache: true })).toEqual([
      "unit: 4/4 files would run (0 already green on identical inputs)",
      ...Object.keys(FOUR).map((f) => `  ${f}: --no-cache`),
      "  in 2 parts by time (split 2):",
      "  unit#1 ~5.0s, 2 files: test/a.test.ts 4.0s, test/d.test.ts 1.0s",
      "  unit#2 ~5.0s, 2 files: test/b.test.ts 3.0s, test/c.test.ts 2.0s",
      // a's 4 s is at least half the longest part (5 s): more parts cannot go below it.
      "  floor: test/a.test.ts 4.0 s — more parts cannot go below it; speed it up or split the file",
    ]);
    expect(cachePreview(new Planner(c, r.dir), c.tests!.steps, true)).toMatchObject({ line: "unit 4/4 files to run in 2 parts (full run: the cache is not used)", expectedMs: 5000 });
    writeFileSync(r.log, "");
    const full: string[] = [];
    expect((await runCachedTests(c, r.dir, { onLine: (l) => full.push(l), heavy: false, noCache: true, step: "unit", env: { TC_LOG: r.log, TC_BARRIER: barrier() } })).code).toBe(0);
    expect(full).toContain("unit: 4 files to run in 2 parts by time: #1 2 files ~5s, #2 2 files ~5s");
    expect(full.filter((l) => /^unit#\d: /.test(l)).sort()).toEqual([expect.stringMatching(/^unit#1: ok — 2 files in \d+s \(expected ~5s\)$/), expect.stringMatching(/^unit#2: ok — 2 files in \d+s \(expected ~5s\)$/)]);
    expect(r.runs().map((x) => [x.part, x.files]).sort()).toEqual([["1/2", ["test/a.test.ts", "test/d.test.ts"]], ["2/2", ["test/b.test.ts", "test/c.test.ts"]]]);
    expect(store.list().map((x) => x.key).sort()).toEqual(keys);

    // Another number of parts: the units are still green on identical inputs.
    r.config([unit({ split: 3 })]);
    c = loadConfig(r.dir);
    const again: string[] = [];
    expect((await runCachedTests(c, r.dir, { onLine: (l) => again.push(l), heavy: false, env: { TC_LOG: r.log } })).ran).toBe(0);
    expect(again).toContain("unit: all 4 files already green on identical inputs");

    // One unit to run: no parts, the step runs it alone (without the VIXTAB_TEST_PART of a run it is inside).
    put(r.dir, { "test/c.test.ts": "// ok, v2\n" });
    writeFileSync(r.log, "");
    const one: string[] = [];
    const inside = { ...process.env, VIXTAB_TEST_PART: "3/4" };
    expect((await runCachedTests(c, r.dir, { onLine: (l) => one.push(l), heavy: false, baseEnv: inside, env: { TC_LOG: r.log } })).ran).toBe(1);
    expect(one).toContain("unit: 1/4 files to run (3 already green on identical inputs)");
    expect(one.some((l) => / parts /.test(l) || l.startsWith("split "))).toBe(false);
    expect(r.runs().map((x) => [x.part, x.files])).toEqual([["", ["test/c.test.ts"]]]);
  }, LIMIT);

  test("a red part makes the step red; the units of the green parts, and those that passed in the red part, are recorded green", async () => {
    // By count: a→1, b→2, c→1, d→2. d waits until a and c are recorded (part 1 ended), then fails.
    const r = repo({ ...FOUR, "test/d.test.ts": "// WAITRECORDS:2 FAIL\n" }, [unit({ split: 2 })]);
    const c = loadConfig(r.dir), lines: string[] = [];
    const res = await runCachedTests(c, r.dir, { onLine: (l) => lines.push(l), heavy: false, env: { TC_LOG: r.log, TC_BARRIER: barrier(), TC_STORE: r.store } });
    expect(res.code).toBe(1);
    expect(res.steps.map((s) => [s.name, s.status, s.code])).toEqual([["unit", "fail", 1]]);
    expect(lines.filter((l) => /^unit#\d: /.test(l)).sort()).toEqual([
      expect.stringMatching(/^unit#1: ok — 2 files in /), expect.stringMatching(/^unit#2: fail \(exit 1\) — 2 files in /), expect.stringMatching(/^unit#2: red — test\/d\.test\.ts "t"[^;]*$/), // nothing else ran any more
    ]);
    expect(lines.some((l) => /^::vixtab-step-done unit \d+\.\d fail$/.test(l))).toBe(true);
    expect(Object.keys(r.times()).sort()).toEqual(["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"]);
    expect(new StepRuns(join(r.store, "step-runs.json")).get("unit").map((x) => x.ok)).toEqual([false]);
    // Next time only d runs (alone: one unit).
    writeFileSync(r.log, "");
    expect((await runCachedTests(c, r.dir, { onLine: () => {}, heavy: false, env: { TC_LOG: r.log, TC_STORE: r.store } })).code).toBe(1);
    expect(r.runs().map((x) => x.files)).toEqual([["test/d.test.ts"]]);
  }, LIMIT);

  test("the progress hook sees each part: its files done of its total from its own start, ok when it ends, null when the split ends", async () => {
    const r = repo(FOUR, [unit({ split: 2 })]);
    const told: (ProgressPart[] | null)[] = [];
    const progress = { step: () => {}, done: () => {}, parts: (l: ProgressPart[] | null) => void told.push(l && structuredClone(l)) };
    expect((await runCachedTests(loadConfig(r.dir), r.dir, { onLine: () => {}, heavy: false, baseEnv: baseEnv(), env: { TC_LOG: r.log }, progress })).code).toBe(0);
    const lists = told.filter((l): l is ProgressPart[] => l !== null);
    expect(told.at(-1)).toBeNull(); // the split ended: no parts any more
    expect(lists[0].map((p) => [p.name, p.done, p.total, p.state, p.expectedMs])).toEqual([["unit#1", 0, 2, "running", null], ["unit#2", 0, 2, "running", null]]);
    expect(lists.at(-1)!.map((p) => [p.name, p.done, p.total, p.state])).toEqual([["unit#1", 2, 2, "ok"], ["unit#2", 2, 2, "ok"]]);
    expect(new Set(lists.flatMap((l) => l.map((p) => p.startedAt))).size).toBe(1); // one start for the parts of a split
  }, LIMIT);

  test("a red part is reported at once and the others finish: their green files are recorded, and the next run runs only the red file", async () => {
    // By count: a, c in part 1, b, d in part 2, 1 file per batch. a waits until b's failure was printed.
    const r = repo({ ...FOUR, "test/a.test.ts": "// WAITGO\n", "test/b.test.ts": "// FAIL\n" }, [unit({ split: 2 })]);
    const c = loadConfig(r.dir), lines: string[] = [], go = join(barrier(), "go");
    const onLine = (l: string) => {
      lines.push(l);
      if (l.startsWith("unit#2: red")) writeFileSync(go, "");
    };
    process.env.VIXTAB_TEST_BATCH_CHARS = "1";
    try {
      const res = await runCachedTests(c, r.dir, { onLine, heavy: false, env: { TC_LOG: r.log, TC_GO: go } });
      expect([res.code, res.steps.map((s) => [s.name, s.status, s.code])]).toEqual([1, [["unit", "fail", 1]]]);
    } finally {
      delete process.env.VIXTAB_TEST_BATCH_CHARS;
    }
    expect(lines.filter((l) => l.includes(": red"))).toEqual([expect.stringMatching(/^unit#2: red — test\/b\.test\.ts "t".*; still running: unit#1 — their green files are recorded, the run stays red$/)]);
    expect(lines.filter((l) => /^unit#\d: (ok|fail|stopped)/.test(l))).toEqual([expect.stringMatching(/^unit#1: ok — 2 files in /), expect.stringMatching(/^unit#2: fail \(exit 1\) — 2 files in /)]);
    expect(Object.keys(r.times()).sort()).toEqual(["test/a.test.ts", "test/c.test.ts", "test/d.test.ts"]); // d ran after the red b
    writeFileSync(r.log, "");
    expect((await runCachedTests(c, r.dir, { onLine: () => {}, heavy: false, env: { TC_LOG: r.log, TC_GO: go } })).code).toBe(1);
    expect(r.runs().map((x) => x.files)).toEqual([["test/b.test.ts"]]);
  }, LIMIT);

  test("a part whose files run one per process (observed) says each red file at once, what still runs beside it only the first time", async () => {
    // By count: a, c in part 1, b, d in part 2. a waits until both failures of part 2 were printed.
    const r = repo({ ...FOUR, "test/a.test.ts": "// WAITGO\n", "test/b.test.ts": "// FAIL\n", "test/d.test.ts": "// FAIL\n" }, [unit({ split: 2, observe: true })]);
    const lines: string[] = [], go = join(barrier(), "go"), red = () => lines.filter((l) => l.startsWith("unit#2: red"));
    const onLine = (l: string) => {
      lines.push(l);
      if (red().length === 2) writeFileSync(go, "");
    };
    process.env.VIXTAB_OBSERVE_ISOLATE = "1";
    try {
      expect((await runCachedTests(loadConfig(r.dir), r.dir, { onLine, heavy: false, env: { TC_LOG: r.log, TC_GO: go } })).code).toBe(1);
    } finally {
      delete process.env.VIXTAB_OBSERVE_ISOLATE;
    }
    expect(r.runs().map((x) => x.files.length)).toEqual([1, 1, 1, 1]);
    expect(red()).toEqual([expect.stringMatching(/^unit#2: red — test\/b\.test\.ts "t".*; still running: unit#1 — /), expect.stringMatching(/^unit#2: red — test\/d\.test\.ts "t"[^;]*$/)]);
    expect(new Set(Object.keys(r.times()))).toEqual(new Set(["test/a.test.ts", "test/c.test.ts"]));
  }, LIMIT);

  test("a merge's locked phase stops at the first red part (it holds the merge lock), unless stopOnRed is false; the pre phase lets the others finish", async () => {
    const files = { "test/a.test.ts": "// WAITGO\n", "test/b.test.ts": "// FAIL\n" };
    /** a waits for the file that the red line's callback writes when `free`; without it, only a stop ends it. */
    const run = async (phase: string, free: boolean, extra: object = {}) => {
      const r = repo(files, [unit({ split: 2, ...extra })]), go = join(barrier(), "go"), lines: string[] = [];
      const onLine = (l: string) => {
        lines.push(l);
        if (free && l.startsWith("unit#2: red")) writeFileSync(go, "");
      };
      expect((await runCachedTests(loadConfig(r.dir), r.dir, { onLine, phase, heavy: false, env: { TC_LOG: r.log, TC_GO: go } })).code).toBe(1);
      return { green: Object.keys(r.times()), red: lines.find((l) => l.startsWith("unit#2: red")) };
    };
    expect(await run("locked", false)).toEqual({ green: [], red: expect.stringMatching(/; stopping unit#1$/) });
    expect(await run("locked", true, { stopOnRed: false })).toEqual({ green: ["test/a.test.ts"], red: expect.stringContaining("; still running: unit#1") });
    expect(await run("pre", true)).toEqual({ green: ["test/a.test.ts"], red: expect.stringContaining("; still running: unit#1") });
  }, LIMIT);

  test("a runner that fails (exit 127, no report) stops the other parts; a red end without a report (no file loads) does not", async () => {
    const r = repo({ "test/a.test.ts": "// HANG\n", "test/b.test.ts": "// EXIT:127\n" }, [unit({ split: 2 })]);
    const lines: string[] = [];
    expect((await runCachedTests(loadConfig(r.dir), r.dir, { onLine: (l) => lines.push(l), heavy: false, env: { TC_LOG: r.log } })).code).toBe(127);
    expect(lines).toContain("unit#2: red — exit 127, the runner failed, not a test; stopping unit#1");
    expect(lines.some((l) => l.startsWith("unit#1: stopped — unit#2 failed — 1 file in "))).toBe(true);

    const q = repo({ "test/a.test.ts": "// WAITGO\n", "test/b.test.ts": "// EXIT:1\n" }, [unit({ split: 2 })]), go = join(barrier(), "go"), seen: string[] = [];
    const onLine = (l: string) => {
      seen.push(l);
      if (l.startsWith("unit#2: red")) writeFileSync(go, "");
    };
    expect((await runCachedTests(loadConfig(q.dir), q.dir, { onLine, heavy: false, env: { TC_LOG: q.log, TC_GO: go } })).code).toBe(1);
    expect(seen).toContain("unit#2: red — exit 1; still running: unit#1 — their green files are recorded, the run stays red");
    expect(Object.keys(q.times())).toEqual(["test/a.test.ts"]);
  }, LIMIT);

  test("a group: the first red step stops the others, unless its stopOnRed is false", async () => {
    const step = (name: string, extra: object = {}) => unit({ name, files: `test/${name}.test.ts`, group: "g", ...extra });
    const files = { "test/a.test.ts": "// WAITGO\n", "test/b.test.ts": "// FAIL\n" };
    const r = repo(files, [step("a"), step("b", { stopOnRed: false })]), go = join(barrier(), "go"), lines: string[] = [];
    const onLine = (l: string) => {
      lines.push(l);
      if (l.startsWith("b: red")) writeFileSync(go, "");
    };
    const res = await runCachedTests(loadConfig(r.dir), r.dir, { onLine, heavy: false, env: { TC_LOG: r.log, TC_GO: go } });
    expect([res.code, res.steps.map((s) => [s.name, s.status]).sort()]).toEqual([1, [["a", "ok"], ["b", "fail"]]]);
    expect(Object.keys(r.times())).toEqual(["test/a.test.ts"]);
    // Without it: a, which would wait for ever, is stopped.
    const q = repo(files, [step("a"), step("b")]);
    const stopped = await runCachedTests(loadConfig(q.dir), q.dir, { onLine: () => {}, heavy: false, env: { TC_LOG: q.log, TC_GO: join(barrier(), "never") } });
    expect([stopped.code, stopped.steps.map((s) => [s.name, s.status]).sort()]).toEqual([1, [["a", "stopped"], ["b", "fail"]]]);
  }, LIMIT);

  test("stopOnRed: the first red part stops the others (their process trees), as in a group", async () => {
    const r = repo({ "test/a.test.ts": "// HANG\n", "test/b.test.ts": "// FAIL\n" }, [unit({ split: 2, stopOnRed: true })]);
    const lines: string[] = [], told: (ProgressPart[] | null)[] = [];
    const progress = { step: () => {}, done: () => {}, parts: (l: ProgressPart[] | null) => void told.push(l && structuredClone(l)) };
    const res = await runCachedTests(loadConfig(r.dir), r.dir, { onLine: (l) => lines.push(l), heavy: false, env: { TC_LOG: r.log }, progress });
    expect(res.code).toBe(1);
    expect(lines.filter((l) => l.startsWith("unit#1: "))).toEqual([expect.stringMatching(/^unit#1: stopped — unit#2 failed — 1 file in \d+s$/)]);
    expect(lines.some((l) => l.startsWith("unit#2: fail (exit 1) — 1 file in "))).toBe(true);
    expect(res.steps.map((s) => [s.name, s.status])).toEqual([["unit", "fail"]]);
    expect(r.times()).toEqual({});
    // The parts' states as the progress record shows them: the red one fail, the one it stopped stopped.
    expect(told.at(-1)).toBeNull();
    expect(told.filter((l) => l !== null).at(-1)!.map((p) => [p.name, p.state])).toEqual([["unit#1", "stopped"], ["unit#2", "fail"]]);
  }, LIMIT);

  test("merge.retry inside a part: its timeouts under load run again in that part, named after it", async () => {
    const r = repo({ ...FOUR, "test/a.test.ts": "// TIMEOUT_ONCE\n" }, [unit({ split: 2 })]);
    const c = loadConfig(r.dir), lines: string[] = [];
    process.env.VIXTAB_RETRY_CPU = "95";
    try {
      const res = await runCachedTests(c, r.dir, { onLine: (l) => lines.push(l), heavy: false, env: { TC_LOG: r.log } });
      expect(res.code).toBe(0);
      expect(res.retried.map((x) => [x.step, x.file, x.result])).toEqual([["unit", "test/a.test.ts", "passed"]]);
    } finally {
      delete process.env.VIXTAB_RETRY_CPU;
    }
    expect(lines.some((l) => l.startsWith("unit#1: 1 test(s) timed out under load") && l.endsWith("retrying the 1 file(s) once: test/a.test.ts"))).toBe(true);
    expect(lines.some((l) => l.startsWith('unit#1: passed on retry — test/a.test.ts "t"'))).toBe(true);
    expect(r.runs().map((x) => [x.part, x.files]).sort()).toEqual([["1/2", ["test/a.test.ts"]], ["1/2", ["test/a.test.ts", "test/c.test.ts"]], ["2/2", ["test/b.test.ts", "test/d.test.ts"]]]);
    expect(Object.keys(r.times()).sort()).toEqual(["test/b.test.ts", "test/c.test.ts", "test/d.test.ts"]); // passed only on retry: not recorded
  }, LIMIT);
});

describe("what a run says of its files (saidOf)", () => {
  const all = (files: object) => Object.keys(files).map((u) => ({ step: /[ab]\.test/.test(u) ? u.slice(5, 6) : "after", unit: u }));
  const told = (res: Awaited<ReturnType<typeof runCachedTests>>, asked: { step: string; unit: string }[]) => {
    const s = saidOf(res, asked);
    return { red: s.reds.map((u) => [u.unit.slice(5, 6), u.tests]), silent: s.silent.map((u) => u.unit.slice(5, 6)), done: s.done };
  };

  test("a run that judges reds goes to its end: a red step stops neither its group nor the steps after it. Any other run says nothing of what it did not get to", async () => {
    const files = { "test/a.test.ts": "// WAITGO\n", "test/b.test.ts": "// FAIL\n", "test/c.test.ts": "// FAIL\n", "test/d.test.ts": "// ok\n" };
    const steps = [unit({ name: "a", files: "test/a.test.ts", group: "g" }), unit({ name: "b", files: "test/b.test.ts", group: "g" }), unit({ name: "after", files: "test/{c,d}.test.ts" })];
    const run = async (everyUnit: boolean) => {
      const r = repo(files, steps), go = join(barrier(), "go"), onLine = (l: string) => void (everyUnit && l.startsWith("b: red") && writeFileSync(go, ""));
      return told(await runCachedTests(loadConfig(r.dir), r.dir, { onLine, heavy: false, env: { TC_LOG: r.log, TC_GO: go }, everyUnit }), all(files));
    };
    expect(await run(true)).toEqual({ red: [["b", ["t"]], ["c", ["t"]]], silent: [], done: true });
    expect(await run(false)).toEqual({ red: [["b", ["t"]]], silent: ["a", "c", "d"], done: false });
  }, LIMIT);

  test("the time limit ends one part, and another one is red: nothing is said of what it cut off", async () => {
    const files = { "test/a.test.ts": "// HANG\n", "test/b.test.ts": "// FAIL\n" }, r = repo(files, [unit({ split: 2 })]);
    const res = await runCachedTests(loadConfig(r.dir), r.dir, { onLine: () => {}, heavy: false, env: { TC_LOG: r.log }, everyUnit: true, timeoutSec: 6 });
    expect([res.timedOut, told(res, Object.keys(files).map((u) => ({ step: "unit", unit: u })))]).toEqual([true, { red: [["b", ["t"]]], silent: ["a"], done: false }]);
  }, LIMIT);

  test("a file without a test, whose own run was green, is not red because another one is; one that passed in a run that is red for no reason of the report is, without a name", async () => {
    const said = async (files: Record<string, string>, chars: string) => {
      const r = repo(files, [unit()]);
      process.env.VIXTAB_TEST_BATCH_CHARS = chars;
      try {
        return told(await runCachedTests(loadConfig(r.dir), r.dir, { onLine: () => {}, heavy: false, env: { TC_LOG: r.log }, everyUnit: true }), Object.keys(files).map((u) => ({ step: "unit", unit: u })));
      } finally {
        delete process.env.VIXTAB_TEST_BATCH_CHARS;
      }
    };
    expect(await said({ "test/a.test.ts": "// NOCASE\n", "test/b.test.ts": "// FAIL\n" }, "17")).toEqual({ red: [["b", ["t"]]], silent: [], done: true }); // 1 file a command
    expect(await said({ "test/a.test.ts": "// LATE\n", "test/b.test.ts": "// ok\n" }, "34")).toEqual({ red: [["a", []], ["b", []]], silent: [], done: true });
  }, LIMIT);

  test("a file that passes when its time limit under load has it run again did end, also when another one is red again", async () => {
    const files = { "test/a.test.ts": "// TIMEOUT_ONCE\n", "test/b.test.ts": "// TIMEOUT_ALWAYS\n" }, r = repo(files, [unit()]);
    process.env.VIXTAB_RETRY_CPU = "95";
    try {
      const res = await runCachedTests(loadConfig(r.dir), r.dir, { onLine: () => {}, heavy: false, env: { TC_LOG: r.log }, everyUnit: true });
      expect(told(res, Object.keys(files).map((u) => ({ step: "unit", unit: u })))).toEqual({ red: [["b", ["t"]]], silent: [], done: true });
      expect([res.units.find((u) => u.ok), r.times()]).toEqual([{ step: "unit", unit: "test/a.test.ts", ok: true, retried: true }, {}]);
    } finally {
      delete process.env.VIXTAB_RETRY_CPU;
    }
  }, LIMIT);

  test("what builds on a step that did not come out green does not run on what an older one left, however that step ended", async () => {
    const A = "test/a.test.ts", build = `const how = process.env.TC_BUILD;\nif (how === "red") process.exit(1);\nif (how === "killed") process.exit(139);\nif (how === "memory") { ${HOARD} }\nawait Bun.sleep(60_000);\n`;
    /** The build ends in this way, asked for as well or only needed by a: what is said of both, how often a ran, and what is recorded green. */
    const way = async (how: string, asked: boolean) => {
      const r = repo({ [A]: "// ok\n", "build.ts": build }, [{ name: "build", run: "bun build.ts", inputs: ["build.ts"] }, unit()]), stop = new AbortController();
      const res = await runCachedTests(loadConfig(r.dir), r.dir, {
        onLine: (l) => void (how === "stopped" && l.startsWith("build: to run") && setTimeout(() => stop.abort(), 1000)), heavy: false, env: { TC_LOG: r.log, TC_BUILD: how }, everyUnit: true, signal: stop.signal,
        ...(how === "late" ? { timeoutSec: 3 } : {}), ...(asked ? {} : { units: [A], knownRed: false }),
      });
      const s = saidOf(res, [...(asked ? [{ step: "build", unit: "" }] : []), { step: "unit", unit: A }]), names = (us: { step: string }[]) => us.map((u) => u.step).join(" ");
      return [how, res.code !== 0, names(s.reds), names(s.silent), s.done, r.runs().length, r.times()];
    };
    const ways = ["red", "killed", "late", "stopped", ...(CAPS ? ["memory"] : [])];
    expect(await Promise.all(ways.map((how) => way(how, true)))).toEqual(ways.map((how) => [how, true, ...(how === "red" ? ["build unit", "", true] : how === "killed" ? ["build", "unit", false] : ["", "build unit", false]), 0, {}]));
    // Nobody asked for the build: when it is red, a answers for itself, and is not recorded green.
    expect(await Promise.all(ways.map((how) => way(how, false)))).toEqual(ways.map((how) => (how === "red" ? [how, false, "", "", true, 1, {}] : [how, true, "", "unit", false, 0, {}])));
  }, LIMIT);
});

describe("the same run once more (like)", () => {
  const SIX = { ...FOUR, "test/e.test.ts": "// ok\n", "test/f.test.ts": "// FAIL\n" };
  const made = (x: { part: string; files: string[] }[]) => [...x].sort((a, b) => (a.part < b.part ? -1 : a.part > b.part ? 1 : 0)).map((l) => `${l.part} ${l.files.map((y) => y.slice(5, 6)).join("")}`);

  test("the same parts, their commands and the order of the files, whatever is green or has other times by now; a file that is gone is left out", async () => {
    const r = repo(SIX, [unit({ split: 2 })]), c = loadConfig(r.dir), o = { onLine: () => {}, heavy: false, env: { TC_LOG: r.log }, everyUnit: true };
    process.env.VIXTAB_TEST_BATCH_CHARS = "34"; // 2 files a command
    try {
      const first = await runCachedTests(c, r.dir, o), was = made(r.runs());
      expect(was).toEqual(["1/2 ac", "1/2 e", "2/2 bd", "2/2 f"]);
      expect(first.run).toEqual([{ step: "unit", parts: [[["test/a.test.ts", "test/c.test.ts"], ["test/e.test.ts"]], [["test/b.test.ts", "test/d.test.ts"], ["test/f.test.ts"]]] }]);
      delete process.env.VIXTAB_TEST_BATCH_CHARS;
      // Longest first, a would be alone in its part now; and all but f are green.
      for (const { key, ...g } of new TestStore(r.store).list()) new TestStore(r.store).put(key, { ...g, ms: g.unit === "test/a.test.ts" ? 60_000 : 1 });
      const units = Object.keys(SIX), again = async (like = first.run) => (writeFileSync(r.log, ""), await runCachedTests(c, r.dir, { ...o, noCache: true, units, like }));
      const second = await again();
      expect([made(r.runs()), second.run, second.units.filter((u) => !u.ok).map((u) => u.unit)]).toEqual([was, first.run, ["test/f.test.ts"]]);
      const turned = [{ step: "unit", parts: first.run[0].parts.map((p) => p.map((fs) => [...fs].reverse())) }];
      await again(turned);
      expect(made(r.runs())).toEqual(["1/2 ca", "1/2 e", "2/2 db", "2/2 f"]);
      rmSync(join(r.dir, "test/e.test.ts")), rmSync(join(r.dir, "test/b.test.ts"));
      await again();
      expect(made(r.runs())).toEqual(["1/2 ac", "2/2 d", "2/2 f"]);
    } finally {
      delete process.env.VIXTAB_TEST_BATCH_CHARS;
    }
  }, LIMIT);

  test("a run of 1 command stays 1, also of a step that is split now; what `records` refuses is not recorded green", async () => {
    const r = repo(FOUR, [unit({ split: 2 })]), all = Object.keys(FOUR);
    const res = await runCachedTests(loadConfig(r.dir), r.dir, { onLine: () => {}, heavy: false, env: { TC_LOG: r.log }, noCache: true, units: all, like: [{ step: "unit", parts: [[all]] }], records: (u) => u.unit !== all[1] });
    expect([res.code, made(r.runs()), Object.keys(r.times()).sort()]).toEqual([0, [" abcd"], [all[0], all[2], all[3]]]);
  }, LIMIT);

  test("steps without files, and the order of the steps", async () => {
    const say = (name: string) => ({ name, run: `echo ${name} >> "$TC_LOG.steps"`, inputs: ["runner.mjs"] }), r = repo(FOUR, [say("one"), say("two")]), c = loadConfig(r.dir), o = { onLine: () => {}, heavy: false, env: { TC_LOG: r.log.replaceAll("\\", "/") } };
    const { run } = await runCachedTests(c, r.dir, o);
    expect(run).toEqual([{ step: "one", parts: [[[""]]] }, { step: "two", parts: [[[""]]] }]);
    await runCachedTests(c, r.dir, { ...o, noCache: true, units: [""], like: [run[1], run[0]] });
    expect(readFileSync(`${r.log}.steps`, "utf8").split("\n").filter(Boolean)).toEqual(["one", "two", "two", "one"]);
  }, LIMIT);

  test("slow: red by its time limit under load, twice; not an assertion, nor a time limit on an idle machine", async () => {
    const red = async (cpu: string) => {
      const r = repo({ ...FOUR, "test/a.test.ts": "// TIMEOUT_ALWAYS\n", "test/b.test.ts": "// FAIL\n" }, [unit({ split: 2 })]);
      process.env.VIXTAB_RETRY_CPU = cpu;
      try {
        const res = await runCachedTests(loadConfig(r.dir), r.dir, { onLine: () => {}, heavy: false, env: { TC_LOG: r.log }, everyUnit: true });
        return res.units.filter((u) => !u.ok).map((u) => [u.unit, u.slow]).sort();
      } finally {
        delete process.env.VIXTAB_RETRY_CPU;
      }
    };
    expect(await red("95")).toEqual([["test/a.test.ts", true], ["test/b.test.ts", undefined]]);
    expect(await red("5")).toEqual([["test/a.test.ts", undefined], ["test/b.test.ts", undefined]]);
  }, LIMIT);
});
