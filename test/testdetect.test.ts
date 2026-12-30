// The tests steps vixtab init writes (src/core/testdetect.ts): one temporary repository per runner, no runner is started; then
// init itself (the config, what it prints, --test, an existing config) and vixtab doctor's hint.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadConfig, parseTests } from "../src/core/config.ts";
import { Tree, explainTests, globMatcher } from "../src/core/testcache.ts";
import { type DetectedStep, detectSetup, detectTests, detectionLines, stepsHint } from "../src/core/testdetect.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-detect-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ENV: Record<string, string | undefined> = {
  ...process.env,
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"),
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_HOME: undefined,
  VIXTAB_REPO: undefined,
  VIXTAB_LOCKS: undefined,
  VIXTAB_TICKET: undefined,
};
const CLI = resolve(import.meta.dir, "..", "src", "cli.ts");
const sh = (cwd: string, ...cmd: string[]) => {
  const r = Bun.spawnSync(cmd, { cwd, env: ENV, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
};

let n = 0;
/** A folder with these files; git: a repository (they stay untracked: a new project before its first commit). */
function repo(files: Record<string, string>, git = true): string {
  const dir = join(root, `r${++n}`);
  mkdirSync(dir, { recursive: true });
  if (git) expect(sh(dir, "git", "init", "-q", "-b", "main").code).toBe(0);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}
const pkg = (o: object) => JSON.stringify({ name: "demo", ...o });
/** The detection of a project with these files, its steps checked by the config parser. git: the file list comes from git. */
function detect(files: Record<string, string>, git = false) {
  const dir = repo(files, git), list = Object.keys(files).sort();
  const tree = git ? new Tree(dir) : { files: list, set: new Set(list) };
  const d = detectTests(dir, tree), steps = d.found.map((f) => f.step);
  if (steps.length) expect(parseTests({ steps })!.steps.map((s) => s.name)).toEqual(steps.map((s) => s.name));
  return { ...d, steps, units: (s: DetectedStep) => tree.files.filter(globMatcher(s.files!)) };
}

const BUN = "bun test --reporter=junit --reporter-outfile={report} {files}";
const VITEST = "vitest run --reporter=default --reporter=junit --outputFile={report} {files}";

describe("bun", () => {
  test("a lockfile and a test file: the step, per file, split auto, no deps", () => {
    const d = detect({ "bun.lock": "{}\n", "a.test.ts": "// a\n" });
    expect(d.steps).toEqual([{ name: "unit", run: BUN, files: ["**/*.test.ts"], inputs: ["bun.lock"], split: "auto" }]);
    expect(d.found[0].from).toBe("bun (bun.lock, 1 test file)");
    expect(d.none).toBeNull();
    expect(d.units(d.steps[0])).toEqual(["a.test.ts"]);
  });
  test("a glob per kind of test file; inputs: the configs that exist, bunfig's preload, snapshots; ignored files do not count", () => {
    const d = detect({
      ".gitignore": "node_modules/\n", "node_modules/x/x.test.js": "", "bun.lockb": "", "package.json": pkg({ scripts: { test: "bun test --timeout=9000" } }),
      "tsconfig.json": "{}", "tsconfig.base.json": "{}", "bunfig.toml": '[test]\npreload = ["./test/setup.ts", "happy-dom"]\n', "test/setup.ts": "",
      "test/a.test.ts": "", "src/b.spec.tsx": "", "src/c_test.ts": "", "test/__snapshots__/a.test.ts.snap": "", "src/latest.ts": "",
    }, true);
    expect(d.steps[0].files).toEqual(["**/*.spec.tsx", "**/*.test.ts", "**/*_test.ts"]);
    expect(d.steps[0].inputs).toEqual(["bun.lockb", "package.json", "tsconfig.base.json", "tsconfig.json", "bunfig.toml", "test/setup.ts", "**/__snapshots__/**"]);
    expect(d.units(d.steps[0])).toEqual(["src/b.spec.tsx", "src/c_test.ts", "test/a.test.ts"]);
    expect(d.found[0].from).toBe('bun (package.json runs "bun test --timeout=9000", 3 test files)');
  });
  test("bunfig's test root is where the globs start", () => {
    const d = detect({ "bun.lock": "", "bunfig.toml": '[test]\nroot = "./unit"\n', "unit/a.test.ts": "", "other/b.test.ts": "" });
    expect(d.steps[0].files).toEqual(["unit/**/*.test.ts"]);
  });
  test("Playwright's files are left out: their folder, or the file next to others", () => {
    const pw = 'import { test } from "@playwright/test";\n';
    const d = detect({ "bun.lock": "", "src/a.spec.ts": "", "src/page.spec.ts": pw, "e2e/x.spec.ts": pw, "e2e/deep/y.spec.ts": pw });
    expect(d.steps[0].files).toEqual(["**/*.spec.ts", "!e2e/**", "!src/page.spec.ts"]);
    expect(d.units(d.steps[0])).toEqual(["src/a.spec.ts"]);
    expect(d.found[0].from).toBe("bun (bun.lock, 1 test file, 3 test files of Playwright left out)");
  });
});

describe("vitest", () => {
  test("a dependency, with bun's lockfile: vitest, not bun test; the configs and the files they name are inputs", () => {
    const d = detect({
      "bun.lock": "", "package.json": pkg({ devDependencies: { vitest: "^4.0.0" } }), "vitest.config.ts": 'export default { test: { setupFiles: ["./test/setup.ts"] } };\n',
      "vite.config.mts": "", "test/setup.ts": "", "src/a.test.ts": "", "src/b_test.ts": "",
    });
    expect(d.steps).toEqual([
      { name: "unit", run: `bunx ${VITEST}`, files: ["**/*.test.ts"], inputs: ["bun.lock", "package.json", "vite.config.mts", "vitest.config.ts", "test/setup.ts"], split: "auto" },
    ]);
    expect(d.found[0].from).toBe("vitest (package.json, 1 test file)");
  });
  test("started through the lockfile's package manager", () => {
    const run = (lock: string | null) => detect({ ...(lock ? { [lock]: "" } : {}), "package.json": pkg({ devDependencies: { vitest: "*" } }), "a.test.js": "" }).steps[0].run;
    expect(run("pnpm-lock.yaml")).toBe(`pnpm exec ${VITEST}`);
    expect(run("yarn.lock")).toBe(`yarn ${VITEST}`);
    expect(run("package-lock.json")).toBe(`npx ${VITEST}`);
    expect(run(null)).toBe(`npx ${VITEST}`);
  });
  test("the test script decides over the dependencies", () => {
    expect(detect({ "bun.lock": "", "package.json": pkg({ scripts: { test: "bun test" }, devDependencies: { vitest: "*" } }), "a.test.ts": "" }).steps[0].run).toBe(BUN);
    expect(detect({ "package.json": pkg({ scripts: { test: "vitest run" }, devDependencies: { vitest: "*", jest: "*" } }), "a.test.ts": "" }).steps[0].run).toBe(`npx ${VITEST}`);
  });
});

describe("cargo", () => {
  test("a crate, a workspace, a broken manifest: one unit keyed on every file, never split", () => {
    expect(detect({ "Cargo.toml": '[package]\nname = "a"\n', "Cargo.lock": "" }).steps).toEqual([{ name: "cargo", run: "cargo test" }]);
    const w = detect({ "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n' });
    expect(w.steps).toEqual([{ name: "cargo", run: "cargo test --workspace" }]);
    expect([w.found[0].from, w.none]).toEqual(["cargo (Cargo.toml, a workspace)", null]);
    expect(detect({ "Cargo.toml": "[package\n" }).steps[0].run).toBe("cargo test");
  });
  test("next to bun: both steps; next to jest: cargo's, and why the others have none", () => {
    expect(detect({ "Cargo.toml": "", "bun.lock": "", "a.test.ts": "" }).steps.map((s) => s.name)).toEqual(["unit", "cargo"]);
    const j = detect({ "Cargo.toml": "", "package.json": pkg({ devDependencies: { jest: "*" } }), "a.test.js": "" });
    expect([j.steps.map((s) => s.name), j.none]).toEqual([["cargo"], "jest (package.json)"]);
  });
});

describe("no step", () => {
  const none = (files: Record<string, string>) => {
    const d = detect(files);
    expect(d.steps).toEqual([]);
    return d.none;
  };
  test("another runner, a script that names none or 2, no test files, nothing", () => {
    expect(none({ "bun.lock": "", "package.json": pkg({ devDependencies: { jest: "*" } }), "a.test.js": "" })).toBe("jest (package.json)");
    expect(none({ "package.json": pkg({ scripts: { test: "node --test" } }), "a.test.js": "" })).toBe("node --test (package.json)");
    expect(none({ "bun.lock": "", "package.json": pkg({ scripts: { test: "turbo run test" } }), "a.test.ts": "" })).toBe('package.json runs "turbo run test", which names no runner');
    expect(none({ "bun.lock": "", "package.json": pkg({ scripts: { test: "bun test:all" } }), "a.test.ts": "" })).toContain("names no runner");
    expect(none({ "package.json": pkg({ scripts: { test: "bun test && vitest run" } }), "a.test.ts": "" })).toStartWith("bun and vitest in one script");
    expect(none({ "bun.lock": "", "src/x.ts": "" })).toBe("bun, but no test files yet");
    expect(none({ "bun.lock": "", "package.json": "{", "a.test.ts": "" })).toBe("package.json: invalid JSON");
    expect(none({ "pytest.ini": "", "tests/test_a.py": "" })).toBe("no bun, vitest or cargo tests found");
  });
  test("npm's placeholder script is no script", () => {
    expect(detect({ "bun.lock": "", "package.json": pkg({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }), "a.test.ts": "" }).steps[0].run).toBe(BUN);
  });
  test("the line says how to add one", () => {
    expect(detectionLines({ found: [], none: "jest (package.json)" })).toEqual([
      '  tests  : no step written (jest (package.json)); to add one to the config: "tests": { "steps": [{ "name": "unit", "run": "<test command>" }] } (README: Incremental tests)',
    ]);
  });
});

test("setup: the install command of the lockfile; none without a JS lockfile", () => {
  const of = (...files: string[]) => detectSetup({ set: new Set(files) })?.run ?? "";
  expect(["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"].map((l) => of("package.json", l))).toEqual([
    "bun install --frozen-lockfile", "bun install --frozen-lockfile", "npm ci", "pnpm install --frozen-lockfile", "yarn install --frozen-lockfile",
  ]);
  expect([of("package.json"), of("Cargo.toml", "Cargo.lock")]).toEqual(["", ""]);
});

describe("vixtab init", () => {
  const init = (dir: string, ...args: string[]) => {
    const r = sh(dir, process.execPath, CLI, "init", ...args), file = join(`${dir}.vixtab`, "vixtab.config.json");
    expect(r.code).toBe(0);
    return { out: r.out, file, cfg: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null };
  };
  test("writes the step and prints it; vixtab test --explain lists it; a second init changes nothing", () => {
    const dir = repo({ "bun.lock": "{}\n", "a.test.ts": "// a\n" }), r = init(dir);
    expect(r.cfg.test).toBe("");
    expect(r.cfg.setup).toBe("bun install --frozen-lockfile");
    expect(r.out).toContain("  setup  : bun install --frozen-lockfile   (bun.lock)");
    expect(r.cfg.tests.steps).toEqual([{ name: "unit", run: BUN, files: ["**/*.test.ts"], inputs: ["bun.lock"], split: "auto" }]);
    expect(r.out).toContain('  tests  : bun (bun.lock, 1 test file) ⇒ step "unit": vixtab test and the merge gate run it\n');
    expect(r.out).toContain(`  step   : ${JSON.stringify(r.cfg.tests.steps[0])}\n`);
    expect(explainTests(loadConfig(dir), dir).join("\n")).toContain("unit: 1/1 files would run");
    writeFileSync(r.file, '{ "branch": "main", "test": "mine" }\n');
    const again = init(dir);
    expect(again.cfg).toEqual({ branch: "main", test: "mine" });
    expect(again.out).not.toContain("  tests  :");
  }, LIMIT);
  test("--test: the command as before, nothing detected", () => {
    const r = init(repo({ "bun.lock": "{}\n", "a.test.ts": "// a\n" }), "--test", "make check");
    expect([r.cfg.test, r.cfg.tests]).toEqual(["make check", undefined]);
    expect(r.out).not.toContain("  tests  :");
  }, LIMIT);
});

describe("vixtab doctor's hint", () => {
  const dir = repo({ "bun.lock": "", "a.test.ts": "" });
  const c = { repo: dir, configFile: "/home/vixtab.config.json", test: "bun run lint && bun test", tests: null };
  test("a config with a test command and no steps: the step init would write", () => {
    const h = stepsHint(c)!;
    expect(h.detail).toStartWith('no "tests" steps, so any change runs all the tests again; vixtab init would write {"name":"unit"');
    expect(h.detail).toContain(JSON.stringify(detectTests(dir).found[0].step));
    expect(h.fix).toContain('it replaces "test": "bun run lint && bun test"');
    expect(stepsHint({ ...c, test: "" })!.detail).toContain("the merge gate has no default");
  });
  test("none with steps, without a config file, or when nothing is detected", () => {
    expect(stepsHint({ ...c, tests: parseTests({ steps: [{ name: "a", run: "x" }] }) })).toBeNull();
    expect(stepsHint({ ...c, configFile: null })).toBeNull();
    expect(stepsHint({ ...c, repo: repo({ "README.md": "" }) })).toBeNull();
  }, LIMIT);
});
