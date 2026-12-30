// Observed dependencies (src/core/observe.ts, tests.steps[].observe): the tracer in real bun and node test runs, the observed
// keys and their variants, isolation, --explain, and the pure parts (detectRunner, readTraces, isolation, traceEnv, the config).
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type Config, loadConfig, parseTests } from "../src/core/config.ts";
import { detectRunner, ensureTracer, observedStep, readTraces, traceEnv } from "../src/core/observe.ts";
import { Planner, explainTests, isolation, runCachedTests } from "../src/core/testcache.ts";
import { depsWarnings, observeWarnings, suggestDeps, suggestLines } from "../src/core/teststats.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-observe-"));
const saved: Record<string, string | undefined> = {};
const ENV = {
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined,
  VIXTAB_TEST_BATCH_CHARS: undefined, VIXTAB_OBSERVE_ISOLATE: undefined,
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
let n = 0;
/** A repository with these files committed, its project folder next to it with this config. */
function repo(files: Record<string, string>, config: object): string {
  const dir = join(root, `r${++n}`);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  put(dir, { "package.json": '{ "name": "fx", "type": "module" }\n', ...files });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  put(join(root, `r${n}.vixtab`), { "vixtab.config.json": JSON.stringify({ heavy: { slots: 4, mem: "2G" }, ...config }) });
  return dir;
}
const BUN_STEP = { name: "unit", run: "bun test --timeout=600000 --reporter=junit --reporter-outfile={report} {files}", files: "test/**/*.test.ts", observe: true };
const run = async (dir: string, o: { env?: Record<string, string>; noCache?: boolean } = {}) => {
  const lines: string[] = [];
  const r = await runCachedTests(loadConfig(dir), dir, { onLine: (l) => lines.push(l), heavy: false, env: o.env ?? {}, noCache: o.noCache });
  return { ...r, lines };
};
const explain = (dir: string) => explainTests(loadConfig(dir), dir);
const used = (dir: string, unit: string) => new Planner(loadConfig(dir), dir).lastUsed({ step: "unit", unit });

/** A small CLI whose commands load different modules, read a data file or list a folder; tests that run it or import a module. */
const CLI_FILES = {
  "src/cli.ts": 'const cmd = process.argv[2];\nif (cmd === "a") (await import("./cmd/a.ts")).run();\nelse if (cmd === "b") (await import("./cmd/b.ts")).run();\n',
  "src/cmd/a.ts":
    'import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nimport { shout } from "../lib/shared.ts";\n' +
    'export const run = () => console.log(shout(readFileSync(join(import.meta.dir, "..", "..", "data", "a.txt"), "utf8").trim()));\n',
  "src/cmd/b.ts":
    'import { readdirSync } from "node:fs";\nimport { join } from "node:path";\n' +
    'export const run = () => console.log(`b ${readdirSync(join(import.meta.dir, "..", "..", "data", "dir")).length}`);\n',
  "src/lib/shared.ts": "export const shout = (s: string) => s.toUpperCase();\n",
  "src/unused.ts": "export const unused = 1;\n",
  "data/a.txt": "hello\n",
  "data/dir/one.txt": "1\n",
  "test/a.test.ts":
    'import { expect, test } from "bun:test";\nimport { join } from "node:path";\ntest("a", () => {\n' +
    '  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "a"]);\n' +
    '  expect(r.stdout.toString()).toBe("HELLO\\n");\n  expect(r.stderr.toString()).toBe("");\n});\n',
  "test/b.test.ts":
    'import { expect, test } from "bun:test";\nimport { join } from "node:path";\ntest("b", () => {\n' +
    '  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "b"]);\n' +
    '  expect(r.stdout.toString().trim()).toMatch(/^b \\d+$/);\n});\n',
  "test/c.test.ts":
    'import { expect, test } from "bun:test";\nimport { existsSync } from "node:fs";\nimport { shout } from "../src/lib/shared.ts";\n' +
    'test("c", () => {\n  expect(shout("x")).toBe("X");\n  expect(existsSync("data/flag")).toBe(false);\n});\n',
};
const noneWouldRun = ["unit: 0/3 files would run (3 already green on identical inputs)", "  observed (bun): 3 of 3 files have an observed set"];
const oneRuns = (unit: string, why: string) => [
  `unit: 1/3 files would run (2 already green on identical inputs): 1 through files they used (${why.split(" (")[0]})`, `  ${unit}: ${why}`, "  observed (bun): 3 of 3 files have an observed set",
];

describe("real bun test runs", () => {
  test("a traced run inside a traced run of another project (vixtab testing itself) records the same: each tracer wraps fs and spawn itself", async () => {
    const dir = repo(CLI_FILES, { tests: { steps: [BUN_STEP] } }), outer = join(root, `outer-${n}`);
    mkdirSync(join(outer, "trace"), { recursive: true });
    // The outer run's tracer, of another store and another worktree, loaded first in every process of the inner run.
    const env = traceEnv(ensureTracer(join(outer, "store")), { dir: join(outer, "trace"), root: join(outer, "tree"), unit: null }, {});
    expect((await run(dir, { env })).code).toBe(0);
    expect(used(dir, "test/a.test.ts")).toEqual(["data/a.txt", "src/cli.ts", "src/cmd/a.ts", "src/lib/shared.ts", "test/a.test.ts"]);
    expect(used(dir, "test/b.test.ts")).toEqual(["data/dir/", "src/cli.ts", "src/cmd/b.ts", "test/b.test.ts"]);
    expect(used(dir, "test/c.test.ts")).toEqual(["data/flag", "src/lib/shared.ts", "test/c.test.ts"]);
  }, LIMIT);

  test("a test that runs a CLI depends on what that run loaded, read and listed — files traced inside one batch", async () => {
    const dir = repo(CLI_FILES, { tests: { steps: [BUN_STEP] } });
    const first = await run(dir);
    expect(first.code).toBe(0);
    expect(first.lines).toContain("  observed: each file traced inside its batch (the runner's start time is not known yet: this run measures it)");
    // Each file got what it and the CLI it ran used, not what the other files of its batch used.
    expect(used(dir, "test/a.test.ts")).toEqual(["data/a.txt", "src/cli.ts", "src/cmd/a.ts", "src/lib/shared.ts", "test/a.test.ts"]);
    expect(used(dir, "test/b.test.ts")).toEqual(["data/dir/", "src/cli.ts", "src/cmd/b.ts", "test/b.test.ts"]);
    expect(used(dir, "test/c.test.ts")).toEqual(["data/flag", "src/lib/shared.ts", "test/c.test.ts"]);

    put(dir, { "src/unused.ts": "export const unused = 2;\n" }); // loaded by nobody: everything stays green
    expect(explain(dir)).toEqual(noneWouldRun);
    put(dir, { "src/cmd/b.ts": 'export const run = () => console.log("b 0");\n' });
    expect(explain(dir)).toEqual(oneRuns("test/b.test.ts", "src/cmd/b.ts changed (used by the test or a process it ran)"));
    git(dir, "checkout", "-q", "src/cmd/b.ts");
    put(dir, { "data/dir/two.txt": "2\n" });
    expect(explain(dir)).toEqual(oneRuns("test/b.test.ts", "data/dir/ listing changed (listed by the test or a process it ran)"));
    rmSync(join(dir, "data", "dir", "two.txt"));
    put(dir, { "data/flag": "" });
    expect(explain(dir)).toEqual(oneRuns("test/c.test.ts", "data/flag added (looked up by the test or a process it ran)"));
    rmSync(join(dir, "data", "flag"));
    rmSync(join(dir, "data", "a.txt"));
    expect(explain(dir)).toEqual(oneRuns("test/a.test.ts", "data/a.txt removed (used by the test or a process it ran)"));
    git(dir, "checkout", "-q", "data/a.txt");
    expect(explain(dir)).toEqual(noneWouldRun);

    // A changed module that one file's CLI run loaded: only that file runs, and the new contents become a second variant.
    put(dir, { "src/lib/shared.ts": "export const shout = (s: string) => s.toUpperCase() + '';\n" });
    const again = await run(dir);
    expect([again.code, again.ran, again.cached]).toEqual([0, 2, 1]);
    git(dir, "checkout", "-q", "src/lib/shared.ts");
    expect(explain(dir)).toEqual(noneWouldRun); // the first variant still matches the old contents
  }, LIMIT);

  test("isolation: each file in a runner process of its own, with its own report", async () => {
    const pid = (k: number) => `import { appendFileSync } from "node:fs";\nimport { test } from "bun:test";\ntest("p${k}", () => appendFileSync(process.env.PIDS!, process.pid + "\\n"));\n`;
    const dir = repo({ "test/p1.test.ts": pid(1), "test/p2.test.ts": pid(2), "test/p3.test.ts": pid(3) }, { tests: { steps: [BUN_STEP] } });
    const pids = join(root, `pids-${n}`);
    process.env.VIXTAB_OBSERVE_ISOLATE = "1";
    try {
      const r = await run(dir, { env: { PIDS: pids } });
      expect(r.code).toBe(0);
      expect(r.lines).toContain("  observed: one process per file (VIXTAB_OBSERVE_ISOLATE=1)");
      expect(new Set(readFileSync(pids, "utf8").trim().split("\n")).size).toBe(3);
      const reports = git(dir, "rev-parse", "--path-format=absolute", "--git-path", "vixtab").trim();
      expect([1, 2, 3].map((k) => existsSync(join(reports, `test-report-unit-${k}.xml`)))).toEqual([true, true, true]);
      for (const k of [1, 2, 3]) expect(used(dir, `test/p${k}.test.ts`)).toEqual([`test/p${k}.test.ts`]);
      process.env.VIXTAB_OBSERVE_ISOLATE = "0";
      writeFileSync(pids, "");
      expect((await run(dir, { env: { PIDS: pids }, noCache: true })).lines).toContain("  observed: each file traced inside its batch (VIXTAB_OBSERVE_ISOLATE=0)");
      expect(new Set(readFileSync(pids, "utf8").trim().split("\n")).size).toBe(1);
    } finally {
      delete process.env.VIXTAB_OBSERVE_ISOLATE;
    }
  }, LIMIT);

  test("a module loaded once in a batch counts for every file that imports it, with what its top level read", async () => {
    const mods = Object.fromEntries(Array.from({ length: 9 }, (_, k) => [`src/m${k}.ts`, `export const m${k} = ${k};\n`]));
    const dir = repo(
      {
        ...mods,
        "src/top.ts": 'import { readFileSync } from "node:fs";\nexport const top = readFileSync("data/top.txt", "utf8");\n',
        "src/all.ts": `${Object.keys(mods).map((p, k) => `export { m${k} } from "./${p.slice(4)}";`).join("\n")}\nexport { top } from "./top.ts";\n`,
        "data/top.txt": "top\n",
        "test/all.test.ts": 'import { expect, test } from "bun:test";\nimport { m3, top } from "../src/all.ts";\ntest("all", () => expect(m3 + top).toBe("3top\\n"));\n',
        "test/one.test.ts": 'import { expect, test } from "bun:test";\nimport { top } from "../src/top.ts";\ntest("one", () => expect(top).toBe("top\\n"));\n',
      },
      { tests: { steps: [BUN_STEP] } },
    );
    expect((await run(dir)).code).toBe(0);
    // one.test.ts ran after all.test.ts in the same process: src/top.ts was cached, its read still counts for one.test.ts.
    expect(used(dir, "test/one.test.ts")).toEqual(["data/top.txt", "src/top.ts", "test/one.test.ts"]);
    const lines = explain(dir);
    expect(lines).toContain("  test/all.test.ts used 11 of 11 source files (it or the CLI it spawns loads almost everything): load commands lazily to make its reruns smaller");
    put(dir, { "data/top.txt": "TOP\n" });
    expect(explain(dir).slice(0, 3)).toEqual([
      "unit: 2/2 files would run (0 already green on identical inputs): 2 through files they used (data/top.txt changed)",
      "  test/all.test.ts: data/top.txt changed (used by the test or a process it ran)",
      "  test/one.test.ts: data/top.txt changed (used by the test or a process it ran)",
    ]);
  }, LIMIT);

  test("BUN_OPTIONS already set is kept, and the tracer changes no output", async () => {
    const dir = repo(
      { ...CLI_FILES, "pre.ts": "(globalThis as any).__mine = 7;\n", "test/c.test.ts": 'import { expect, test } from "bun:test";\ntest("pre", () => expect((globalThis as any).__mine).toBe(7));\n' },
      { tests: { steps: [BUN_STEP] } },
    );
    const r = await run(dir, { env: { BUN_OPTIONS: `--preload=${join(dir, "pre.ts").replace(/\\/g, "/")}` } });
    expect(r.code).toBe(0); // c.test.ts needs pre.ts, a.test.ts an empty stderr from the traced CLI
    expect(used(dir, "test/c.test.ts")).toEqual(["test/c.test.ts"]);
    // The CLI prints the same bytes with and without the tracer.
    const t = ensureTracer(join(root, "store-out")), trace = join(root, `trace-out-${n}`);
    mkdirSync(trace, { recursive: true });
    const cli = (env: Record<string, string | undefined>) => {
      const p = Bun.spawnSync([process.execPath, join(dir, "src", "cli.ts"), "a"], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
      return [p.exitCode, p.stdout.toString(), p.stderr.toString()];
    };
    const plain = cli(process.env);
    expect(cli({ ...process.env, ...traceEnv(t, { dir: trace, root: dir, unit: "test/a.test.ts" }, process.env) })).toEqual(plain);
    expect(plain).toEqual([0, "HELLO\n", ""]);
    expect(readTraces(trace, ["test/a.test.ts"]).units.get("test/a.test.ts")).toEqual({ ok: false, why: "no traced process loaded it (its runner is not traced, or did not get that far)" });
  }, LIMIT);

  test("tracing credits only a file its own run proves passed: one its JUnit report does not name gets no observed set", async () => {
    // bun loads test/e.test.ts (the tracer sees it) and exits 0, but e has no test, so the report does not name it.
    const dir = repo(
      {
        "src/x.ts": "export const x = 1;\n",
        "test/a.test.ts": 'import { expect, test } from "bun:test";\nimport { x } from "../src/x.ts";\ntest("a", () => expect(x).toBe(1));\n',
        "test/e.test.ts": 'import { x } from "../src/x.ts";\nexport const e = x;\n',
      },
      { tests: { steps: [BUN_STEP] } },
    );
    const r = await run(dir, { env: { VIXTAB_OBSERVE_ISOLATE: "0" } });
    expect(r.code).toBe(0);
    expect(r.lines).toContain("unit: 1 file exited 0 without a test in the JUnit report, so not recorded green: test/e.test.ts");
    expect(used(dir, "test/a.test.ts")).toContain("src/x.ts");
    expect(used(dir, "test/e.test.ts")).toBeNull();
  }, LIMIT);

  test("no trace ⇒ the static key: a file that starts bun without the tracer keeps the static rules", async () => {
    const keep = Object.fromEntries(["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
    const dir = repo(
      {
        ...CLI_FILES,
        "test/c.test.ts":
          'import { expect, test } from "bun:test";\nimport { join } from "node:path";\ntest("stripped", () => {\n' +
          `  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "a"], { env: ${JSON.stringify(keep)} });\n` +
          '  expect(r.stdout.toString()).toBe("HELLO\\n");\n});\n',
      },
      { tests: { steps: [BUN_STEP] } },
    );
    const r = await run(dir);
    expect(r.code).toBe(0);
    expect(r.lines).toContain("  (1 green file without an observed set, kept on the static rules — test/c.test.ts: it started bun without the tracer (an environment without it))");
    expect(used(dir, "test/c.test.ts")).toBeNull();
    put(dir, { "src/unused.ts": "export const unused = 2;\n" });
    expect(explain(dir).slice(0, 2)).toEqual([
      // The file to run has no observed set: the summary of a static step (no deps entry made it run).
      "unit: 1/3 files would run (2 already green on identical inputs)",
      "  test/c.test.ts: src/unused.ts changed (wide — starts processes: Bun.spawnSync in test/c.test.ts; +1 more)",
    ]);
  }, LIMIT);

  test("deps stay in the key; --explain says which files ran only through deps and what tracing covers", async () => {
    const dir = repo(CLI_FILES, { tests: { steps: [{ ...BUN_STEP, deps: { "test/**": ["src/**"] } }] } });
    expect((await run(dir)).code).toBe(0);
    put(dir, { "src/unused.ts": "export const unused = 2;\n" });
    const deps = 'src/unused.ts changed (through deps "test/**" → "src/**"; the tracer saw no use of it)';
    expect(explain(dir)).toEqual([
      'unit: 3/3 files would run (0 already green on identical inputs): 3 through deps "test/**" → "src/**" (src/unused.ts changed; the tracer saw none of them use it)',
      `  test/a.test.ts: ${deps}`,
      `  test/b.test.ts: ${deps}`,
      `  test/c.test.ts: ${deps}`,
      "  observed (bun): 3 of 3 files have an observed set",
      '  deps "test/**" → "src/**" (5 files): the 3 files with an observed set used 4 of them (keep the entry: tracing is experimental and can miss a use)',
    ]);
    // --suggest-deps: every file of the entry has an observed set; the entry stays, as the tracer can miss a use.
    const [s] = suggestDeps(loadConfig(dir), dir);
    expect([s.observed, s.targets.map((t) => [t.glob, t.verdict, t.refs.length, t.why]), s.deps, s.changed]).toEqual([
      3,
      [["src/**", "covered", 3, "kept: tracing saw 3 of its 3 files use it at run time, but tracing is experimental and can miss a use"]],
      { "test/**": ["src/**"] },
      false,
    ]);
    expect(suggestLines([s]).slice(1, 3)).toEqual([
      "  observed: 3 of 3 files have an observed set (what they used at run time counts as a reference)",
      '  "test/**" → "src/**": kept: tracing saw 3 of its 3 files use it at run time, but tracing is experimental and can miss a use',
    ]);
    expect(depsWarnings(loadConfig(dir), dir)).toEqual([]);
  }, LIMIT);

  test("off unless observe is true: no trace, the static rules, and a record written while it was on makes no file green", async () => {
    // The CLI's import has no extension: bun does not tell the tracer, so the set of test/a.test.ts misses src/util.ts.
    const files = {
      "src/cli.ts": 'import { v } from "./util";\nconsole.log(v);\n',
      "src/util.ts": "export const v = 1;\n",
      "test/a.test.ts":
        'import { expect, test } from "bun:test";\ntest("a", () => {\n' +
        '  expect(Bun.spawnSync([process.execPath, "src/cli.ts"]).stdout.toString()).toBe("1\\n");\n});\n',
    };
    const { observe: _, ...plain } = BUN_STEP;
    const dir = repo(files, { tests: { steps: [BUN_STEP] } }), config = join(root, `r${n}.vixtab`, "vixtab.config.json");
    expect((await run(dir)).code).toBe(0);
    expect(used(dir, "test/a.test.ts")).toContain("src/cli.ts"); // an observed set exists
    put(dir, { "src/util.ts": "export const v = 2;\n" }); // the test is red now
    for (const observe of [undefined, "auto", false]) {
      writeFileSync(config, JSON.stringify({ tests: { steps: [{ ...plain, ...(observe === undefined ? {} : { observe }) }] } }));
      const lines = explain(dir);
      expect(lines[0]).toStartWith("unit: 1/1 files would run");
      expect(lines.join("\n")).not.toContain("observed set");
      const r = await run(dir);
      expect([r.code !== 0, r.ran, r.lines.filter((l) => l.includes("observed"))]).toEqual([true, 1, []]);
    }
    // Green on the static rules, unchanged: not run again; any change of the tree runs this wide file.
    put(dir, { "src/util.ts": "export const v = 1;\n", "src/new.ts": "1\n" });
    expect((await run(dir)).code).toBe(0);
    expect((await run(dir)).cached).toBe(1);
    put(dir, { "src/new.ts": "2\n" });
    expect(explain(dir)[1]).toStartWith("  test/a.test.ts: src/new.ts changed (wide — ");
  }, LIMIT);

  test.skipIf(!Bun.which("node"))("node --test: each file in its own node process, traced through NODE_OPTIONS", async () => {
    const dir = repo(
      {
        "src/a.mjs": 'import { b } from "./b.mjs";\nexport const a = () => b() + 1;\n',
        "src/b.mjs": "export const b = () => 1;\n",
        "src/c.mjs": "export const c = 3;\n",
        "test/a.test.mjs": 'import test from "node:test";\nimport assert from "node:assert";\nimport { a } from "../src/a.mjs";\ntest("a", () => assert.equal(a(), 2));\n',
        "test/c.test.mjs": 'import test from "node:test";\nimport assert from "node:assert";\nimport { c } from "../src/c.mjs";\ntest("c", () => assert.equal(c, 3));\n',
      },
      { tests: { steps: [{ name: "unit", run: "node --test --test-timeout=600000 {files}", files: "test/**/*.test.mjs", observe: true }] } },
    );
    const r = await run(dir);
    expect(r.code).toBe(0);
    expect(used(dir, "test/a.test.mjs")).toEqual(["src/a.mjs", "src/b.mjs", "test/a.test.mjs"]);
    expect(used(dir, "test/c.test.mjs")).toEqual(["src/c.mjs", "test/c.test.mjs"]);
  }, LIMIT);
});

describe("pure parts", () => {
  test("detectRunner: bun, node, package scripts, vitest and jest, unknown", () => {
    const scripts = { test: "bun test", unit: "vitest run", t2: "node --test", wrap: "npm run t2" };
    const cases: [string, ReturnType<typeof detectRunner>][] = [
      ["bun test {files}", "bun"],
      ["bun test --timeout=30000 --reporter=junit --reporter-outfile={report} {files}", "bun"],
      ["bun scripts/run.ts {files}", "bun"],
      ["bun run test {files}", "bun"],
      ["bun run unit {files}", "vitest"],
      ["node --test {files}", "node"],
      ["NODE_ENV=test node --test {files}", "node"],
      ["npm test -- {files}", "bun"],
      ["npm run wrap -- {files}", "node"],
      ["npx vitest run {files}", "vitest"],
      ["bunx jest {files}", "jest"],
      ["pnpm exec jest {files}", "jest"],
      ["bun run typecheck && bun test {files}", "bun"],
      ["cargo test", null],
      ["go test ./...", null],
      ["make test", null],
    ];
    for (const [cmd, want] of cases) expect([cmd, detectRunner(cmd, scripts)]).toEqual([cmd, want]);
    expect(observedStep({ files: ["t/**"], run: "bun test {files}" }, {})).toEqual({ on: false, runner: "bun" });
    expect(observedStep({ files: ["t/**"], run: "bun test {files}", observe: "auto" }, {})).toEqual({ on: false, runner: "bun" });
    expect(observedStep({ files: ["t/**"], run: "bun test {files}", observe: true }, {})).toEqual({ on: true, runner: "bun" });
    expect(observedStep({ files: ["t/**"], run: "npx vitest {files}" }, {})).toEqual({ on: false, runner: "vitest" });
    expect(observedStep({ files: ["t/**"], run: "npx vitest {files}", observe: true }, {})).toEqual({ on: true, runner: "vitest" });
    expect(observedStep({ files: ["t/**"], run: "bun test {files}", observe: false }, {})).toEqual({ on: false, runner: "bun" });
    expect(observedStep({ files: null, run: "bun test", observe: true }, {})).toEqual({ on: false, runner: "bun" });
  });

  test("readTraces: per-file sets through entries, child pids, a shell in between, common lines, edges; untrusted files", () => {
    const dir = join(root, "traces");
    mkdirSync(dir, { recursive: true });
    const file = (name: string, head: string, lines: string[]) => writeFileSync(join(dir, `${name}.trace`), [`#vixtab-trace 1\t${head}`, ...lines, ""].join("\n"));
    file("runner", "multi\t100\t1", [
      "m\t\tsetup.ts\t", // before any test file: common to all
      "s\t\tt/b.ts\t", // the runner finding its test files: not a use of t/b.ts by t/a.ts
      "m\tt/a.ts\tt/a.ts\t",
      "t\tt/a.ts\t250\t",
      "m\tt/a.ts\tsrc/x.ts\tt/a.ts",
      "r\tt/a.ts\tdata/x.txt\tsrc/x.ts", // src/x.ts's top level read it
      "c\tt/a.ts\t200\t",
      "c\tt/a.ts\t300\t", // a shell: its bun child has ppid 300
      "m\tt/b.ts\tt/b.ts\t",
      "m\tt/b.ts\tsrc/x.ts\tt/b.ts", // cached: gets data/x.txt through the edge
      "s\tt/b.ts\tflag\tt/b.ts",
      "m\tt/c.ts\tt/c.ts\t",
      "x\tt/c.ts\tbun\t",
    ]);
    file("child", "multi\t200\t100", ["m\t\tsrc/cli.ts\t", "d\t\tdata\tsrc/cli.ts"]);
    file("grandchild", "multi\t400\t300", ["r\t\tdata/y.txt\t"]);
    writeFileSync(join(dir, "junk.trace"), "not a trace\nm\tt/a.ts\tnope\t\n");
    const r = readTraces(dir, ["t/a.ts", "t/b.ts", "t/c.ts", "t/d.ts"]);
    const set = (u: string) => {
      const x = r.units.get(u)!;
      return x.ok ? { files: [...x.set.files].sort(), stats: [...x.set.stats].sort(), dirs: [...x.set.dirs].sort() } : x.why;
    };
    expect(set("t/a.ts")).toEqual({ files: ["data/x.txt", "data/y.txt", "setup.ts", "src/cli.ts", "src/x.ts", "t/a.ts"], stats: [], dirs: ["data"] });
    expect(set("t/b.ts")).toEqual({ files: ["data/x.txt", "setup.ts", "src/x.ts", "t/b.ts"], stats: ["flag"], dirs: [] });
    expect(set("t/c.ts")).toBe("it started bun without the tracer (an environment without it)");
    expect(set("t/d.ts")).toBe("no traced process loaded it (its runner is not traced, or did not get that far)");
    expect(r.startMs).toBe(250);
    expect(readTraces(join(root, "no-such-dir"), ["t/a.ts"]).units.get("t/a.ts")!.ok).toBe(false);
  });

  test("isolation: one process per file only while the extra starts stay within 10 % of the expected time", () => {
    expect(isolation(46, 4, 2_880_000, 400, "")).toEqual({ isolate: true, why: "42 more starts of 0.4s = ~17s, within 10 % of ~48m" });
    expect(isolation(300, 1, 2_000, 150, "").isolate).toBe(false);
    expect(isolation(300, 1, 2_000, 150, "").why).toBe("one process per file would add ~45s (299 more starts of 0.1s), over 10 % of ~2s");
    expect(isolation(10, 2, 60_000, null, "")).toEqual({ isolate: false, why: "the runner's start time is not known yet: this run measures it" });
    expect(isolation(10, 2, null, 300, "")).toEqual({ isolate: false, why: "no run time known yet" });
    expect(isolation(1, 1, null, null, "")).toEqual({ isolate: true, why: "1 file" });
    expect(isolation(10, 2, 1, 9999, "1")).toEqual({ isolate: true, why: "VIXTAB_OBSERVE_ISOLATE=1" });
    expect(isolation(10, 2, 9e9, 1, "0")).toEqual({ isolate: false, why: "VIXTAB_OBSERVE_ISOLATE=0" });
  });

  test("traceEnv appends to BUN_OPTIONS and NODE_OPTIONS, never twice, and quotes a path with spaces", () => {
    const t = { file: "/home/a b/store/tracer/vixtab-trace-1-abc.mjs", VAR: "VIXTAB_TRACE_abc" };
    const e = traceEnv(t, { dir: "/d", root: "/w", unit: null }, { BUN_OPTIONS: "--smol", NODE_OPTIONS: "--max-old-space-size=100" });
    expect(e.BUN_OPTIONS).toBe('--smol "--preload=/home/a b/store/tracer/vixtab-trace-1-abc.mjs"');
    expect(e.NODE_OPTIONS).toMatch(/^--max-old-space-size=100 --import=file:\/\/.*\/home\/a%20b\/store\/tracer\/vixtab-trace-1-abc\.mjs$/);
    expect(JSON.parse(e.VIXTAB_TRACE_abc)).toEqual({ dir: "/d", root: "/w", unit: null });
    expect(traceEnv(t, { dir: "/d", root: "/w", unit: "t/a.ts" }, e).BUN_OPTIONS).toBe(e.BUN_OPTIONS);
    expect(traceEnv({ ...t, file: "/s/vixtab-trace-1-abc.mjs" }, { dir: "/d", root: "/w", unit: null }, {}).BUN_OPTIONS).toBe("--preload=/s/vixtab-trace-1-abc.mjs");
  });

  test("doctor and the daily hint name a step that turned observing on", () => {
    const c = (observe?: boolean | "auto") => ({ tests: parseTests({ steps: [{ name: "unit", run: "bun test {files}", files: "test/**", observe }] }) }) as Config;
    expect(observeWarnings(c(true))).toEqual([
      'unit: "observe": true is experimental — a use the tracer does not see can leave a test that should run skipped as green; remove it for the static rules, or run vixtab test --no-cache before you rely on a green result',
    ]);
    for (const off of [undefined, "auto", false] as const) expect(observeWarnings(c(off))).toEqual([]);
  });

  test('config: observe is true, false or "auto"', () => {
    const step = (observe: unknown) => parseTests({ steps: [{ name: "unit", run: "bun test {files}", files: "test/**", observe }] })!.steps[0];
    expect(step(true).observe).toBe(true);
    expect(step(false).observe).toBe(false);
    expect(step("auto").observe).toBe("auto");
    expect(step(undefined).observe).toBeUndefined();
    expect(() => step("yes")).toThrow('tests.steps[0].observe must be true, false or "auto", got "yes"');
  });

  test("the tracer file is written once per store and loads in bun", () => {
    const store = join(root, "store-tracer");
    const t = ensureTracer(store);
    expect(t.file).toMatch(/\/tracer\/vixtab-trace-1-[0-9a-f]{10}\.mjs$/);
    const before = readFileSync(t.file, "utf8");
    appendFileSync(t.file, "// edited\n");
    expect(readFileSync(ensureTracer(store).file, "utf8")).toBe(before);
    const p = Bun.spawnSync([process.execPath, "-e", "console.log(1)"], { env: { ...process.env, BUN_OPTIONS: `--preload=${t.file}` }, stdout: "pipe", stderr: "pipe" });
    expect([p.exitCode, p.stdout.toString(), p.stderr.toString()]).toEqual([0, "1\n", ""]);
  });
});
