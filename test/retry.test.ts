// Retry on timeouts under load (src/core/retry.ts, merge.retry): the JUnit failure parser, the output watch, the decision,
// the flaky ledger, the config, and runCachedTests with a stand-in runner whose tests time out once, always, or fail.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, retryConfig } from "../src/core/config.ts";
import {
  DEFAULT_RETRY, type FlakyLine, OutputWatch, flakyCases, flakyFile, flakyWarnings, limitOf, loadOf, readFlaky, recordFlaky, retryLabel, retryLine, retryVerdict,
} from "../src/core/retry.ts";
import { TestStore, junitFailures, runCachedTests } from "../src/core/testcache.ts";
import { VixError } from "../src/core/util.ts";
import { TESTER, gitWith } from "./git.ts";
import { printed } from "./printed.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const root = mkdtempSync(join(tmpdir(), "vixtab-retry-"));
const saved: Record<string, string | undefined> = {};
const ENV = { VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined, VIXTAB_RETRY_CPU: undefined, VIXTAB_TEST_BATCH_CHARS: undefined };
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
/** Run `f` with VIXTAB_RETRY_CPU standing in for the machine's average CPU. */
async function withCpu<T>(pct: number, f: () => Promise<T>): Promise<T> {
  process.env.VIXTAB_RETRY_CPU = String(pct);
  try {
    return await f();
  } finally {
    delete process.env.VIXTAB_RETRY_CPU;
  }
}

const re = new RegExp(DEFAULT_RETRY.timeoutPattern, "i");
const busy = loadOf(94, 6000, null, 80), idle = loadOf(20, 6000, 5000, 80);

