// A unit that is red on inputs where it was green loses its green record (TestStore.red), whatever made it run, and what stays of that: the key was green once
// (redkey.ts), how long it takes, and 1 line for vixtab flaky. The runner does what a file outside the repository says, which no key sees.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { askUnits } from "../src/core/mainline.ts";
import { inputsOf } from "../src/core/redkey.ts";
import { readFlaky } from "../src/core/retry.ts";
import { type CachedTestsOptions, type GreenRecord, Planner, TestStore, basedOn, cacheRun, explainTests, runCachedTests, treeGate, wholeTreeStep } from "../src/core/testcache.ts";
import { IS_WIN, fileHooks } from "../src/core/util.ts";
import { type RedTest, learnedFile, updateVerify, verifyWorktreeOf } from "../src/core/verifystate.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-red-record-")), git = gitWith({ set: TESTER }), saved: Record<string, string | undefined> = {};
const setEnv = (env: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
};
beforeAll(() => {
  const env = { VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined, VIXTAB_RETRY_CPU: "10" };
  for (const k of Object.keys(env)) saved[k] = process.env[k];
  setEnv(env);
});
afterAll(() => {
  setEnv(saved);
  rmSync(root, { recursive: true, force: true });
});

/**
 * Logs what it was given; the file $SAYS says how each goes ("<unit>=<how>" lines): fail, dirty (red, and src/a is changed after it), timeout (a test's own limit), kill, crash,
 * lost (exit 137, 139, 127, without a report), hold (once $SAYS.go is there, what that file says then); absent: green. Builtins of the shell only: a run starts nothing else.
 */
const RUNNER = `report=
[ "$1" = --report ] && { report=$2; shift 2; }
how() { local k; while IFS== read -r k h; do [ "$k" = "$1" ] && return; done < "$SAYS"; h=; }
units= red=0 xml="<testsuites>"
for u; do units="$units\${units:+ }\${u#./}"; done
printf '%s\\n' "$units" >> "$LOG"
for u in $units; do how "$u"; case $h in
  kill) exit 137 ;;
  crash) exit 139 ;;
  lost) exit 127 ;;
  dirty) echo left > src/a ;;
  hold) : > "$SAYS.held"; while [ ! -e "$SAYS.go" ]; do sleep 0.05; done ;;
esac; done
for u in $units; do why=; how "$u"
  case $h in
    fail|dirty) red=$((red + 1)) why='<failure type="AssertionError" message="no"/>' ;;
    timeout) red=$((red + 1)) why='<failure type="TimeoutError" message="test timed out"/>'; printf '(fail) t [5200.00ms]\\n  ^ this test timed out after 5000ms.\\n' ;;
  esac
  xml="$xml<testsuite name=\\"$u\\" file=\\"$u\\"><testcase name=\\"t\\" file=\\"$u\\" time=\\"0.01\\">$why</testcase></testsuite>"
done
[ -n "$report" ] && printf '%s' "$xml</testsuites>" > "$report"
printf ' %s fail\\n' $red
[ $red = 0 ]
`;
const slash = (p: string) => p.replace(/\\/g, "/");
type Says = Record<string, "fail" | "dirty" | "timeout" | "kill" | "crash" | "lost" | "hold">;
const A = "test/a.test.txt", B = "test/b.test.txt";
const BUILD = { name: "build", run: ". ./runner.sh build", inputs: ["src/**"], after: [] };
const UNIT = { name: "unit", run: ". ./runner.sh --report {report} {files}", files: "test/*.test.txt", inputs: ["runner.sh"], after: [], deps: { "test/*.test.txt": ["runner.sh"] } };
/** Without a report nobody says which file it was. */
const DUMB = { ...UNIT, run: ". ./runner.sh {files}" };
let n = 0;
function project(steps: object[]) {
  const dir = join(root, `r${++n}`), home = `${dir}.vixtab`, log = `${dir}.log`;
  for (const [p, text] of Object.entries({ "runner.sh": RUNNER, "src/a": "1\n", [A]: "a\n", [B]: "b\n" })) mkdirSync(dirname(join(dir, p)), { recursive: true }), writeFileSync(join(dir, p), text);
  mkdirSync(home);
  writeFileSync(join(home, "vixtab.config.json"), JSON.stringify({ heavy: { slots: 4, mem: "512M" }, ...(steps.length ? { tests: { steps, testFiles: [] } } : { test: "true" }) }));
  git(dir, "init", "-q", "-b", "main"), git(dir, "config", "core.autocrlf", "false"), git(dir, "add", "-A"), git(dir, "commit", "-q", "-m", "init");
  writeFileSync(log, "");
  let from = 0;
  /** What ran since the last question. */
  const ran = () => {
    const all = readFileSync(log, "utf8").split("\n").filter(Boolean), now = all.slice(from);
    from = all.length;
    return now;
  };
  const c = loadConfig(dir), store = new TestStore(join(home, "test-cache")), lines: string[] = [];
  const write = (file: string, says: Says) => writeFileSync(file, Object.entries(says).map(([u, how]) => `${u}=${how}\n`).join(""));
  const env = (says: Says, name = "says") => (write(`${dir}.${name}`, says), { LOG: slash(log), SAYS: slash(`${dir}.${name}`) });
  const run = async (says: Says = {}, o: CachedTestsOptions = {}, W = dir) => {
    lines.length = 0;
    return (await runCachedTests(c, W, { heavy: false, onLine: (l) => void lines.push(l), env: env(says), ...o })).code;
  };
  const plan = (step: string, unit = "", W = dir) => {
    const pl = new Planner(c, W);
    return { pl, u: pl.plan(c.tests!.steps.find((s) => s.name === step)!).units.find((x) => x.unit === unit)! };
  };
  return { dir, home, c, store, lines, env, run, ran, plan, green: () => store.list().map((r) => r.unit ?? r.step).sort(), flaky: () => readFlaky(home).map((l) => `${l.step} ${l.file} ${l.test} ${l.result}`) };
}
type P = ReturnType<typeof project>;
const second = (p: P, at = `${p.dir}-2`) => (git(p.dir, "worktree", "add", "-q", "--detach", at), at);
const held = async (says: string) => {
  while (!existsSync(`${says}.held`)) await Bun.sleep(20);
};

