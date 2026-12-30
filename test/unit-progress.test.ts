// A test step's progress file by file (src/core/unitprogress.ts, src/core/testcache.ts): the file count follows the paths the
// runner prints, the rest follows the files' recorded times, and bun test under CLAUDECODE=1 runs without it so that it prints
// every path, its output passed on as bun would have printed it. Nothing here depends on the machine's speed: the fake runner
// waits on barrier files between the paths it prints, rests are checked against bounds that hold at any speed, and the clock
// of the pure tests is injected.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { TestStore, runCachedTests } from "../src/core/testcache.ts";
import { UnitLane, UnitPaths, bunPathsFor, bunQuietFilter, runsBunTest } from "../src/core/unitprogress.ts";
import { IS_WIN } from "../src/core/util.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { WAIT } from "./temp.ts";
import { LIMIT, until as waitFor } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-unitprog-"));
const saved: Record<string, string | undefined> = {};
const ENV = {
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined,
  VIXTAB_TEST_BATCH_CHARS: undefined, VIXTAB_RETRY_CPU: undefined, VIXTAB_HEAVY_SLOT: undefined, VIXTAB_TEST_BUN_PATHS: undefined,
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

// A stand-in test runner. TC_SCRIPT maps the first file of a run (as given: ./test/a.test.ts) to its actions, in order:
// "say:<text>" prints the text, "abs:<path>" prints the path made absolute, "wait:<name>" writes at-<name> in TC_BARRIER and
// waits there for go-<name>. Exits 0.
const RUNNER = String.raw`import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const args = process.argv.slice(2), dir = process.env.TC_BARRIER;
${WAIT}
for (const a of JSON.parse(process.env.TC_SCRIPT || "{}")[args[0]] ?? []) {
  const [kind, ...rest] = a.split(":"), arg = rest.join(":");
  if (kind === "say") console.log(arg);
  else if (kind === "abs") console.log(resolve(arg) + " (2 tests)");
  else if (kind === "wait") {
    writeFileSync(join(dir, "at-" + arg), "");
    await waitWhile(() => !existsSync(join(dir, "go-" + arg)), 10);
  }
}
`;

let n = 0;
/** A committed repository with the runner, test files and its home config (tests: the given steps). */
function repo(files: Record<string, string>, steps: object[]) {
  const dir = join(root, `r${++n}`), home = join(root, `r${n}.vixtab`);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  put(dir, { "runner.mjs": RUNNER, ...files });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  put(home, { "vixtab.config.json": JSON.stringify({ heavy: { slots: 4, mem: "512M" }, tests: { steps } }) });
  return { dir, store: join(home, "test-cache") };
}
const unit = (extra: object = {}) => ({ name: "unit", run: "bun runner.mjs {files}", files: "test/**/*.test.ts", inputs: ["runner.mjs"], ...extra });
const THREE = { "test/a.test.ts": "// a\n", "test/b.test.ts": "// b\n", "test/c.test.ts": "// c\n" };
/** process.env without an inherited VIXTAB_HEAVY_CPUS (the suite may run under vixtab heavy). */
const baseEnv = (extra: Record<string, string | undefined> = {}) => {
  const e: Record<string, string | undefined> = { ...process.env, ...extra };
  delete e.VIXTAB_HEAVY_CPUS;
  return e;
};
/** A barrier folder, and its go-<name> file. */
const barrier = () => {
  const b = mkdtempSync(join(root, "barrier-"));
  return { dir: b, at: (name: string) => existsSync(join(b, `at-${name}`)), go: (name: string) => writeFileSync(join(b, `go-${name}`), "") };
};
/** Wait until `ok` holds (no time limit of its own: the test's own limit stops a hang). */
const until = (ok: () => boolean) => waitFor(String(ok), ok);
/** A progress hook that keeps what it was told. */
const hook = () => {
  const seen: (["done", number] | ["rest", number] | ["step", number | null])[] = [];
  return {
    seen,
    done: () => seen.filter((x) => x[0] === "done").map((x) => x[1]),
    rests: () => seen.filter((x) => x[0] === "rest").map((x) => x[1] as number),
    progress: {
      step: (s: { expectedMs: number | null }) => void seen.push(["step", s.expectedMs]),
      done: (k: number) => void seen.push(["done", k]),
      rest: (ms: number) => void seen.push(["rest", ms]),
    },
  };
};

describe("UnitPaths: a batch's units in output lines", () => {
  const units = ["test/a.test.ts", "test/b.test.ts", "extension/test/c.test.ts"];
  const W = IS_WIN ? "C:\\work\\repo" : "/work/repo";
  const p = new UnitPaths(units, W);
  test("relative, after ./, either separator, absolute under the worktree, with colors; in the order they appear", () => {
    expect(p.named("test/a.test.ts:")).toEqual(["test/a.test.ts"]);
    expect(p.named(" ✓ ./test/b.test.ts (3 tests) 12ms")).toEqual(["test/b.test.ts"]);
    expect(p.named("test\\a.test.ts:")).toEqual(["test/a.test.ts"]);
    expect(p.named(`PASS ${W}${IS_WIN ? "\\" : "/"}extension${IS_WIN ? "\\" : "/"}test${IS_WIN ? "\\" : "/"}c.test.ts`)).toEqual(["extension/test/c.test.ts"]);
    expect(p.named(`  at fn (${W.replace(/\\/g, "/")}/test/a.test.ts:12:5)`)).toEqual(["test/a.test.ts"]);
    expect(p.named("\x1b[1mtest/b.test.ts\x1b[0m:")).toEqual(["test/b.test.ts"]);
    expect(p.named("done test/b.test.ts, then test/a.test.ts.")).toEqual(["test/b.test.ts", "test/a.test.ts"]);
    if (IS_WIN) {
      expect(p.named("TEST\\A.TEST.TS:")).toEqual(["test/a.test.ts"]);
      expect(p.named("/c/work/repo/test/a.test.ts")).toEqual(["test/a.test.ts"]); // Git Bash's form
    }
  });
  test("never a part of a longer path, nor another file", () => {
    expect(p.named("other/test/a.test.ts:")).toEqual([]);
    expect(p.named("test/a.test.tsx")).toEqual([]);
    expect(p.named("test/a.test.ts.snap")).toEqual([]);
    expect(p.named("test/zzz.test.ts")).toEqual([]);
    expect(p.named("/elsewhere/test/a.test.ts")).toEqual([]);
    expect(p.named("")).toEqual([]);
  });
  test("header: the whole line is a unit's path and a colon (bun's line before a file's tests)", () => {
    expect(p.header("test\\a.test.ts:")).toBe("test/a.test.ts");
    expect(p.header("./test/b.test.ts:")).toBe("test/b.test.ts");
    expect(p.header(`${W}${IS_WIN ? "\\" : "/"}test${IS_WIN ? "\\" : "/"}b.test.ts:`)).toBe("test/b.test.ts");
    expect(p.header("test/a.test.ts: 3 tests")).toBeNull();
    expect(p.header("test/a.test.ts")).toBeNull();
    expect(p.header("test/zzz.test.ts:")).toBeNull();
  });
});

describe("UnitLane: the count and the rest of one line of runs", () => {
  test("a unit named for the first time counts those named before it; a repeat or a unit of another batch counts nothing; the end counts the rest", () => {
    const lane = new UnitLane(["test/a.test.ts", "test/b.test.ts", "test/c.test.ts", "test/d.test.ts"], null, "/w");
    lane.begin(["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"]);
    expect(lane.line("test/d.test.ts:")).toBe(0); // another batch's unit
    expect(lane.line("test/a.test.ts:")).toBe(0);
    expect(lane.line("test/a.test.ts:")).toBe(0);
    expect(lane.line("test/b.test.ts:")).toBe(1);
    expect(lane.line("test/a.test.ts again")).toBe(0);
    expect(lane.line("test/c.test.ts:")).toBe(1);
    expect(lane.end()).toBe(1);
    expect(lane.end()).toBe(0); // between batches
    lane.begin(["test/d.test.ts"]);
    expect(lane.end()).toBe(1); // nothing named: the whole batch at its end
    expect(lane.rest()).toBeNull(); // no unit time known
    expect(lane.known).toBe(false);
    // Two new units on one line count the first one.
    lane.begin(["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"]);
    expect(lane.line("test/b.test.ts and test/a.test.ts")).toBe(1);
    expect(lane.end()).toBe(2);
  });
  test("rest: the expected times less the units counted done and the current one so far (at most its own time); time-based before a name; never back up", () => {
    let t = 0;
    const est = new Map([["a", 10_000], ["b", 20_000], ["c", 30_000], ["d", 40_000]]);
    const lane = new UnitLane(["a", "b", "c", "d"], est, "/w", () => t);
    expect(lane.known).toBe(true);
    expect(lane.rest()).toBe(100_000);
    lane.begin(["a", "b", "c"]);
    t = 5_000;
    expect(lane.rest()).toBe(95_000); // no name yet: the time spent in the batch
    t = 6_000;
    lane.line("a:");
    t = 9_000;
    expect(lane.rest()).toBe(94_000); // a's 3s are less than the 6s the batch already took: no step back
    t = 20_000;
    expect(lane.rest()).toBe(90_000); // a so far, at most its own 10s
    t = 21_000;
    expect(lane.line("b:")).toBe(1);
    expect(lane.rest()).toBe(90_000);
    t = 31_000;
    expect(lane.rest()).toBe(80_000);
    t = 70_000;
    expect(lane.rest()).toBe(70_000); // b ran past its 20s: the rest waits for c and d
    expect(lane.end()).toBe(2);
    expect(lane.rest()).toBe(40_000); // the batch is done, whatever it took
    lane.begin(["d"]);
    t = 80_000;
    expect(lane.rest()).toBe(30_000);
    t = 200_000;
    expect(lane.rest()).toBe(0);
    lane.end();
    expect(lane.rest()).toBe(0);
  });
});

describe("bun test's paths", () => {
  test("runsBunTest and bunPathsFor: bun test, CLAUDECODE on, not turned off", () => {
    for (const cmd of ["bun test {files}", "bun test --reporter=junit --reporter-outfile={report} {files}", "cd x && bun test", "/usr/local/bin/bun test a", "bun.exe test"])
      expect(runsBunTest(cmd)).toBe(true);
    for (const cmd of ["bun run test", "bunx vitest run", "npm test", "bun testing", "rebun test", "bun runner.mjs {files}"]) expect(runsBunTest(cmd)).toBe(false);
    expect(bunPathsFor("bun test", { CLAUDECODE: "1" })).toBe(true);
    expect(bunPathsFor("bun test", {})).toBe(false);
    expect(bunPathsFor("bun test", { CLAUDECODE: "0" })).toBe(false);
    expect(bunPathsFor("bun test", { CLAUDECODE: "" })).toBe(false);
    expect(bunPathsFor("bun test", { CLAUDECODE: "1", VIXTAB_TEST_BUN_PATHS: "0" })).toBe(false);
    expect(bunPathsFor("npm test", { CLAUDECODE: "1" })).toBe(false);
  });

  /** What a filter passes on of these lines (each [text, err]): the lines in order, as [text, err]. */
  const through = (units: string[], lines: [string, boolean][]) => {
    const f = bunQuietFilter(new UnitPaths(units, "/w")), out: [string, boolean][] = [];
    const write = (text: string, err: boolean) => void out.push([text, err]);
    for (const [text, err] of lines) if (f.line(text, err, write)) out.push([text, err]);
    f.end(write);
    return out;
  };
  test("bunQuietFilter: drops (pass)/(skip)/(todo); a file's path line shows only before that file's own output (either stream); the summary drops a held one", () => {
    const U = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];
    expect(
      through(U, [
        ["bun test v1", false], ["", true], ["test\\a.test.ts:", true], ["(pass) one [0.1ms]", true], ["(skip) two", true], ["(todo) three", true],
        ["", true], ["test\\b.test.ts:", true], ["(pass) x", true], ["boom", true], ["(fail) y [1.0ms]", true], ["(pass) z", true],
        ["", true], ["test\\c.test.ts:", true], ["hello", false], ["(pass) w", true], ["", true], [" 5 pass", true], [" 1 fail", true], ["Ran 6 tests across 3 files. [1.00s]", true],
      ]),
    ).toEqual([
      ["bun test v1", false], ["", true], ["test\\b.test.ts:", true], ["boom", true], ["(fail) y [1.0ms]", true],
      ["", true], ["test\\c.test.ts:", true], ["hello", false], ["", true], [" 5 pass", true], [" 1 fail", true], ["Ran 6 tests across 3 files. [1.00s]", true],
    ]);
    // A blank line of a file's own output shows its path line; blank lines still held at the end are shown.
    expect(through(U, [["", true], ["test/a.test.ts:", true], ["(pass) p", true], ["", true], ["(pass) q", true], ["", true]])).toEqual([
      ["", true], ["test/a.test.ts:", true], ["", true], ["", true],
    ]);
    expect(through(U, [["", true], ["test/a.test.ts:", true], ["(pass) p", true]])).toEqual([]);
  });

  /** Tiny bun test files: passing, skipped and todo, a failure with its own stderr output, an error while loading, passing. */
  const FIXTURES = {
    "test/a.test.ts": 'import { test } from "bun:test";\ntest("p1", () => {});\ntest.skip("s1", () => {});\ntest.todo("t1");\n',
    "test/b.test.ts":
      'import { describe, expect, test } from "bun:test";\ntest("bp", () => {});\ndescribe("outer", () => { test("bf", () => { console.error("err out"); expect(1).toBe(2); }); test("bp2", () => {}); });\n',
    "test/c.test.ts": 'import { test } from "bun:test";\nthrow new Error("load fail");\ntest("never", () => {});\n',
    "test/d.test.ts": 'import { test } from "bun:test";\ntest("dp", () => {});\n',
  };
  const times = (s: string) => s.replace(/\[\d+(?:\.\d+)?m?s\]/g, "[t]");
  test("bunQuietFilter over bun's own output without CLAUDECODE gives what bun prints with CLAUDECODE=1 (real bun)", () => {
    const dir = join(root, "bunout");
    put(dir, FIXTURES);
    const files = Object.keys(FIXTURES).map((f) => `./${f}`);
    const runBun = (claude: boolean) => {
      const env = baseEnv({ CLAUDECODE: claude ? "1" : undefined, FORCE_COLOR: undefined, NO_COLOR: "1" });
      if (!claude) delete env.CLAUDECODE;
      const r = Bun.spawnSync(["bun", "test", ...files], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
      return { out: r.stdout.toString(), err: times(r.stderr.toString()) };
    };
    const verbose = runBun(false), quiet = runBun(true);
    expect(verbose.err).toContain("(pass) p1"); // bun printed every file without CLAUDECODE
    expect(quiet.err).not.toContain("(pass)");
    const lines = (s: string) => s.replace(/\n$/, "").split("\n").map((l) => l.replace(/\r$/, ""));
    const shown = through(Object.keys(FIXTURES), [...lines(verbose.out).map((l): [string, boolean] => [l, false]), ...lines(verbose.err).map((l): [string, boolean] => [l, true])]);
    expect(shown.filter(([, err]) => err).map(([l]) => l)).toEqual(lines(quiet.err));
    expect(shown.filter(([, err]) => !err).map(([l]) => l)).toEqual(lines(quiet.out));
  });

  /** Everything written to this process's stdout and stderr while `fn` runs. */
  const captured = async <T>(fn: () => Promise<T>): Promise<{ value: T; text: string }> => {
    const out = process.stdout.write, err = process.stderr.write;
    let text = "";
    const grab = (chunk: string | Uint8Array) => ((text += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)), true);
    process.stdout.write = grab as typeof process.stdout.write;
    process.stderr.write = grab as typeof process.stderr.write;
    try {
      return { value: await fn(), text };
    } finally {
      process.stdout.write = out;
      process.stderr.write = err;
    }
  };
  test("a bun test step under CLAUDECODE=1: its paths move the count, its output is bun's short one; VIXTAB_TEST_BUN_PATHS=0 keeps bun as it is (real bun)", async () => {
    const files = { "test/a.test.ts": FIXTURES["test/d.test.ts"], "test/b.test.ts": FIXTURES["test/b.test.ts"], "test/c.test.ts": FIXTURES["test/a.test.ts"] };
    const r = repo(files, [{ name: "unit", run: "bun test {files}", files: "test/**/*.test.ts" }]);
    const c = loadConfig(r.dir), h = hook();
    const env = baseEnv({ CLAUDECODE: "1", FORCE_COLOR: undefined, NO_COLOR: "1" });
    const { value: res, text } = await captured(() => runCachedTests(c, r.dir, { onLine: () => {}, heavy: false, baseEnv: env, progress: h.progress }));
    expect(res.code).toBe(1); // b fails
    expect(h.done()).toEqual([1, 2, 3]); // b named, c named, then the end
    expect(text).toMatch(/test[\\/]b\.test\.ts:\n/); // the failing file's path line, its failure and the summary stay
    expect(text).toContain("(fail) outer > bf");
    expect(text).toContain("err out");
    expect(text).toMatch(/ 1 fail\n/);
    expect(text).not.toContain("(pass)"); // what bun hides under CLAUDECODE=1 stays hidden
    expect(text).not.toContain("(skip)");
    expect(text).not.toMatch(/test[\\/][ac]\.test\.ts:/);

    const off = hook();
    const kept = await captured(() => runCachedTests(c, r.dir, { onLine: () => {}, heavy: false, baseEnv: { ...env, VIXTAB_TEST_BUN_PATHS: "0" }, progress: off.progress }));
    expect(kept.value.code).toBe(1);
    expect(off.done()).toEqual([3]); // bun printed no path of a passing file: the whole batch at its end
    expect(kept.text).toMatch(/test[\\/]b\.test\.ts:\n/);
  }, LIMIT);
});

