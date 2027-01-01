// Incremental tests (src/core/testcache.ts): the import closure, the wide rule, keys, the shared store, JUnit partial records,
// batching, the whole-tree fallback, --explain, error ⇒ run, vixtab cache run|show|clear and vixtab test itself.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, parseTests, type TestStep } from "../src/core/config.ts";
import { runUnits } from "../src/core/mainline.ts";
import { type RedTest, updateVerify } from "../src/core/verifystate.ts";
import { Planner, StepRuns, TestStore, batches, cachePreview, explainTests, failFastOrder, failRate, hiddenBy, junitPassed, neededHere, quickUnits, redBelow, runCachedTests, sameRed, scanSource, stepBlocks, unitKey } from "../src/core/testcache.ts";
import { forgetRan, ranEnds, ranStarts } from "../src/core/ran.ts";
import { VixError } from "../src/core/util.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const root = mkdtempSync(join(tmpdir(), "vixtab-testcache-"));
const saved: Record<string, string | undefined> = {};
const ENV = { VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined, VIXTAB_TEST_BATCH_CHARS: undefined };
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

// A stand-in test runner: logs the files it was given, fails on files that contain FAIL (or sleeps on SLEEP), and writes a
// JUnit report like bun's (backslash paths) when given --report. DIES ends it before the report is written, NOLOAD is red and not in the report, LATE is
// red after all its tests have passed, SPOILT is red when another file runs in the same command.
const RUNNER = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
let report = null;
if (args[0] === "--report") { report = args[1]; args.splice(0, 2); }
appendFileSync(process.env.TC_LOG, JSON.stringify({ step: process.env.VIXTAB_TEST_STEP, files: args, env: process.env.VIXTAB_TEST_FILES ?? "" }) + "\\n");
let failed = false;
const cases = [];
for (const f of args) {
  const text = readFileSync(f, "utf8");
  if (text.includes("SLEEP")) await new Promise((r) => setTimeout(r, 20000));
  if (text.includes("DIES")) process.exit(1);
  failed ||= /NOLOAD|LATE/.test(text);
  if (text.includes("NOLOAD")) continue;
  const bad = text.includes("FAIL") || (text.includes("SPOILT") && args.length > 1);
  failed ||= bad;
  cases.push([f.replace(/^\\.\\//, "").split("/").join("\\\\"), bad]);
}
if (report) writeFileSync(report, '<?xml version="1.0"?><testsuites>' + cases.map(([f, bad]) => '<testsuite name="' + f + '" file="' + f + '"><testcase name="t" file="' + f + '">' + (bad ? '<failure message="x"/>' : "") + "</testcase></testsuite>").join("") + "</testsuites>");
process.exit(failed ? 1 : 0);
`;

let n = 0;
/** A committed repository, its home config, and a log file the runner writes. */
function repo(files: Record<string, string>, config: object): { dir: string; log: string; ran: () => string[][] } {
  const dir = join(root, `r${++n}`);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  put(dir, { "runner.mjs": RUNNER, ...files });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  const home = join(root, `r${n}.vixtab`);
  put(home, { "vixtab.config.json": JSON.stringify({ heavy: { slots: 4, mem: "512M" }, ...config }) });
  const log = join(root, `r${n}.log`);
  writeFileSync(log, "");
  return {
    dir,
    log,
    ran: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l).files.map((f: string) => f.replace(/^\.\//, ""))),
  };
}
const quiet = { onLine: () => {}, heavy: false, env: {} as Record<string, string> };
const opts = (log: string, extra: object = {}) => ({ ...quiet, env: { TC_LOG: log }, ...extra });
const unitStep = (extra: Partial<TestStep> = {}): object => ({
  name: "unit",
  run: "bun runner.mjs --report {report} {files}",
  files: "test/**/*.test.*",
  inputs: ["runner.mjs"],
  ...extra,
});

const SOURCES = {
  "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"], devDependencies: { "left-pad": "1" } }),
  "README.md": "# readme\n",
  "src/a.ts": 'import { b } from "./b.js";\nexport const a = b;\n',
  "src/b.ts": "export const b = 1;\n",
  "src/lib/index.ts": 'export * from "./c";\n',
  "src/lib/c.tsx": "export const c = 1;\n",
  "src/d.cjs": 'module.exports = require("./e.json");\n',
  "src/e.json": "{}\n",
  "src/dyn.ts": "export default 1;\n",
  "src/runner.ts": 'export const run = () => Bun.spawnSync(["git", "status"]);\n',
  "packages/util/package.json": JSON.stringify({ name: "@ws/util" }),
  "packages/util/index.ts": "export const u = 1;\n",
  "packages/util/extra.txt": "x\n",
  "docs/guide.md": "guide\n",
  "test/fixture.txt": "data\n",
  "test/all.test.ts": [
    'import { a } from "../src/a";',
    'import "../src/lib";',
    'const d = require("../src/d.cjs");',
    'const m = await import("../src/dyn");',
    'import { u } from "@ws/util";',
    'import pad from "left-pad";',
    'import { readFileSync } from "node:fs";',
    'import type { T } from "../src/types-only";',
    "",
  ].join("\n"),
  "test/spawn.test.ts": 'import { run } from "../src/runner";\n',
  "test/unresolved.test.ts": 'import x from "./missing";\n',
  "test/imports-unit.test.ts": 'import "./url.test";\nimport x from "./missing";\n',
  "test/bare.test.ts": 'import x from "not-installed-pkg";\n',
  "test/computed.test.ts": 'const name = "x";\nawait import(name);\n',
  "test/locate.test.ts": 'import { join } from "node:path";\nconst f = join(import.meta.dir, "fixture.txt");\n',
  "test/url.test.ts": 'const f = new URL("./fixture.txt", import.meta.url);\n',
  "test/covered.test.ts": '// vixtab-test-deps: docs/**\nimport { run } from "../src/runner";\n',
  "test/data.test.py": "def test(): pass\n",
};

describe("dependency set of a unit", () => {
  test("closure: relative, .js → .ts twin, index, extension, require, dynamic import, workspace package; bare and type-only imports add nothing", () => {
    const r = repo(SOURCES, {});
    const pl = new Planner(loadConfig(r.dir), r.dir);
    const cl = pl.closure("test/all.test.ts");
    expect(cl.wide).toEqual([]);
    expect([...cl.files].sort()).toEqual(
      [
        "packages/util/extra.txt",
        "packages/util/index.ts",
        "packages/util/package.json",
        "src/a.ts",
        "src/b.ts",
        "src/d.cjs",
        "src/dyn.ts",
        "src/e.json",
        "src/lib/c.tsx",
        "src/lib/index.ts",
        "test/all.test.ts",
      ].sort(),
    );
    // new URL("./fixture.txt", import.meta.url) is a dependency, not a reason to be wide.
    expect(pl.closure("test/url.test.ts")).toEqual({ files: new Set(["test/url.test.ts", "test/fixture.txt"]), wide: [] });
  }, LIMIT);

  test("the wide rule: starts processes (also in its closure), cannot resolve, computed import, finds files next to itself, not JS", () => {
    const r = repo(SOURCES, {});
    const pl = new Planner(loadConfig(r.dir), r.dir);
    expect(pl.closure("test/spawn.test.ts").wide).toEqual(["starts processes: Bun.spawnSync in src/runner.ts"]);
    expect(pl.closure("test/unresolved.test.ts").wide).toEqual(["cannot resolve './missing' in test/unresolved.test.ts"]);
    expect(pl.closure("test/bare.test.ts").wide).toEqual(["cannot resolve 'not-installed-pkg' in test/bare.test.ts"]);
    expect(pl.closure("test/computed.test.ts").wide).toEqual(["imports a computed path: test/computed.test.ts"]);
    expect(pl.closure("test/locate.test.ts").wide).toEqual(["finds files relative to its source: test/locate.test.ts"]);

    const step = parseTests({ steps: [unitStep({ deps: { "test/spawn.test.ts": ["src/**"] } } as any)] })!.steps[0];
    const plan = pl.plan(step);
    const by = new Map(plan.units.map((u) => [u.unit, u]));
    expect(by.get("test/all.test.ts")!.wide).toBeNull();
    expect(by.get("test/data.test.py")!.wide).toBe("not a JS/TS file (no import scan)");
    expect(by.get("test/unresolved.test.ts")!.wide).toContain("cannot resolve");
    // Covered by a deps entry or the comment: not wide; those globs + its closure.
    expect(by.get("test/spawn.test.ts")!.wide).toBeNull();
    expect(by.get("test/spawn.test.ts")!.files!.map(([p]) => p)).toContain("src/dyn.ts");
    expect(by.get("test/covered.test.ts")!.wide).toBeNull();
    const covered = by.get("test/covered.test.ts")!.files!.map(([p]) => p);
    expect(covered).toContain("docs/guide.md");
    expect(covered).toContain("src/runner.ts");
    expect(covered).not.toContain("README.md");
    // A wide unit depends on every file except the other units of its step.
    const wide = by.get("test/unresolved.test.ts")!.files!.map(([p]) => p);
    expect(wide).toContain("README.md");
    expect(wide).toContain("test/unresolved.test.ts");
    expect(wide).not.toContain("test/all.test.ts");
  }, LIMIT);

  test("keys change with what they depend on, and only with that", () => {
    const r = repo(SOURCES, {});
    const c = loadConfig(r.dir);
    const step = parseTests({ steps: [unitStep()] })!.steps[0];
    const keys = (s = step) => new Map(new Planner(c, r.dir).plan(s).units.map((u) => [u.unit, u.key]));
    const k0 = keys();
    put(r.dir, { "README.md": "# changed\n" }); // not in any closure: only wide units change
    const k1 = keys();
    expect(k1.get("test/all.test.ts")).toBe(k0.get("test/all.test.ts")!);
    expect(k1.get("test/unresolved.test.ts")).not.toBe(k0.get("test/unresolved.test.ts")!);
    put(r.dir, { "test/url.test.ts": 'const f = new URL("./fixture.txt", import.meta.url);\n// edited\n' }); // another unit
    const k2 = keys();
    expect(k2.get("test/unresolved.test.ts")).toBe(k1.get("test/unresolved.test.ts")!);
    expect(k2.get("test/imports-unit.test.ts")).not.toBe(k1.get("test/imports-unit.test.ts")!); // wide, but imports that unit
    put(r.dir, { "src/b.ts": "export const b = 2;\n" }); // in all.test.ts's closure
    const k3 = keys();
    expect(k3.get("test/all.test.ts")).not.toBe(k2.get("test/all.test.ts")!);
    expect(k3.get("test/url.test.ts")).toBe(k2.get("test/url.test.ts")!);
    put(r.dir, { "runner.mjs": `${RUNNER}// edited\n` }); // a step input: every key
    const k4 = keys();
    for (const [u, k] of k4) expect(k).not.toBe(k3.get(u)!);
    const k5 = keys({ ...step, run: `${step.run} --bail` }); // the command
    for (const [u, k] of k5) expect(k).not.toBe(k4.get(u)!);
    const parts = { step: "unit", run: "x", tools: "", unit: "a", inputs: "i", deps: "d" };
    expect(unitKey({ ...parts, platform: "linux-x64" })).not.toBe(unitKey({ ...parts, platform: "win32-x64" }));
  }, LIMIT);

  test("a file that does not parse ⇒ its unit cannot be checked and runs, every time, saying why", async () => {
    const r = repo({ "src/ok.ts": "export const x = 1;\n", "test/ok.test.ts": 'import "../src/ok";\n', "test/bad.test.ts": "import { from './nope\n" }, { tests: { steps: [unitStep()] } });
    const c = loadConfig(r.dir), lines: string[] = [];
    expect((await runCachedTests(c, r.dir, opts(r.log, { onLine: (l: string) => lines.push(l) }))).code).toBe(0);
    expect(lines.some((l) => l.includes("test/bad.test.ts: cannot be checked, so it runs: cannot parse test/bad.test.ts"))).toBe(true);
    await runCachedTests(c, r.dir, opts(r.log));
    expect(r.ran()).toEqual([["test/bad.test.ts", "test/ok.test.ts"], ["test/bad.test.ts"]]);
  }, LIMIT);
});