describe("parts", () => {
  test("JUnit failures: bun's timeouts (also a hook's), an assertion, vitest/jest messages, error elements, a suite error outside its cases", () => {
    const bun = `<testsuites><testsuite name="test/a.test.ts" file="test/a.test.ts"><testsuite name="grp" file="test/a.test.ts">
      <testcase name="fast" classname="grp" time="0.01" file="test/a.test.ts" />
      <testcase name="slow one" classname="grp" time="5.2" file="test/a.test.ts"><failure type="TimeoutError" message="test timed out" /></testcase>
      <testcase name="bad" classname="grp" time="0.001" file="test/a.test.ts"><failure type="AssertionError" message="expect(received).toBe(expected)&#10;">AssertionError: x</failure></testcase>
    </testsuite></testsuite>
    <testsuite name="hook.test.ts" file="test\\hook.test.ts"><testsuite name="hooky" file="test\\hook.test.ts">
      <testcase name="(unnamed)" classname="hooky" time="0.1" file="test\\hook.test.ts"><failure type="TimeoutError" message="test timed out" /></testcase>
    </testsuite></testsuite></testsuites>`;
    expect(junitFailures(bun, ["test/a.test.ts", "test/hook.test.ts"], root)).toEqual([
      { unit: "test/a.test.ts", test: "grp > slow one", type: "TimeoutError", message: "test timed out", ms: 5200 },
      { unit: "test/a.test.ts", test: "grp > bad", type: "AssertionError", message: "expect(received).toBe(expected)", ms: 1 },
      { unit: "test/hook.test.ts", test: "hooky > (unnamed)", type: "TimeoutError", message: "test timed out", ms: 100 },
    ]);
    const vitest = `<testsuites><testsuite name="test/v.test.ts"><testcase classname="test/v.test.ts" name="waits" time="5.01"><failure message="Test timed out in 5000ms." type="Error">Error: Test timed out</failure></testcase>
      <testcase classname="test/v.test.ts" name="throws" time="0.1"><error type="TypeError"><![CDATA[TypeError: x is undefined
  at y]]></error></testcase></testsuite>
      <testsuite name="test/w.test.ts"><error message="Exceeded timeout of 5000 ms for a hook." type="Error"/><testcase classname="test/w.test.ts" name="ok" time="0"/></testsuite></testsuites>`;
    expect(junitFailures(vitest, ["test/v.test.ts", "test/w.test.ts"], root)).toEqual([
      { unit: "test/v.test.ts", test: "waits", type: "Error", message: "Test timed out in 5000ms.", ms: 5010 },
      { unit: "test/v.test.ts", test: "throws", type: "TypeError", message: "TypeError: x is undefined", ms: 100 },
      { unit: "test/w.test.ts", test: "(suite test/w.test.ts)", type: "Error", message: "Exceeded timeout of 5000 ms for a hook.", ms: null },
    ]);
    expect([limitOf("Test timed out in 5000ms."), limitOf("Exceeded timeout of 5000 ms for a test."), limitOf("timed out after 1.2s"), limitOf("test timed out")]).toEqual([5000, 5000, 1200, null]);
  });

  test("the default pattern: bun, jest, vitest, mocha, Go and generic timeouts; not assertions", () => {
    for (const m of ["TimeoutError test timed out", "TimeoutError ", "Exceeded timeout of 5000 ms for a test.", "Test timed out in 5000ms.", "Error: Timeout of 2000ms exceeded.", "panic: test timed out after 10m0s", "timeout", "request time out"])
      expect([m, re.test(m)]).toEqual([m, true]);
    for (const m of ["AssertionError expect(received).toBe(expected)", "TypeError: timeouts is not a function", "outtimed"]) expect([m, re.test(m)]).toEqual([m, false]);
  });

  test("output watch: timeout lines with bun's test name and time, summary lines of bun, jest, vitest, mocha", () => {
    const w = new OutputWatch(re);
    for (const l of ["test/a.test.ts:", "(fail) grp > slow one [5200.23ms]", "  ^ this test timed out after 5000ms.", "(fail) grp > bad [0.71ms]", "", " 1 pass", " 2 fail"]) w.push(l);
    expect(w.timeouts).toEqual([{ test: "grp > slow one", type: "", message: "^ this test timed out after 5000ms.", ms: 5200 }]);
    expect(w.failures()).toBe(2);
    const count = (lines: string[]) => {
      const x = new OutputWatch(re);
      for (const l of lines) x.push(l);
      return x.failures();
    };
    expect([count(["Tests:       1 failed, 3 passed, 4 total"]), count([" Tests  2 failed | 5 passed (7)"]), count(["  3 failing"]), count(["\x1b[31m 1 fail\x1b[0m"]), count(["nothing"])]).toEqual([1, 2, 3, 1, null]);
  });

  test("the decision: only timeouts, under load, with per-file results or merge.retry.whole; each no says why", () => {
    const to = { unit: "test/a.test.ts", test: "slow", type: "TimeoutError", message: "test timed out", ms: 5200 };
    const bad = { unit: "test/b.test.ts", test: "bad", type: "AssertionError", message: "expected 1", ms: 1 };
    const cfg = { ...DEFAULT_RETRY };
    const one = new OutputWatch(re);
    one.push(" 1 fail");
    expect(retryVerdict(cfg, { code: 1, failures: [to], watch: one, perUnit: true, load: busy })).toEqual({ retry: true, timeouts: [to], load: busy });
    expect(retryVerdict(cfg, { code: 1, failures: [to, bad], perUnit: true, load: busy })).toEqual({ retry: false, why: 'no retry — 1 failure(s) besides the timeouts: test/b.test.ts "bad" (AssertionError)' });
    expect(retryVerdict(cfg, { code: 1, failures: [bad], perUnit: true, load: busy })).toEqual({ retry: false, why: null });
    expect(retryVerdict(cfg, { code: 1, failures: [], perUnit: true, load: busy })).toEqual({ retry: false, why: null }); // a crash
    expect(retryVerdict(cfg, { code: 1, failures: null, perUnit: true, load: busy })).toEqual({ retry: false, why: null }); // no report
    expect((retryVerdict(cfg, { code: 1, failures: [to], perUnit: true, load: idle }) as { why: string }).why).toBe(
      "no retry — 1 test(s) timed out, but not under load (cpu 20 % avg; 1.2× its usual time; a retry needs cpu ≥ 80 % avg or 1.5× the usual time)",
    );
    expect(retryVerdict(cfg, { code: 1, failures: [to], perUnit: true, load: loadOf(20, 9000, 5000, 80) }).retry).toBe(true); // 1.8× slower
    expect((retryVerdict(cfg, { code: 1, failures: [{ ...to, unit: undefined }], perUnit: true, load: busy }) as { why: string }).why).toMatch(/outside the step's files/);
    expect((retryVerdict(cfg, { code: 1, failures: [to], perUnit: false, load: busy }) as { why: string }).why).toMatch(/merge.retry.whole retries the whole command/);
    expect(retryVerdict({ ...cfg, whole: true }, { code: 1, failures: [to], perUnit: false, load: busy }).retry).toBe(true);
    expect(retryVerdict({ ...cfg, timeouts: false }, { code: 1, failures: [to], perUnit: true, load: busy })).toEqual({ retry: false, why: null });
    // Without a report: off unless merge.retry.whole (and then the output decides).
    expect((retryVerdict(cfg, { code: 1, watch: null, perUnit: false, load: busy }) as { why: string }).why).toMatch(/add \{report\}.*or set merge.retry.whole/);
    expect(retryVerdict(cfg, { code: 1, watch: null, perUnit: false, load: idle })).toEqual({ retry: false, why: null });
    const w = new OutputWatch(re);
    for (const l of ["(fail) slow [5200ms]", "  ^ this test timed out after 5000ms.", " 1 fail"]) w.push(l);
    expect(retryVerdict({ ...cfg, whole: true }, { code: 1, watch: w, perUnit: false, load: busy }).retry).toBe(true);
    w.push(" 1 fail"); // a second runner's summary: 2 failed, 1 timeout
    expect((retryVerdict({ ...cfg, whole: true }, { code: 1, watch: w, perUnit: false, load: busy }) as { why: string }).why).toBe("no retry — 2 test(s) failed, 1 of them on a timeout");
  });

  test("the lines: before a retry, the timings label", () => {
    const to = { unit: "test/a.test.ts", test: "slow", type: "Error", message: "Test timed out in 5000ms.", ms: 5200 };
    expect(retryLine([to, { ...to, unit: "test/b.test.ts" }], busy, ["test/a.test.ts", "test/b.test.ts"], 1, 1)).toBe(
      "2 test(s) timed out under load (cpu 94 % avg; 5.2 s > 5.0 s limit) — retrying the 2 file(s) once: test/a.test.ts, test/b.test.ts",
    );
    expect(retryLine([to], loadOf(50, 9000, 5000, 80), null, 2, 2)).toBe("1 test(s) timed out under load (cpu 50 % avg; 1.8× its usual time; 5.2 s > 5.0 s limit) — retrying the whole command (retry 2 of 2)");
    expect([retryLabel({ ms: 65_000, files: 2, passed: true }), retryLabel({ ms: 40_000, files: 0, passed: false })]).toEqual([
      "retry 1m05s: 2 files, timeouts under load", "retry 40s: whole command, failed again",
    ]);
  });

  test("the flaky ledger: one line per retried test case; cases by retries; doctor's warning at 3 in 7 days", () => {
    const home = join(root, "ledger");
    const rec = (test: string, result: "passed" | "failed") => ({ phase: "pre", step: "unit", file: "test/r.test.ts", test, limitMs: 5000, tookMs: 5200, cpuAvg: 94, slowdown: null, signal: "cpu", result });
    recordFlaky(home, "T-001", [rec("repo add", "passed"), rec("other", "passed")]);
    recordFlaky(home, "T-002", [rec("repo add", "passed")]);
    recordFlaky(home, null, [rec("repo add", "failed")]);
    const lines = readFlaky(home);
    expect(lines.length).toBe(4);
    expect(lines[0]).toMatchObject({ v: 1, ticket: "T-001", phase: "pre", step: "unit", file: "test/r.test.ts", test: "repo add", result: "passed", cpuAvg: 94 });
    expect(flakyCases(lines).map((x) => [x.test, x.retries, x.passed, x.failed, x.tickets])).toEqual([["repo add", 3, 2, 1, ["T-001", "T-002"]], ["other", 1, 1, 0, ["T-001"]]]);
    expect(flakyWarnings(home)).toEqual(['test/r.test.ts "repo add" needed 3 retries in 7 days (timeouts under load, 1 failed again) — raise its limit or make it faster']);
    expect(flakyWarnings(home, Date.now() + 8 * 86_400_000)).toEqual([]); // older than 7 days
    recordFlaky(home, null, [{ ...rec("repo add", "passed"), signal: null as never }]); // red and green on the same inputs
    expect(flakyWarnings(home)).toEqual(['test/r.test.ts "repo add" went red 4 times in 7 days and was green on the same inputs (3 of them timeouts under load) — find what it depends on besides its files (the time, the order, another process, the network)']);
    writeFileSync(flakyFile(home), `${readFileSync(flakyFile(home), "utf8")}{"torn`);
    expect(readFlaky(home).length).toBe(5);
    expect(flakyCases(lines as FlakyLine[], Date.now() + 1000)).toEqual([]);
  });

  test("config: merge.retry defaults on, validated with the key's name (exit 2)", () => {
    expect(retryConfig(undefined)).toEqual(DEFAULT_RETRY);
    expect(retryConfig({ timeouts: false, minCpu: 70, max: 2, whole: true, timeoutPattern: "slow" })).toEqual({ timeouts: false, minCpu: 70, max: 2, whole: true, timeoutPattern: "slow" });
    for (const [raw, msg] of [
      [{ max: 3 }, "merge.retry.max must be 1 or 2"],
      [{ minCpu: 120 }, "merge.retry.minCpu must be a percentage"],
      [{ timeouts: "yes" }, "merge.retry.timeouts must be true or false"],
      [{ timeoutPattern: "(" }, "merge.retry.timeoutPattern must be a valid regular expression"],
      [{ retries: 1 }, "merge.retry.retries: unknown key"],
      [true, "merge.retry must be an object"],
    ] as const) {
      let err: unknown;
      try {
        retryConfig(raw);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(VixError);
      expect([(err as VixError).code, (err as VixError).message.slice(0, msg.length)]).toEqual([2, msg]);
    }
  });
});

// ── runCachedTests with a stand-in runner ────────────────────────────────────────────────────────────────────────────────

const git = gitWith({ set: TESTER });
const put = (dir: string, files: Record<string, string>) => {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
};

// Logs the files it was given; per file: TIMEOUT_ONCE times out the first time only (its state in TC_STATE), TIMEOUT
// always, FAIL fails an assertion. Writes a JUnit report like bun's with --report; prints bun-like lines and a summary.
const RUNNER = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
let report = null;
if (args[0] === "--report") { report = args[1]; args.splice(0, 2); }
appendFileSync(process.env.TC_LOG, JSON.stringify(args.map((f) => f.replace(/^\\.\\//, ""))) + "\\n");
const files = args.length ? args : [process.env.TC_WHOLE];
const cases = [];
for (const f of files) {
  const text = readFileSync(f, "utf8"), seen = join(process.env.TC_STATE, f.replace(/[\\\\/.]/g, "_"));
  let kind = text.includes("FAIL") ? "fail" : text.includes("TIMEOUT_ONCE") ? (existsSync(seen) ? "ok" : "timeout") : text.includes("TIMEOUT") ? "timeout" : "ok";
  if (text.includes("TIMEOUT_ONCE")) writeFileSync(seen, "1");
  cases.push([f.replace(/^\\.\\//, ""), kind]);
  if (kind === "timeout") console.log("(fail) slow [5200.00ms]\\n  ^ this test timed out after 5000ms.");
  if (kind === "fail") console.log("(fail) bad [1.00ms]\\nerror: expect(received).toBe(expected)");
}
const failed = cases.filter(([, k]) => k !== "ok").length;
console.log(" " + (cases.length - failed) + " pass\\n " + failed + " fail");
const failure = (k) => k === "timeout" ? '<failure type="TimeoutError" message="test timed out"/>' : k === "fail" ? '<failure type="AssertionError" message="expect(received).toBe(expected)"/>' : "";
if (report) writeFileSync(report, '<testsuites>' + cases.map(([f, k]) => '<testsuite name="' + f + '" file="' + f + '"><testcase name="t" file="' + f + '" time="' + (k === "timeout" ? "5.2" : "0.01") + '">' + failure(k) + "</testcase></testsuite>").join("") + "</testsuites>");
process.exit(failed ? 1 : 0);
`;

let n = 0;
function repo(files: Record<string, string>, config: object) {
  const dir = join(root, `r${++n}`), state = join(root, `r${n}.state`), log = join(root, `r${n}.log`);
  mkdirSync(dir, { recursive: true });
  mkdirSync(state, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  put(dir, { "runner.mjs": RUNNER, ...files });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  const home = join(root, `r${n}.vixtab`);
  put(home, { "vixtab.config.json": JSON.stringify({ heavy: { slots: 4, mem: "512M" }, ...config }) });
  writeFileSync(log, "");
  const lines: string[] = [];
  return {
    dir, home, lines,
    opts: (extra: object = {}) => ({ heavy: false, onLine: (l: string) => lines.push(l), env: { TC_LOG: log, TC_STATE: state, TC_WHOLE: "test/a.test.ts" }, ...extra }),
    ran: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    records: () => new TestStore(join(home, "test-cache")).list().map((r) => r.unit ?? r.step).sort(),
  };
}
const unit = (extra: object = {}) => ({ name: "unit", run: "bun runner.mjs --report {report} {files}", files: "test/**/*.test.ts", inputs: ["runner.mjs"], ...extra });
const FILES = { "test/a.test.ts": "// TIMEOUT_ONCE\n", "test/b.test.ts": "// ok\n" };

describe("runCachedTests: a red step only on timeouts under load runs them once more", () => {
  test("(a) 1 file timed out under load ⇒ that file alone again, passes, no green record for it, retried and flaky.jsonl have it", async () => {
    const r = repo(FILES, { tests: { steps: [unit()] } });
    const res = await withCpu(95, () => runCachedTests(loadConfig(r.dir), r.dir, r.opts({ phase: "pre" })));
    expect(res.code).toBe(0);
    expect(r.ran()).toEqual([["test/a.test.ts", "test/b.test.ts"], ["test/a.test.ts"]]);
    expect(r.lines).toContain("unit: 1 test(s) timed out under load (cpu 95 % avg; 5.2 s) — retrying the 1 file(s) once: test/a.test.ts");
    expect(r.lines).toContain('unit: passed on retry — test/a.test.ts "t" (not recorded green: a test must pass the first time to be cached)');
    expect(r.records()).toEqual(["test/b.test.ts"]);
    expect(res.retried).toEqual([{ phase: "pre", step: "unit", file: "test/a.test.ts", test: "t", limitMs: null, tookMs: 5200, cpuAvg: 95, slowdown: null, signal: "cpu", result: "passed" }]);
    expect(res.retry).toMatchObject({ files: 1, passed: true });
    expect(readFlaky(r.home).map((l) => [l.file, l.result, l.phase])).toEqual([["test/a.test.ts", "passed", "pre"]]);
    // The next run runs it again: it passed only on retry (and passes the first time now).
    expect((await runCachedTests(loadConfig(r.dir), r.dir, r.opts())).ran).toBe(1);
    expect(r.records()).toEqual(["test/a.test.ts", "test/b.test.ts"]);
  }, LIMIT);

  test("(b) the same, not under load ⇒ no retry, red, and why", async () => {
    const r = repo(FILES, { tests: { steps: [unit()] } });
    const res = await withCpu(10, () => runCachedTests(loadConfig(r.dir), r.dir, r.opts()));
    expect([res.code, res.retried, r.ran().length]).toEqual([1, [], 1]);
    expect(r.lines.some((l) => l.startsWith("unit: no retry — 1 test(s) timed out, but not under load (cpu 10 % avg"))).toBe(true);
    expect(existsSync(flakyFile(r.home))).toBe(false);
  }, LIMIT);

  test("(c) a timeout and an assertion failure ⇒ no retry, red", async () => {
    const r = repo({ ...FILES, "test/c.test.ts": "// FAIL\n" }, { tests: { steps: [unit()] } });
    const res = await withCpu(95, () => runCachedTests(loadConfig(r.dir), r.dir, r.opts()));
    expect([res.code, res.retried, r.ran().length]).toEqual([1, [], 1]);
    expect(r.lines).toContain('unit: no retry — 1 failure(s) besides the timeouts: test/c.test.ts "t" (AssertionError)');
  }, LIMIT);

  test("(d) timed out again on retry ⇒ red, failed again on retry; merge.retry.max 2 tries a second time", async () => {
    const r = repo({ "test/a.test.ts": "// TIMEOUT\n", "test/b.test.ts": "// ok\n" }, { tests: { steps: [unit()] } });
    const res = await withCpu(95, () => runCachedTests(loadConfig(r.dir), r.dir, r.opts()));
    expect([res.code, r.ran()]).toEqual([1, [["test/a.test.ts", "test/b.test.ts"], ["test/a.test.ts"]]]);
    expect(r.lines).toContain('unit: failed again on retry: test/a.test.ts "t"');
    expect(res.retried.map((x) => x.result)).toEqual(["failed"]);
    expect(res.steps.map((s) => [s.name, s.status])).toEqual([["unit", "fail"]]);
    const r2 = repo({ "test/a.test.ts": "// TIMEOUT\n" }, { tests: { steps: [unit()] }, merge: { retry: { max: 2 } } });
    const res2 = await withCpu(95, () => runCachedTests(loadConfig(r2.dir), r2.dir, r2.opts()));
    expect([res2.code, r2.ran().length, res2.retried.length]).toEqual([1, 3, 2]);
    expect(r2.lines.filter((l) => /retrying/.test(l)).map((l) => l.replace(/^.*— /, ""))).toEqual(["retrying the 1 file(s) (retry 1 of 2): test/a.test.ts", "retrying the 1 file(s) (retry 2 of 2): test/a.test.ts"]);
  }, LIMIT);

  test("(e) a step without a report: no retry by default (and why); merge.retry.whole retries the whole command from its output", async () => {
    const whole = { name: "tests", run: "bun runner.mjs", inputs: ["runner.mjs", "test/**"] };
    const r = repo(FILES, { tests: { steps: [whole] } });
    const res = await withCpu(95, () => runCachedTests(loadConfig(r.dir), r.dir, r.opts()));
    expect([res.code, r.ran().length]).toEqual([1, 1]);
    expect(r.lines.some((l) => /^tests: no retry — red under load \(cpu 95 % avg\), but without a report .*merge\.retry\.whole$/.test(l))).toBe(true);
    const r2 = repo(FILES, { tests: { steps: [whole] }, merge: { retry: { whole: true } } });
    const res2 = await withCpu(95, () => runCachedTests(loadConfig(r2.dir), r2.dir, r2.opts()));
    expect([res2.code, r2.ran().length, r2.records()]).toEqual([0, 2, []]);
    expect(r2.lines).toContain("tests: 1 test(s) timed out under load (cpu 95 % avg; 5.2 s > 5.0 s limit) — retrying the whole command once");
    expect(res2.retried.map((x) => [x.file, x.test, x.result])).toEqual([["", "slow", "passed"]]);
  }, LIMIT);

  test("(g) merge.retry.timeouts false ⇒ no retry", async () => {
    const r = repo(FILES, { tests: { steps: [unit()] }, merge: { retry: { timeouts: false } } });
    const res = await withCpu(95, () => runCachedTests(loadConfig(r.dir), r.dir, r.opts()));
    expect([res.code, r.ran().length, res.retried]).toEqual([1, 1, []]);
    expect(r.lines.some((l) => /retry/.test(l))).toBe(false);
  }, LIMIT);

  test("a group: the retrying step does not stop its siblings; red again stops them", async () => {
    const steps = [unit({ name: "u1", group: "g", files: "test/a.test.ts" }), unit({ name: "u2", group: "g", files: "test/b.test.ts" })];
    const r = repo(FILES, { tests: { steps } });
    const res = await withCpu(95, () => runCachedTests(loadConfig(r.dir), r.dir, r.opts()));
    expect(res.code).toBe(0);
    expect(res.steps.map((s) => [s.name, s.status]).sort()).toEqual([["u1", "ok"], ["u2", "ok"]]);
    expect(r.lines).toContain("u1: 1 test(s) timed out under load (cpu 95 % avg; 5.2 s) — retrying the 1 file(s) once: test/a.test.ts");
  }, LIMIT);

  test("the progress hook sees the retry start and end", async () => {
    const r = repo(FILES, { tests: { steps: [unit()] } });
    const seen: unknown[] = [];
    await withCpu(95, () => runCachedTests(loadConfig(r.dir), r.dir, r.opts({ progress: { step: () => {}, done: () => {}, retry: (s: object) => void seen.push(s) } })));
    expect(seen).toEqual([{ name: "unit", start: true, files: 1, expectedMs: null }, { name: "unit", start: false, files: 0, expectedMs: null }]);
  }, LIMIT);
});

describe("the CLI", () => {
  const vt = (cwd: string, ...a: string[]) => {
    const r = Bun.spawnSync([process.execPath, CLI, ...a], { cwd, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  test("(f) vixtab flaky lists the ledger's test cases by retries (--json, --since); none says so", () => {
    const r = repo({}, {});
    expect(vt(r.dir, "flaky").out).toMatch(/^No test needed a retry \(/);
    const rec = (test: string, result: "passed" | "failed") => ({ phase: "pre", step: "unit", file: "test/r.test.ts", test, limitMs: null, tookMs: 5200, cpuAvg: 94, slowdown: null, signal: "cpu", result });
    for (const id of ["T-001", "T-002", "T-003"]) recordFlaky(r.home, id, [rec("repo add", id === "T-003" ? "failed" : "passed")]);
    recordFlaky(r.home, "T-001", [rec("other", "passed")]);
    const out = vt(r.dir, "flaky").out.trimEnd().split("\n");
    expect(out.length).toBe(2);
    expect(out[0]).toMatch(/^ {2}3 retries \(2 passed on retry, 1 failed again\), last \d+s ago — test\/r\.test\.ts "repo add" \[unit\] in T-001, T-002, T-003$/);
    expect(printed(vt(r.dir, "flaky", "--json", "--since", "7d")).map((x: { test: string; retries: number }) => [x.test, x.retries])).toEqual([["repo add", 3], ["other", 1]]);
    expect(vt(r.dir, "flaky", "--since", "nope").code).toBe(2);
  }, LIMIT);
});