describe("runCachedTests: the file count follows the runner's output", () => {
  test("3 files printed in turn: 0, 1, 2 done while the batch runs, 3 at its end; a repeat, another file and a longer path count nothing", async () => {
    const r = repo(THREE, [unit()]);
    const b = barrier(), h = hook();
    const script = {
      "./test/a.test.ts": [
        "say:./test/a.test.ts", "say:test/a.test.ts", "say:test/zzz.test.ts", "say:extension/test/b.test.ts", "wait:1",
        `say:test${IS_WIN ? "\\" : "/"}b.test.ts`, "say:./test/a.test.ts", "wait:2", "abs:test/c.test.ts", "wait:3",
      ],
    };
    const run = runCachedTests(loadConfig(r.dir), r.dir, { onLine: () => {}, heavy: false, baseEnv: baseEnv(), env: { TC_BARRIER: b.dir, TC_SCRIPT: JSON.stringify(script) }, progress: h.progress });
    await until(() => b.at("1"));
    b.go("1");
    await until(() => h.done().length > 0);
    expect(h.done()).toEqual([1]); // b named: a done; the lines before it counted nothing
    await until(() => b.at("2"));
    expect(h.done()).toEqual([1]);
    b.go("2");
    await until(() => h.done().length > 1);
    expect(h.done()).toEqual([1, 2]);
    await until(() => b.at("3"));
    b.go("3");
    expect((await run).code).toBe(0);
    expect(h.done()).toEqual([1, 2, 3]);
    expect(h.rests()).toEqual([]); // no file time known: no rest
  }, LIMIT);

  test("a runner that prints no path reports the whole batch at its end; a path of another batch does not count in this one", async () => {
    const r = repo(THREE, [unit()]);
    const quiet = hook();
    expect((await runCachedTests(loadConfig(r.dir), r.dir, { onLine: () => {}, heavy: false, baseEnv: baseEnv(), env: { TC_SCRIPT: "{}" }, progress: quiet.progress })).code).toBe(0);
    expect(quiet.done()).toEqual([3]);

    // Batches of 2 and 1 files (VIXTAB_TEST_BATCH_CHARS): the first run names c (of the second batch) first.
    const b = barrier(), h = hook();
    const script = {
      "./test/a.test.ts": ["say:test/c.test.ts", "say:test/a.test.ts", "wait:1", "say:test/b.test.ts", "wait:2"],
      "./test/c.test.ts": ["say:test/c.test.ts"],
    };
    const run = runCachedTests(loadConfig(r.dir), r.dir, {
      onLine: () => {}, heavy: false, noCache: true, baseEnv: baseEnv(), env: { TC_BARRIER: b.dir, TC_SCRIPT: JSON.stringify(script), VIXTAB_TEST_BATCH_CHARS: "40" }, progress: h.progress,
    });
    await until(() => b.at("1"));
    b.go("1");
    await until(() => h.done().length > 0);
    expect(h.done()).toEqual([1]);
    await until(() => b.at("2"));
    b.go("2");
    expect((await run).code).toBe(0);
    expect(h.done()).toEqual([1, 2, 3]);
  }, LIMIT);

  test("split: the total over the parts moves as each part's files are named; a part does not count another part's file", async () => {
    const r = repo({ ...THREE, "test/d.test.ts": "// d\n" }, [unit({ split: 2 })]);
    const b = barrier(), h = hook();
    // By count (no time known): part 1 runs a and c, part 2 b and d.
    const script = {
      "./test/a.test.ts": ["say:test/d.test.ts", "say:test/a.test.ts", "wait:p1", "say:test/c.test.ts", "wait:p1b"],
      "./test/b.test.ts": ["say:test/b.test.ts", "wait:p2", "say:test/d.test.ts", "wait:p2b"],
    };
    const run = runCachedTests(loadConfig(r.dir), r.dir, { onLine: () => {}, heavy: false, baseEnv: baseEnv(), env: { TC_BARRIER: b.dir, TC_SCRIPT: JSON.stringify(script) }, progress: h.progress });
    await until(() => b.at("p1") && b.at("p2"));
    b.go("p1");
    await until(() => h.done().length > 0);
    expect(h.done()).toEqual([1]);
    b.go("p2");
    await until(() => h.done().length > 1);
    expect(h.done()).toEqual([1, 2]);
    await until(() => b.at("p1b"));
    b.go("p1b");
    await until(() => h.done().length > 2);
    expect(h.done()).toEqual([1, 2, 3]);
    await until(() => b.at("p2b"));
    b.go("p2b");
    expect((await run).code).toBe(0);
    expect(h.done()).toEqual([1, 2, 3, 4]);
  }, LIMIT);

  test("rest from the files' recorded times (injected): the files done and the current one so far; none without a known time", async () => {
    const r = repo(THREE, [unit()]);
    const c = loadConfig(r.dir);
    expect((await runCachedTests(c, r.dir, { onLine: () => {}, heavy: false, baseEnv: baseEnv(), env: { TC_SCRIPT: "{}" } })).code).toBe(0);
    const ms: Record<string, number> = { "test/a.test.ts": 600_000, "test/b.test.ts": 1_200_000, "test/c.test.ts": 1_800_000 };
    const store = new TestStore(r.store);
    for (const { key, ...rec } of store.list()) store.put(key, { ...rec, ms: ms[rec.unit!] });

    const b = barrier(), h = hook();
    const script = { "./test/a.test.ts": ["say:test/a.test.ts", "wait:1", "say:test/b.test.ts", "wait:2", "say:test/c.test.ts", "wait:3"] };
    const run = runCachedTests(c, r.dir, { onLine: () => {}, heavy: false, noCache: true, baseEnv: baseEnv(), env: { TC_BARRIER: b.dir, TC_SCRIPT: JSON.stringify(script) }, progress: h.progress });
    await until(() => b.at("1"));
    b.go("1");
    await until(() => h.done().length > 0);
    await until(() => b.at("2"));
    b.go("2");
    await until(() => h.done().length > 1);
    await until(() => b.at("3"));
    b.go("3");
    expect((await run).code).toBe(0);
    expect(h.seen[0]).toEqual(["step", 3_600_000]);
    const rests = h.rests();
    expect(rests.length).toBeGreaterThanOrEqual(2);
    // Never above the step's estimate, never back up (one line of runs).
    expect(rests.every((x, k) => x <= 3_600_000 && (k === 0 || x <= rests[k - 1]))).toBe(true);
    // Told with each count: once b is named, a's 10 minutes are done and c's 30 are still to come, b's 20 at most.
    const after = (k: number) => h.seen[h.seen.findIndex((x) => x[0] === "done" && x[1] === k) + 1];
    expect(after(1)[0]).toBe("rest");
    expect(after(1)[1]).toBeLessThanOrEqual(3_000_000);
    expect(after(1)[1]).toBeGreaterThanOrEqual(1_800_000);
    expect(after(2)[0]).toBe("rest");
    expect(after(2)[1]).toBeLessThanOrEqual(1_800_000);
  }, LIMIT);
});
