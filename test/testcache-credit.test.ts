// What a test run proves (creditedUnits in src/core/testcache.ts) and the programs in the key (src/core/toolchain.ts): a file is
// recorded green only when the run's report shows it passed, never the file that made another one fail, and a new version
// of the runner runs everything again. The end-to-end tests use real `bun test` runs; nothing depends on the clock.
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { Located, Planner, creditedUnits, runCachedTests } from "../src/core/testcache.ts";
import { DEFAULT_RETRY, OutputWatch, timeoutRegex } from "../src/core/retry.ts";
import { Toolchain, answers, commandPrograms, isExecutable, programsChanged } from "../src/core/toolchain.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { WAIT } from "./temp.ts";
import { LIMIT } from "./wait.ts";

const CLI = join(import.meta.dir, "../src/cli.ts");
const root = mkdtempSync(join(tmpdir(), "vixtab-credit-")), bin = join(root, "bin");
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  mkdirSync(bin);
  const env: Record<string, string | undefined> = {
    VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined, VIXTAB_TEST_BATCH_CHARS: undefined,
    CLAUDECODE: undefined, BASH_ENV: undefined, PATH: `${bin}${delimiter}${process.env.PATH}`,
  };
  for (const [k, v] of Object.entries(env)) {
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
/** A committed repository with this step; `run` gives the exit code, the files that ran and the printed lines. */
function repo(files: Record<string, string>, step: object) {
  const dir = join(root, `r${++n}`), home = `${dir}.vixtab`;
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  put(dir, files);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  put(home, { "vixtab.config.json": JSON.stringify({ tests: { steps: [{ name: "unit", files: "test/*.test.ts", inputs: ["package.json"], ...step }] } }) });
  const c = loadConfig(dir);
  const todo = () => new Planner(c, dir).plan(c.tests!.steps[0]).units.filter((u) => !u.green).map((u) => u.unit);
  const run = async () => {
    const lines: string[] = [], ran = todo(), r = await runCachedTests(c, dir, { onLine: (l) => lines.push(l), heavy: false, toStderr: true });
    return { code: r.code, ran, units: r.units, text: lines.join("\n") };
  };
  return { dir, c, todo, run };
}
const BUN = { run: "bun test --reporter=junit --reporter-outfile={report} {files}" };
const [A, B, C] = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];