describe("red on inputs that were green: the next run runs it", () => {
  test("a step and a file, by --no-cache; what was green beside them is not run again", async () => {
    const p = project([BUILD, UNIT]);
    expect([await p.run(), p.ran(), await p.run(), p.ran()]).toEqual([0, ["build", `${A} ${B}`], 0, []]);
    expect([await p.run({ [A]: "fail" }, { noCache: true }), p.ran(), p.green()]).toEqual([1, ["build", `${A} ${B}`], ["build", B]]);
    expect([await p.run({ [A]: "fail" }), p.ran()]).toEqual([1, [A]]);
    expect([await p.run({ build: "fail" }, { noCache: true }), p.ran(), p.green()]).toEqual([1, ["build"], [B]]);
    expect([await p.run(), p.ran(), await p.run(), p.ran()]).toEqual([0, ["build", A], 0, []]);
  }, LIMIT);

  test("whatever made it run: some units only, that very run once more with nothing recorded, a question of the merge worker", async () => {
    const p = project([UNIT]), like = [{ step: "unit", parts: [[[A, B]]] }], r = { phase: "pre" as const, base: "", timeoutSec: 0, baseEnv: { ...process.env } };
    for (const how of [
      () => p.run({ [A]: "fail" }, { noCache: true, units: [A], everyUnit: true }),
      () => p.run({ [A]: "fail" }, { noCache: true, units: [A, B], like, records: () => false, knownRed: false }),
      async () => {
        const env = p.env({ [A]: "fail" }), was = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
        setEnv(env);
        try {
          return (await askUnits(p.c, p.dir, p.c.tests!.steps, like, r as never, { heavy: false, noCache: true })).code;
        } finally {
          setEnv(was);
        }
      },
    ]) {
      expect([await p.run(), p.green()]).toEqual([0, [A, B]]);
      expect([await how(), p.green()]).toEqual([1, [B]]);
    }
  }, LIMIT);

  test("a command of several files that names no test: any of them may be it, so each loses its record", async () => {
    const p = project([DUMB]);
    expect([await p.run(), p.green()]).toEqual([0, [A, B]]);
    expect([await p.run({ [B]: "fail" }, { noCache: true }), p.green(), p.flaky()]).toEqual([1, [], []]);
    p.ran();
    expect([await p.run(), p.ran(), p.green()]).toEqual([0, [`${A} ${B}`], [A, B]]);
  }, LIMIT);

  test("the same beside one that is green: neither file's green counts, though none was known to be green before", async () => {
    const p = project([DUMB]), slow = p.env({ [A]: "hold" }, "slow"), green = runCachedTests(p.c, second(p), { heavy: false, onLine: () => {}, env: slow });
    await held(slow.SAYS);
    expect(await p.run({ [B]: "fail" })).toBe(1);
    writeFileSync(`${slow.SAYS}.go`, "");
    expect([(await green).code, p.green()]).toEqual([0, []]);
  }, LIMIT);

  test("a crash, and what the shell of Windows makes of one", async () => {
    const p = project([BUILD]);
    for (const how of ["crash", "lost"] as const) {
      expect([await p.run(), p.green()]).toEqual([0, ["build"]]);
      expect([await p.run({ build: how }, { noCache: true }) > 126, p.green()]).toEqual([true, []]);
    }
  }, LIMIT);

  test("a crash of several files: any may be the one; who judges the reds itself asks each alone, and takes that run for no answer", async () => {
    const p = project([UNIT]), judge = (units: string[]) => p.run({ [A]: "crash" }, { noCache: true, units, everyUnit: true, knownRed: false });
    expect([await p.run(), await judge([A, B]), p.green(), await judge([A]), p.green()]).toEqual([0, 139, [A, B], 139, [B]]);
    expect([await p.run(), p.green(), await p.run({ [A]: "crash" }, { noCache: true }), p.green(), p.flaky()]).toEqual([0, [A, B], 139, [], []]);
  }, LIMIT);

  test("tests over their time limit, and over it again when they alone run once more: a test that hangs makes the load itself; the retry has noted it", async () => {
    const p = project([UNIT]);
    expect(await p.run()).toBe(0);
    setEnv({ VIXTAB_RETRY_CPU: "95" });
    try {
      expect([await p.run({ [A]: "timeout" }, { noCache: true }), p.green(), p.flaky()]).toEqual([1, [B], [`unit ${A} t failed`]]);
    } finally {
      setEnv({ VIXTAB_RETRY_CPU: "10" });
    }
  }, LIMIT);

  test("it changes one of its own inputs, or somebody else does meanwhile: what it began on is no longer green; no word of a flaky test", async () => {
    const p = project([BUILD]);
    expect(await p.run()).toBe(0);
    for (let n = 0; n < 2; n++) {
      p.ran();
      expect([await p.run({ build: "dirty" }, { noCache: !n }), p.ran(), p.green(), p.flaky()]).toEqual([1, ["build"], [], []]);
      writeFileSync(join(p.dir, "src/a"), "1\n");
    }
  }, LIMIT);

  test("a split step: each part says it of its own files", async () => {
    const p = project([{ ...UNIT, split: 2 }]);
    expect([await p.run(), p.green()]).toEqual([0, [A, B]]);
    expect([await p.run({ [A]: "fail" }, { noCache: true }), p.green()]).toEqual([1, [B]]);
  }, LIMIT);

  test("a mark that cannot be written, or a tree that cannot be read after the run: the run says what is red all the same, and what can be taken goes", async () => {
    const p = project([UNIT]);
    await p.run();
    mkdirSync(join(p.home, "test-cache/last", `red-${p.plan("unit", A).u.key}.jsonl`)); // nobody can write to it
    const r = await runCachedTests(p.c, p.dir, { heavy: false, noCache: true, onLine: () => {}, env: p.env({ [A]: "fail", [B]: "fail" }) });
    expect([r.code, r.units.map((u) => [u.unit, u.ok, u.tests]), p.green()]).toEqual([1, [[A, false, ["t"]], [B, false, ["t"]]], []]);
    const q = project([]), gate = (all = false) => treeGate(q.c, q.dir, wholeTreeStep("true"), all), git = join(q.dir, ".git");
    gate().record(5);
    const g = gate(true);
    renameSync(git, `${git}-away`);
    expect(g.red({ code: 1, timedOut: false })).toBe(true);
    renameSync(`${git}-away`, git);
    expect(gate().green).toBeNull();
  }, LIMIT);
  test("a whole test command on the exact tree, and vixtab cache run beside one that was green", async () => {
    const p = project([]), step = wholeTreeStep("true"), gate = (all = false) => treeGate(p.c, p.dir, step, all), run = { timedOut: false };
    gate().record(5);
    expect(gate().green?.ms).toBe(5);
    gate(true).red({ ...run, code: 137 }), gate(true).red({ code: 1, timedOut: true }), gate(true).red({ ...run, code: 1, outOfMemory: "x" });
    expect(gate().green?.ms).toBe(5);
    gate(true).red({ ...run, code: 1 }, undefined, true);
    expect([gate().green, p.flaky()]).toEqual([null, []]); // its retry has noted it
    gate(true).red({ ...run, code: 1 });
    expect([gate().green, gate().expectedMs, p.flaky()]).toEqual([null, 5, ["tests  (its report names no test) passed"]]);
    const cache = (line: string) => cacheRun(p.c, { name: "gen", inputs: ["src/**"], cmd: ["bash", "-c", line], label: "gen", cwd: p.dir }), gen = () => p.store.list().filter((r) => r.step === "gen").length;
    // Green on the same inputs while this one runs.
    const red = cache(`: > ../${basename(p.dir)}.held; while [ ! -e ../${basename(p.dir)}.go ]; do sleep 0.05; done; exit 1`);
    while (!existsSync(`${p.dir}.held`)) await Bun.sleep(20);
    expect([await cache("exit 0"), gen()]).toEqual([0, 1]);
    writeFileSync(`${p.dir}.go`, "");
    expect([await red, gen()]).toEqual([1, 0]);
  }, LIMIT);
});

