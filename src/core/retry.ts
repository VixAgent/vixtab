// A test run that went red only because tests timed out on a busy machine runs its timed-out tests once more (merge.retry):
// the merge gate (ticket merge / finish, vixtab gate) and vixtab test. Nothing is hidden:
//  - a retry happens only when EVERY failure of the run is a timeout (merge.retry.timeoutPattern against each failed test
//    case's type and message: a JUnit {report}, or — whole-command retries only — the output's timeout lines against its
//    summary line), the machine was under load during the run (its average CPU ≥ merge.retry.minCpu, or the run took ≥ 1.5×
//    its expected time), and the run itself was not stopped by its time limit;
//  - each retry is announced before and judged after (passed on retry / failed again on retry), at most merge.retry.max per
//    step and run; a unit that passed only on retry gets no green record in the test cache;
//  - each retried test case is one line of <home>/flaky.jsonl (ticket, phase, result, load), which vixtab flaky lists and
//    vixtab doctor warns about (≥ 3 retries of a test case in 7 days), and the merged / failed events carry them (retried).
import { join } from "node:path";
import { appendLine, readLines } from "./phaselog.ts";
import { type CpuClock, loadBetween, readCpuClock } from "./resources.ts";
import { fmtSec, nowIso } from "./util.ts";

/** merge.retry of vixtab.config.json (also what vixtab test uses). */
export type RetryConfig = {
  /** Retry runs red only on timeouts under load (false: never). */
  timeouts: boolean;
  /** Average machine CPU (percent, 0–100) during the red run that counts as load. */
  minCpu: number;
  /** Retries per step and run: 1 (default) or 2. */
  max: number;
  /** Without per-file results (no {report}, or a step without files, or the whole-tree test command): retry the whole command. */
  whole: boolean;
  /** What a timeout's failure type and message match (case-insensitive). */
  timeoutPattern: string;
};

/** bun "timed out after" (TimeoutError), jest "Exceeded timeout", vitest "Test timed out", mocha "Timeout of …ms exceeded", Go, generic. */
export const DEFAULT_TIMEOUT_PATTERN = String.raw`timed out after|Exceeded timeout|Test timed out|Timeout of \d+\s*ms exceeded|test timed out|\bTimeoutError\b|\btimed? ?out\b`;
export const DEFAULT_RETRY: RetryConfig = { timeouts: true, minCpu: 80, max: 1, whole: false, timeoutPattern: DEFAULT_TIMEOUT_PATTERN };
/** A run that took this many times its expected time ran on a busy machine (the load signal beside minCpu). */
export const SLOWDOWN = 1.5;

/** One failed test case of a run (a JUnit failure or error element, or a timeout line of the output). */
export type TestFailure = {
  /** The unit (a file of the step) it belongs to; undefined: none of the step's units (or not known). */
  unit?: string;
  /** Its name ("suite > test"), or "(suite <name>)" for an error of a suite outside its test cases (a hook). */
  test: string;
  type: string;
  message: string;
  /** How long it ran, in ms; null: not known. */
  ms: number | null;
};

