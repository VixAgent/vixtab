// Fast incremental tests for every project (src/core/testcache.ts, src/core/teststats.ts): split "auto" (splitChoice), the
// floor line, vixtab test --stats, --explain naming the deps entry that makes units run, --suggest-deps, and the hints of
// vixtab doctor / vixtab test (broad deps, a slow step without split). No test here depends on the machine's speed: unit
// times are injected into the records, CPUs are passed in or set through VIXTAB_HEAVY_CPUS.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, parseTests } from "../src/core/config.ts";
import { Planner, StepRuns, TestStore, explainTests, floorLine, runCachedTests, splitChoice } from "../src/core/testcache.ts";
import {
  dailyTestHints, depsWarnings, literalsReference, sourceLiterals, splitHints, staticBase, statsLines, suggestDeps, suggestLines, testStats,
} from "../src/core/teststats.ts";
import { VixError } from "../src/core/util.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-fast-"));
const saved: Record<string, string | undefined> = {};
const ENV = {
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined,
  VIXTAB_TEST_BATCH_CHARS: undefined, VIXTAB_RETRY_CPU: undefined, VIXTAB_HEAVY_SLOT: undefined, VIXTAB_HEAVY_CPUS: undefined, VIXTAB_TEST_PART: undefined,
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

// A stand-in test runner: logs its part (VIXTAB_TEST_PART) and files, passes every file, writes a JUnit report like bun's.
const RUNNER = String.raw`import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
let report = null;
if (args[0] === "--report") { report = args[1]; args.splice(0, 2); }
const files = args.map((f) => f.replace(/^\.\//, ""));
appendFileSync(process.env.TC_LOG, JSON.stringify({ part: process.env.VIXTAB_TEST_PART ?? "", files }) + "\n");
if (report) writeFileSync(report, "<testsuites>" + files.map((f) => '<testsuite name="' + f + '" file="' + f + '"><testcase name="t" file="' + f + '" time="0.01"></testcase></testsuite>').join("") + "</testsuites>");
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
  put(home, { "vixtab.config.json": JSON.stringify({ heavy: { slots: 4, mem: "512M" }, tests: { steps } }) });
  writeFileSync(log, "");
  const store = new TestStore(join(home, "test-cache"));
  return {
    dir, log, store, home,
    runs: (): { part: string; files: string[] }[] => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    /** Inject green times (ms) into the records of a step's units, and their recent times when given. */
    times(ms: Record<string, number>, recent: Record<string, number[]> = {}) {
      for (const { key, ...rec } of store.list()) {
        if (rec.unit === undefined || !(rec.unit in ms)) continue;
        store.put(key, { ...rec, ms: ms[rec.unit] });
        const last = store.getLast(rec.step, rec.unit)!;
        store.putLast(rec.step, rec.unit, { ...last, ...(recent[rec.unit] ? { recent: recent[rec.unit] } : {}) });
      }
    },
  };
}
const unit = (extra: object = {}) => ({ name: "unit", run: "bun runner.mjs --report {report} {files}", files: "test/**/*.test.ts", inputs: ["runner.mjs"], ...extra });
const FOUR = { "test/a.test.ts": "// a\n", "test/b.test.ts": "// b\n", "test/c.test.ts": "// c\n", "test/d.test.ts": "// d\n" };
const TIMES = { "test/a.test.ts": 4000, "test/b.test.ts": 3000, "test/c.test.ts": 2000, "test/d.test.ts": 1000 };
const quiet = { onLine: () => {}, heavy: false } as const;

// 5 test files: all import lib/; ext/ is read by 2 (a string literal, a join); docs/ by none; c and d only mention ext as a word.
const FIVE = {
  "lib/x.ts": "export const x = 1;\n",
  "ext/data.json": "{}\n",
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`ext/f${i}.txt`, `${i}\n`])),
  "docs/a.md": "# a\n",
  "test/a.test.ts": 'import { x } from "../lib/x.ts";\nimport { readFileSync } from "node:fs";\nexport const d = readFileSync("ext/data.json", "utf8") + x;\n',
  "test/b.test.ts": 'import { x } from "../lib/x.ts";\nimport { join } from "node:path";\nexport const p = join(process.cwd(), "ext", "data.json") + x;\n',
  "test/c.test.ts": 'import { x } from "../lib/x.ts";\n// reads ext/data.json? no\nexport const s = "the ext folder" + x;\n',
  "test/d.test.ts": 'import { x } from "../lib/x.ts";\nexport const k = "ext" + x;\n',
  "test/e.test.ts": 'import { x } from "../lib/x.ts";\nexport const e = x;\n',
};

describe("split auto", () => {
  test("splitChoice: sum / slowest, capped by the CPUs / cpusPerPart (at most 32) or by max; no time known ⇒ by count; at least 1; a number is itself", () => {
    const auto = { max: null, cpusPerPart: 4 };
    // 2901 s / 249 s ⇒ 12, capped by 44 CPUs / 5 per part = 8 (the ticket's example).
    const big = [249_000, ...Array.from({ length: 45 }, () => 59_000)];
    expect(splitChoice({ max: null, cpusPerPart: 5 }, big, 44)).toEqual({ n: 8, note: "auto: 2904 s / slowest 249 s ⇒ 12, capped at 8 by 44 CPUs / 5 per part" });
    expect(splitChoice(auto, [4000, 3000, 2000, 1000], 64)).toEqual({ n: 3, note: "auto: 10 s / slowest 4.0 s ⇒ 3" });
    expect(splitChoice(auto, [4000, 3000, 2000, 1000], 8)).toEqual({ n: 2, note: "auto: 10 s / slowest 4.0 s ⇒ 3, capped at 2 by 8 CPUs / 4 per part" });
    expect(splitChoice({ max: 2, cpusPerPart: 4 }, [4000, 3000, 2000, 1000], 64)).toEqual({ n: 2, note: "auto: 10 s / slowest 4.0 s ⇒ 3, capped at 2 by max 2" });
    // A unit never green counts as the mean of the others (as dealParts): 4 + 2 + 3 = 9 s / 4 s ⇒ 3.
    expect(splitChoice(auto, [4000, 2000, null], 64).note).toBe("auto: 9.0 s / slowest 4.0 s ⇒ 3");
    expect(splitChoice(auto, [null, null, null], 8)).toEqual({ n: 2, note: "auto: 3 files by count, capped at 2 by 8 CPUs / 4 per part" });
    expect(splitChoice(auto, [null, null, null], 64)).toEqual({ n: 3, note: "auto: 3 files by count" });
    // One unit takes it all: one part. Fewer CPUs than one part needs: one part.
    expect(splitChoice(auto, [5000, 0], 64)).toEqual({ n: 1, note: "auto: 5.0 s / slowest 5.0 s ⇒ 1" });
    expect(splitChoice(auto, [3000, 3000], 3).n).toBe(1);
    expect(splitChoice(auto, Array.from({ length: 100 }, () => 1000), 1024).n).toBe(32); // CPUs / cpusPerPart capped at 32
    expect(splitChoice(4, [1, 2, 3], 64)).toEqual({ n: 4, note: null });
  });

  test('config: split "auto", { max, cpusPerPart } (both optional), a number as before; anything else stops with exit 2', () => {
    const st = (split: unknown) => parseTests({ steps: [{ name: "u", run: "t {files}", files: "test/**", split }] })!.steps[0].split;
    expect(st("auto")).toEqual({ max: null, cpusPerPart: null });
    expect(st({ max: 8 })).toEqual({ max: 8, cpusPerPart: null });
    expect(st({ cpusPerPart: 2 })).toEqual({ max: null, cpusPerPart: 2 });
    expect(st({})).toEqual({ max: null, cpusPerPart: null });
    expect(st(4)).toBe(4);
    const err = (split: unknown) => {
      try {
        st(split);
      } catch (e) {
        expect(e).toBeInstanceOf(VixError);
        expect((e as VixError).code).toBe(2);
        return (e as Error).message;
      }
      return "";
    };
    expect(err("fast")).toContain('tests.steps[0].split must be a whole number of parts from 2 to 32, "auto" or { "max": N, "cpusPerPart": C }');
    expect(err({ max: 1 })).toContain("tests.steps[0].split.max must be a whole number of parts from 2 to 32");
    expect(err({ cpusPerPart: 0 })).toContain("tests.steps[0].split.cpusPerPart must be a whole number of CPUs from 1 to 1024");
    expect(err({ parts: 3 })).toContain('tests.steps[0].split.parts: unknown key (split "auto" as an object has "max" and "cpusPerPart")');
  });

  test("a run with split auto chooses its parts and says how; --explain shows the same choice and the floor; auto ⇒ 1 part runs the files in one run", async () => {
    const r = repo(FOUR, [unit({ split: "auto" })]);
    const c = loadConfig(r.dir), lines: string[] = [];
    // No time known: by count, 8 CPUs / 4 per part = 2 parts.
    expect((await runCachedTests(c, r.dir, { ...quiet, onLine: (l) => lines.push(l), env: { TC_LOG: r.log, VIXTAB_HEAVY_CPUS: "8" } })).code).toBe(0);
    expect(lines).toContain("unit: 4 files to run in 2 parts by count (no run time known yet; auto: 4 files by count, capped at 2 by 8 CPUs / 4 per part): #1 2 files, #2 2 files");
    expect(r.runs().map((x) => x.part).sort()).toEqual(["1/2", "2/2"]);
    // Each part had 2 files of equal JUnit time: each file took half its part, the floor line names one of them.
    expect(lines.filter((l) => l.startsWith("floor: "))).toEqual([expect.stringMatching(/^floor: test\/[a-d]\.test\.ts \d+(\.\d)? s — more parts cannot go below it; speed it up or split the file$/)]);

    // Times injected: 10 s / slowest 4 s ⇒ 3 parts with 16 CPUs; a's 4 s is the longest part: the floor.
    r.times(TIMES);
    process.env.VIXTAB_HEAVY_CPUS = "16";
    try {
      expect(explainTests(c, r.dir, { noCache: true }).slice(-5)).toEqual([
        "  in 3 parts by time (auto: 10 s / slowest 4.0 s ⇒ 3):",
        "  unit#1 ~4.0s, 1 file: test/a.test.ts 4.0s",
        "  unit#2 ~3.0s, 1 file: test/b.test.ts 3.0s",
        "  unit#3 ~3.0s, 2 files: test/c.test.ts 2.0s, test/d.test.ts 1.0s",
        "  floor: test/a.test.ts 4.0 s — more parts cannot go below it; speed it up or split the file",
      ]);
      // 4 CPUs: one part, the files run in one run (a's 4 s is under half of the 10 s: no floor).
      process.env.VIXTAB_HEAVY_CPUS = "4";
      expect(explainTests(c, r.dir, { noCache: true }).slice(-2)).toEqual([
        "  test/d.test.ts: --no-cache",
        "  in 1 part (auto: 10 s / slowest 4.0 s ⇒ 3, capped at 1 by 4 CPUs / 4 per part): its files run in one run",
      ]);
    } finally {
      delete process.env.VIXTAB_HEAVY_CPUS;
    }
    writeFileSync(r.log, "");
    const one: string[] = [];
    expect((await runCachedTests(c, r.dir, { ...quiet, noCache: true, onLine: (l) => one.push(l), env: { TC_LOG: r.log, VIXTAB_HEAVY_CPUS: "4" } })).code).toBe(0);
    expect(one).toContain("unit: 1 part (auto: 10 s / slowest 4.0 s ⇒ 3, capped at 1 by 4 CPUs / 4 per part): its files run in one run");
    expect(r.runs()).toEqual([{ part: "", files: Object.keys(FOUR) }]);
    expect(one.some((l) => l.startsWith("floor: "))).toBe(false); // not a split run any more
  }, LIMIT);

  test("floorLine: the slowest unit at half the longest part or more; ties by name; nothing without units or a length", () => {
    const FL = " — more parts cannot go below it; speed it up or split the file";
    expect(floorLine([{ unit: "b", ms: 249_000 }, { unit: "a", ms: 100_000 }], 366_000)).toBe(`floor: b 249 s${FL}`);
    expect(floorLine([{ unit: "b", ms: 2000 }, { unit: "a", ms: 2000 }], 4000)).toBe(`floor: a 2.0 s${FL}`);
    expect(floorLine([{ unit: "a", ms: 1999 }], 4000)).toBeNull();
    expect(floorLine([], 4000)).toBeNull();
    expect(floorLine([{ unit: "a", ms: 0 }], 0)).toBeNull();
  });

  test("a group with files: after its run, the floor line names a file that took at least half the longest step", async () => {
    const steps = [
      { name: "one", run: "bun runner.mjs --report {report} {files}", files: "test/one/*.test.ts", inputs: ["runner.mjs"], group: "g" },
      { name: "two", run: "bun runner.mjs --report {report} {files}", files: "test/two/*.test.ts", inputs: ["runner.mjs"], group: "g" },
    ];
    // Each step has one file: the file takes all of its step's time, the longest step's file is the floor.
    const r = repo({ "test/one/a.test.ts": "// a\n", "test/two/b.test.ts": "// b\n" }, steps);
    const lines: string[] = [];
    expect((await runCachedTests(loadConfig(r.dir), r.dir, { ...quiet, onLine: (l) => lines.push(l), env: { TC_LOG: r.log } })).code).toBe(0);
    expect(lines.filter((l) => l.startsWith("floor: "))).toEqual([expect.stringMatching(/^floor: test\/(one\/a|two\/b)\.test\.ts /)]);
  }, LIMIT);

  test("a split part with several files of equal time: no file reaches half its part, no floor line", async () => {
    const six = Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((x) => [`test/${x}.test.ts`, `// ${x}\n`]));
    const r = repo(six, [unit({ split: 2 })]);
    const lines: string[] = [];
    expect((await runCachedTests(loadConfig(r.dir), r.dir, { ...quiet, onLine: (l) => lines.push(l), env: { TC_LOG: r.log } })).code).toBe(0);
    expect(lines.some((l) => l.startsWith("unit: 6 files to run in 2 parts"))).toBe(true);
    expect(lines.some((l) => l.startsWith("floor: "))).toBe(false);
  }, LIMIT);
});