describe("a run that says nothing about a unit takes nothing away", () => {
  for (const [says, how, o] of [
    ["ended from outside", { build: "kill" }, {}],
    ["the time limit of the run", { build: "hold" }, { timeoutSec: 3 }],
  ] as [string, Says, CachedTestsOptions][])
    test(says, async () => {
      const p = project([BUILD]);
      expect([await p.run(), await p.run(how, { noCache: true, ...o }) > 0, p.green(), p.flaky()]).toEqual([0, true, ["build"], []]);
    }, LIMIT);

  test("stopped", async () => {
    const p = project([BUILD]), ac = new AbortController();
    expect(await p.run()).toBe(0);
    const run = p.run({ build: "hold" }, { noCache: true, signal: ac.signal });
    while (!existsSync(`${p.dir}.says.held`)) await Bun.sleep(20);
    ac.abort();
    expect([await run > 0, p.green()]).toEqual([true, ["build"]]);
  }, LIMIT);

  test("1 time only over their time limit under load, as another file failed and nothing ran again", async () => {
    const p = project([UNIT]);
    expect(await p.run()).toBe(0);
    setEnv({ VIXTAB_RETRY_CPU: "95" });
    try {
      expect([await p.run({ [A]: "timeout", [B]: "fail" }, { noCache: true }), p.green()]).toEqual([1, [A]]);
    } finally {
      setEnv({ VIXTAB_RETRY_CPU: "10" });
    }
  }, LIMIT);

  test("red only in the verification's worktree, as main's list has it: by the names of its tests, and in that worktree", async () => {
    const p = project([UNIT]), V = second(p, verifyWorktreeOf(p.c)), judge = (W: string) => p.run({ [A]: "fail" }, { noCache: true, units: [A, B], everyUnit: true, knownRed: false }, W);
    const lists = (tests: string[]) => updateVerify(p.c, (s) => void (s.red = [{ step: "unit", unit: A, tests, at: "2020-01-01T00:00:00Z", seen: "s".repeat(40), why: "no-commit", passes: "p".repeat(40), good: "p".repeat(40) }]));
    await lists(["t"]);
    expect(await p.run()).toBe(0);
    p.ran();
    for (let round = 0; round < 2; round++) expect([await judge(V), p.ran().length, p.green(), await p.run(), p.ran()]).toEqual([1, 1, [A, B], 0, []]);
    await lists(["another"]);
    expect([await judge(V), p.green()]).toEqual([1, [B]]);
    await lists(["t"]), await p.run();
    expect([p.green(), await judge(p.dir), p.green()]).toEqual([[A, B], 1, [B]]);
  }, LIMIT);

  test("a step that it builds on is red: what the files did on that is no word about them", async () => {
    const p = project([BUILD, { ...UNIT, after: "build" }]);
    expect(await p.run()).toBe(0);
    await p.run({ [A]: "fail" }, { noCache: true, units: [A], below: "build", everyUnit: true, knownRed: false });
    expect(p.green()).toEqual(["build", A, B]);
  }, LIMIT);

});