describe("files that start with a hashbang", () => {
  const BOM = String.fromCharCode(0xfeff);
  const body = 'import { v } from "./v";\nexport const w = v;\n';

  test("scanSource reads .ts, .js and .mjs with a hashbang, LF or CRLF, after a BOM too; a #! elsewhere is still an error", () => {
    for (const path of ["a.ts", "a.js", "a.mjs"])
      for (const bom of ["", BOM])
        for (const eol of ["\n", "\r\n"]) {
          const code = bom + ["#!/usr/bin/env bun", ...body.split("\n")].join(eol);
          expect([path, scanSource(code, path).specs]).toEqual([path, ["./v"]]);
        }
    expect(scanSource("#!/usr/bin/env node", "a.js").specs).toEqual([]);
    expect(() => scanSource(`\n#!/usr/bin/env bun\n${body}`, "a.ts")).toThrow();
    expect(() => scanSource(`const a = 1;\n#!x\n`, "a.js")).toThrow();
  });

  test("a test that imports a file with a hashbang is green the second time without running", async () => {
    const r = repo(
      { "src/cli.ts": '#!/usr/bin/env bun\nimport "./v";\n', "src/v.ts": "export const v = 1;\n", "test/cli.test.ts": 'import "../src/cli";\n' },
      { tests: { steps: [unitStep()] } },
    );
    const c = loadConfig(r.dir);
    expect((await runCachedTests(c, r.dir, opts(r.log))).ran).toBe(1);
    expect((await runCachedTests(c, r.dir, opts(r.log))).ran).toBe(0);
    put(r.dir, { "src/v.ts": "export const v = 2;\n" });
    expect((await runCachedTests(c, r.dir, opts(r.log))).ran).toBe(1);
  }, LIMIT);
});

