// A per-file retry (merge.retry) trusts the JUnit report only when it is complete: every other file of the red run is in it as
// passed, and the runner's summary line counts no more failures than the report holds. A file that fails to load (bun writes
// no testsuite for it) or throws between its tests fails the run without a failure in the report: no retry then, the run
// stays red. The decision alone, then runCachedTests with a stand-in runner.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { DEFAULT_RETRY, OutputWatch, type TestFailure, loadOf, retryVerdict } from "../src/core/retry.ts";
import { runCachedTests } from "../src/core/testcache.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-retryint-"));
const saved: Record<string, string | undefined> = {};
const ENV = { VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_PHASE: undefined, VIXTAB_RETRY_CPU: "95", VIXTAB_TEST_BATCH_CHARS: undefined };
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

const busy = loadOf(94, 6000, null, 80);
const timeout = (unit: string): TestFailure => ({ unit, test: "slow", type: "TimeoutError", message: "test timed out", ms: 5200 });
const watched = (...lines: string[]) => {
  const w = new OutputWatch(new RegExp(DEFAULT_RETRY.timeoutPattern, "i"));
  for (const l of lines) w.push(l);
  return w;
};
const why = (v: ReturnType<typeof retryVerdict>) => (v.retry ? `retry${v.all ? ` all: ${v.all}` : ""}` : v.why);