describe("what stays of it", () => {
  test("a flaky test is noted once for the same inputs, and only when nothing else can have made it red", async () => {
    const p = project([UNIT]);
    await p.run();
    expect([await p.run({ [A]: "fail" }, { noCache: true }), p.flaky()]).toEqual([1, []]); // with b: that may be the reason
    expect([await p.run({ [A]: "fail" }), p.flaky()]).toEqual([1, [`unit ${A} t passed`]]);
    for (const says of [{ [A]: "fail" }, {}, { [A]: "fail" }] as Says[]) await p.run(says, { noCache: true, units: [A] });
    expect(p.flaky()).toEqual([`unit ${A} t passed`]);
    writeFileSync(join(p.dir, A), "other\n");
    for (const says of [{}, { [A]: "fail" }] as Says[]) await p.run(says, { noCache: true, units: [A] });
    expect(p.flaky()).toEqual([`unit ${A} t passed`, `unit ${A} t passed`]);
  }, LIMIT);

  test("it says so, and why it runs the next time", async () => {
    const p = project([BUILD]);
    await p.run(), await p.run({ build: "fail" }, { noCache: true });
    expect(p.lines).toContain("build: red on inputs that were green before: it runs again until it is green (vixtab flaky)");
    await p.run({ build: "fail" });
    expect([p.lines.filter((l) => /to run/.test(l)), p.lines.some((l) => /were green before/.test(l))]).toEqual([["build: to run — red since it was green on the same inputs: it runs until it is green"], false]);
  }, LIMIT);

  test("how long it takes is still known", async () => {
    const p = project([BUILD]);
    await p.run();
    const { pl, u } = p.plan("build"), ms = pl.lastMs(u);
    await p.run({ build: "fail" }, { noCache: true });
    const now = p.plan("build");
    expect([typeof ms, now.pl.lastMs(now.u)]).toEqual(["number", ms]);
  }, LIMIT);

  test("the key was green once: on a red main the same red of a ticket is not excused; one that never was is", async () => {
    for (const [before, code] of [[[], 0], [[{}, { build: "fail" }], 1]] as [Says[], number][]) {
      const p = project([BUILD]), { pl, u } = p.plan("build"), inputs = inputsOf(pl, u, basedOn(p.c.tests!.steps, "build"));
      const main: RedTest = { step: "build", unit: "", tests: null, at: "", seen: "s".repeat(40), why: "new", inputs } as never;
      expect(typeof inputs).toBe("string");
      for (const says of before) await p.run(says, { noCache: true });
      if (before.length) expect(p.green()).toEqual([]);
      expect([await p.run({ build: "fail" }, { mainRed: [main] }), p.plan("build").pl.store.wasGreen(u.key!)]).toEqual([code, before.length > 0]);
    }
  }, LIMIT);
});