describe("--stats", () => {
  test("per step: its slowest units with their last green time and the median of their recent times, the sum, the longest part; text and JSON", async () => {
    const r = repo({ ...FOUR, "src/x.ts": "export const x = 1;\n" }, [{ name: "types", run: "bun runner.mjs", inputs: ["src/**"] }, unit({ split: 2 })]);
    const c = loadConfig(r.dir);
    expect((await runCachedTests(c, r.dir, { ...quiet, env: { TC_LOG: r.log } })).code).toBe(0);
    r.times(TIMES, { "test/a.test.ts": [3000, 5000, 4000], "test/b.test.ts": [3000] });
    const st = testStats(c, r.dir, { cpus: 16 });
    expect(st[1]).toEqual({
      name: "unit", units: 4, timed: 4, sumMs: 10_000, split: 2, parts: 2, longestPartMs: 5000, auto: null,
      floor: "floor: test/a.test.ts 4.0 s — more parts cannot go below it; speed it up or split the file",
      slowest: [
        { unit: "test/a.test.ts", lastMs: 4000, medianMs: 4000, runs: 3 },
        { unit: "test/b.test.ts", lastMs: 3000, medianMs: null, runs: 1 },
        { unit: "test/c.test.ts", lastMs: 2000, medianMs: null, runs: 1 },
        { unit: "test/d.test.ts", lastMs: 1000, medianMs: null, runs: 1 },
      ],
    });
    expect(st[0]).toMatchObject({ name: "types", units: 1, timed: 1, split: null, parts: 1, floor: null });
    expect(statsLines(st).slice(1)).toEqual([
      "unit: 4 files, 10 s in all; split 2 ⇒ 2 parts, longest part ~5.0 s",
      "  test/a.test.ts    4.0 s  (median 4.0 s of 3 runs)",
      "  test/b.test.ts    3.0 s",
      "  test/c.test.ts    2.0 s",
      "  test/d.test.ts    1.0 s",
      "  floor: test/a.test.ts 4.0 s — more parts cannot go below it; speed it up or split the file",
    ]);
    expect(statsLines(st)[0]).toMatch(/^types: last green \d+(\.\d)? s$/);
    // --step, and what split "auto" would choose now (16 CPUs: 3 parts, the longest a's 4 s).
    const auto = testStats({ ...c, tests: { ...c.tests!, steps: [c.tests!.steps[0], { ...c.tests!.steps[1], split: { max: null, cpusPerPart: 4 } }] } }, r.dir, { step: "unit", cpus: 16 });
    expect(auto.map((s) => [s.name, s.split, s.parts, s.longestPartMs, s.auto])).toEqual([["unit", "auto", 3, 4000, "auto: 10 s / slowest 4.0 s ⇒ 3"]]);
    expect(statsLines(auto)[0]).toBe("unit: 4 files, 10 s in all; split auto ⇒ 3 parts (auto: 10 s / slowest 4.0 s ⇒ 3), longest part ~4.0 s");
    expect(JSON.parse(JSON.stringify(st))).toEqual(st); // plain data: --json prints it as is
  }, LIMIT);

  test("a green run keeps the unit's recent green times (at most 10), the oldest first", async () => {
    const r = repo({ "test/a.test.ts": "// a\n" }, [unit()]);
    const c = loadConfig(r.dir);
    for (let i = 0; i < 12; i++) {
      put(r.dir, { "test/a.test.ts": `// a v${i}\n` });
      expect((await runCachedTests(c, r.dir, { ...quiet, env: { TC_LOG: r.log } })).ran).toBe(1);
    }
    const recent = new Planner(c, r.dir).recentMs("unit", "test/a.test.ts");
    expect(recent.length).toBe(10);
    expect(recent.at(-1)).toBe(new Planner(c, r.dir).lastMsOf("unit", "test/a.test.ts")!);
  }, LIMIT);
});