describe("running through the cache", () => {
  test("a second run with no change runs nothing; a change runs only the units that depend on it; --no-cache runs all", async () => {
    const r = repo(
      { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n", "test/a.test.ts": 'import "../src/a";\n', "test/b.test.ts": 'import "../src/b";\n' },
      { tests: { steps: [{ name: "types", run: "bun runner.mjs", inputs: ["src/**"] }, unitStep()] } },
    );
    const c = loadConfig(r.dir), lines: string[] = [];
    const first = await runCachedTests(c, r.dir, opts(r.log, { onLine: (l: string) => lines.push(l) }));
    expect([first.code, first.ran, first.cached]).toEqual([0, 3, 0]);
    expect(lines).toContain("::vixtab-step 1/2 types");
    expect(lines).toContain("unit: 2/2 files to run (0 already green on identical inputs)");
    expect(lines.some((l) => /^::vixtab-step-done unit \d+\.\d ok$/.test(l))).toBe(true);
    lines.length = 0;
    const second = await runCachedTests(c, r.dir, opts(r.log, { onLine: (l: string) => lines.push(l) }));
    expect([second.code, second.ran, second.cached]).toEqual([0, 0, 3]);
    expect(lines).toContain("types: already green on identical inputs");
    expect(lines).toContain("unit: all 2 files already green on identical inputs");
    expect(lines.some((l) => /^::vixtab-step-done types \d+\.\d cached$/.test(l))).toBe(true);
    put(r.dir, { "src/b.ts": "export const b = 2;\n" });
    expect((await runCachedTests(c, r.dir, opts(r.log))).ran).toBe(2); // types (src/** is its input) and test/b
    expect((await runCachedTests(c, r.dir, opts(r.log, { noCache: true }))).ran).toBe(3);
    expect(r.ran()).toEqual([[], ["test/a.test.ts", "test/b.test.ts"], [], ["test/b.test.ts"], [], ["test/a.test.ts", "test/b.test.ts"]]);
  }, LIMIT);

  test("progress: each step says what it runs and what those units took last time, finished units per run; the preview line", async () => {
    const r = repo({ "test/a.test.ts": "// ok\n", "test/b.test.ts": "// ok\n" }, { tests: { steps: [{ name: "types", run: "bun runner.mjs", inputs: ["src/**"] }, unitStep()] } });
    const c = loadConfig(r.dir), seen: unknown[] = [];
    const progress = { step: (s: object) => void seen.push(["step", s]), done: (n: number) => void seen.push(["done", n]) };
    await runCachedTests(c, r.dir, opts(r.log, { progress }));
    expect(seen).toEqual([
      ["step", { i: 1, n: 2, name: "types", toRun: 1, units: 1, files: false, expectedMs: null }],
      ["done", 1],
      ["step", { i: 2, n: 2, name: "unit", toRun: 2, units: 2, files: true, expectedMs: null }],
      ["done", 2],
    ]);
    seen.length = 0;
    put(r.dir, { "test/b.test.ts": "// ok, v2\n" });
    const pl = new Planner(c, r.dir);
    expect(cachePreview(pl, c.tests!.steps)).toMatchObject({ line: "types already green, unit 1/2 files to run (1 already green on identical inputs)", toRun: 1, cached: 2 });
    expect(cachePreview(pl, c.tests!.steps).expectedMs).toBeGreaterThanOrEqual(0); // from test/b's last green run
    expect(cachePreview(pl, c.tests!.steps, true)).toMatchObject({ toRun: 3, cached: 0, line: "types to run (full run), unit 2/2 files to run (full run: the cache is not used)" });
    await runCachedTests(c, r.dir, opts(r.log, { progress, planner: pl }));
    expect(seen).toEqual([
      ["step", { i: 1, n: 2, name: "types", toRun: 0, units: 1, files: false, expectedMs: 0 }],
      ["step", { i: 2, n: 2, name: "unit", toRun: 1, units: 2, files: true, expectedMs: expect.any(Number) }],
      ["done", 1],
    ]);
    expect(cachePreview(new Planner(c, r.dir), c.tests!.steps).line).toBe("types already green, unit all 2 files already green on identical inputs");
  }, LIMIT);

  test("a failed run with {report} records the units whose cases all passed, the failed ones run next time, the steps after it do not run; without {report} nothing is recorded", async () => {
    const files = { "test/a.test.ts": "// ok\n", "test/b.test.ts": "// FAIL\n", "test/c.test.ts": "// ok\n" };
    const r = repo(files, { tests: { steps: [unitStep(), { name: "later", run: "bun runner.mjs" }] } });
    const c = loadConfig(r.dir);
    const first = await runCachedTests(c, r.dir, opts(r.log));
    expect(first.code).toBe(1);
    expect(first.steps.map((s) => [s.name, s.status])).toEqual([["unit", "fail"]]);
    expect((await runCachedTests(c, r.dir, opts(r.log))).code).toBe(1);
    expect(r.ran()).toEqual([["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"], ["test/b.test.ts"]]);

    const r2 = repo(files, { tests: { steps: [unitStep({ run: "bun runner.mjs {files}" })] } });
    const c2 = loadConfig(r2.dir);
    expect((await runCachedTests(c2, r2.dir, opts(r2.log))).code).toBe(1);
    expect(new TestStore(join(c2.home, "test-cache")).list()).toEqual([]);
  }, LIMIT);

  test("long file lists run in batches, one run of the step per batch, {files} and VIXTAB_TEST_FILES alike", async () => {
    const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`test/t${i}.test.ts`, "// ok\n"]));
    const r = repo(files, { tests: { steps: [unitStep()] } });
    expect(batches(Object.keys(files), 40).map((b) => b.length)).toEqual([2, 2, 1]);
    process.env.VIXTAB_TEST_BATCH_CHARS = "40";
    try {
      expect((await runCachedTests(loadConfig(r.dir), r.dir, opts(r.log))).code).toBe(0);
    } finally {
      delete process.env.VIXTAB_TEST_BATCH_CHARS;
    }
    expect(r.ran()).toEqual([["test/t0.test.ts", "test/t1.test.ts"], ["test/t2.test.ts", "test/t3.test.ts"], ["test/t4.test.ts"]]);
    const logged = readFileSync(r.log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(logged[0].env).toBe("test/t0.test.ts\ntest/t1.test.ts");
    expect(new TestStore(join(loadConfig(r.dir).home, "test-cache")).list().length).toBe(5);
  }, LIMIT);

  test('no "tests": the "test" command is one step keyed on the whole tree (untracked files included)', async () => {
    const r = repo({ "src/a.ts": "1\n" }, { test: "bun runner.mjs" });
    const c = loadConfig(r.dir), lines: string[] = [];
    expect((await runCachedTests(c, r.dir, opts(r.log))).ran).toBe(1);
    await runCachedTests(c, r.dir, opts(r.log, { onLine: (l: string) => lines.push(l) }));
    expect(lines).toContain("tests: already green on this exact tree");
    put(r.dir, { "notes.txt": "untracked\n" });
    expect(explainTests(c, r.dir)).toEqual(["tests: would run — notes.txt added"]);
    const none = repo({}, {});
    expect(() => explainTests(loadConfig(none.dir), none.dir)).toThrow(/no tests configured/);
  }, LIMIT);

  test("--explain: what would run and why, running nothing", async () => {
    const r = repo(SOURCES, { tests: { steps: [unitStep({ files: ["test/all.test.ts", "test/spawn.test.ts", "test/url.test.ts"] })], testFiles: [] } });
    const c = loadConfig(r.dir);
    expect(explainTests(c, r.dir)).toEqual([
      "unit: 3/3 files would run (0 already green on identical inputs)",
      "  test/all.test.ts: no green record",
      "  test/spawn.test.ts: no green record (wide — starts processes: Bun.spawnSync in src/runner.ts)",
      "  test/url.test.ts: no green record",
    ]);
    await runCachedTests(c, r.dir, opts(r.log));
    put(r.dir, { "src/b.ts": "export const b = 2;\n", "src/new.ts": "1\n" });
    expect(explainTests(c, r.dir)).toEqual([
      "unit: 2/3 files would run (1 already green on identical inputs)",
      "  test/all.test.ts: src/b.ts changed",
      "  test/spawn.test.ts: src/b.ts changed, src/new.ts added (wide — starts processes: Bun.spawnSync in src/runner.ts)",
    ]);
    expect(r.ran().length).toBe(1);
  }, LIMIT);

  test("worktrees of one project share green records", async () => {
    const r = repo({ "src/a.ts": "1\n", "test/a.test.ts": 'import "../src/a";\n' }, { tests: { steps: [unitStep()] } });
    const wt = join(root, `${n}-second`);
    git(r.dir, "worktree", "add", "-q", wt);
    expect(loadConfig(wt).home).toBe(loadConfig(r.dir).home);
    expect((await runCachedTests(loadConfig(r.dir), r.dir, opts(r.log))).ran).toBe(1);
    const lines: string[] = [];
    expect((await runCachedTests(loadConfig(wt), wt, opts(r.log, { onLine: (l: string) => lines.push(l) }))).ran).toBe(0);
    expect(lines).toContain("unit: all 1 files already green on identical inputs");
    const rec = new TestStore(join(loadConfig(r.dir).home, "test-cache")).list();
    expect(rec.map((x) => [x.step, x.unit, x.kind])).toEqual([["unit", "test/a.test.ts", "test"]]);
  }, LIMIT);

  test("a time limit stops the run: code 124, nothing recorded", async () => {
    const r = repo({ "test/slow.test.ts": "// SLEEP\n" }, { tests: { steps: [unitStep()] } });
    const res = await runCachedTests(loadConfig(r.dir), r.dir, opts(r.log, { timeoutSec: 2 }));
    expect([res.code, res.timedOut]).toEqual([124, true]);
    expect(new TestStore(join(loadConfig(r.dir).home, "test-cache")).list()).toEqual([]);
  }, LIMIT);
});