describe("creditedUnits", () => {
  const suite = (f: string, body = "") => `<testsuite name="${f}" file="${f}"><testcase name="t" file="${f}">${body}</testcase></testsuite>`;
  const xml = (...suites: string[]) => `<?xml version="1.0"?>\n<testsuites>${suites.join("")}</testsuites>\n`;
  const credit = (r: Partial<Parameters<typeof creditedUnits>[0]>) => {
    const x = creditedUnits({ code: 0, files: [A, B, C], root, ...r });
    return { units: [...x.units], absent: x.absent, why: x.why };
  };
  const fail = (text: string) => `<failure type="Error" message="late">${text}</failure>`;

  test("without a report the exit code decides", () => {
    expect(credit({})).toEqual({ units: [A, B, C], absent: [], why: null });
    expect(credit({ code: 1 })).toEqual({ units: [], absent: [], why: null });
    expect(credit({ files: [] })).toEqual({ units: [""], absent: [], why: null });
  });

  test("exit 0 credits the files the report names as passed, and does not answer for those it does not name", () => {
    expect(credit({ xml: xml(suite(A), suite(B), suite(C)) })).toEqual({ units: [A, B, C], absent: [], why: null });
    expect(credit({ xml: xml(suite(A)) })).toEqual({ units: [A], absent: [B, C], why: `its JUnit report has no test of ${B}, ${C}` });
    expect(credit({ xml: xml(suite(A), suite(B, fail("x")), suite(C)) })).toEqual({ units: [A, C], absent: [], why: "its JUnit report holds 1 failure" });
    expect(credit({ xml: null })).toEqual({ units: [], absent: [A, B, C], why: "it wrote no JUnit report" });
    expect(credit({ xml: xml(suite(A), suite(B), suite(C)).slice(0, -20) })).toEqual({ units: [], absent: [A, B, C], why: "its JUnit report is not complete" });
    expect(credit({ files: [], xml: null }).units).toEqual([]);
    expect(credit({ files: [], xml: xml() }).units).toEqual([]);
    expect(credit({ files: [], xml: xml(suite(A)) }).units).toEqual([""]);
  });

  test("a complete report whose tests name none of the files says no more than the exit code", () => {
    const nameless = xml('<testsuite name="pytest"><testcase classname="test.a" name="t"/></testsuite>');
    expect(credit({ xml: nameless })).toEqual({ units: [A, B, C], absent: [], why: null });
    expect(credit({ xml: nameless.slice(0, -20) }).units).toEqual([]);
    expect(credit({ xml: nameless, code: 1 }).units).toEqual([]);
    expect(credit({ xml: xml() })).toMatchObject({ units: [], absent: [A, B, C] }); // no test at all
  });

  test("a red run credits the files that passed, except one that an error points into", () => {
    const red = (text: string, more = {}) => credit({ code: 1, xml: xml(suite(A), suite(B), suite(C, fail(text))), ...more });
    expect(red("Error: late\n at test/c.test.ts:3:5").units).toEqual([A, B]);
    expect(red("Error: late\n at test/b.test.ts:3:5")).toEqual({ units: [A], absent: [], why: `an error of it points into ${B}` });
    expect(red(`Error: late\n at &lt;anonymous&gt; (${join(root, "test", "b.test.ts")}:3:5)`).units).toEqual([A]);
    expect(red("Error: late", { located: new Set([A]) }).units).toEqual([B]); // from the run's output
  });

  test("a red run whose report does not account for the red credits nothing", () => {
    const why = "it failed for a reason that its JUnit report does not hold";
    expect(credit({ code: 1, xml: xml(suite(A), suite(B), suite(C)) })).toEqual({ units: [], absent: [], why });
    expect(credit({ code: 1, xml: xml(suite(A), suite(B), suite(C, fail("x"))), counted: 1 }).units).toEqual([A, B]);
    expect(credit({ code: 1, xml: xml(suite(A), suite(B), suite(C, fail("x"))), counted: 2 })).toEqual({ units: [], absent: [], why });
    expect(credit({ code: 1, xml: xml(suite(A), suite(B), suite(C, fail("x"))), counted: 4, summed: true }).why).toBe(`${why} (several test summaries in the output were added up: a test that prints a test runner's output can be the cause)`);
    // A file that failed to load is not in the report, and is the failure too many.
    expect(credit({ code: 1, xml: xml(suite(A), suite(B)), counted: 1 }).units).toEqual([A, B]);
    expect(credit({ code: 1, xml: xml(suite(A), suite(B)), counted: 2 }).units).toEqual([]);
  });

  test("bun's errors outside a test: one is explained by a failure of the same summary that the report does not hold", () => {
    const red = (out: string, ...more: string[]) => {
      const w = new OutputWatch(timeoutRegex(DEFAULT_RETRY));
      for (const l of out.split("|")) w.push(l);
      return credit({ code: 1, xml: xml(suite(A), suite(C, fail("x")), ...more), counted: w.failures(), errors: w.errors(), summed: w.summed() }).units;
    };
    expect(red(" 1 pass| 2 fail| 1 error")).toEqual([A]); // b failed to load: a failure and an error
    expect(red(" 1 pass| 1 fail| 1 error")).toEqual([]); // b has no test, and a file that passed threw afterwards
    expect(red(" 2 pass| 3 fail| 2 errors", suite(B))).toEqual([]);
    expect(red(" 1 pass| 2 fail| 2 errors")).toEqual([]); // both
    expect(red(" 1 fail| 1 pass| 1 fail| 1 error")).toEqual([]); // the first failure is one that a test printed
    expect(red(" 1 error| 1 pass| 1 fail")).toEqual([A]); // a test printed that line
    expect(credit({ code: 1, xml: xml(suite(A), suite(B)), counted: 1, errors: [{ failed: 0, errors: 1 }] }).units).toEqual([]); // so here, c has no test
  });

  test("Located: a path with a line number, whatever its separators and colours; not a heading, not a longer name", () => {
    const at = (text: string) => {
      const l = new Located(["a.test.ts", A, "test/[id].test.ts"]);
      l.push(text);
      return [...l.files];
    };
    expect(at(`  at <anonymous> (${join(root, "test", "a.test.ts")}:2:60)`)).toEqual([A]);
    expect(at("\x1b[36mtest\\a.test.ts\x1b[2m:5:9\x1b[0m")).toEqual([A]);
    expect(at("test/[id].test.ts:1")).toEqual(["test/[id].test.ts"]);
    expect(at("test\\a.test.ts:")).toEqual([]);
    expect(at("test/aa.test.ts:4:1, at line:4")).toEqual([]);
  });
});