export const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
/** The pattern of a config, compiled (case-insensitive). */
export const timeoutRegex = (cfg: RetryConfig) => new RegExp(cfg.timeoutPattern, "i");
export const isTimeout = (f: TestFailure, re: RegExp) => re.test(`${f.type} ${f.message}`);
/** A test's limit from its timeout message ("timed out after 5000ms", "Exceeded timeout of 5000 ms", "in 5s"), else null. */
export function limitOf(message: string): number | null {
  const m = /(?:after|of|in)\s+(\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(message);
  return m ? Math.round(Number(m[1]) * (m[2].toLowerCase() === "s" ? 1000 : 1)) : null;
}

/**
 * The failures of a run without a report, seen in its output (stdout and stderr, line by line): the lines that match the
 * timeout pattern (the name and time of a bun "(fail) <name> [<ms>]" line just before, when there is one), and the summary
 * lines of known runners that say how many tests failed (bun " 3 fail", jest "Tests: 3 failed", vitest "Tests 3 failed",
 * mocha "3 failing", node --test "fail 3", pytest "= 3 failed … ="). Keeps the last 400 lines and the first 100 timeouts.
 */
export class OutputWatch {
  readonly timeouts: TestFailure[] = [];
  private tail: string[] = [];
  private prev = "";
  constructor(private re: RegExp) {}
  push(raw: string): void {
    const line = raw.replace(ANSI, "").replace(/\r$/, "");
    if (this.re.test(line) && this.timeouts.length < 100) {
      const named = /^\s*\(fail\)\s+(.+?)(?:\s+\[(\d+(?:\.\d+)?)ms\])?\s*$/.exec(this.prev);
      this.timeouts.push({ test: named ? named[1] : line.trim().slice(0, 160), type: "", message: line.trim(), ms: named?.[2] ? Math.round(Number(named[2])) : null });
    }
    this.prev = line;
    this.tail.push(line);
    if (this.tail.length > 400) this.tail.shift();
  }
  /** How many tests failed, by the summary lines (summed over runners); null: no summary line seen. */
  failures(): number | null {
    return this.counts().reduce<number | null>((a, n) => (a ?? 0) + n, null);
  }
  /**
   * Several summary lines with failures were added up: those of 2 runners, or one that a test prints. It cannot be told which is
   * the run's own, so the sum may be more than what failed, never less.
   */
  summed(): boolean {
    return this.counts().filter((n) => n > 0).length > 1;
  }
  /** Errors outside a test: bun's " 1 error" lines, each with the failures of the summary it belongs to (strayError). */
  errors(): Errors[] {
    const out: Errors[] = [];
    let failed: number | null = null;
    for (const l of this.tail) {
      const m = /^\s*(\d+) (?:(fail)|errors?)\s*$/.exec(l);
      if (m?.[2]) failed = Number(m[1]);
      else if (m && failed !== null) out.push({ failed, errors: Number(m[1]) });
    }
    return out;
  }
  /** The failures that each summary line counts. */
  private counts(): number[] {
    const SUMMARY = [
      /^\s*(\d+) fail\s*$/, // bun
      /^\s*Tests:\s+(?:.*?,\s*)?(\d+) failed\b/, // jest
      /^\s*Tests\s+(\d+) failed\b/, // vitest
      /^\s*(\d+) failing\s*$/, // mocha
      /^\s*(?:#|ℹ)\s*fail (\d+)\s*$/, // node --test
      /^=+ .*?\b(\d+) failed\b.*=+\s*$/, // pytest
    ];
    const out: number[] = [];
    for (const l of this.tail)
      for (const re of SUMMARY) {
        const m = re.exec(l);
        if (m) {
          out.push(Number(m[1]));
          break;
        }
      }
    return out;
  }
}

/** What 1 summary of bun counts: failures, and errors outside a test. */
export type Errors = { failed: number; errors: number };
/**
 * Whether a red run had an error outside its tests that nothing else shows. bun counts a file that fails to load as a failure and
 * as an error, but an error thrown after a file's tests (a timer left behind) only as an error: its report holds that file as
 * passed. So an error is explained only by a failure of the same summary that the report does not hold (`held`: how many it does).
 */
export const strayError = (all: Errors[], held: number) => all.some((s) => s.errors > Math.max(0, s.failed - held));
/** Beside a count that is a sum: where the failures too many can come from. */
export const SUMMED = "several test summaries in the output were added up: a test that prints a test runner's output can be the cause";

// ── Load ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The machine's CPU times now, of every processor group: cpuAvgSince() gives the average busy share since. */
export const cpuClock = (): CpuClock => readCpuClock();
/**
 * Average busy CPU since `c`, in percent (null: no time passed): the machine's or, higher, that of the processor group the run
 * was kept in (`group`): a run in a full group is under load however idle the others are. VIXTAB_RETRY_CPU stands in for it
 * (tests).
 */
export function cpuAvgSince(c: CpuClock, group: number | null = null, now?: CpuClock): number | null {
  const forced = process.env.VIXTAB_RETRY_CPU;
  if (forced !== undefined && forced !== "" && Number.isFinite(Number(forced))) return Math.max(0, Math.min(100, Math.round(Number(forced))));
  const l = loadBetween(c, now ?? cpuClock());
  return l && Math.round(100 * Math.max(l.cpu, (group !== null && l.groups?.[group]) || 0));
}

/** The machine's load during a red run, and which signal says it was under load (null: neither). */
export type Load = { cpuAvg: number | null; tookMs: number; expectedMs: number | null; slowdown: number | null; signal: "cpu" | "slowdown" | "cpu+slowdown" | null };
export function loadOf(cpuAvg: number | null, tookMs: number, expectedMs: number | null, minCpu: number): Load {
  const slowdown = expectedMs && expectedMs > 0 ? Math.round((tookMs / expectedMs) * 10) / 10 : null;
  const cpu = cpuAvg !== null && cpuAvg >= minCpu, slow = slowdown !== null && slowdown >= SLOWDOWN;
  return { cpuAvg, tookMs, expectedMs, slowdown, signal: cpu && slow ? "cpu+slowdown" : cpu ? "cpu" : slow ? "slowdown" : null };
}
const secText = (ms: number) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : fmtSec(ms / 1000));
/** "cpu 94 % avg; 1.8× its usual time" (the slowdown only when known). */
export const loadText = (l: Load) =>
  [l.cpuAvg !== null ? `cpu ${l.cpuAvg} % avg` : "cpu unknown", l.slowdown !== null ? `${l.slowdown}× its usual time` : ""].filter(Boolean).join("; ");

// ── The decision ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * What a red run gets: a retry of its timeouts, or none and why (null: nothing to say — no timeout in it, retries off). all: a
 * per-unit retry repeats every file of the run, not only those with timeouts, for this reason.
 */
export type Verdict = { retry: true; timeouts: TestFailure[]; load: Load; all?: string } | { retry: false; why: string | null };

const caseName = (f: TestFailure) => `${f.unit ? `${f.unit} ` : ""}"${f.test}"`;
const NEEDS = (cfg: RetryConfig) => `cpu ≥ ${cfg.minCpu} % avg or ${SLOWDOWN}× the usual time`;

/**
 * Whether a red run (exit `code`, not stopped by its time limit) is retried. Its failures come from its report (`failures`:
 * null when it wrote none that could be read) or, without a report, from its output (`watch`: null when not watched).
 * perUnit: the retry runs only the units with timeouts (each timeout must name one); otherwise the whole command is retried,
 * which merge.retry.whole must allow. A per-unit retry also trusts the report to be complete: every other unit of the run
 * (`files`) must be in it as passed (`passed`), and the runner's summary line (`watch`, when it saw one) may not count more
 * failures than the report holds — a file that fails to load, or throws between its tests, can be missing from the report
 * while it fails the run. When there is more to the red than its timeouts, or nobody knows (an error outside the tests, no
 * summary line), the retry repeats all files of the run (all): only their exit code can show that the rest is green.
 */
export function retryVerdict(
  cfg: RetryConfig,
  o: { code: number; failures?: TestFailure[] | null; watch?: OutputWatch | null; perUnit: boolean; load: Load; files?: string[]; passed?: ReadonlySet<string> },
): Verdict {
  if (!cfg.timeouts) return { retry: false, why: null };
  const re = timeoutRegex(cfg), load = o.load;
  let timeouts: TestFailure[], whole: { all?: string } = {};
  if (o.failures !== undefined) {
    const all = o.failures ?? [];
    timeouts = all.filter((f) => isTimeout(f, re));
    if (!timeouts.length) return { retry: false, why: null };
    const other = all.filter((f) => !isTimeout(f, re));
    if (other.length) return { retry: false, why: `no retry — ${other.length} failure(s) besides the timeouts: ${caseName(other[0])} (${other[0].type || "failed"})` };
    if (o.perUnit && timeouts.some((f) => !f.unit)) return { retry: false, why: `no retry — a timeout outside the step's files: "${timeouts.find((f) => !f.unit)!.test}"` };
    if (o.perUnit && o.files) {
      const timed = new Set(timeouts.map((f) => f.unit)), missing = o.files.filter((u) => !timed.has(u) && !o.passed?.has(u));
      if (missing.length)
        return { retry: false, why: `no retry — ${missing.length} file(s) of the run are not in its report as passed: ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? ` (+${missing.length - 3} more)` : ""} (a file that fails to load or throws outside its tests can be missing from the report)` };
    }
    const counted = o.perUnit ? (o.watch?.failures() ?? null) : null;
    if (counted !== null && counted > all.length)
      return { retry: false, why: `no retry — the runner's summary counts ${counted} failure(s), its report ${all.length}: a failure outside the report (a file that failed to load, an error between tests)${o.watch!.summed() ? `; ${SUMMED}` : ""}` };
    if (o.perUnit && counted === null) whole = { all: "its output does not say how many tests failed" };
    else if (o.perUnit && strayError(o.watch!.errors(), all.length)) whole = { all: "it had an error outside its tests too" };
  } else {
    if (!o.watch) {
      return {
        retry: false,
        why: load.signal
          ? `no retry — red under load (${loadText(load)}), but without a report VixTab cannot tell timeouts from other failures: add {report} (a JUnit report) to the command, or set merge.retry.whole`
          : null,
      };
    }
    timeouts = o.watch.timeouts;
    if (!timeouts.length) return { retry: false, why: null };
    const failed = o.watch.failures();
    if (failed === null) return { retry: false, why: `no retry — the output shows ${timeouts.length} timeout(s), but no summary line says how many tests failed` };
    if (failed > timeouts.length) return { retry: false, why: `no retry — ${failed} test(s) failed, ${timeouts.length} of them on a timeout` };
    if (failed === 0) return { retry: false, why: `no retry — exit ${o.code}, yet the summary says no test failed` };
  }
  if (!o.perUnit && !cfg.whole)
    return { retry: false, why: `no retry — ${timeouts.length} test(s) timed out${load.signal ? ` under load (${loadText(load)})` : ""}, but the step has no per-file results ("files" and {report}): merge.retry.whole retries the whole command` };
  if (!load.signal) return { retry: false, why: `no retry — ${timeouts.length} test(s) timed out, but not under load (${loadText(load)}; a retry needs ${NEEDS(cfg)})` };
  return { retry: true, timeouts, load, ...whole };
}

/**
 * The line before a retry: "2 test(s) timed out under load (cpu 94 % avg; 5.2 s > 5 s limit) — retrying the 2 file(s) once:
 * test/a.test.ts, test/b.test.ts"; `files` null: the whole command.
 */
export function retryLine(timeouts: TestFailure[], load: Load, files: string[] | null, attempt: number, max: number): string {
  const first = timeouts.find((f) => f.ms !== null) ?? timeouts[0];
  const limit = first ? limitOf(first.message) : null;
  const took = first?.ms != null ? `${secText(first.ms)}${limit !== null ? ` > ${secText(limit)} limit` : ""}` : "";
  const why = [loadText(load), took].filter(Boolean).join("; ");
  const what = files ? `the ${files.length} file(s)` : "the whole command";
  const times = max === 1 ? "once" : `(retry ${attempt} of ${max})`;
  const list = files ? `: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` (+${files.length - 5} more)` : ""}` : "";
  return `${timeouts.length} test(s) timed out under load (${why}) — retrying ${what} ${times}${list}`;
}
/** `<file> "<test>"` of each failure, for "failed again on retry" (at most 5). */
export const failureList = (fs: TestFailure[]) => fs.slice(0, 5).map(caseName).join(", ") + (fs.length > 5 ? ` (+${fs.length - 5} more)` : "");

// ── What was retried: events, the flaky ledger ───────────────────────────────────────────────────────────────────────────

/** One retried test case (merged / failed events: retried; one line of flaky.jsonl). */
export type RetryRecord = {
  /** VIXTAB_PHASE of the run (pre / locked in a merge); null: vixtab test outside one. */
  phase: string | null;
  step: string;
  /** The unit file; "" for a whole-command retry. */
  file: string;
  test: string;
  limitMs: number | null;
  tookMs: number | null;
  cpuAvg: number | null;
  slowdown: number | null;
  signal: string | null;
  result: "passed" | "failed";
};
export const retryRecord = (f: TestFailure, load: Load, step: string, phase: string | null | undefined, result: "passed" | "failed"): RetryRecord => ({
  phase: phase ?? null, step, file: f.unit ?? "", test: f.test, limitMs: limitOf(f.message), tookMs: f.ms, cpuAvg: load.cpuAvg, slowdown: load.slowdown,
  signal: load.signal, result,
});
/** How long the retries of a run took, the files they ran (0: whole commands), and whether every one passed. */
export type RetryTiming = { ms: number; files: number; passed: boolean };
export const addRetry = (a: RetryTiming | null, b: RetryTiming | null): RetryTiming | null =>
  !a ? b : !b ? a : { ms: a.ms + b.ms, files: a.files + b.files, passed: a.passed && b.passed };
/** "retry 1m05s: 2 files, timeouts under load" / "retry 40s: whole command, failed again" (the merge timings line). */
export const retryLabel = (t: RetryTiming) => `retry ${fmtSec(t.ms / 1000)}: ${t.files ? `${t.files} file${t.files === 1 ? "" : "s"}` : "whole command"}, ${t.passed ? "timeouts under load" : "failed again"}`;
/** The short value of the events' human line: 2(passed), 3(failed) — failed when any retried test case failed again. */
export const retriedValue = (rs: { result?: string }[]) => `${rs.length}(${rs.some((r) => r.result !== "passed") ? "failed" : "passed"})`;

/** Stands for the name of a test in the ledger when no report names it. */
export const NO_NAME = "(its report names no test)";
export type FlakyLine = RetryRecord & { v: 1; at: string; ticket: string | null };
export const flakyFile = (home: string) => join(home, "flaky.jsonl");
/** Append the retried test cases of a run to <home>/flaky.jsonl (rotated at 10 MB like the events); never throws. */
export function recordFlaky(home: string, ticket: string | null | undefined, recs: RetryRecord[]): void {
  const at = nowIso();
  for (const r of recs) appendLine(flakyFile(home), { v: 1, at, ticket: ticket ?? null, ...r } satisfies FlakyLine);
}
export const readFlaky = (home: string) =>
  readLines<FlakyLine>(flakyFile(home), (x) => typeof x.test === "string" && typeof x.step === "string" && Number.isFinite(Date.parse(x.at)) && (x.result === "passed" || x.result === "failed"));

/**
 * One test case of the ledger: how often it needed a retry (passed on retry / failed again), when last, in which tickets. mixed: how many of these were no retry of a
 * time limit under load (signal null): it was red and green on the same inputs.
 */
export type FlakyCase = { step: string; file: string; test: string; retries: number; passed: number; failed: number; mixed: number; last: string; tickets: string[] };
/** The ledger's test cases since `sinceMs` (epoch ms; 0 = all), most retries first, then the most recent. */
export function flakyCases(lines: FlakyLine[], sinceMs = 0): FlakyCase[] {
  const by = new Map<string, FlakyCase>();
  for (const l of lines) {
    if (Date.parse(l.at) < sinceMs) continue;
    const k = `${l.step}\0${l.file}\0${l.test}`;
    const c = by.get(k) ?? { step: l.step, file: l.file, test: l.test, retries: 0, passed: 0, failed: 0, mixed: 0, last: l.at, tickets: [] };
    c.retries++;
    if (l.result === "passed") c.passed++;
    else c.failed++;
    if (!l.signal) c.mixed++;
    if (Date.parse(l.at) > Date.parse(c.last)) c.last = l.at;
    if (l.ticket && !c.tickets.includes(l.ticket)) c.tickets.push(l.ticket);
    by.set(k, c);
  }
  return [...by.values()].sort((a, b) => b.retries - a.retries || Date.parse(b.last) - Date.parse(a.last));
}
/** `test/remote.test.ts "repo add"` (the step when there is no file). */
export const flakyName = (c: { step: string; file: string; test: string }) => `${c.file || c.step} "${c.test}"`;
/** vixtab doctor: the test cases that needed a retry at least `min` (3) times in the last `days` (7). */
export function flakyWarnings(home: string, now = Date.now(), days = 7, min = 3): string[] {
  return flakyCases(readFlaky(home), now - days * 86_400_000)
    .filter((c) => c.retries >= min)
    .map((c) => c.mixed ? `${flakyName(c)} went red ${c.retries} times in ${days} days and was green on the same inputs${c.mixed < c.retries ? ` (${c.retries - c.mixed} of them timeouts under load)` : ""} — find what it depends on besides its files (the time, the order, another process, the network)` : `${flakyName(c)} needed ${c.retries} retries in ${days} days (timeouts under load${c.failed ? `, ${c.failed} failed again` : ""}) — raise its limit or make it faster`);
}