describe("worktrees share it", () => {
  test("the note in a worktree that the step was green here does not stand in for the record: it runs again", async () => {
    const p = project([BUILD, { ...UNIT, after: "build" }]), W = second(p);
    expect([await p.run(), p.ran(), p.plan("build").pl.ranHere(p.plan("build").u)]).toEqual([0, ["build", `${A} ${B}`], true]);
    expect([await p.run({ build: "fail" }, { noCache: true, step: "build" }, W), p.ran()]).toEqual([1, ["build"]]);
    expect(p.plan("build").pl.ranHere(p.plan("build").u)).toBe(true);
    expect([await p.run(), p.ran()]).toEqual([0, ["build"]]);
    // Nor for a run of the files alone: what they build on runs first.
    expect(await p.run({ build: "fail" }, { noCache: true, step: "build" }, W)).toBe(1);
    writeFileSync(join(p.dir, A), "a2\n"), p.ran();
    expect([await p.run({}, { step: "unit" }), p.ran()]).toEqual([0, ["build", A]]);
  }, LIMIT);

  test("green and red at the same time: the red wins, whichever ends first; a run after that counts again", async () => {
    const p = project([BUILD]), W = second(p), slow = p.env({ build: "hold" }, "slow"), out = (l: string) => void l;
    const green = runCachedTests(p.c, W, { heavy: false, onLine: out, env: slow });
    while (!existsSync(`${slow.SAYS}.held`)) await Bun.sleep(20);
    expect(await p.run({ build: "fail" })).toBe(1);
    writeFileSync(`${slow.SAYS}.go`, "");
    expect([(await green).code, p.green(), p.store.wasGreen(p.plan("build").u.key!)]).toEqual([0, [], true]);
    expect([await p.run(), p.green()]).toEqual([0, ["build"]]);
    // The green one ends first.
    const p2 = project([BUILD]), W2 = second(p2), red = p2.env({ build: "hold" }, "slow");
    const late = runCachedTests(p2.c, W2, { heavy: false, onLine: out, env: red });
    while (!existsSync(`${red.SAYS}.held`)) await Bun.sleep(20);
    expect([await p2.run(), p2.green()]).toEqual([0, ["build"]]);
    p2.env({ build: "fail" }, "slow"), writeFileSync(`${red.SAYS}.go`, "");
    expect([(await late).code, p2.green()]).toEqual([1, []]);
  }, LIMIT);
});