describe("real runs", () => {
  const log = join(root, "loads.log");
  /** A test file that notes each process that loads it. */
  const src = (name: string, body: string) =>
    `import { appendFileSync } from "node:fs";\nimport { expect, test } from "bun:test";\nappendFileSync(${JSON.stringify(log)}, \`\${process.pid} ${name}\\n\`);\n${body}\n`;
  const ok = (name: string) => src(name, `test("${name}", () => {});`);
  /** The files each process of the last run loaded, in order. */
  const loads = () => {
    const by = new Map<string, string>();
    for (const [pid, name] of (existsSync(log) ? readFileSync(log, "utf8") : "").split("\n").filter(Boolean).map((l) => l.split(" "))) by.set(pid, `${by.get(pid) ?? ""}${name}`);
    rmSync(log, { force: true });
    return [...by.values()];
  };

  test("process.exit(0) in one file hides no other: each file the report does not name runs again alone, and next time that file runs alone from the start", async () => {
    const r = repo({ "package.json": "{}", [A]: ok("a"), [B]: src("b", 'test("b", () => process.exit(0));'), [C]: src("c", 'test("c", () => expect(1).toBe(2));') }, BUN);
    const one = await r.run();
    expect([one.code !== 0, loads()]).toEqual([true, ["ab", "a", "b", "c"]]); // before: exit 0, and c green for good
    expect(one.text).toContain("(3 of 3 files run again, each alone: the run exited 0, but it wrote no JUnit report)");
    expect(one.text).toContain(`unit: 1 file exited 0 without a test in the JUnit report, so not recorded green: ${B}`);
    expect(one.units.map((u) => [u.unit, u.ok, !!u.unproven])).toEqual([[A, true, false], [B, true, true], [C, false, false]]);
    expect(r.todo()).toEqual([B, C]);
    put(r.dir, { [C]: ok("c"), [A]: `${ok("a")}// edited\n` });
    const two = await r.run();
    expect([two.code, loads()]).toEqual([0, ["ac", "b"]]);
    expect(two.units.map((u) => [u.unit, u.ok, !!u.unproven])).toEqual([[A, true, false], [B, true, true], [C, true, false]]);
    put(r.dir, { [B]: ok("b"), [C]: `${ok("c")}// edited\n` });
    expect([(await r.run()).code, loads(), r.todo()]).toEqual([0, ["c", "b"], []]);
    put(r.dir, { [B]: `${ok("b")}// edited\n`, [C]: ok("c // edited again") });
    expect([(await r.run()).code, loads().length]).toEqual([0, 1]); // it hides nothing any more: in one run with the others
  }, LIMIT);

  test("a file without a test runs alone once per content, then in the run with the others only; --no-cache asks again", async () => {
    const r = repo({ "package.json": "{}", [A]: ok("a"), [B]: src("b", ""), [C]: src("c", "") }, BUN);
    const one = await r.run();
    expect([one.code, loads(), r.todo()]).toEqual([0, ["abc", "b", "c"], [B, C]]);
    expect(one.text).toContain(`(2 of 3 files run again, each alone: the run exited 0, but its JUnit report has no test of ${B}, ${C})`);
    const two = await r.run(); // both in one run, which writes no report at all
    expect([two.code, loads()]).toEqual([0, ["bc"]]);
    expect(two.text).toContain(`unit: 2 files exited 0 without a test in the JUnit report, so not recorded green: ${B}, ${C}`);
    put(r.dir, { [A]: `${ok("a")}// edited\n`, [C]: `${src("c", "")}// edited\n` });
    expect([(await r.run()).code, loads()]).toEqual([0, ["abc", "c"]]);
    // As the verification of main runs: nothing is believed from before.
    const all = await runCachedTests(r.c, r.dir, { onLine: () => {}, heavy: false, toStderr: true, noCache: true, knownRed: false });
    expect([all.code, loads()]).toEqual([0, ["abc", "b", "c"]]);
    expect(all.units.map((u) => [u.unit, u.ok, !!u.unproven])).toEqual([[A, true, false], [B, true, true], [C, true, true]]);
  }, LIMIT);

  test("an error left behind by one file fails another: the file it came from runs again with it", async () => {
    const r = repo(
      {
        "package.json": "{}",
        [A]: ok("a"),
        // What a forgotten timer does, without its timing: the error is thrown while the test of the next file runs.
        [B]: src("b", 'test("b", () => void ((globalThis as any).late = () => setTimeout(() => { throw new Error("late"); }, 0)));'),
        [C]: src("c", 'test("c", async () => {\n  if (!(globalThis as any).late) return;\n  (globalThis as any).late();\n  await new Promise(() => {});\n});'),
      },
      BUN,
    );
    const one = await r.run();
    expect([one.code !== 0, loads()]).toEqual([true, ["abc"]]);
    expect(one.text).toContain(`(1 of 3 files of this red run recorded green: an error of it points into ${B})`);
    const two = await r.run(); // c alone would pass, and the error would be lost
    expect([two.code !== 0, loads()]).toEqual([true, ["bc"]]);
  }, LIMIT);

  /** Passes its test, then throws: bun counts an error and no failure, and its report holds the file as passed. */
  const throws = src("b", 'import { afterAll } from "bun:test";\ntest("b", () => {});\nafterAll(async () => {\n  setTimeout(() => { throw new Error("late"); }, 0);\n  await Bun.sleep(20);\n});');
  test("a file that throws after its tests, beside a red one: not recorded green, also when a test prints a red summary and a file has no test", async () => {
    const r = repo({ "package.json": "{}", [A]: ok("a"), [B]: throws, [C]: src("c", 'test("c", () => expect(1).toBe(2));') }, BUN);
    expect([(await r.run()).code !== 0, loads(), r.todo()]).toEqual([true, ["abc"], [A, B, C]]);
    put(r.dir, { [C]: ok("c") });
    expect([(await r.run()).code !== 0, r.todo()]).toEqual([true, [A, B, C]]);
    put(r.dir, { [A]: src("a", 'test("a", () => console.log(" 0 pass\\n 1 fail"));'), [C]: src("c", 'test("c", () => expect(1).toBe(2));'), "test/d.test.ts": src("d", "") });
    const all = await r.run();
    expect([all.code !== 0, r.todo()]).toEqual([true, [A, B, C, "test/d.test.ts"]]);
    expect(all.text).toContain("(several test summaries in the output were added up: a test that prints a test runner's output can be the cause)");
    put(r.dir, { [C]: src("c", "") }); // no failure of its own: the printed one does not explain the error
    expect([(await r.run()).code !== 0, r.todo()]).toEqual([true, [A, B, C, "test/d.test.ts"]]);
    loads();
  }, LIMIT);

  test("a file that throws after its tests, beside a timeout under load: the whole run is repeated and stays red", async () => {
    const once = join(root, "timed-out"), slow = src("a", `import { existsSync } from "node:fs";\ntest("a", async () => {\n  if (existsSync(${JSON.stringify(once)})) return;\n  appendFileSync(${JSON.stringify(once)}, "1");\n  await Bun.sleep(20_000);\n}, 300);`);
    const r = repo({ "package.json": "{}", [A]: slow, [B]: throws, [C]: ok("c") }, BUN), was = process.env.VIXTAB_RETRY_CPU;
    process.env.VIXTAB_RETRY_CPU = "95";
    try {
      const one = await r.run();
      expect([one.code !== 0, loads()]).toEqual([true, ["abc", "abc"]]);
      expect(one.text).toContain("(the retry repeats all 3 files of this run: it had an error outside its tests too)");
      expect(r.todo()).toEqual([A, B, C]);
    } finally {
      if (was === undefined) delete process.env.VIXTAB_RETRY_CPU;
      else process.env.VIXTAB_RETRY_CPU = was;
    }
  }, LIMIT);

  test("a file that fails to load takes nothing from the others", async () => {
    const r = repo({ "package.json": "{}", [A]: ok("a"), [B]: src("b", 'import { x } from "./missing";\ntest("b", () => x());'), [C]: ok("c") }, BUN);
    expect((await r.run()).code).not.toBe(0);
    expect(r.todo()).toEqual([B]);
  }, LIMIT);
});