describe("parts", () => {
  test("JUnit: bun's relative and absolute backslash paths, vitest's classname, failures and suite errors", () => {
    const W = join(root, "w");
    const bun = `<testsuites><testsuite name="test\\a.test.ts" file="test\\a.test.ts"><testsuite name="grp" file="test\\a.test.ts">
      <testcase name="one" file="test\\a.test.ts" time="0.5" /><testcase name="two" file="test\\a.test.ts" time="0.25"><skipped /></testcase></testsuite></testsuite>
      <testsuite name="b" file="${join(W, "test", "b.test.ts")}"><testcase name="x" file="${join(W, "test", "b.test.ts")}"><failure message="no"/></testcase></testsuite>
      <testsuite name="c" file="test/c.test.ts"><error message="load"/></testsuite></testsuites>`;
    expect([...junitPassed(bun, ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts", "test/d.test.ts"], W)]).toEqual([["test/a.test.ts", 750]]);
    const vitest = `<testsuites><testsuite name="test/v.test.ts"><testcase classname="test/v.test.ts" name="ok" time="0.1"></testcase></testsuite></testsuites>`;
    expect([...junitPassed(vitest, ["test/v.test.ts"], W)]).toEqual([["test/v.test.ts", 100]]);
  });

  test("config: tests is validated with the key's name, exit 2", () => {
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
    expect(err({ steps: [{ name: "unit", run: "bun test", files: "test/**" }] })).toContain("tests.steps[0].run must contain {files}");
    expect(err({ steps: [{ name: "x y", run: "a" }] })).toContain("tests.steps[0].name must be");
    expect(err({ steps: [{ name: "a", run: "a" }, { name: "a", run: "b" }] })).toContain("tests.steps[1].name");
    expect(err({ steps: [{ name: "a", run: "a", inputs: 3 }] })).toContain("tests.steps[0].inputs must be");
    expect(err({ steps: [{ name: "a", run: "a", deps: { x: ["y"] } }] })).toContain('tests.steps[0].deps needs "files"');
    expect(err({ steps: [{ name: "a", run: "a", nope: 1 }] })).toContain("tests.steps[0].nope: unknown key");
    expect(err({ steps: [] })).toContain("tests.steps must be");
    expect(parseTests({ steps: [{ name: "u", run: "t {files}", files: "a/**", deps: { "a/**": "b/**" } }] })).toEqual({
      steps: [{ name: "u", run: "t {files}", files: ["a/**"], inputs: null, deps: [{ units: "a/**", globs: ["b/**"] }] }],
      order: "config",
    });
  });

  test("config: group, after and order are validated (exit 2); a group's steps are consecutive, after names earlier steps outside the group", () => {
    const err = (raw: unknown) => {
      try {
        parseTests(raw);
      } catch (e) {
        expect((e as VixError).code).toBe(2);
        return (e as Error).message;
      }
      return "";
    };
    const st = (name: string, extra: object = {}) => ({ name, run: name, ...extra });
    expect(err({ steps: [st("a")], order: "fastest" })).toContain('tests.order must be "config" or "fail-fast"');
    expect(err({ steps: [st("a")], nope: 1 })).toContain("tests.nope: unknown key");
    expect(err({ steps: [st("a", { group: "x y" })] })).toContain("tests.steps[0].group must be");
    expect(err({ steps: [st("a", { group: "g" }), st("b"), st("c", { group: "g" })] })).toContain("tests.steps[2].group: the steps of group 'g' must be consecutive");
    expect(err({ steps: [st("a", { after: "b" }), st("b")] })).toContain("tests.steps[0].after: 'b' is not a step above this one");
    expect(err({ steps: [st("a", { after: "a" })] })).toContain("tests.steps[0].after: 'a' is not a step above this one");
    expect(err({ steps: [st("a", { group: "g" }), st("b", { group: "g", after: ["a"] })] })).toContain("tests.steps[1].after: 'a' is in the same group 'g'");
    expect(err({ steps: [st("a", { after: 3 })] })).toContain("tests.steps[0].after must be");
    expect(parseTests({ steps: [st("a"), st("b", { group: "g", after: "a" }), st("c", { group: "g" }), st("d", { after: ["a", "c"] })], order: "fail-fast" })).toEqual({
      steps: [
        { name: "a", run: "a", files: null, inputs: null, deps: [] },
        { name: "b", run: "b", files: null, inputs: null, deps: [], group: "g", after: ["a"] },
        { name: "c", run: "c", files: null, inputs: null, deps: [], group: "g" },
        { name: "d", run: "d", files: null, inputs: null, deps: [], after: ["a", "c"] },
      ],
      order: "fail-fast",
    });
    expect(parseTests({ steps: [st("a"), st("b", { after: [] })] })!.steps.map((s) => s.after)).toEqual([undefined, []]); // to say none is not to say nothing
  });

  test("fail-fast order: nothing to run first, then failures per minute of run time, after respected, a group stays together", () => {
    const st = (name: string, extra: Partial<TestStep> = {}): TestStep => ({ name, run: name, files: null, inputs: null, deps: [], ...extra });
    const hist = (fails: number, runs: number, ms: number) => Array.from({ length: runs }, (_, i) => ({ at: new Date(1e12 + i).toISOString(), ms, ok: i >= fails }));
    const H: Record<string, ReturnType<typeof hist>> = { long: hist(1, 10, 600_000), short: hist(2, 10, 5_000), g1: hist(1, 4, 10_000), g2: hist(1, 4, 20_000) };
    const none = { after: [] };
    const steps = [st("long", none), st("build", none), st("short", { after: ["build"] }), st("g1", { group: "g", ...none }), st("g2", { group: "g", ...none }), st("types", none), st("gone", { after: ["missing"] })];
    const blocks = stepBlocks(steps);
    expect(blocks.map((b) => b.map((s) => s.name))).toEqual([["long"], ["build"], ["short"], ["g1", "g2"], ["types"], ["gone"]]);
    // g: 1 − (3/4)² = 0.4375 over 20 s ≈ 1.31/min; short 0.2 over 5 s = 2.4/min (once build ran); long 0.1 over 10 min.
    expect(failRate([steps[2]], (n) => H[n] ?? [])).toMatchObject({ fails: 2, runs: 10 });
    expect(failRate([steps[2]], (n) => H[n] ?? []).rate).toBeCloseTo(2.4, 9);
    expect(failRate([steps[5]], (n) => H[n] ?? [])).toEqual({ rate: 0, fails: 0, runs: 0 });
    const r = failFastOrder(blocks, { idle: (s) => s.name === "types", runs: (n) => H[n] ?? [] });
    expect(r.blocks.map((b) => b.map((s) => s.name).join("+"))).toEqual(["types", "g1+g2", "long", "build", "short", "gone"]);
    expect(r.notes).toEqual(["types (nothing to run)", "g1+g2 (2 red of 8 runs)", "long (1 red of 10 runs)", "build", "short (2 red of 10 runs)", "gone"]);
    // What runs goes before the steps that may build on it, but not before one that says that it needs nothing.
    const named = (steps: TestStep[], idle: string[] = []) => failFastOrder(stepBlocks(steps), { idle: (s) => idle.includes(s.name), runs: (n) => H[n] ?? [] }).blocks.flat().map((s) => s.name);
    const three = [st("build"), st("short"), st("long", { after: [] })];
    expect([named(three), named(three, ["build"])]).toEqual([["long", "build", "short"], ["build", "short", "long"]]);
  });

  test("in every order, a step runs after each step it builds on that runs at all", () => {
    let seed = 7;
    const chance = (p: number) => (seed = (seed * 48271) % 2147483647) / 2147483647 < p;
    let moved = 0;
    for (let k = 0; k < 400; k++) {
      const steps: TestStep[] = [];
      for (let i = 0, group = 0; i < 6; i++) {
        if (chance(0.7)) group++;
        const earlier = steps.filter((s) => s.group !== `g${group}`).map((s) => s.name), files = chance(0.4) ? ["test/**"] : null;
        steps.push({ name: `s${i}`, run: files ? "true {files}" : "true", files, inputs: null, deps: [], group: `g${group}`, ...(chance(0.4) ? { after: earlier.filter(() => chance(0.4)) } : {}) });
      }
      const idle = new Set(steps.filter(() => chance(0.3)).map((s) => s.name)), hist = new Map(steps.map((s) => [s.name, [{ at: "", ms: 1000, ok: chance(0.5) }]]));
      const order = failFastOrder(stepBlocks(steps), { idle: (s) => idle.has(s.name), runs: (n) => hist.get(n)! }).blocks.flat().map((s) => s.name);
      if (order.join() !== steps.map((s) => s.name).join()) moved++;
      for (const at of [order, steps.map((s) => s.name)])
        for (const [i, s] of steps.entries())
          for (const b of s.after ?? steps.slice(0, i).filter((x) => !x.files && x.group !== s.group).map((x) => x.name)) if (!idle.has(b)) expect([k, b, s.name, at.indexOf(b) < at.indexOf(s.name)]).toEqual([k, b, s.name, true]);
    }
    expect(moved).toBeGreaterThan(50); // it does reorder
  });
});

// A stand-in step: logs its start and end (with the VIXTAB_HEAVY_CPUS it got), talks on stdout and stderr when TC_TALK is set
// (a protocol line too), sleeps, then exits with the code it was given.
const STEP = `import { appendFileSync, readFileSync } from "node:fs";
const [name, ms = "0", exit = "0", beside] = process.argv.slice(2); // beside: another step, which has started before this one ends
const log = (ev) => appendFileSync(process.env.TC_LOG, JSON.stringify({ name, ev, t: Date.now(), cpus: process.env.VIXTAB_HEAVY_CPUS ?? null }) + "\\n");
log("start");
if (process.env.TC_TALK) {
  console.log("hello " + name + "\\nsecond line " + name);
  console.error("warn " + name);
  console.log("::vixtab-step 1/1 inner-" + name);
}
await new Promise((r) => setTimeout(r, Number(ms)));
while (beside && !readFileSync(process.env.TC_LOG, "utf8").includes('{"name":"' + beside + '","ev":"start"')) await new Promise((r) => setTimeout(r, 50));
log("end");
process.exit(Number(exit));
`;
type Ev = { name: string; ev: "start" | "end"; t: number; cpus: string | null };
const events = (log: string): Ev[] => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
/** The process's stdout and stderr while fn runs (prefixed group output is written there). */
async function captured<T>(fn: () => Promise<T>): Promise<{ value: T; out: string; err: string }> {
  const ow = process.stdout.write, ew = process.stderr.write;
  let out = "", err = "";
  process.stdout.write = ((x: string | Uint8Array) => ((out += String(x)), true)) as typeof ow;
  process.stderr.write = ((x: string | Uint8Array) => ((err += String(x)), true)) as typeof ew;
  try {
    return { value: await fn(), out, err };
  } finally {
    process.stdout.write = ow;
    process.stderr.write = ew;
  }
}
/** process.env without an inherited VIXTAB_HEAVY_CPUS (the suite may run under vixtab heavy). */
const envWithoutCpus = () => {
  const e: Record<string, string | undefined> = { ...process.env };
  delete e.VIXTAB_HEAVY_CPUS;
  return e;
};

describe("groups and order", () => {
  const step = (name: string, ms: number, exit = 0, extra: object = {}) => ({ name, run: `bun step.mjs ${name} ${ms} ${exit}`, inputs: [`${name}.txt`], ...extra });

  test("a group's steps run at the same time, each with an equal share of the run's CPUs, their output prefixed and protocol lines intact", async () => {
    const r = repo({ "step.mjs": STEP }, { tests: { steps: [step("a", 2500, 0, { group: "checks" }), step("b", 2500, 0, { group: "checks" }), { name: "c", run: "TC_TALK= bun step.mjs c 0", inputs: ["c.txt"] }] } });
    const c = loadConfig(r.dir), lines: string[] = [];
    const { value: res, out, err } = await captured(() =>
      runCachedTests(c, r.dir, { ...opts(r.log), onLine: (l) => lines.push(l), baseEnv: envWithoutCpus(), env: { TC_LOG: r.log, TC_TALK: "1", VIXTAB_HEAVY_CPUS: "7" } }),
    );
    expect(res.code).toBe(0);
    const ev = events(r.log), at = (n: string, e: string) => ev.find((x) => x.name === n && x.ev === e)!.t;
    expect(at("a", "start")).toBeLessThan(at("b", "end")); // they overlap in time
    expect(at("b", "start")).toBeLessThan(at("a", "end"));
    expect(at("c", "start")).toBeGreaterThanOrEqual(Math.max(at("a", "end"), at("b", "end"))); // the next step after both
    expect(ev.filter((x) => x.ev === "start").map((x) => [x.name, x.cpus])).toEqual(expect.arrayContaining([["a", "3"], ["b", "3"], ["c", "7"]]));
    expect(lines).toContain("group checks: a, b at the same time, 3 of 7 CPUs each (VIXTAB_HEAVY_CPUS)");
    expect(lines.filter((l) => l.startsWith("::vixtab-step ")).sort()).toEqual(["::vixtab-step 1/3 a", "::vixtab-step 2/3 b", "::vixtab-step 3/3 c"]);
    expect(lines.filter((l) => l.startsWith("::vixtab-step-done")).map((l) => l.split(" ")[1]).sort()).toEqual(["a", "b", "c"]);
    for (const n of ["a", "b"]) {
      expect(out).toContain(`[${n}] hello ${n}\n`);
      expect(out).toContain(`[${n}] second line ${n}\n`);
      expect(out).toMatch(new RegExp(`(^|\n)::vixtab-step 1/1 inner-${n}\r?\n`)); // a protocol line of the command: unprefixed
      expect(err).toContain(`[${n}] warn ${n}`);
    }
    // Without VIXTAB_HEAVY_CPUS the budget is the machine's CPUs.
    process.env.VIXTAB_MACHINE_CPUS = "8";
    try {
      writeFileSync(r.log, "");
      const again = await runCachedTests(c, r.dir, { ...opts(r.log), noCache: true, step: undefined, baseEnv: envWithoutCpus() });
      expect(again.code).toBe(0);
    } finally {
      delete process.env.VIXTAB_MACHINE_CPUS;
    }
    expect(events(r.log).filter((x) => x.ev === "start" && x.name !== "c").map((x) => x.cpus)).toEqual(["4", "4"]);
  }, LIMIT);

  test("the first red step of a group stops its siblings (process tree) and the run", async () => {
    const r = repo({ "step.mjs": STEP }, { tests: { steps: [{ ...step("red", 0, 3, { group: "g" }), run: "bun step.mjs red 0 3 slow" }, step("slow", 30_000, 0, { group: "g" }), step("later", 0)] } });
    const c = loadConfig(r.dir), lines: string[] = [];
    const res = await runCachedTests(c, r.dir, { ...opts(r.log), onLine: (l) => lines.push(l) });
    expect(res.code).toBe(3);
    expect(res.steps.map((s) => [s.name, s.status]).sort()).toEqual([["red", "fail"], ["slow", "stopped"]]);
    const ev = events(r.log);
    expect(ev.some((x) => x.name === "slow" && x.ev === "start")).toBe(true);
    expect(ev.some((x) => x.name === "slow" && x.ev === "end")).toBe(false); // stopped, not finished
    expect(ev.some((x) => x.name === "later")).toBe(false);
    expect(lines).toContain("slow: stopped — red failed");
    expect(lines.some((l) => l.startsWith("::vixtab-step-done slow"))).toBe(false);
    await Bun.sleep(1000);
    expect(events(r.log).some((x) => x.name === "slow" && x.ev === "end")).toBe(false); // its process is gone
    // The red step's run is in the step runs; the stopped one's is not.
    const runs = new StepRuns(join(c.home, "test-cache", "step-runs.json"));
    expect([runs.get("red").map((x) => x.ok), runs.get("slow")]).toEqual([[false], []]);
  }, LIMIT);

  test('tests.order "fail-fast": already green first, then the often-red short step, after respected; "config" keeps the order', async () => {
    const steps = [step("build", 0), step("long", 0, 0, { after: [] }), step("short", 0, 0, { after: ["build"] }), step("flaky", 0, 0, { after: [] }), step("lint", 0, 0, { after: [] })];
    const r = repo({ "step.mjs": STEP }, { tests: { steps, order: "fail-fast" } });
    const c = loadConfig(r.dir);
    expect((await runCachedTests(c, r.dir, { ...opts(r.log), step: "lint" })).code).toBe(0); // lint is green now
    const hist = (fails: number, ms: number) => Array.from({ length: 5 }, (_, i) => ({ at: new Date(1e12 + i).toISOString(), ms, ok: i >= fails }));
    writeFileSync(join(c.home, "test-cache", "step-runs.json"), JSON.stringify({ v: 1, steps: { long: hist(0, 60_000), short: hist(3, 2000), flaky: hist(1, 2000) } }));
    writeFileSync(r.log, "");
    const lines: string[] = [];
    expect((await runCachedTests(c, r.dir, { ...opts(r.log), onLine: (l) => lines.push(l) })).code).toBe(0);
    expect(lines).toContain("order: fail-fast — lint (nothing to run), flaky (1 red of 5 runs), build, short (3 red of 5 runs), long");
    expect(events(r.log).filter((x) => x.ev === "start").map((x) => x.name)).toEqual(["flaky", "build", "short", "long"]);
    expect(lines.filter((l) => l.startsWith("::vixtab-step ")).map((l) => l.split(" ").slice(1).join(" "))).toEqual(["1/5 lint", "2/5 flaky", "3/5 build", "4/5 short", "5/5 long"]);
    expect(new StepRuns(join(c.home, "test-cache", "step-runs.json")).get("short").map((x) => x.ok)).toEqual([false, false, false, true, true, true]);
    expect(explainTests(c, r.dir, { noCache: true })[0]).toBe("order: fail-fast — flaky (1 red of 6 runs), build, short (3 red of 6 runs), long, lint");

    // One that says nothing may build on every step above it that runs, also when everything runs (--no-cache).
    const silent = { ...c, tests: { ...c.tests!, steps: c.tests!.steps.map(({ after, ...s }) => s) } };
    expect(explainTests(silent, r.dir, { noCache: true })[0]).toBe("order: fail-fast — build, long, short (3 red of 6 runs), flaky (1 red of 6 runs), lint");

    c.tests!.order = "config";
    writeFileSync(r.log, "");
    const plain: string[] = [];
    expect((await runCachedTests(c, r.dir, { ...opts(r.log), noCache: true, onLine: (l) => plain.push(l) })).code).toBe(0);
    expect(plain.some((l) => l.startsWith("order:"))).toBe(false);
    expect(events(r.log).filter((x) => x.ev === "start").map((x) => x.name)).toEqual(["build", "long", "short", "flaky", "lint"]);
  }, LIMIT);
});

describe("what a step builds on", () => {
  // The 3 rows of the rule (neededHere), for a step and for merge.final, in every worktree; "use" runs beside "lint".
  for (const [says, after, merge, names, reason] of [
    ["names steps: those", ["build"], {}, ["build"], "needs what it makes"],
    ["says []: none", [], {}, [], ""],
    ["says nothing: every step without files above it", undefined, {}, ["build", "gen"], 'does not say what it builds on ("after": [] = nothing)'],
    ["says nothing, also with merge.gateWorktree true", undefined, { gateWorktree: true }, ["build", "gen"], 'does not say what it builds on ("after": [] = nothing)'],
  ] as const)
    test(`${says}`, async () => {
      const step = (name: string, extra: object = {}) => ({ name, run: `bun step.mjs ${name} 0`, inputs: ["step.mjs"], ...extra }), say = after ? { after: [...after] } : {};
      const steps = [step("gen"), step("build", { after: [] }), unitStep({ name: "first", files: ["first/*.ts"], after: [] }), step("lint", { group: "g", after: [] }), unitStep({ name: "use", group: "g", ...say } as object)];
      const r = repo({ "step.mjs": STEP, "test/a.test.ts": "// a\n", "first/a.ts": "// a\n" }, { merge, tests: { steps } }), c = loadConfig(r.dir), W = `${r.dir}-other`;
      git(r.dir, "worktree", "add", "-q", "--detach", W);
      expect((await runCachedTests(c, r.dir, opts(r.log))).code).toBe(0);
      const all = c.tests!.steps, needed = (...more: [any?, any?]) => [...neededHere(new Planner(c, W), all, ...more).keys()].sort();
      expect(needed()).toEqual([]); // nothing has to run here
      writeFileSync(join(W, "test/a.test.ts"), "// 2\n");
      expect(needed()).toEqual([...names]);
      expect(explainTests(c, W).filter((l) => l.includes("runs again")).sort()).toEqual(names.map((n) => `${n}: would run — green already, but not run in this worktree since; runs again: use ${reason}`));
      expect(cachePreview(new Planner(c, W), all).line).toContain(names.length ? `build to run (use ${reason})` : "build already green");
      // merge.final comes after all of them.
      git(W, "checkout", "-q", ".");
      const whole = names.length > 1 ? ["build", "gen", "lint"] : [...names];
      expect(needed(undefined, { run: "final", ...say })).toEqual(whole);
      expect([...neededHere(new Planner(c, W), all, undefined, { ...say }).values()]).toEqual(whole.map(() => `merge.final ${reason}`));
      // One that has to run anyway: not because of what comes after it.
      writeFileSync(join(W, "step.mjs"), `${STEP}\n// 2\n`);
      expect(cachePreview(new Planner(c, W), all, false, { ...say }).line).toStartWith("gen to run, build to run, ");
    }, LIMIT);

  test('a red step that runs only for the units asked for does not keep them from running; in a plain run it does', async () => {
    const r = repo({ "step.mjs": STEP, "types.txt": "", "test/a.test.ts": "// a\n" }, { tests: { steps: [{ name: "types", run: "bun step.mjs types 0 3" }, unitStep()] } }), c = loadConfig(r.dir);
    const asked = await runCachedTests(c, r.dir, opts(r.log, { units: ["test/a.test.ts"], knownRed: false }));
    expect([asked.code, asked.units.map((u) => [u.step, u.unit, u.ok])]).toEqual([0, [["types", "", false], ["unit", "test/a.test.ts", true]]]);
    const plain = await runCachedTests(c, r.dir, opts(r.log, { units: ["test/a.test.ts"], noCache: true }));
    expect([plain.code, plain.units.map((u) => u.step)]).toEqual([3, ["types"]]);
  }, LIMIT);

  // The build is due (its source has changed), or green but of another worktree.
  for (const [says, extra, merge, due, green, line] of [
    ["says nothing", {}, {}, ["gen", "build", "unit"], ["gen", "build", "unit"], 'build runs first: unit builds on it ("after" of unit says what it builds on, [] = nothing)'],
    ["names it", { after: ["build"] }, {}, ["build", "unit"], ["build", "unit"], "build runs first: unit builds on it"],
    ["says []", { after: [] }, {}, ["unit"], ["unit"], ""],
    ["says nothing, also with merge.gateWorktree true", {}, { gateWorktree: true }, ["gen", "build", "unit"], ["gen", "build", "unit"], 'build runs first: unit builds on it ("after" of unit says what it builds on, [] = nothing)'],
  ] as const)
    test(`1 step is asked for and ${says}: what it builds on runs first`, async () => {
      const step = (name: string) => ({ name, run: `bun step.mjs ${name} 0`, inputs: [`${name}.txt`], after: [] });
      const r = repo({ "step.mjs": STEP, "gen.txt": "1\n", "build.txt": "1\n", "test/a.test.ts": "// a\n" }, { merge, tests: { steps: [step("gen"), step("build"), unitStep(extra as object), step("last")] } }), c = loadConfig(r.dir), W = `${r.dir}-other`;
      git(r.dir, "worktree", "add", "-q", "--detach", W);
      expect((await runCachedTests(c, r.dir, opts(r.log))).code).toBe(0);
      const steps = (lines: string[]) => lines.filter((l) => l.startsWith("::vixtab-step ")).map((l) => l.split(" ")[2]);
      for (const [file, text, want] of [["build.txt", "2\n", due], ["test/a.test.ts", "// 2\n", green]] as const) {
        forgetRan(W);
        writeFileSync(join(W, "test/a.test.ts"), `// ${file}\n`);
        writeFileSync(join(W, file), text);
        const said = explainTests(c, W, { step: "unit" }), lines: string[] = [];
        expect(said.filter((l) => / would run/.test(l)).map((l) => l.split(":")[0])).toEqual([...want]);
        expect((await runCachedTests(c, W, { ...opts(r.log), step: "unit", onLine: (l) => lines.push(l) })).code).toBe(0);
        expect(steps(lines)).toEqual([...want]);
        for (const at of [said, lines]) expect(at.filter((l) => l.startsWith("build runs first"))).toEqual(want.includes("build" as never) ? [line] : []);
      }
      // It has run here on these inputs: not again.
      const again: string[] = [];
      expect((await runCachedTests(c, W, { ...opts(r.log), step: "unit", noCache: true, onLine: (l) => again.push(l) })).code).toBe(0);
      expect(steps(again)).toEqual(["unit"]);
    }, LIMIT);

  test("main's red excuses a file by the names of its tests; one marked with a red step (below) never does, whoever has seen it", async () => {
    const r = repo({ "test/a.test.ts": "// FAIL\n" }, { tests: { steps: [unitStep()] } }), c = loadConfig(r.dir), red = { step: "unit", unit: "test/a.test.ts", at: "", seen: "0123456789abcdef", why: "new" } as const;
    const run = async (extra: object = {}) => (await runCachedTests(c, r.dir, { ...opts(r.log), ...extra })).units.map((u) => !!u.known);
    for (const [main, known] of [[{ tests: ["t"] }, true], [{ tests: null }, false], [{ tests: [] }, false], [{ tests: null, below: "build" }, false], [{ tests: ["t"], below: "build" }, false]] as const) {
      expect([main, await run({ mainRed: [{ ...red, ...main }] })]).toEqual([main, [known]]);
      await updateVerify(c, (s) => void (s.red = [{ ...red, ...main } as RedTest]));
      expect([main, await run()]).toEqual([main, [known]]);
      // A merge says what is red on its commit of main: what is listed of another one excuses nobody.
      expect([main, await run({ mainRed: [] })]).toEqual([main, [false]]);
      await updateVerify(c, (s) => void (s.red = []));
    }
  }, LIMIT);

  test("hiddenBy: the steps that say nothing while one is red, and those that never said what they build on", () => {
    const st = (name: string, extra: object = {}) => ({ name, run: "true", ...extra }), files = (name: string, extra: object = {}) => ({ name, run: "true {files}", files: `${name}/*.ts`, ...extra });
    const { steps } = parseTests({ steps: [st("types"), st("build", { after: [] }), files("says"), files("names", { after: "build" }), files("none", { after: [] }), files("on", { after: "says" })] })!;
    expect(["types", "build", "says"].map((s) => hiddenBy(steps, s))).toEqual([
      { steps: ["says", "on"], silent: ["says"] }, { steps: ["says", "names", "on"], silent: ["says"] }, { steps: [], silent: [] },
    ]);
  });

  test("redBelow: the red step without files that a step builds on, itself or through another", () => {
    const st = (name: string, extra: object = {}) => ({ name, run: "true", ...extra });
    const steps = parseTests({ steps: [st("gen"), st("build", { after: "gen" }), st("early", { run: "true {files}", files: "e/*.ts", after: [] }), st("lint", { group: "g", after: [] }), st("says", { run: "true {files}", group: "g", files: "s/*.ts" }), st("names", { run: "true {files}", files: "n/*.ts", after: ["build", "early"] }), st("none", { run: "true {files}", files: "x/*.ts", after: [] })] })!.steps;
    const below = (...red: string[]) => ["says", "names", "none"].map((s) => redBelow(steps, s, new Set(red)));
    expect([below(), below("build"), below("gen"), below("lint"), below("early", "says")]).toEqual([
      [undefined, undefined, undefined], ["build", "build", undefined], ["gen", "gen", undefined], [undefined, undefined, undefined], [undefined, undefined, undefined],
    ]);
  });

  for (const [says, after, known] of [["says nothing", undefined, false], ["names it", ["build"], false], ["says []", [], true]] as const)
    test(`a file that ran after a red step ${says === "says []" ? "counts when its step says []" : `says nothing of the commit when its step ${says}`}: red without its tests' names, green without a record`, async () => {
      const step = unitStep(after ? { after: [...after] } : {}), r = repo({ "step.mjs": STEP, "types.txt": "", "test/a.test.ts": "// a\n", "test/b.test.ts": "// FAIL\n" }, { tests: { steps: [{ name: "build", run: "bun step.mjs build 0 3" }, step] } }), c = loadConfig(r.dir), files = ["test/a.test.ts", "test/b.test.ts"];
      const of = (x: Awaited<ReturnType<typeof runCachedTests>>) => x.units.filter((u) => u.step === "unit").map(({ unit, ok, tests, below, unproven }) => [unit, ok, tests, below, !!unproven]);
      const green = () => new Planner(c, r.dir).plan(c.tests!.steps[1]).units.map((u) => !!u.green);
      // In one run; "after": [] asks for no build.
      const one = await runCachedTests(c, r.dir, opts(r.log, { units: files, knownRed: false, everyUnit: true }));
      expect([of(one), green()]).toEqual(known ? [[[files[0], true, undefined, undefined, false], [files[1], false, ["t"], undefined, false]], [true, false]] : [[[files[0], true, undefined, "build", true], [files[1], false, null, "build", false]], [false, false]]);
      if (known) return;
      // The step was red in a run before this one, as in the verification of main, which runs step by step.
      const next = await runCachedTests(c, r.dir, opts(r.log, { steps: [c.tests!.steps[1]], units: files, knownRed: false, everyUnit: true, below: "build" }));
      expect([of(next), green()]).toEqual([[[files[0], true, undefined, "build", true], [files[1], false, null, "build", false]], [false, false]]);
      const alone = await runCachedTests(c, r.dir, opts(r.log, { steps: [c.tests!.steps[1]], units: files, knownRed: false, everyUnit: true }));
      expect([of(alone), green()]).toEqual([[[files[0], true, undefined, undefined, false], [files[1], false, ["t"], undefined, false]], [true, false]]);
    }, LIMIT);

  test("a question about a red test runs the build of its own commit, also with merge.gateWorktree true", async () => {
    const r = repo({ "step.mjs": STEP, "test/a.test.ts": "// a\n" }, { merge: { gateWorktree: true }, tests: { steps: [{ name: "build", run: "bun step.mjs build 0", inputs: ["step.mjs"] }, unitStep()] } }), c = loadConfig(r.dir), W = `${r.dir}-other`;
    git(r.dir, "worktree", "add", "-q", "--detach", W);
    expect((await runCachedTests(c, r.dir, opts(r.log))).code).toBe(0); // the build is green, in another worktree
    writeFileSync(join(W, "test/a.test.ts"), "// 2\n");
    const ran = async (extra: object) => (forgetRan(W), (await runCachedTests(c, W, opts(r.log, { units: ["test/a.test.ts"], ...extra }))).units.map((u) => u.step));
    expect([await ran({}), await ran({ noCache: true, knownRed: false })]).toEqual([["build", "unit"], ["build", "unit"]]);
  }, LIMIT);

  test("a step without files that is green elsewhere runs again where one that names it runs, once, with what it needs itself; one that nobody names does not", async () => {
    const step = (name: string, extra: object = {}) => ({ name, run: `bun step.mjs ${name} 0`, inputs: ["step.mjs"], ...extra });
    const steps = [step("gen"), step("build", { after: "gen" }), step("lint", { after: [] }), unitStep({ name: "use", after: ["build"] })];
    const r = repo({ "step.mjs": STEP, "test/a.test.ts": "// a\n", "test/b.test.ts": "// b\n" }, { tests: { steps } }), c = loadConfig(r.dir), W = `${r.dir}-other`;
    git(r.dir, "worktree", "add", "-q", "--detach", W);
    /** What a run in `dir` starts. */
    const ran = async (dir: string, extra: object = {}) => {
      writeFileSync(r.log, "");
      expect((await runCachedTests(c, dir, opts(r.log, extra))).code).toBe(0);
      return readFileSync(r.log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.files || x.ev === "start").map((x) => x.name ?? x.files.join(" ").replaceAll("./", ""));
    };
    const change = (text: string) => writeFileSync(join(W, "test/a.test.ts"), text), all = ["gen", "build", "lint", "test/a.test.ts test/b.test.ts"];
    expect([await ran(r.dir), await ran(W)]).toEqual([all, []]);
    change("// 2\n");
    expect(quickUnits(new Planner(c, W), c.tests!.steps, ["test/a.test.ts"])).toEqual({ units: [{ step: "gen", unit: "" }, { step: "build", unit: "" }, { step: "use", unit: "test/a.test.ts" }], rest: 0, long: [] });
    expect(cachePreview(new Planner(c, W), c.tests!.steps)).toMatchObject({ line: "gen to run (build needs what it makes), build to run (use needs what it makes), lint already green, use 1/2 files to run (1 already green on identical inputs)", toRun: 3 });
    expect(await ran(W)).toEqual(["gen", "build", "test/a.test.ts"]);
    change("// 3\n");
    expect(await ran(W)).toEqual(["test/a.test.ts"]);
    // merge.final needs one that is green, and its last run is not of this worktree; or it is.
    const needed = (dir: string, ...after: string[]) => [...neededHere(new Planner(c, dir), c.tests!.steps, undefined, after.length ? { after } : null)];
    expect([needed(W, "lint", "build"), needed(r.dir, "lint", "build")]).toEqual([[["lint", "merge.final needs what it makes"]], []]);
    forgetRan(W); // cleaned
    expect([needed(W), needed(W, "build")]).toEqual([[], [["build", "merge.final needs what it makes"], ["gen", "build needs what it makes"]]]);
    expect(await ran(W, { noCache: true })).toEqual(all);
    expect(needed(W, "lint", "build")).toEqual([]);
  }, LIMIT);

  test("a step without files joins the quick tests when what was measured says that it is short in this worktree: its time here, else the longest that is known", async () => {
    // How long each run took, oldest first; the tied file takes 60 s. "warm": where every step has run before; "here": the ticket's own worktree.
    const S = 1000, times: Record<string, { warm?: number[]; here?: number[] }> = {
      types: { warm: [10, 11, 10] },
      builds: { warm: [46, 1711, 59, 46] },
      "built-once": { warm: [1711, ...Array(11).fill(46)] }, // its cold run is not among the recent ones any more
      "short-here": { warm: [1711, 46], here: [40] },
      "long-here": { warm: [46, 46], here: [1164] },
      unknown: {},
      needed: { warm: [1711, 46] },
    };
    const names = Object.keys(times), steps = [...names.map((name) => ({ name, run: `bun step.mjs ${name} 0`, inputs: ["src.txt"], after: [] })), unitStep({ inputs: [], after: ["needed"] })];
    const r = repo({ "step.mjs": STEP, "src.txt": "1\n", "test/a.test.ts": "// a\n" }, { tests: { steps } }), c = loadConfig(r.dir), W = `${r.dir}-other`;
    git(r.dir, "worktree", "add", "-q", "--detach", W);
    const took = (dir: string, step: string, sec: number) => {
      const pl = new Planner(c, dir), u = pl.plan(c.tests!.steps.find((s) => s.name === step)!).units[0];
      if (!u.unit) ranStarts(dir, step);
      expect(pl.record(u, { at: new Date().toISOString(), ms: sec * S, worktree: dir, head: "", phase: "test", kind: "test" })).toBe(true);
      ranEnds(dir);
    };
    const quick = () => quickUnits(new Planner(c, W), c.tests!.steps, ["test/a.test.ts"]);
    for (const [name, t] of Object.entries(times)) for (const s of t.warm ?? []) took(r.dir, name, s);
    took(r.dir, "unit", 60);
    for (const [name, t] of Object.entries(times)) for (const s of t.here ?? []) took(W, name, s);
    put(W, { "src.txt": "2\n", "test/a.test.ts": "// 2\n" });
    expect(quick()).toEqual({ units: [...["types", "short-here", "needed"].map((step) => ({ step, unit: "" })), { step: "unit", unit: "test/a.test.ts" }], rest: 4, long: ["builds", "built-once", "long-here", "unknown"] });
    // Nothing of its own to test: no step is left out for its time.
    expect(quickUnits(new Planner(c, W), c.tests!.steps, [])).toEqual({ units: [], rest: 8, long: [] });
  }, LIMIT);
});

describe("a red test speaks against the steps that it builds on and that did not run for it", () => {
  const step = (name: string, extra: object = {}) => ({ name, run: `bun step.mjs ${name} 0`, inputs: ["step.mjs"], ...extra });
  /** What a run of test/a.test.ts, with this text, starts; every step without files is green in this worktree before the first. */
  const made = async () => {
    const steps = [step("gen"), step("build", { after: "gen" }), step("lint", { after: [] }), unitStep({ after: ["build"] })];
    const r = repo({ "step.mjs": STEP, "test/a.test.ts": "// a\n", "test/b.test.ts": "// b\n" }, { tests: { steps } }), c = loadConfig(r.dir);
    const started = () => readFileSync(r.log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.files || x.ev === "start").map((x) => x.name ?? x.files.join(" ").replaceAll("./", ""));
    const ran = async (text: string, how: (o: ReturnType<typeof opts>) => Promise<unknown> = (o) => runCachedTests(c, r.dir, o)) => {
      put(r.dir, { "test/a.test.ts": text });
      writeFileSync(r.log, "");
      await how(opts(r.log));
      return started();
    };
    expect(await ran("// a\n")).toEqual(["gen", "build", "lint", "test/a.test.ts test/b.test.ts"]);
    return { ...r, c, ran };
  };
  const only = ["test/a.test.ts"], all = ["gen", "build", ...only];

  test("they run again with it the next time, with what they need themselves, and then not until it is red without them again", async () => {
    const { ran } = await made();
    expect([await ran("// FAIL\n"), await ran("// FAIL\n"), await ran("// FAIL\n"), await ran("// 2\n"), await ran("// 3\n")]).toEqual([only, all, only, all, only]);
  }, LIMIT);

  test("also when only that file was asked for, by a run that knows of no other step", async () => {
    const { c, dir, log, ran } = await made(), one = () => runUnits(c, dir, c.tests!.steps, [{ step: "unit", unit: only[0], tests: null }], { phase: "pre", base: "HEAD", timeoutSec: 60, vars: { TC_LOG: log } }, { heavy: false });
    expect([await ran("// FAIL\n", one), await ran("// FAIL\n", one)]).toEqual([only, all]);
  }, LIMIT);

  test("not when main has the same red, nor after a time-out", async () => {
    const { c, dir, ran } = await made(), red = { step: "unit", unit: only[0], tests: ["t"], at: "", seen: "0123456789abcdef", why: "new" } as RedTest;
    const known = (o: ReturnType<typeof opts>) => runCachedTests(c, dir, { ...o, mainRed: [red] }), late = (o: ReturnType<typeof opts>) => runCachedTests(c, dir, { ...o, timeoutSec: 3 });
    expect([await ran("// FAIL\n", known), await ran("// SLEEP\n", late), await ran("// 2\n")]).toEqual([only, only, only]);
  }, LIMIT);
});

describe("runUnits: which of the files asked for are red", () => {
  const X = ["a", "b", "c", "d"], file = (x: string) => `test/${x}.test.ts`, plain = { run: "bun runner.mjs {files}" };
  const build = (run = "bun step.mjs build 0") => ({ name: "build", run, inputs: ["step.mjs", "src/**"] });
  /** 4 files, some with a text of their own. run: asks for these of them (and steps), and says what is red, how many files each start of the runner got, and how often a step without files ran. */
  const asked = (texts: Record<string, string>, o: { step?: object; first?: object[]; timeoutSec?: number } = {}) => {
    const r = repo({ "step.mjs": STEP, "src/z.ts": "1\n", ...Object.fromEntries(X.map((x) => [file(x), `// ${texts[x] ?? "ok"}\n`])) }, { tests: { steps: [...(o.first ?? []), unitStep(o.step)] } }), c = loadConfig(r.dir);
    const run = async (files = X, also: string[] = []) => {
      const units = [...also.map((step) => ({ step, unit: "", tests: null })), ...files.map((x) => ({ step: "unit", unit: file(x), tests: null }))];
      writeFileSync(r.log, "");
      const red = await runUnits(c, r.dir, c.tests!.steps, units, { phase: "pre", base: "HEAD", timeoutSec: o.timeoutSec ?? 60, vars: { TC_LOG: r.log } }, { heavy: false });
      const log = readFileSync(r.log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      return { red: red && red.map((u) => [u.unit ? u.unit.slice(5, 6) : u.step, u.tests, u.below]).sort(), runs: log.filter((x) => x.files).map((x) => x.files.length), builds: log.filter((x) => x.ev === "start").length };
    };
    return { ...r, run };
  };
  const each = (tests: string[] | null, below?: string) => X.map((x) => [x, tests, below]);

  for (const [says, texts, step] of [
    ["1 ends the runner before the report is written", { b: "DIES" }, {}], ["1 is red, and there is no report", { b: "FAIL" }, plain], ["they are red only together, and there is no report", { b: "SPOILT" }, plain],
    ["1 is red after its tests have passed", { b: "LATE" }, {}],
  ] as const)
    test(`a red run that names no test, as ${says}: every file is red, none by its name; one that is alone is`, async () => {
      const r = asked(texts, { step }), all = { red: each([]), runs: [4], builds: 0 };
      expect([await r.run(), await r.run()]).toEqual([all, all]); // nothing of it counts as green
      expect((await r.run(["b"])).red).toEqual("SPOILT" === texts.b ? [] : [["b", null, undefined]]);
      for (const tests of [null, ["t"], []]) expect(sameRed({ unit: file("b"), tests: [] }, tests)).toBe(false);
    }, LIMIT);

  test("a red run with a report: the names of the tests, and only the files that are not in it stay without a result", async () => {
    expect(await asked({ b: "FAIL", d: "NOLOAD" }).run()).toEqual({ red: [["b", ["t"], undefined], ["d", [], undefined]], runs: [4], builds: 0 });
    // The time limit: nothing is said of 4 files, whichever it was that did not end; the only one asked for is red by it.
    const r = asked({ b: "SLEEP" }, { timeoutSec: 3 });
    expect([(await r.run()).red, (await r.run(["b"])).red]).toEqual([null, [["b", [], undefined]]]);
  }, LIMIT);

  test("a red build: it runs once, and nothing is said of any file that it hides; asked for too, it keeps them from running", async () => {
    const r = asked({ b: "FAIL" }, { first: [build("bun step.mjs build 0 3")] });
    expect(await r.run(["b"])).toEqual({ red: [["b", null, "build"]], runs: [1], builds: 1 });
    expect(await r.run(X, ["build"])).toEqual({ red: [...each([], "build"), ["build", null, undefined]].sort(), runs: [], builds: 1 });
  }, LIMIT);

  test("a build that is red once hides the file, which then excuses nobody; on the next run it has its own red", async () => {
    const r = asked({ b: "FAIL" }, { first: [build("test -e built || { touch built; exit 3; }")] });
    expect([(await r.run(["b"])).red, (await r.run(["b"])).red]).toEqual([[["b", null, "build"]], [["b", ["t"], undefined]]]);
    for (const tests of [null, ["t"]]) expect(sameRed({ unit: file("b"), tests: null, below: "build" }, tests)).toBe(false);
  }, LIMIT);

  test("2 red steps, one on the other: with the first mended, the red of the second is its own and not that of main", async () => {
    const r = asked({}, { first: [build("grep -q 2 src/z.ts"), { name: "pack", run: "bun step.mjs pack 0 5", inputs: ["src/**"], after: "build" }] }), main = (await r.run([], ["build", "pack"])).red;
    put(r.dir, { "src/z.ts": "2\n" });
    expect([main, (await r.run([], ["build", "pack"])).red]).toEqual([[["build", null, undefined], ["pack", [], "build"]], [["pack", null, undefined]]]);
  }, LIMIT);
});

describe("the CLI", () => {
  const cli = (cwd: string, log: string, ...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, CLI, ...args], { cwd, env: { ...process.env, TC_LOG: log }, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test("vixtab test: through a heavy slot, progress lines, then everything green on identical inputs", () => {
    const r = repo({ "test/a.test.ts": "// ok\n" }, { tests: { steps: [unitStep()] } });
    const first = cli(r.dir, r.log, "test");
    expect(first.code).toBe(0);
    expect(first.out).toContain("::vixtab-step 1/1 unit");
    expect(first.out).toContain("unit: 1/1 files to run");
    const second = cli(r.dir, r.log, "test");
    expect(second.out).toContain("unit: all 1 files already green on identical inputs");
    expect(second.out).toMatch(/::vixtab-step-done unit \d+\.\d cached/);
    expect(cli(r.dir, r.log, "test", "--step", "nope").code).toBe(2);
    expect(r.ran()).toEqual([["test/a.test.ts"]]);
  }, LIMIT);

  test("vixtab test: a group shares its heavy slot's CPU grant, prefixes its steps' output, keeps protocol lines", () => {
    const steps = ["a", "b"].map((n) => ({ name: n, run: `bun step.mjs ${n} 500`, inputs: ["step.mjs"], group: "checks" }));
    const r = repo({ "step.mjs": STEP }, { heavy: { slots: 4, mem: "512M", cpus: 6 }, tests: { steps } });
    const p = Bun.spawnSync([process.execPath, CLI, "test"], { cwd: r.dir, env: { ...envWithoutCpus(), TC_LOG: r.log, TC_TALK: "1", VIXTAB_MACHINE_CPUS: "8" }, stdout: "pipe", stderr: "pipe" });
    const out = p.stdout.toString(), err = p.stderr.toString();
    expect(p.exitCode).toBe(0);
    expect(out).toContain("group checks: a, b at the same time, 3 of 6 CPUs each (VIXTAB_HEAVY_CPUS)");
    expect(out).toMatch(/\[a\] hello a\r?\n/);
    expect(out).toMatch(/(^|\n)::vixtab-step 1\/1 inner-b\r?\n/);
    expect(out).toMatch(/::vixtab-step-done a \d+\.\d ok/);
    expect(err).toContain("[b] warn b");
    expect(events(r.log).filter((x) => x.ev === "start").map((x) => x.cpus)).toEqual(["3", "3"]);
  }, LIMIT);

  test("vixtab test: a step reads its CPU grant in VIXTAB_HEAVY_CPUS with heavy.cpus declared; without, a stale value is removed", () => {
    const cpusJs = 'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.TC_LOG, (process.env.VIXTAB_HEAVY_CPUS ?? "none") + "\\n");\n';
    const heavy = { slots: 4, mem: "512M" };
    const tests = { steps: [{ name: "cpus", run: "bun cpus.mjs", inputs: ["cpus.mjs"] }] };
    const declared = repo({ "cpus.mjs": cpusJs }, { heavy: { ...heavy, cpus: 3 }, tests });
    const undeclared = repo({ "cpus.mjs": cpusJs }, { heavy, tests });
    const run = (r: { dir: string; log: string }) =>
      Bun.spawnSync([process.execPath, CLI, "test", "--no-cache"], { cwd: r.dir, env: { ...process.env, TC_LOG: r.log, VIXTAB_MACHINE_CPUS: "8", VIXTAB_HEAVY_CPUS: "7" }, stdout: "pipe", stderr: "pipe" }).exitCode;
    expect([run(declared), run(undeclared)]).toEqual([0, 0]);
    expect([readFileSync(declared.log, "utf8"), readFileSync(undeclared.log, "utf8")]).toEqual(["3\n", "none\n"]);
  }, LIMIT);

  test("vixtab cache run: green once ⇒ cached green with who and when; red is never cached; show and clear", () => {
    const r = repo({ "src/a.ts": "1\n", "lint.mjs": 'import { appendFileSync } from "node:fs"; appendFileSync(process.env.TC_LOG, "{\\"files\\":[\\"lint\\"]}\\n"); process.exit(process.env.TC_FAIL ? 1 : 0);\n' }, {});
    const run = (...extra: string[]) => cli(r.dir, r.log, "cache", "run", "--name", "lint", "--inputs", "src/**", "lint.mjs", "--step", "2/3", ...extra, "--", "bun", "lint.mjs");
    process.env.VIXTAB_PHASE = "locked"; // the green run is recorded with its ticket and phase
    process.env.VIXTAB_TICKET = "T-099";
    let first: ReturnType<typeof cli>;
    try {
      first = run();
    } finally {
      delete process.env.VIXTAB_PHASE;
      delete process.env.VIXTAB_TICKET;
    }
    expect(first.code).toBe(0);
    expect(first.out).toContain("::vixtab-step 2/3 lint");
    expect(first.out).toMatch(/::vixtab-step-done lint \d+\.\d ok/);
    const second = run();
    expect(second.code).toBe(0);
    expect(second.out).toMatch(/cached green: lint \(T-099 locked, \d+s ago\)/);
    expect(second.out).toMatch(/::vixtab-step-done lint \d+\.\d cached/);
    put(r.dir, { "src/a.ts": "2\n" });
    process.env.TC_FAIL = "1";
    try {
      expect(run().code).toBe(1);
      expect(run().code).toBe(1); // red is never cached: it runs again
    } finally {
      delete process.env.TC_FAIL;
    }
    expect(r.ran().length).toBe(3);
    const show = cli(r.dir, r.log, "cache", "show");
    expect(show.out).toContain("1 green record");
    expect(show.out).toContain("lint");
    expect(cli(r.dir, r.log, "cache", "clear").code).toBe(2);
    expect(cli(r.dir, r.log, "cache", "clear", "--name", "lint").out).toContain("removed 1 green record of lint");
    expect(cli(r.dir, r.log, "cache", "show").out).toContain("0 green records");
  }, LIMIT);
});