describe("the decision", () => {
  const files = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];
  test("a file of the run neither passed nor timed out in the report ⇒ no retry, and why", () => {
    const v = retryVerdict(DEFAULT_RETRY, { code: 1, failures: [timeout("test/a.test.ts")], perUnit: true, load: busy, files, passed: new Set(["test/b.test.ts"]) });
    expect(why(v)).toBe("no retry — 1 file(s) of the run are not in its report as passed: test/c.test.ts (a file that fails to load or throws outside its tests can be missing from the report)");
    const ok = retryVerdict(DEFAULT_RETRY, { code: 1, failures: [timeout("test/a.test.ts")], watch: watched(" 1 fail"), perUnit: true, load: busy, files, passed: new Set(["test/b.test.ts", "test/c.test.ts"]) });
    expect(why(ok)).toBe("retry");
  });

  test("the runner's summary counts more failures than the report ⇒ no retry; as many ⇒ retry", () => {
    const passed = new Set(["test/b.test.ts", "test/c.test.ts"]);
    const more = retryVerdict(DEFAULT_RETRY, { code: 1, failures: [timeout("test/a.test.ts")], watch: watched(" 2 pass", " 2 fail"), perUnit: true, load: busy, files, passed });
    expect(why(more)).toBe("no retry — the runner's summary counts 2 failure(s), its report 1: a failure outside the report (a file that failed to load, an error between tests)");
    const same = retryVerdict(DEFAULT_RETRY, { code: 1, failures: [timeout("test/a.test.ts")], watch: watched(" 2 pass", " 1 fail"), perUnit: true, load: busy, files, passed });
    expect(why(same)).toBe("retry");
    const v = (...lines: string[]) => why(retryVerdict(DEFAULT_RETRY, { code: 1, failures: [timeout("test/a.test.ts")], watch: watched(...lines), perUnit: true, load: busy, files, passed }));
    // The timeout may not be the whole red: every file of the run runs again.
    expect(v("nothing")).toBe("retry all: its output does not say how many tests failed");
    expect(v(" 2 pass", " 1 fail", " 1 error")).toBe("retry all: it had an error outside its tests too");
    expect(v(" 2 pass", " 1 fail", " 2 pass", " 1 fail")).toEndWith("; several test summaries in the output were added up: a test that prints a test runner's output can be the cause");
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

// Per file: TIMEOUT_ONCE times out the first time only (state in TC_STATE), with QUIT it then ends the runner (exit 0, no report); CRASH fails at load like bun — counted in the
// summary, no testsuite in the report; BETWEEN passes its test but throws between tests — in the report as passed, counted
// as a failure in the summary; LATE is red after its test has passed, and nothing says so. Bun-like summary on stdout (none with
// TC_MUTE), a JUnit report with --report.
const RUNNER = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
let report = null;
if (args[0] === "--report") { report = args[1]; args.splice(0, 2); }
appendFileSync(process.env.TC_LOG, JSON.stringify(args.map((f) => f.replace(/^\\.\\//, ""))) + "\\n");
const suites = [];
let failed = 0, passed = 0, late = 0;
for (const f of args) {
  const text = readFileSync(f, "utf8"), name = f.replace(/^\\.\\//, ""), seen = join(process.env.TC_STATE, name.replace(/[\\\\/.]/g, "_"));
  if (text.includes("CRASH")) { console.log("error: Cannot find module './missing'\\n# Unhandled error between tests"); failed++; continue; }
  if (text.includes("BETWEEN")) { console.log("# Unhandled error between tests"); failed++; }
  const timeout = text.includes("TIMEOUT_ONCE") && !existsSync(seen);
  if (text.includes("TIMEOUT_ONCE")) writeFileSync(seen, "1");
  if (text.includes("QUIT") && !timeout) process.exit(0);
  if (text.includes("LATE")) late = 1;
  if (timeout) { console.log("(fail) slow [5200.00ms]\\n  ^ this test timed out after 5000ms."); failed++; } else passed++;
  suites.push('<testsuite name="' + name + '" file="' + name + '"><testcase name="t" file="' + name + '" time="' + (timeout ? "5.2" : "0.01") + '">' + (timeout ? '<failure type="TimeoutError" message="test timed out"/>' : "") + "</testcase></testsuite>");
}
if (!process.env.TC_MUTE) console.log(" " + passed + " pass\\n " + failed + " fail");
if (report) writeFileSync(report, "<testsuites>" + suites.join("") + "</testsuites>");
process.exit(failed || late ? 1 : 0);
`;

let n = 0;
function repo(files: Record<string, string>) {
  const dir = join(root, `r${++n}`), state = join(root, `r${n}.state`), log = join(root, `r${n}.log`);
  mkdirSync(dir, { recursive: true });
  mkdirSync(state, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  put(dir, { "runner.mjs": RUNNER, ...files });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  const step = { name: "unit", run: "bun runner.mjs --report {report} {files}", files: "test/**/*.test.ts", inputs: ["runner.mjs"] };
  put(join(root, `r${n}.vixtab`), { "vixtab.config.json": JSON.stringify({ heavy: { slots: 4, mem: "512M" }, tests: { steps: [step] } }) });
  writeFileSync(log, "");
  const lines: string[] = [];
  return {
    dir, lines,
    opts: (env: Record<string, string> = {}) => ({ heavy: false, onLine: (l: string) => lines.push(l), env: { TC_LOG: log, TC_STATE: state, ...env } }),
    ran: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
  };
}

describe("runCachedTests: a red batch whose report is not complete gets no per-file retry", () => {
  test("a file that fails at load (no testsuite in the report) beside a timeout ⇒ no retry, red", async () => {
    const r = repo({ "test/a.test.ts": "// TIMEOUT_ONCE\n", "test/b.test.ts": "// ok\n", "test/c.test.ts": "// CRASH\n" });
    const res = await runCachedTests(loadConfig(r.dir), r.dir, r.opts());
    expect([res.code, res.retried, r.ran()]).toEqual([1, [], [["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"]]]);
    expect(r.lines).toContain("unit: no retry — 1 file(s) of the run are not in its report as passed: test/c.test.ts (a file that fails to load or throws outside its tests can be missing from the report)");
  }, LIMIT);

  test("an error between tests (the file in the report as passed, the summary counts it) beside a timeout ⇒ no retry, red", async () => {
    const r = repo({ "test/a.test.ts": "// TIMEOUT_ONCE\n", "test/b.test.ts": "// ok\n", "test/c.test.ts": "// BETWEEN\n" });
    const res = await runCachedTests(loadConfig(r.dir), r.dir, r.opts());
    expect([res.code, res.retried, r.ran().length]).toEqual([1, [], 1]);
    expect(r.lines).toContain("unit: no retry — the runner's summary counts 2 failure(s), its report 1: a failure outside the report (a file that failed to load, an error between tests)");
  }, LIMIT);

  test("a complete report: the timed-out file alone runs again and passes", async () => {
    const r = repo({ "test/a.test.ts": "// TIMEOUT_ONCE\n", "test/b.test.ts": "// ok\n" });
    const res = await runCachedTests(loadConfig(r.dir), r.dir, r.opts());
    expect([res.code, r.ran()]).toEqual([0, [["test/a.test.ts", "test/b.test.ts"], ["test/a.test.ts"]]]);
  }, LIMIT);

  test("a retry that exits 0 without naming the timed-out file has not shown it green: red", async () => {
    const r = repo({ "test/a.test.ts": "// TIMEOUT_ONCE QUIT\n", "test/b.test.ts": "// ok\n" });
    const res = await runCachedTests(loadConfig(r.dir), r.dir, r.opts());
    expect([res.code, res.retried.map((x) => x.result), r.ran()]).toEqual([1, ["failed"], [["test/a.test.ts", "test/b.test.ts"], ["test/a.test.ts"]]]);
    expect(r.lines).toContain('unit: failed again on retry: test/a.test.ts "t"');
  }, LIMIT);
});

test("a runner that does not say how many tests failed: a timeout repeats the whole run, green, or red for the file that is red after its test has passed", async () => {
  const mute = { TC_MUTE: "1" }, [A, B, C] = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts"];
  const [ok, late] = [repo({ [A]: "// TIMEOUT_ONCE\n", [B]: "// ok\n" }), repo({ [A]: "// TIMEOUT_ONCE\n", [B]: "// ok\n", [C]: "// LATE\n" })];
  const [one, two] = await Promise.all([ok, late].map((r) => runCachedTests(loadConfig(r.dir), r.dir, r.opts(mute))));
  expect([one.code, ok.ran()]).toEqual([0, [[A, B], [A, B]]]);
  expect(ok.lines.join("\n")).toContain("(the retry repeats all 2 files of this run: its output does not say how many tests failed)");
  expect([two.code, late.ran()]).toEqual([1, [[A, B, C], [A, B, C]]]);
}, LIMIT);