describe("deps made visible", () => {
  test("--explain's summary names the deps entry that makes units run, after those that run through their own files", async () => {
    const r = repo({ ...FOUR, "ext/x.js": "1\n", "lib/y.ts": "export const y = 1;\n" }, [unit({ deps: { "test/**": ["lib/**", "ext/**"] } })]);
    const c = loadConfig(r.dir);
    expect((await runCachedTests(c, r.dir, { ...quiet, env: { TC_LOG: r.log } })).code).toBe(0);
    put(r.dir, { "ext/x.js": "2\n" });
    expect(explainTests(c, r.dir)[0]).toBe('unit: 4/4 files would run (0 already green on identical inputs): 4 through deps "test/**" → "ext/**" (ext/x.js changed)');
    put(r.dir, { "test/a.test.ts": "// a v2\n", "lib/y.ts": "export const y = 2;\n", "ext/z.js": "3\n" });
    expect(explainTests(c, r.dir)[0]).toBe(
      'unit: 4/4 files would run (0 already green on identical inputs): 1 through their own files or imports, 3 through deps "test/**" → "lib/**" (lib/y.ts changed), 3 through deps "test/**" → "ext/**" (ext/x.js changed, +1 more)',
    );
  }, LIMIT);

  test("staticBase, sourceLiterals and literalsReference: a path literal, join() parts and imports count; a bare word or a comment does not", () => {
    expect(["extension/**", "src/core/*.ts", "install.sh", "**/*.md", "./docs/", "a/{b,c}/**"].map(staticBase)).toEqual(["extension", "src/core", "install.sh", "", "docs", "a"]);
    const l = (code: string) => sourceLiterals(code, "x.ts");
    const yes = [
      'const p = "extension/package.json";',
      "const p = '../extension/x.js';",
      "const p = `${root}/extension`;",
      'const p = join(root, "extension", "a.js");',
      'const p = path.resolve(dirname(f), "extension");',
      'import x from "../extension/y.js";',
    ];
    for (const code of yes) expect([code, literalsReference(l(code), "extension")]).toEqual([code, true]);
    const no = ['const kind = "extension";', "// see extension/x.js", "/* 'extension/' */ const a = 1;", 'const p = "extensions/x";', 'const p = "my-extension/x";'];
    for (const code of no) expect([code, literalsReference(l(code), "extension")]).toEqual([code, false]);
    expect(literalsReference(l('run("install.sh")'), "install.sh")).toBe(true);
    expect(literalsReference(l('const p = "src/core/x.ts";'), "src/core")).toBe(true);
  });

  test("--suggest-deps: a target read by more than half stays broad, one read by fewer becomes per-file entries, one read by none is dropped", () => {
    const r = repo(FIVE, [unit({ deps: { "test/**": ["lib/**", "ext/**", "docs/**", "!ext/skip/**"] } })]);
    const [s] = suggestDeps(loadConfig(r.dir), r.dir);
    expect(s.targets.map((t) => [t.glob, t.verdict, t.refs])).toEqual([
      ["lib/**", "kept", ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts", "test/d.test.ts", "test/e.test.ts"]],
      ["ext/**", "narrowed", ["test/a.test.ts", "test/b.test.ts"]],
      ["docs/**", "dropped", []],
    ]);
    expect(s.deps).toEqual({ "test/**": ["lib/**", "!ext/skip/**"], "test/a.test.ts": ["ext/**", "!ext/skip/**"], "test/b.test.ts": ["ext/**", "!ext/skip/**"] });
    expect(s.changed).toBe(true);
    const lines = suggestLines([s]);
    expect(lines.slice(1, 4)).toEqual([
      '  "test/**" → "lib/**": kept: referenced by 5 of 5 files',
      '  "test/**" → "ext/**": per file: referenced by 2 of 5 files (test/a.test.ts, test/b.test.ts)',
      '  "test/**" → "docs/**": dropped: referenced by no test file',
    ]);
    expect(lines.slice(4)).toEqual([
      'suggested "deps" for step unit (paste over its "deps"):',
      "{",
      '  "test/**": ["lib/**", "!ext/skip/**"],',
      '  "test/a.test.ts": ["ext/**", "!ext/skip/**"],',
      '  "test/b.test.ts": ["ext/**", "!ext/skip/**"]',
      "}",
    ]);
    // The suggestion pasted: nothing left to narrow.
    const again = repo(FIVE, [unit({ deps: s.deps })]);
    const [t] = suggestDeps(loadConfig(again.dir), again.dir);
    expect([t.changed, suggestLines([t]).at(-1)]).toEqual([false, "  the deps of unit are as narrow as these references allow"]);
  }, LIMIT);

  test("--suggest-deps keeps what the CLI the tests start is built from, and counts what that CLI references for a test that starts processes", () => {
    const r = repo(
      {
        "package.json": JSON.stringify({ name: "tool", bin: { tool: "lib/cli.ts" } }),
        "lib/cli.ts": 'import { readFileSync } from "node:fs";\nimport { v } from "./v.ts";\nconsole.log(readFileSync("docs/help.txt", "utf8"), v);\n',
        "lib/v.ts": "export const v = 1;\n",
        "docs/help.txt": "help\n",
        "test/s.test.ts": 'export const r = Bun.spawnSync(["bun", "lib/cli.ts"]);\n',
        "test/t.test.ts": "export const t = 1;\n",
        "test/u.test.ts": "export const u = 1;\n",
        "test/v.test.ts": "export const w = 1;\n",
      },
      [unit({ deps: { "test/**": ["lib/**", "docs/**"] } })],
    );
    const [s] = suggestDeps(loadConfig(r.dir), r.dir);
    expect(s.targets.map((t) => [t.glob, t.verdict, t.refs, t.why])).toEqual([
      ["lib/**", "kept", ["test/s.test.ts"], "kept: referenced by 1 of 4 files (the CLI the tests start is built from it)"],
      ["docs/**", "narrowed", ["test/s.test.ts"], "per file: referenced by 1 of 4 files (test/s.test.ts)"],
    ]);
    expect(s.deps).toEqual({ "test/**": ["lib/**"], "test/s.test.ts": ["docs/**"] });
    expect(suggestDeps(loadConfig(r.dir), r.dir, { step: "unit" }).length).toBe(1);
    expect(suggestLines([])).toEqual(['no step has "deps": nothing to narrow']);
  }, LIMIT);

  const started = (cli: string) =>
    repo(
      {
        "package.json": JSON.stringify({ name: "tool", bin: { tool: "lib/cli.ts" } }),
        "lib/cli.ts": cli,
        "play/data.ts": "export const d = 1;\n",
        "test/s.test.ts": 'export const r = Bun.spawnSync(["bun", "lib/cli.ts"]);\n',
        "test/t.test.ts": "export const t = 1;\n",
        "test/u.test.ts": "export const u = 1;\n",
      },
      [unit({ deps: { "test/**": ["play/**"] } })],
    );

  test("--suggest-deps: a CLI with a hashbang keeps the folder it imports", () => {
    const r = started('#!/usr/bin/env bun\nimport "../play/data.ts";\n');
    const [s] = suggestDeps(loadConfig(r.dir), r.dir);
    expect(s.targets.map((t) => [t.verdict, t.why])).toEqual([["kept", "kept: referenced by 1 of 3 files (the CLI the tests start is built from it)"]]);
  });

  test("--suggest-deps: a CLI that does not parse keeps everything and is named", () => {
    const r = started("import { from './nope\n");
    const [s] = suggestDeps(loadConfig(r.dir), r.dir);
    expect(s.targets.map((t) => [t.verdict, t.why])).toEqual([["kept", "kept: lib/cli.ts could not be read as code, so the CLI the tests start may use any target"]]);
    expect(s.changed).toBe(false);
  });

  test("the doctor warning: a target matching many files that fewer than half the test files read (not a small one, not a kept one)", () => {
    const r = repo(FIVE, [unit({ deps: { "test/**": ["lib/**", "ext/**", "docs/**"] } })]);
    expect(depsWarnings(loadConfig(r.dir), r.dir)).toEqual(['deps "test/**" → "ext/**": only 2 of 5 test files read it; run vixtab test --suggest-deps']);
  }, LIMIT);
});

describe("hints for every project", () => {
  test('a step with files and no split that takes over 3 minutes: add "split": "auto", with what it would take', async () => {
    const r = repo(FOUR, [unit()]);
    const c = loadConfig(r.dir);
    expect((await runCachedTests(c, r.dir, { ...quiet, env: { TC_LOG: r.log } })).code).toBe(0);
    expect(splitHints(c, r.dir, { cpus: 16 })).toEqual([]); // quick: no hint
    r.times({ "test/a.test.ts": 240_000, "test/b.test.ts": 180_000, "test/c.test.ts": 180_000, "test/d.test.ts": 120_000 });
    expect(splitHints(c, r.dir, { cpus: 16 })).toEqual(['unit: 12m in one process; if its test files are independent, add "split": "auto" (≈ 5m with 3 parts by the recorded times)']);
    expect(splitHints(c, r.dir, { cpus: 4 })).toEqual([]); // one part only: nothing to gain
    // Its last run counts too (a run of a few files keeps the recorded times).
    new StepRuns(join(r.home, "test-cache", "step-runs.json")).add("unit", { at: new Date().toISOString(), ms: 20 * 60_000, ok: true });
    expect(splitHints(c, r.dir, { cpus: 16 })[0]).toStartWith("unit: 20m in one process;");
    // A step with split gets none.
    const split = { ...c, tests: { ...c.tests!, steps: [{ ...c.tests!.steps[0], split: 2 }] } };
    expect(splitHints(split, r.dir, { cpus: 16 })).toEqual([]);
  }, LIMIT);

  test("vixtab test's daily hints: at most once a day per project, one line per kind", async () => {
    const r = repo({ ...FIVE, "runner.mjs": RUNNER }, [unit({ deps: { "test/**": ["lib/**", "ext/**"] } })]);
    const c = loadConfig(r.dir), now = Date.now();
    expect(dailyTestHints(c, r.dir, now)).toEqual(['tests: deps "test/**" → "ext/**": only 2 of 5 test files read it; run vixtab test --suggest-deps']);
    expect(dailyTestHints(c, r.dir, now)).toEqual([]); // checked today already
    expect(dailyTestHints(c, r.dir, now + 2 * 86_400_000)).toHaveLength(1);
  }, LIMIT);
});