describe("the store", () => {
  const rec: GreenRecord = { at: "2026-01-01T00:00:00Z", ms: 7, worktree: "w", head: "h", step: "s", kind: "test" }, of = { step: "s", unit: "" }, key = (x: string) => new Bun.CryptoHasher("sha256").update(x).digest("hex"), k = key("k");
  const store = () => new TestStore(join(root, `store-${++n}`));
  /** `f`, with `hook` instead of each rename of a file, which gets the real one and how many came before. */
  const renames = <T>(hook: (go: () => void, i: number) => void, f: () => T): T => {
    const real = fileHooks.rename;
    let i = 0;
    fileHooks.rename = (a, b) => hook(() => real(a, b), i++);
    try {
      return f();
    } finally {
      fileHooks.rename = real;
    }
  };

  test("a green run counts only when it began after the red, in any order of what the two write", () => {
    const s = store(), t0 = Date.now() - 1000;
    expect([s.put(k, rec, t0), s.get(k)?.ms]).toEqual([true, 7]);
    s.red(k, of);
    expect([s.get(k), s.put(k, rec, t0), s.get(k), s.put(k, rec, Date.now() + 1), s.get(k)?.ms]).toEqual([null, false, null, true, 7]);
    // The red comes between the look and the writing of the green one.
    const late = store();
    expect([renames((go, i) => (i || late.red(k, of), go()), () => late.put(k, rec, t0)), late.get(k), late.list(), late.wasGreen(k)]).toEqual([false, null, [], true]);
  });

  test("whoever dies between 2 writes: the red counts from its first one on, and that the key was green is known", () => {
    for (let at = 0, died = true; died; at++) {
      const s = store();
      s.put(k, rec, 1);
      died = false;
      renames((go, i) => {
        if (i >= at) throw ((died = true), new Error("killed"));
        go();
      }, () => s.red(k, of));
      expect([s.get(k), s.wasGreen(k)]).toEqual([null, true]);
    }
    // The green one, before it looks again.
    const s = store(), other = new TestStore(s.dir), stands = s.stands.bind(s);
    let looks = 0;
    s.stands = (x, r) => {
      if (looks++) throw new Error("killed");
      return stands(x, r);
    };
    expect(() => renames((go, i) => (i || other.red(k, of), go()), () => s.put(k, rec, Date.now() - 1000))).toThrow("killed");
    expect([existsSync(join(s.dir, `${k}.json`)), other.get(k)]).toEqual([true, null]);
  });

  test("nothing that is written later puts back the time of an older red; a line that somebody died in spoils no other", () => {
    const tick = () => (Bun.sleepSync(3), Date.now());
    // A red run keeps what it took, a green one what was not recorded: right before that, another run is red.
    for (const [first, write] of [[(s) => s.put(k, rec, 1), (s) => s.red(k, of)], [(s) => s.red(k, of), (s) => s.put(k, rec, 2)]] as [(s: TestStore) => unknown, (s: TestStore) => unknown][]) {
      const s = store(), b = new TestStore(s.dir);
      let began = 0;
      first(s);
      renames((go) => {
        if (!began) (began = tick()), tick(), b.red(k, of);
        go();
      }, () => write(s));
      expect([began > 0, b.put(k, rec, began), b.get(k)]).toEqual([true, false, null]);
      const marks = join(s.dir, "last", `red-${k}.jsonl`);
      writeFileSync(marks, `${readFileSync(marks, "utf8")}\n{"on":"`);
      began = tick(), tick(), b.red(k, of);
      expect([b.put(k, rec, began), b.put(k, rec, tick())]).toEqual([false, true]);
    }
  });

  test("a record that cannot be deleted counts for nothing all the same, and that is no error; one without its beginning (an older vixtab) is older than any red", () => {
    const s = store(), refuse = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    s.put(k, rec, 1);
    expect([renames((go, i) => (i ? refuse("EBUSY")() : go()), () => s.red(k, of)), existsSync(join(s.dir, `${k}.json`)), s.get(k), s.list(), s.wasGreen(k)]).toEqual([true, true, null, [], true]);
    expect(s.red(k, of)).toBe(false); // it has not counted since
    const old = key("old");
    writeFileSync(join(s.dir, `${old}.json`), JSON.stringify(rec));
    expect(s.get(old)?.ms).toBe(7);
    s.red(old, of), writeFileSync(join(s.dir, `${old}.json`), JSON.stringify({ ...rec, at: new Date(Date.now() + 60_000).toISOString() }));
    expect(s.get(old)).toBeNull();
    expect([s.clear("s"), s.get(old), s.getRed(old)]).toEqual([1, null, null]);
  });

  test("neither the mark nor the copy of the record can be written: then the record goes, though nobody knows any more that the key was green", () => {
    const s = store();
    s.put(k, rec, 1), writeFileSync(join(s.dir, "last"), "");
    expect([s.red(k, of), existsSync(join(s.dir, `${k}.json`))]).toEqual([true, false]);
  });

  test.skipIf(!IS_WIN)("Windows: another program has the record open, or the mark of a red", async () => {
    for (const share of ["None", "Read"]) {
      const s = store(), hold = async (file: string) => {
        const p = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `$f=[IO.File]::Open('${file.replaceAll("/", "\\")}','Open','Read','${share}');[Console]::Out.WriteLine('held');[void][Console]::In.ReadLine();$f.Close()`], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
        await p.stdout.getReader().read();
        return async () => (p.stdin.write("\n"), p.stdin.end(), await p.exited);
      };
      s.put(k, rec, 1);
      const go = await hold(join(s.dir, `${k}.json`));
      s.red(k, of);
      await go();
      expect([s.get(k), s.wasGreen(k)]).toEqual([null, true]);
      s.put(k, rec, Date.now() + 1);
      const let2 = await hold(join(s.dir, "last", `red-${k}.jsonl`)), seen = !!s.get(k);
      await let2();
      expect([seen, !!s.get(k)]).toEqual([share === "Read", true]); // what cannot be read may say that it is red
    }
  }, LIMIT);

  test("prune: a red stays for as long as the record that it speaks against", async () => {
    const s = store(), last = (x: string) => join(s.dir, "last", `red-${x}.jsonl`), old = new Date(Date.now() - 40 * 86_400_000), gone = key("gone");
    for (const x of [k, gone]) s.put(x, rec, 1), s.red(x, of), utimesSync(last(x), old, old);
    writeFileSync(join(s.dir, `${k}.json`), JSON.stringify(rec)); // an older vixtab, or one that could not go
    await s.prune({ force: true });
    expect([existsSync(last(k)), existsSync(last(gone)), s.get(k)]).toEqual([true, false, null]);
  });

  test("a red on a key that nobody was green on is no word about it; clearing a step forgets both", () => {
    const s = store(), k = key("k");
    s.red(k, of);
    expect([s.wasGreen(k), s.list()]).toEqual([false, []]);
    s.put(k, rec), s.red(k, of);
    s.put(key("other"), { ...rec, step: "t" });
    s.clear("s");
    expect([s.wasGreen(k), s.getRed(k), s.wasGreen(key("other"))]).toEqual([false, null, true]);
  });

  describe("an observed file", () => {
    const used = { files: new Set(["src/a"]), stats: new Set<string>(), dirs: new Set<string>() }, { step: _, ...r } = rec;
    const observed = () => {
      const p = project([{ ...UNIT, deps: undefined, observe: true, run: "bun test {files} --reporter-outfile={report}" }]);
      const at = (text: string, W = p.dir) => {
        writeFileSync(join(W, "src/a"), text);
        const pl = new Planner(p.c, W), u = pl.plan(p.c.tests!.steps[0]).units.find((x) => x.unit === A)!;
        return { pl, u };
      };
      /** A green run of it that began at `began`: why what it used is not recorded. */
      const ran = ({ pl, u }: ReturnType<typeof at>, began?: number) => {
        const why = pl.recordObserved(u, used as never, r, pl, began);
        pl.record(u, r, !!why, began);
        return why;
      };
      return { p, at, ran, green: (text: string) => !!at(text).u.green, why: (text: string) => (({ pl, u }) => pl.reason(u))(at(text)) };
    };

    test("what it used on the inputs of the red run counts no more, what it used on others does, also in another worktree", () => {
      const { p, at, ran, green, why } = observed(), W = second(p);
      for (const text of ["1\n", "2\n"]) expect([typeof at(text).u.okey, ran(at(text))]).toEqual(["string", null]);
      expect([green("1\n"), green("2\n")]).toEqual([true, true]);
      const two = at("2\n", W);
      expect([two.pl.red(two.u), green("1\n"), green("2\n"), why("2\n").kind, why("3\n").text]).toEqual([true, true, false, "lost", "src/a changed (used by the test or a process it ran)"]);
      at("2\n"), expect(explainTests(p.c, p.dir).join("\n")).toMatch(/\b1 red since it was green on the same inputs/);
      const one = at("1\n");
      expect([one.pl.red(one.u), one.pl.red(one.u), green("1\n"), p.store.list()]).toEqual([true, false, false, []]);
      expect([ran(at("1\n"), Date.now() + 1), green("1\n"), green("2\n")]).toEqual([null, true, false]);
    }, LIMIT);

    test("a red beside a green, on whatever inputs, as nobody knows what it used: 1 more run; it is not said to be the same inputs", () => {
      const { p, at, ran, green } = observed(), W = second(p), began = Date.now() - 1000;
      ran(at("0\n"));
      const two = at("2\n", W);
      two.pl.red(two.u);
      expect([ran(at("1\n"), began), green("1\n"), green("0\n")]).toEqual(["a run of it was red meanwhile, on these inputs or on others", false, true]);
      expect([ran(at("1\n"), Date.now() + 1), green("1\n")]).toEqual([null, true]);
      // The green one has recorded what it used before the red one has said anything.
      const p2 = observed(), late = p2.at("1\n");
      p2.ran(p2.at("1\n"));
      expect([late.pl.red(late.u), late.pl.redMeanwhile(late.u), p2.green("1\n"), late.pl.store.wasGreen(late.u.key!)]).toEqual([true, true, false, true]);
    }, LIMIT);

    test("a dependency learned since then makes it another key: what it was green on under the first one is no word about that", () => {
      const { p, at, ran } = observed(), first = at("1\n");
      ran(first);
      writeFileSync(learnedFile(p.c), JSON.stringify({ v: 1, deps: [{ step: "unit", unit: A, path: "notes", kind: "file", from: "c".repeat(40), ticket: null, at: "", runs: 0, red: 0 }] }));
      const { pl, u } = at("1\n");
      expect([u.okey === first.u.okey, pl.red(u), pl.store.wasGreen(u.key!)]).toEqual([false, false, false]);
    }, LIMIT);

    test("what it read changed while it was red: neither what it began on nor what is there now counts", () => {
      const { p, at, ran, green } = observed();
      for (const text of ["1\n", "2\n"]) ran(at(text));
      const one = at("1\n");
      writeFileSync(join(p.dir, "src/a"), "2\n");
      one.pl.red(one.u), new Planner(p.c, p.dir).redMeanwhile(one.u);
      expect([green("1\n"), green("2\n")]).toEqual([false, false]);
    }, LIMIT);
  });
});
