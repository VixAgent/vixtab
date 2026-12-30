// Test files in no test step (src/core/testcache.ts uncoveredTestFiles): the default names, the folder restriction,
// tests.testFiles, the off switch, "!" in step files, and the line in `vixtab test --explain` / `vixtab test`.
import { afterAll, describe, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, parseTests, type Config } from "../src/core/config.ts";
import { explainTests, runCachedTests, uncoveredLine, uncoveredTestFiles } from "../src/core/testcache.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-uncovered-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const cfg = (tests: object): Config => ({ tests: parseTests(tests) }) as Config;
const step = (name: string, files?: string | string[]) => ({ name, run: files ? "echo {files}" : "echo", ...(files ? { files } : {}) });
const tree = (...files: string[]) => ({ files });

describe("uncoveredTestFiles", () => {
  test("default names: a file no step matches is reported, a covered one is not", () => {
    const c = cfg({ steps: [step("a", ["test/a.test.ts"]), step("b", ["test/b.test.ts"])] });
    expect(uncoveredTestFiles(c, tree("test/a.test.ts", "test/b.test.ts", "test/merge-train.test.ts", "src/x.ts"))).toEqual(["test/merge-train.test.ts"]);
  });
  test("a catch-all step covers everything, with ! exclusions the excluded file is uncovered again", () => {
    const all = cfg({ steps: [step("rest", ["test/**/*.test.ts"])] });
    expect(uncoveredTestFiles(all, tree("test/a.test.ts", "test/sub/b.test.ts"))).toEqual([]);
    const excl = cfg({ steps: [step("a", ["test/**/*.test.ts", "!test/slow.test.ts"])] });
    expect(uncoveredTestFiles(excl, tree("test/a.test.ts", "test/slow.test.ts"))).toEqual(["test/slow.test.ts"]);
    const two = cfg({ steps: [step("a", ["test/**/*.test.ts", "!test/slow.test.ts"]), step("slow", "test/slow.test.ts")] });
    expect(uncoveredTestFiles(two, tree("test/a.test.ts", "test/slow.test.ts"))).toEqual([]);
  });
  test("every default name", () => {
    const c = cfg({ steps: [step("a", "t/x.test.ts")] });
    const names = ["t/a.spec.js", "t/a_test.go", "t/test_a.py", "t/a_test.py", "t/tests/a.rs"];
    expect(uncoveredTestFiles(c, tree("t/x.test.ts", ...names, "t/readme.md"))).toEqual([...names].sort());
  });
  test("default names only count in folders where a step's files match something", () => {
    const c = cfg({ steps: [step("a", "test/a.test.ts")] });
    expect(uncoveredTestFiles(c, tree("test/a.test.ts", "test/b.test.ts", "test/sub/c.test.ts", "tools/x.test.ts", "fixtures/y.spec.ts"))).toEqual(["test/b.test.ts", "test/sub/c.test.ts"]);
  });
  test("steps without files give no folders: nothing is reported", () => {
    expect(uncoveredTestFiles(cfg({ steps: [step("all")] }), tree("test/a.test.ts"))).toEqual([]);
    expect(uncoveredTestFiles({ tests: null } as Config, tree("test/a.test.ts"))).toEqual([]);
  });
  test("tests.testFiles replaces the names and the folder restriction; [] turns the check off", () => {
    const c = cfg({ steps: [step("a", "test/a.test.ts")], testFiles: ["check/**/*.sh"] });
    expect(uncoveredTestFiles(c, tree("test/a.test.ts", "test/b.test.ts", "check/one.sh", "other/two.sh"))).toEqual(["check/one.sh"]);
    expect(uncoveredTestFiles(cfg({ steps: [step("a", "test/a.test.ts")], testFiles: [] }), tree("test/a.test.ts", "test/b.test.ts"))).toEqual([]);
    expect(() => parseTests({ steps: [step("a", "x")], testFiles: 3 })).toThrow();
  });
});

describe("uncoveredLine", () => {
  test("one file, many files, more than 10", () => {
    expect(uncoveredLine([])).toBe("");
    expect(uncoveredLine(["test/m.test.ts"])).toStartWith("tests: 1 test file in no step — test/m.test.ts (add it to a step's files");
    const many = Array.from({ length: 12 }, (_, i) => `t/${i}.test.ts`);
    const l = uncoveredLine(many);
    expect(l).toStartWith("tests: 12 test files in no step — t/0.test.ts");
    expect(l).toContain("t/9.test.ts, … and 2 more (add them");
    expect(l).not.toContain("t/10.test.ts");
  });
});

describe("vixtab test with a file in no step", () => {
  const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
  let n = 0;
  const project = (steps: object[]) => {
    const dir = join(root, `p${++n}`);
    for (const [p, t] of Object.entries({ "test/a.test.ts": "1\n", "test/b.test.ts": "1\n", "test/c.test.ts": "1\n" })) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), t);
    }
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "init");
    const home = join(root, `p${n}.vixtab`);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "vixtab.config.json"), JSON.stringify({ heavy: { slots: 4, mem: "512M" }, tests: { steps } }));
    return dir;
  };
  const run = { echo: process.platform === "win32" ? "echo {files}" : "echo {files}" };

  test("--explain and the run print the line; a catch-all step removes it; the run still passes", async () => {
    const dir = project([
      { name: "one", run: run.echo, files: ["test/a.test.ts"] },
      { name: "two", run: run.echo, files: ["test/b.test.ts"] },
    ]);
    const c = loadConfig(dir);
    expect(explainTests(c, dir)[0]).toStartWith("tests: 1 test file in no step — test/c.test.ts");
    const lines: string[] = [];
    const r = await runCachedTests(c, dir, { onLine: (l: string) => lines.push(l), heavy: false, env: {} });
    expect(r.code).toBe(0);
    expect(lines.filter((l) => l.startsWith("tests: 1 test file in no step"))).toHaveLength(1);
    const quiet: string[] = [];
    await runCachedTests(c, dir, { onLine: (l: string) => quiet.push(l), heavy: false, env: {}, uncovered: false });
    expect(quiet.some((l) => l.includes("in no step"))).toBe(false);

    const fixed = project([
      { name: "one", run: run.echo, files: ["test/a.test.ts"] },
      { name: "rest", run: run.echo, files: ["test/**/*.test.ts", "!test/a.test.ts"] },
    ]);
    expect(explainTests(loadConfig(fixed), fixed).some((l) => l.includes("in no step"))).toBe(false);
  }, LIMIT);
});