describe("the programs of a command", () => {
  test("commandPrograms: the first word of each command, after its variables", () => {
    expect(commandPrograms("bun run typecheck && bun test {files} 2>&1 | tail -3")).toEqual(["bun", "tail"]);
    expect(commandPrograms(`A="x y" B=1 npx vitest run; (cargo test) || go test ./...`)).toEqual(["npx", "cargo", "go"]);
    expect(commandPrograms(`"C:/Program Files/nodejs/node" x.js`)).toEqual(["C:/Program Files/nodejs/node"]);
    expect(commandPrograms("$RUNNER {files} && {files}")).toEqual([]);
  });

  /** One vixtab command in `dir`, as a user starts it. */
  const vixtab = (dir: string, ...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, CLI, ...args], { cwd: dir, env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, text: `${r.stdout}${r.stderr}` };
  };
  const unixPath = (p: string) => p.replace(/\\/g, "/");
  const onPath = (name: string, text: string) => {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
    return join(bin, name);
  };

  test("a script on the PATH is never started by vixtab test --explain, vixtab test or the key of vixtab cache run", () => {
    const marker = join(root, "started"), work = `echo "$0 $*" >> "${unixPath(marker)}"\n`;
    onPath("deploy-x.sh", `#!/usr/bin/env bash\n${work}`);
    onPath("deploy-y", work); // no first line that names a shell
    onPath("run-all-x.cmd", `@echo started >> "${marker}"\r\n`);
    onPath("publish-x.ps1", `Add-Content "${marker}" started\n`);
    const names = ["deploy-x.sh", "deploy-y", "run-all-x.cmd", "publish-x.ps1"], line = `echo ok ${["", ...names, `"${unixPath(join(bin, "deploy-x.sh"))}"`].join(" || ")}`;
    const r = repo({ "package.json": "{}", [A]: "\n" }, { run: `${line} {files}` });
    const found = new Toolchain(r.dir).of(line);
    expect(found.map((p) => p.name)).toEqual(["echo", ...names, unixPath(join(bin, "deploy-x.sh"))]);
    expect(found.slice(1).every((p) => p.file && !p.version)).toBe(true); // the shell finds each, so each is in the key
    const explained = vixtab(r.dir, "test", "--explain");
    expect(explained.text).toContain(A);
    expect(explained.code).toBe(0);
    expect(vixtab(r.dir, "test").code).toBe(0);
    expect(vixtab(r.dir, "cache", "run", "--name", "x", "--", line).code).toBe(0);
    expect(vixtab(r.dir, "cache", "run", "--name", "x", "--", line).text).toContain("cached green: x");
    expect(existsSync(marker)).toBe(false);
  }, LIMIT);

  test("a script counts with its contents and its time: a changed one, or one written again, runs everything again", async () => {
    const file = onPath("runner-a", "#!/usr/bin/env bash\nexit 0 # 1\n"), at = new Date(1.7e12), r = repo({ "package.json": "{}", [A]: "\n", [B]: "\n" }, { run: "runner-a {files}" });
    utimesSync(file, at, at);
    expect((await r.run()).ran).toEqual([A, B]);
    expect(r.todo()).toEqual([]);
    onPath("runner-a", "#!/usr/bin/env bash\nexit 0 # 2\n");
    utimesSync(file, at, at); // the same size and time
    const pl = new Planner(r.c, r.dir), u = pl.plan(r.c.tests!.steps[0]).units[0];
    expect(pl.reason(u)).toMatchObject({ kind: "tools", text: "its command runs other programs than before: runner-a: another program file" });
    expect((await r.run()).ran).toEqual([A, B]);
    utimesSync(file, new Date(1.8e12), new Date(1.8e12)); // an upgraded npm launcher often has the contents it had
    expect(r.todo()).toEqual([A, B]);
  }, LIMIT);

  test("where a program is, is asked of the shell once per process, and again when anything in its way changed since", () => {
    const [front, W] = ["front", "at"].map((d) => (mkdirSync(join(root, "kept", d), { recursive: true }), join(root, "kept", d))), path = process.env.PATH;
    const script = (dir: string, name = "runner-k") => (writeFileSync(join(dir, name), "#!/usr/bin/env bash\nexit 0\n"), chmodSync(join(dir, name), 0o755), realpathSync(join(dir, name)));
    const shells = spyOn(Bun, "spawnSync"), was = [script(bin), script(bin, "runner-l")];
    /** How often a shell was started for this, and whether the program is the one in `dir` (null: in none). */
    const at = (line = "runner-k x", cwd = W) => {
      shells.mockClear();
      const file = new Toolchain(cwd).of(line)[0].file;
      return [shells.mock.calls.length, file ? file.split(" ").slice(0, -3).join(" ") : null];
    };
    try {
      process.env.PATH = `${front}${delimiter}${path}`;
      expect([at(), at()]).toEqual([[1, was[0]], [0, was[0]]]);
      expect([at("runner-l && runner-k"), at("runner-l && runner-k")]).toEqual([[1, was[1]], [0, was[1]]]); // only for the one not asked yet
      writeFileSync(join(front, "runner-k"), "no program\n"); // Git Bash goes by its first bytes, others by its mode
      expect([at(), at()]).toEqual([[1, was[0]], [0, was[0]]]);
      const nearer = script(front);
      expect([at(), at()]).toEqual([[1, nearer], [0, nearer]]);
      rmSync(nearer);
      expect(at()).toEqual([1, was[0]]);
      mkdirSync(join(front, "runner-k")); // a folder of that name is in no shell's way, but it is asked
      expect(at()).toEqual([1, was[0]]);
      process.env.PATH = path;
      expect([at(), at()]).toEqual([[1, was[0]], [0, was[0]]]);
      expect(at("runner-k", front)[0]).toBe(1); // another folder: the PATH may name one from there
      if (process.platform === "win32") {
        process.env.PATH = `"${front}"${delimiter}${path}`; // quotes around a folder, which Git Bash takes off
        rmSync(join(front, "runner-k"), { recursive: true });
        expect([at(), at()]).toEqual([[1, was[0]], [0, was[0]]]);
        script(front);
        expect([at(), at()]).toEqual([[1, nearer], [0, nearer]]);
        process.env.PATH = path;
      }
      rmSync(was[0]);
      expect([at(), at()]).toEqual([[1, null], [1, null]]); // not found: nothing is kept
      process.env.BASH_ENV = join(root, "kept", "no-such-file");
      expect([at("runner-l")[0], at("runner-l")[0]]).toEqual([1, 1]); // a script that every shell reads first may define anything
    } finally {
      process.env.PATH = path;
      delete process.env.BASH_ENV;
      shells.mockRestore();
    }
  }, LIMIT);

  test("isExecutable: by the first bytes, not by the name", () => {
    const is = (name: string, text: string) => isExecutable(onPath(name, text));
    expect(isExecutable(realpathSync(process.execPath))).toBe(true);
    expect(is("script.exe", "#!/usr/bin/env bash\nexit 0\n")).toBe(false);
    expect(is("mz", `MZ=1\n${"echo $MZ\n".repeat(50)}`)).toBe(false);
    expect(is("empty", "")).toBe(false);
  });

  describe("an executable", () => {
    // A real program that does what the file `says` tells it: the version it prints (a proxy such as rustup's cargo prints that
    // of another program), "wait" or "flood" for one that ignores --version. It notes each start in `log`.
    const says = join(root, "says"), log = join(root, "log"), exe = join(bin, process.platform === "win32" ? "runner-b.exe" : "runner-b");
    const starts = () => readFileSync(log, "utf8").split("\n").filter((l) => l === "--version").length;
    beforeAll(() => {
      const src = join(root, "runner-b.ts");
      writeFileSync(src, `import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");
const says = readFileSync(${JSON.stringify(says)}, "utf8");
${WAIT}
if (says === "wait") await waitWhile(() => true);
while (says === "flood") process.stdout.write("x".repeat(10_000));
if (process.argv[2] === "--version") console.log(says);
`);
      const r = Bun.spawnSync([process.execPath, "build", "--compile", src, "--outfile", exe], { cwd: root, env: process.env, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`${r.stdout}${r.stderr}`);
    }, LIMIT);
    beforeEach(() => {
      writeFileSync(log, "");
      answers.clear(); // each test starts as a new vixtab command
    });

    test("is asked for its version once per vixtab command, also with many steps; another version runs everything again", () => {
      writeFileSync(says, "1.4.5");
      const step = (name: string) => ({ name, files: "test/*.test.ts", inputs: ["package.json"], run: "runner-b {files}" });
      const r = repo({ "package.json": "{}", [A]: "\n", [B]: "\n" }, step("one"));
      put(`${r.dir}.vixtab`, { "vixtab.config.json": JSON.stringify({ tests: { steps: ["one", "two", "three"].map(step) } }) });
      expect(vixtab(r.dir, "test").code).toBe(0);
      expect(starts()).toBe(1);
      vixtab(r.dir, "test", "--explain");
      expect(starts()).toBe(2);
      // A command that plans more than once (a merge: before its turn and under the lock).
      for (let i = 0; i < 2; i++) expect(new Toolchain(r.dir).of("runner-b x")[0].version).toBe("1.4.5");
      expect(starts()).toBe(3);
      writeFileSync(says, "1.4.6"); // the program itself is the same file
      expect(vixtab(r.dir, "test", "--explain").text).toContain("runner-b 1.4.5 → 1.4.6");
    }, LIMIT);

    test("that gives no answer is stopped and asked once, not by every later command; another file of it is asked again", () => {
      for (const how of ["wait", "flood"]) {
        const memory = join(root, `memory-${how}`), W = join(root, "elsewhere");
        const ask = (answerMs?: number) => (answers.clear(), new Toolchain(W, { memory, answerMs }).of("runner-b x")[0]);
        mkdirSync(W, { recursive: true });
        utimesSync(exe, new Date(1.6e12), new Date(1.6e12));
        writeFileSync(says, how);
        // Only the one that waits needs the limit.
        const first = ask(how === "wait" ? 200 : undefined);
        expect(first).toMatchObject({ name: "runner-b", version: "" });
        expect(first.file).not.toBe("");
        writeFileSync(says, "1.4.5");
        expect(ask()).toEqual(first);
        utimesSync(exe, new Date(1.7e12), new Date(1.7e12));
        expect(ask().version).toBe("1.4.5");
      }
    }, LIMIT);
  });

  test("a program of the worktree is not started for its version; an unknown one or a builtin has none", () => {
    const dir = join(root, "w"), ran = join(root, "ran");
    put(dir, { "tool.sh": `#!/usr/bin/env bash\ntouch "${ran.replace(/\\/g, "/")}"\n` });
    chmodSync(join(dir, "tool.sh"), 0o755);
    const none = (name: string) => ({ name, version: "", file: "" }), inside = `${dir.replace(/\\/g, "/")}/tool.sh`;
    expect(new Toolchain(dir).of(`./tool.sh && "${inside}" && no-such-program-x; cd sub`)).toEqual([none("./tool.sh"), none(inside), none("no-such-program-x"), none("cd")]);
    expect(existsSync(ran)).toBe(false);
  }, LIMIT);

  test("programsChanged names what changed", () => {
    const p = (version: string, file = "f") => [{ name: "bun", version, file }];
    expect(programsChanged(p("1.4.5"), p("1.4.5"))).toBeNull();
    expect(programsChanged(p("1.4.5\nmore"), p("1.4.6\nmore"))).toBe("bun 1.4.5 → 1.4.6");
    expect(programsChanged(p("1.4.5"), p("1.4.5", "g"))).toBe("bun: another program file");
  });
});

test("a file alone in a run without a report: a run that could not start or was ended by a signal gives no result of its own ([]), any other red code is the file's (null)", async () => {
  // 255: what PHP, Perl and `exit -1` end with when a test is red.
  const r = repo({ [A]: "", "code.ts": 'process.exit(Number(await Bun.file("code").text()));', code: "1" }, { files: A, run: `${JSON.stringify(process.execPath.replace(/\\/g, "/"))} code.ts {files}` });
  const tests: Record<string, unknown> = {};
  for (const code of [1, 126, 127, 128, 129, 137, 139, 192, 193, 255]) {
    writeFileSync(join(r.dir, "code"), String(code));
    const x = await r.run();
    tests[code] = x.units.map((u) => [x.code, u.ok, u.tests]);
  }
  const own = (code: number) => [[code, false, null]], none = (code: number) => [[code, false, []]];
  expect(tests).toEqual({ 1: own(1), 126: none(126), 127: none(127), 128: own(128), 129: none(129), 137: none(137), 139: none(139), 192: none(192), 193: own(193), 255: own(255) });
});
