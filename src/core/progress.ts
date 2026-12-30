// Progress of long waits — a merge's tests and its place in line, vixtab heavy, vixtab gate --full, session open --wait-gate,
// vixtab usage wait — so nobody waits without knowing how far it is and how long is left.
//  - A long operation calls progress(c, { kind, label }) and then p.phase(...), p.tick(...), p.end(). Each one writes a small
//    JSON record <c.home>/progress/<pid>.json (atomically, at most every 2 s, at once on a phase change) and removes it at the
//    end — also on an error (the callers' finally, and the process's exit) and on SIGINT / SIGTERM. A record whose process is
//    gone (killed hard) is ignored and removed by its readers (owner liveness as in locks.ts).
//  - While a phase runs it prints one line on stderr every progress.intervalSec (config, default 30; VIXTAB_PROGRESS_SEC; 0 =
//    none), and one line when each phase starts: `[merge T-035] tests-pre 2m30s of ~6m (42%), eta 3m30s · step 7/19 unit`.
//    Percent and eta only with an estimate; never above 99 % before the phase ends (past it: "longer than usual (+1m20s)").
//  - Test commands may say which step runs (stdout, alone on a line): `::vixtab-step <i>/<n> <name>` when step i of n starts,
//    `::vixtab-step-done <name> <seconds> ok|fail|cached` when it ends (vixtab test and vixtab cache run print them). The runs
//    of a merge and of vixtab heavy pass their output through unchanged and feed these lines to their record. Each project
//    keeps the recent durations of each step name (<locks>/gate-steps.history.json, cached steps left out) and the step list
//    of the last run: a run's expected rest is then the sum of the medians of its steps not done yet.
//  - Each phase that ends appends one line to <c.home>/timeline.jsonl (phaselog.ts), with its result (ok, fail, timeout,
//    conflict: p.end(result) or the next p.phase(), which ends the one before as ok; the process's exit code when it exits with
//    an operation still open), and each step that ends (::vixtab-step-done) one more: vixtab timeline draws them. An operation
//    killed hard writes nothing: its record is all there was.
//  - Readers: vixtab progress (this project; --all: every project of the machine, through the index of project homes in the
//    machine's lock folder, <machine locks>/progress-homes/), vixtab status, vixtab gate status, vixtab ticket show, and the
//    VS Code extension's status bar, which reads the same files.
//  - Bars: where a phase's fraction is known (progressFraction: its estimate, else its counts; never 100 % while it runs; a
//    wait with a place in line has none), the lines printed for people carry a text bar `████████▌─────────── 42%`, and a
//    split step (tests.steps[].split) one sub-line per part, from the record's optional `parts` (written by the test runner
//    while the parts run). VIXTAB_PROGRESS_BAR=ascii: [####----]; 0: the words only, as before bars. JSON output keeps the words.
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, relative } from "node:path";
import { platform } from "../platform/index.ts";
import { type Config, isId, labelName } from "./config.ts";
import { fmtDur, ordinal } from "./format.ts";
import { machineLocksDir } from "./heavyenv.ts";
import { gone, sweepTemps } from "./locks.ts";
import { type PhaseLine, type PhaseResult, appendLine, timelineFile } from "./phaselog.ts";
import { IS_WIN, VixError, fileKey, isInside, pathKey, tidy, writeAtomic } from "./util.ts";

/** One running long operation, as its record file holds it. Times are ISO strings; expectedMs counts from phaseStartedAt. */
export type ProgressRecord = {
  v: 1;
  /** merge, heavy, gate, session, usage. */
  kind: string;
  /** The ticket id when known, else a worktree or session name. */
  label: string;
  /** The ticket the operation belongs to (null: none; missing in records of an older vixtab). */
  id?: string | null;
  /** The tickets of a batch of the merge worker (then id is null). */
  ids?: string[];
  /** The record's name without .json (<pid> or <pid>-<n>): the phase lines of this run carry it. */
  op?: string;
  /** The project's main checkout and VixTab home (null: an operation outside a project, such as usage wait). */
  project: string | null;
  home: string | null;
  worktree: string | null;
  /** What runs (a command), for tooltips; not part of the line. */
  note: string;
  pid: number;
  host: string;
  started?: number;
  startedAt: string;
  phase: string;
  phaseStartedAt: string;
  /** How long the phase is expected to take in all, from its start; null: no estimate. */
  expectedMs: number | null;
  done: number | null;
  total: number | null;
  unit: string | null;
  detail: string;
  /** The step of the test command that runs (::vixtab-step), null: none said. */
  step: { i: number; n: number; name: string; startedAt: string } | null;
  /** The place in a line (the merge lock): 1 = next. */
  place: { position: number; waiting: number } | null;
  /** The parts of a split step while they run (missing or null otherwise, and in records of an older vixtab). */
  parts?: ProgressPart[] | null;
  updatedAt: string;
};

/**
 * One part of a split step (tests.steps[].split): its units done of its total, its expected length from its own start
 * (null: unknown) and its state; ok, fail or stopped once it ended.
 */
export type ProgressPart = {
  name: string;
  done: number | null;
  total: number | null;
  expectedMs: number | null;
  startedAt: string;
  state: "running" | "ok" | "fail" | "stopped";
};

export type PhaseOptions = {
  /** The phase's expected length in all (ms), null: none. */
  expectedMs?: number | null;
  total?: number | null;
  unit?: string | null;
  detail?: string;
  /** No phase line (short phases: rebase, push): only the record changes. */
  quiet?: boolean;
  /** It began at this time (epoch ms), before this process saw it. */
  since?: number;
};

export type Progress = {
  readonly label: string;
  /** A new phase: its clock starts now; step, place, counts and detail are cleared. */
  phase(name: string, o?: PhaseOptions): void;
  /** Counts within the phase (12 of 29 files), and optionally a new detail. */
  tick(done: number | null, detail?: string): void;
  /** New counts within the phase without a new phase (a merge's tests-pre: 0 of 3 files of the step that starts); null: none. */
  counts(done: number | null, total: number | null, unit?: string | null): void;
  detail(text: string): void;
  /** The phase's expected length in all (ms from its start); null: none. */
  expect(ms: number | null): void;
  /** The phase is expected to end at this time (epoch ms); null: unknown. Less than a second from what it was: no change. */
  until(at: number | null): void;
  place(position: number, waiting: number): void;
  /** The tickets a run of the merge worker is for from now on: its label and whose bars it draws. */
  tickets(ids: string[]): void;
  /** The parts of the split step that runs (null: none, the split ended). A new phase clears them. */
  parts(list: ProgressPart[] | null): void;
  /** A line of the run's output: ::vixtab-step lines move the step and the estimate; any other line is ignored. */
  line(text: string): void;
  /** What the record says now. */
  now(): Readonly<ProgressRecord>;
  /** The current line (with its part lines), as printed. */
  text(now?: number): string;
  /** The operation ends: its phase is logged with `result` (default ok) and `detail` (default the phase's), the record removed. */
  end(result?: PhaseResult, detail?: string): void;
};

/** A merge's or gate run's error as a phase result: tests timed out (124), a conflict (exit 4), anything else fail. */
export function resultOfError(e: unknown): PhaseResult {
  const code = e instanceof VixError ? e.code : 1;
  return code === 124 ? "timeout" : code === 4 ? "conflict" : "fail";
}
/** The first line of an error, for a phase line's detail. */
export const errorLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300);
/** How a process that exits with an operation still open ended it. */
const resultOfExit = (code: number): PhaseResult => (code === 0 ? "ok" : code === 124 ? "timeout" : "fail");

/**
 * The ticket an operation belongs to: the id of the ticket worktree it runs in (<home>/wt-<id>), else its label when that is a
 * ticket id or a session label of one (VE-T-035); null otherwise.
 */
export function ticketIdOf(c: Config, worktree: string | null | undefined, label: string): string | null {
  try {
    if (worktree && isInside(worktree, c.home)) {
      const m = /^wt-(.+)$/.exec(relative(c.home, worktree).split(/[\\/]/)[0]);
      if (m) return m[1];
    }
    const name = labelName(c, label);
    return isId(c, name) ? name : null;
  } catch {
    return null; // a partial config (tests): no ticket
  }
}

/** How often a phase prints its line (seconds; 0 = only the phase lines): VIXTAB_PROGRESS_SEC, else progress.intervalSec. */
export function intervalSecOf(c: Config | null): number {
  const env = process.env.VIXTAB_PROGRESS_SEC;
  if (env !== undefined && env !== "" && Number.isFinite(Number(env)) && Number(env) >= 0) return Number(env);
  return c?.progress?.intervalSec ?? 30;
}

/** A fraction as the percent shown while a phase runs: never above 99. */
const pctOf = (f: number) => Math.min(99, Math.round(f * 100));

/** Elapsed, estimate and eta of a phase: "2m30s of ~6m (42%), eta 3m30s" / "7m20s of ~6m, longer than usual (+1m20s)" / "1m10s". */
export function phaseTiming(elapsedMs: number, expectedMs: number | null): string {
  if (!expectedMs || expectedMs <= 0) return fmtDur(elapsedMs);
  if (elapsedMs > expectedMs) return `${fmtDur(elapsedMs)} of ~${fmtDur(expectedMs)}, longer than usual (+${fmtDur(elapsedMs - expectedMs)})`;
  return `${fmtDur(elapsedMs)} of ~${fmtDur(expectedMs)} (${pctOf(elapsedMs / expectedMs)}%), eta ${fmtDur(expectedMs - elapsedMs)}`;
}

// ── Bars ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** The most a phase still running shows: 100 % only once it ended. */
export const RUNNING_MAX = 0.99;

/**
 * How far something running is, 0…0.99, after `elapsedMs`: its estimate when it has one (elapsed / expectedMs), else its
 * counts (done / total); null when it has neither. The one rule of the CLI's bars, the status bar (extension.js
 * progressFraction, the same rule: test/progress.test.ts compares them) and the Timeline.
 */
export function fractionOf(x: { expectedMs: number | null; done: number | null; total: number | null }, elapsedMs: number): number | null {
  let f: number | null = null;
  if (x.expectedMs && x.expectedMs > 0 && Number.isFinite(elapsedMs)) f = elapsedMs / x.expectedMs;
  else if (x.total && x.total > 0 && typeof x.done === "number") f = x.done / x.total;
  return f === null || !Number.isFinite(f) ? null : Math.min(RUNNING_MAX, Math.max(0, f));
}
/** How far a record's phase is (fractionOf from its start); null for a wait with a place in line (its place says more). */
export const progressFraction = (r: ProgressRecord, now = Date.now()): number | null =>
  r.place ? null : fractionOf(r, now - Date.parse(r.phaseStartedAt));
/** How far a part of a split step is (fractionOf from its own start); 1 once it ended. */
export const partFraction = (p: ProgressPart, now = Date.now()): number | null =>
  p.state !== "running" ? 1 : fractionOf(p, now - Date.parse(p.startedAt));

// Bar glyphs: only ones the editor and terminal fonts have (Consolas, Cascadia, Courier New), so no fallback font breaks a
// bar: █ filled, ─ empty, ▌ a half cell. No frames, eighth blocks or shades.
const clamp01 = (f: number) => (Number.isFinite(f) ? Math.min(1, Math.max(0, f)) : 0);
/**
 * A text bar of `width` cells for a fraction 0…1: █ per full cell, ▌ for a cell at least half done, ─ for the rest. Rounded
 * down: full only at 1.
 */
export function textBar(fraction: number, width = 20): string {
  const w = Math.max(1, Math.floor(width));
  const halves = Math.floor(clamp01(fraction) * w * 2), full = Math.floor(halves / 2), half = halves % 2;
  return "█".repeat(full) + (half ? "▌" : "") + "─".repeat(w - full - half);
}
/** The bar as printed: textBar, or [####----] with VIXTAB_PROGRESS_BAR=ascii. */
export function framedBar(fraction: number, width = 20): string {
  if (!/^ascii$/i.test((process.env.VIXTAB_PROGRESS_BAR ?? "").trim())) return textBar(fraction, width);
  const w = Math.max(1, Math.floor(width)), full = Math.floor(clamp01(fraction) * w);
  return `[${"#".repeat(full)}${"-".repeat(w - full)}]`;
}

/** Whether the lines printed for people carry bars: yes unless VIXTAB_PROGRESS_BAR is 0 (or false, off, no). */
export const barsOn = () => !/^(0|false|off|no)$/i.test((process.env.VIXTAB_PROGRESS_BAR ?? "").trim());

/** Elapsed, estimate and eta after a bar: "<bar> 42% 2m30s of ~6m, eta 3m30s" / "<bar> 7m20s of ~6m, longer than usual (+1m20s)" / "<bar> 41% 1m10s". */
function barTiming(f: number, elapsedMs: number, expectedMs: number | null): string {
  const bar = framedBar(f);
  if (!expectedMs || expectedMs <= 0) return `${bar} ${pctOf(f)}% ${fmtDur(elapsedMs)}`;
  if (elapsedMs > expectedMs) return `${bar} ${phaseTiming(elapsedMs, expectedMs)}`;
  return `${bar} ${pctOf(f)}% ${fmtDur(elapsedMs)} of ~${fmtDur(expectedMs)}, eta ${fmtDur(expectedMs - elapsedMs)}`;
}

/** Whose operation it is: every ticket of a batch, else its label. */
export const nameOf = (r: ProgressRecord) => r.ids?.join(", ") ?? r.label;
/** The operation as ticket `id` sees it: "T-036, 2nd of 3 in the batch T-035, T-036, T-037". */
export function nameFor(r: ProgressRecord, id: string): string {
  const i = r.ids?.indexOf(id) ?? -1;
  return i < 0 ? nameOf(r) : `${id}, ${ordinal(i + 1)} of ${r.ids!.length} in the batch ${nameOf(r)}`;
}

/**
 * The line of a record: `[merge T-035] tests-pre 2m30s of ~6m (42%), eta 3m30s · step 7/19 unit · 12/29 files`, or
 * `[merge T-035] wait-slot 1m10s (all 11 slots busy)`, `[merge T-036] wait-lock 40s of ~5m (13%), eta 4m20s · 2nd of 3 in line`.
 * `bar`: with a text bar when the fraction is known (progressFraction):
 * `[merge T-035] tests-pre ████████──────────── 42% 2m30s of ~6m, eta 3m30s · step 7/19 unit · 12/29 files`.
 * A batch's names its tickets: `[merge T-035, T-036, T-037] tests-pre …`; `name` instead of them.
 */
export function progressLine(r: ProgressRecord, now = Date.now(), o: { bar?: boolean; name?: string } = {}): string {
  const el = now - Date.parse(r.phaseStartedAt), f = o.bar ? progressFraction(r, now) : null;
  let s = `[${r.kind} ${o.name ?? nameOf(r)}] ${r.phase} ${f === null ? phaseTiming(el, r.expectedMs) : barTiming(f, el, r.expectedMs)}`;
  if (r.step) s += ` · step ${r.step.i}/${r.step.n} ${r.step.name}`;
  if (r.place) s += ` · ${ordinal(r.place.position)} of ${r.place.waiting} in line`;
  if (r.total) s += ` · ${r.done ?? 0}/${r.total}${r.unit ? ` ${r.unit}` : ""}`;
  if (r.detail) s += ` (${r.detail})`;
  return s;
}

/**
 * One line per part of a split step, under its record's line, names aligned:
 * `  unit#1 ██████████████────── 72% 7/9 files, eta 40s` / `  unit#2 ████████████████████ 9/9 files, ok`.
 * None without parts (other steps, records of an older vixtab).
 */
export function partLines(r: ProgressRecord, now = Date.now()): string[] {
  const parts = Array.isArray(r.parts) ? r.parts.filter((p) => p && typeof p.name === "string") : [];
  const wide = Math.max(0, ...parts.map((p) => p.name.length));
  return parts.map((p) => {
    const f = partFraction(p, now), running = p.state === "running";
    const counts = typeof p.total === "number" && p.total > 0 ? `${p.done ?? 0}/${p.total}${r.unit ? ` ${r.unit}` : ""}` : "";
    const el = now - Date.parse(p.startedAt), exp = p.expectedMs && p.expectedMs > 0 ? p.expectedMs : null;
    const over = exp !== null && el > exp;
    const eta = running && exp !== null ? (!over ? `eta ${fmtDur(exp - el)}` : `longer than usual (+${fmtDur(el - exp)})`) : "";
    const words = [counts, running ? eta : p.state].filter(Boolean).join(", ");
    const head = f === null ? "" : `${framedBar(f)} ${running && !over ? `${pctOf(f)}% ` : ""}`;
    return `  ${p.name.padEnd(wide)} ${head}${words}`.trimEnd();
  });
}

/**
 * What is printed for people about a record: its line, with a bar and its part lines unless bars are off
 * (VIXTAB_PROGRESS_BAR=0: the line in words, as before bars).
 */
export function progressText(r: ProgressRecord, now = Date.now(), bar = barsOn(), name = nameOf(r)): string {
  return bar ? [progressLine(r, now, { bar: true, name }), ...partLines(r, now)].join("\n") : progressLine(r, now, { name });
}

/**
 * A merge's line for people (vixtab ticket show, vixtab gate status):
 * `tests 7/19 cargo-test-b, 12m elapsed, ~18m left`. `bar`: with a text bar, its percent and the counts when the fraction is
 * known (progressFraction): `tests 7/19 cargo-test-b ████████──────────── 40% 12/29 files, 12m elapsed, ~18m left`.
 */
export function gateLine(r: ProgressRecord, now = Date.now(), o: { bar?: boolean } = {}): string {
  const el = now - Date.parse(r.phaseStartedAt), f = o.bar ? progressFraction(r, now) : null;
  const over = !!r.expectedMs && r.expectedMs > 0 && el > r.expectedMs;
  const left = r.expectedMs && r.expectedMs > 0 ? (!over ? `, ~${fmtDur(r.expectedMs - el)} left` : `, longer than usual (+${fmtDur(el - r.expectedMs)})`) : "";
  const counts = r.total ? ` ${r.done ?? 0}/${r.total}${r.unit ? ` ${r.unit}` : ""}` : "";
  const step = (r.step ? ` ${r.step.i}/${r.step.n} ${r.step.name}` : "") + (f === null ? "" : ` ${framedBar(f)}${over ? "" : ` ${pctOf(f)}%`}${counts}`);
  const what: Record<string, string> = {
    "tests-pre": "tests", "tests-locked": "tests under the merge lock", "tests-retry": "retry of timeouts", "tests-locked-retry": "retry of timeouts under the merge lock",
    "tests-quick": "quick tests", "tests-find": "looking for the ticket that made a test red", "tests-full": "full run", "wait-slot": "waiting for a heavy slot", "wait-lock": "waiting for the merge lock",
    "wait-remote": "waiting for the remote", "wait-batch": "waiting for the merge worker",
  };
  const shown = r.detail && r.phase.startsWith("wait-"), place = r.place ? `, ${ordinal(r.place.position)} of ${r.place.waiting} in line` : "";
  return `${what[r.phase] ?? r.phase}${step}${place}, ${fmtDur(el)} elapsed${left}${shown ? ` (${r.detail})` : ""}`;
}

// ── Step history ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const STEPS_KEEP = 20, STEP_NAMES_MAX = 200;
/** Recent green and red durations (ms) per step name; the names of the last run's steps by position. */
export type StepHistory = { steps: Record<string, number[]>; last: { n: number; names: (string | null)[] } | null };
const stepsFile = (c: Config) => join(c.locks, "gate-steps.history.json");
export function readStepHistory(c: Config): StepHistory {
  try {
    const h = JSON.parse(readFileSync(stepsFile(c), "utf8"));
    const steps: Record<string, number[]> = {};
    for (const [k, v] of Object.entries(h?.steps ?? {})) if (Array.isArray(v)) steps[k] = v.filter((x) => typeof x === "number" && x >= 0);
    const last = h?.last && Number.isInteger(h.last.n) && Array.isArray(h.last.names) ? { n: h.last.n, names: h.last.names } : null;
    return { steps, last };
  } catch {
    return { steps: {}, last: null };
  }
}
/**
 * Change the history and write it back. Concurrent runs (pre phases of several merges) may each write: one of two writes at
 * the same moment can be lost, which only makes a median a sample older.
 */
function editStepHistory(c: Config, edit: (h: StepHistory) => void): void {
  try {
    const h = readStepHistory(c);
    edit(h);
    const names = Object.keys(h.steps);
    for (const k of names.slice(0, Math.max(0, names.length - STEP_NAMES_MAX))) delete h.steps[k];
    mkdirSync(c.locks, { recursive: true });
    writeAtomic(stepsFile(c), JSON.stringify(h));
  } catch {} // a missing sample only makes the estimate older
}
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
export const stepMedian = (h: StepHistory, name: string | null) => (name ? median(h.steps[name] ?? []) : null);

/**
 * The expected rest of a run whose step `i` of `n` (named `name`) has run for `inStepMs` (done: it just ended): what is left of
 * that step's median, plus the medians of the steps after it in the last run's list (when that list had n steps). null when
 * none of them has a median.
 */
export function remainingMs(h: StepHistory, i: number, n: number, name: string, inStepMs: number, done = false): number | null {
  let ms = 0, known = false;
  if (!done) {
    const m = stepMedian(h, name);
    if (m !== null) [ms, known] = [Math.max(0, m - inStepMs), true];
  }
  const list = h.last && h.last.n === n ? h.last.names : [];
  for (let j = i; j < n; j++) {
    const m = stepMedian(h, list[j] ?? null);
    if (m !== null) [ms, known] = [ms + m, true];
  }
  return known ? ms : null;
}

const STEP = /^::vixtab-step (\d+)\/(\d+) (\S+)\s*$/, STEP_DONE = /^::vixtab-step-done (\S+) (\d+(?:\.\d+)?) (ok|fail|cached)\s*$/;
/** A ::vixtab-step line: { i, n, name }; a ::vixtab-step-done line: { name, ms, status }; anything else: null. */
export function parseStepLine(line: string): { i: number; n: number; name: string } | { name: string; ms: number; status: "ok" | "fail" | "cached" } | null {
  const t = line.replace(/\r$/, "");
  const a = STEP.exec(t);
  if (a) {
    const i = Number(a[1]), n = Number(a[2]);
    return i >= 1 && n >= i ? { i, n, name: a[3] } : null;
  }
  const b = STEP_DONE.exec(t);
  return b ? { name: b[1], ms: Math.round(Number(b[2]) * 1000), status: b[3] as "ok" | "fail" | "cached" } : null;
}

// ── Records ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

export const progressDir = (home: string) => join(home, "progress");
const homesDir = () => join(machineLocksDir(), "progress-homes");
const WRITE_EVERY_MS = 2000;

const live = new Set<string>();
/** The operations of this process not ended yet, by record file: each logs its open phase (exit or signal). */
const open = new Map<string, (result: PhaseResult, detail?: string) => void>();
let hooked = false;
/**
 * Remove this process's records when it exits (process.exit, an error that ends it) or is stopped by a signal, after logging
 * the phase each open operation was in: the exit code's result (0 ok, 124 timeout, else fail), or fail for a signal.
 */
function hookExit(): void {
  if (hooked) return;
  hooked = true;
  const clean = (result: PhaseResult, detail?: string) => {
    for (const log of open.values()) log(result, detail);
    open.clear();
    for (const f of live) tidy(f);
    live.clear();
  };
  process.on("exit", (code) => clean(resultOfExit(code ?? 0), code ? `exit ${code}` : undefined));
  const codes: Partial<Record<NodeJS.Signals, number>> = { SIGINT: 2, SIGTERM: 15, ...(IS_WIN ? {} : { SIGHUP: 1 }) };
  for (const [sig, n] of Object.entries(codes) as [NodeJS.Signals, number][])
    process.on(sig, () => {
      clean("fail", `stopped by ${sig}`);
      // Another handler (a bounded run stopping its process group) exits after its own work; alone, exit as the signal would.
      if (process.listenerCount(sig) <= 1) process.exit(128 + n);
    });
}

const indexed = new Set<string>();
/** Tell vixtab progress --all (and the extension) where this project's records are: one small file per home. */
function indexHome(home: string, repo: string): void {
  if (indexed.has(home)) return;
  indexed.add(home);
  try {
    mkdirSync(homesDir(), { recursive: true });
    writeAtomic(join(homesDir(), `${fileKey(pathKey(home))}.json`), JSON.stringify({ home, repo }));
  } catch {}
}

let seq = 0;
/** The record files of this process's operations not ended yet: a second one at the same time gets <pid>-<n>.json. */
const taken = new Set<string>();
/**
 * Start reporting a long operation. `c` null (outside a project): lines only, no record. `print`: where the lines go (default
 * stderr); `intervalSec` overrides the config's. `log` false: its phases are not logged for the timeline.
 */
export function progress(
  c: Config | null,
  o: { kind: string; label: string; id?: string | null; worktree?: string | null; note?: string; print?: (line: string) => void; intervalSec?: number; log?: boolean },
): Progress {
  const print = o.print ?? ((l: string) => console.error(l));
  const every = (o.intervalSec ?? intervalSecOf(c)) * 1000;
  const now = () => new Date().toISOString();
  let file: string | null = null;
  if (c) {
    file = join(progressDir(c.home), `${process.pid}.json`);
    if (taken.has(file)) file = join(progressDir(c.home), `${process.pid}-${++seq}.json`);
    taken.add(file);
  }
  const op = file ? basename(file, ".json") : String(process.pid);
  const id = o.id !== undefined ? o.id : c ? ticketIdOf(c, o.worktree, o.label) : null;
  const r: ProgressRecord = {
    v: 1, kind: o.kind, label: o.label, id, op, project: c?.repo ?? null, home: c?.home ?? null, worktree: o.worktree ?? null, note: o.note ?? "",
    pid: process.pid, host: hostname(), started: platform.startKey(process.pid) || undefined, startedAt: now(),
    phase: "starting", phaseStartedAt: now(), expectedMs: null, done: null, total: null, unit: null, detail: "", step: null, place: null, updatedAt: now(),
  };
  let ended = false, writtenAt = 0, pending: ReturnType<typeof setTimeout> | null = null, timer: ReturnType<typeof setInterval> | null = null;
  let history: StepHistory | null = null;
  const hist = () => (history ??= c ? readStepHistory(c) : { steps: {}, last: null });
  const write = (force = false) => {
    if (!file || ended) return;
    const t = Date.now();
    if (!force && t - writtenAt < WRITE_EVERY_MS) {
      pending ??= setTimeout(() => ((pending = null), write(true)), WRITE_EVERY_MS - (t - writtenAt));
      pending.unref?.();
      return;
    }
    if (pending) clearTimeout(pending);
    pending = null;
    writtenAt = t;
    r.updatedAt = new Date(t).toISOString();
    try {
      mkdirSync(progressDir(c!.home), { recursive: true });
      writeAtomic(file, JSON.stringify(r));
      live.add(file);
    } catch {} // progress is a courtesy: never fail the operation for it
  };
  /** One line of the timeline: the phase that ends now (`step`: a step of it, from `start`). Not for "starting". */
  const logLine = (result: PhaseResult, detail: string, step?: { i: number; n: number; name: string; start: string }) => {
    if (!file || o.log === false || (!step && r.phase === "starting")) return;
    const { start = r.phaseStartedAt, ...s } = step ?? {};
    const line: PhaseLine = {
      v: 1, id: r.id ?? null, ...(r.ids ? { ids: r.ids } : {}), label: r.label, kind: r.kind, phase: r.phase, start, end: now(), result, detail: detail.slice(0, 300), pid: r.pid, op,
      ...(step ? { step: s as PhaseLine["step"] } : {}),
    };
    appendLine(timelineFile(c!.home), line);
  };
  if (file) {
    hookExit();
    indexHome(c!.home, c!.repo);
    open.set(file, (result, detail) => !ended && logLine(result, detail ?? r.detail));
  }
  const elapsed = () => Date.now() - Date.parse(r.phaseStartedAt);
  /** Step history says the rest of the run takes `rest`: the phase is expected to end then. */
  const restIs = (rest: number | null) => {
    if (rest !== null) r.expectedMs = elapsed() + rest;
  };
  const p: Progress = {
    label: o.label,
    phase(name, po = {}) {
      if (ended) return;
      logLine("ok", r.detail);
      Object.assign(r, {
        phase: name, phaseStartedAt: po.since ? new Date(po.since).toISOString() : now(), expectedMs: po.expectedMs && po.expectedMs > 0 ? Math.round(po.expectedMs) : null,
        done: null, total: po.total ?? null, unit: po.unit ?? null, detail: po.detail ?? "", step: null, place: null, parts: null,
      });
      write(true);
      if (!po.quiet) print(`[${r.kind} ${r.label}] ${name}: started${r.expectedMs ? `, expected ~${fmtDur(r.expectedMs)}` : ""}${r.detail ? ` (${r.detail})` : ""}`);
      if (timer) clearInterval(timer);
      timer = every > 0 ? setInterval(() => !ended && print(progressText(r)), every) : null;
      timer?.unref?.();
    },
    tick(done, detail) {
      r.done = done;
      if (detail !== undefined) r.detail = detail;
      write();
    },
    counts(done, total, unit = null) {
      Object.assign(r, { done, total, unit });
      write();
    },
    detail(text) {
      if (r.detail === text) return;
      r.detail = text;
      write();
    },
    expect(ms) {
      r.expectedMs = ms && ms > 0 ? Math.round(ms) : null;
      write();
    },
    until(at) {
      const ms = at === null ? null : Math.max(1, Math.round(at - Date.parse(r.phaseStartedAt)));
      if (ms === r.expectedMs || (ms !== null && r.expectedMs !== null && Math.abs(ms - r.expectedMs) < 1000)) return;
      r.expectedMs = ms;
      write();
    },
    place(position, waiting) {
      if (r.place?.position === position && r.place.waiting === waiting) return;
      r.place = { position, waiting };
      write();
    },
    tickets(ids) {
      if (!ids.length) return;
      r.label = ids.length > 1 ? `${ids[0]} +${ids.length - 1}` : ids[0];
      r.id = ids.length > 1 ? null : ids[0];
      if (ids.length > 1) r.ids = ids;
      else delete r.ids;
      write(true);
    },
    parts(list) {
      r.parts = list && list.length ? list.map((x) => ({ ...x })) : null;
      write();
    },
    line(text) {
      if (!text.startsWith("::vixtab-step")) return;
      const s = parseStepLine(text);
      if (!s) return;
      if ("i" in s) {
        r.step = { i: s.i, n: s.n, name: s.name, startedAt: now() };
        const h = hist();
        if (!h.last || h.last.n !== s.n) h.last = { n: s.n, names: Array(s.n).fill(null) };
        h.last.names[s.i - 1] = s.name;
        if (c) editStepHistory(c, (x) => (x.last = h.last));
        restIs(remainingMs(h, s.i, s.n, s.name, 0));
        write(true);
        return;
      }
      const h = hist();
      if (r.step && r.step.name === s.name) logLine(s.status, "", { i: r.step.i, n: r.step.n, name: s.name, start: r.step.startedAt });
      else logLine(s.status, "", { i: 0, n: 0, name: s.name, start: new Date(Date.now() - s.ms).toISOString() });
      if (s.status !== "cached" && c) {
        const add = (x: StepHistory) => (x.steps[s.name] = [...(x.steps[s.name] ?? []), s.ms].slice(-STEPS_KEEP));
        add(h);
        editStepHistory(c, add);
      }
      if (r.step && r.step.name === s.name) restIs(remainingMs(h, r.step.i, r.step.n, s.name, 0, true));
      write();
    },
    now: () => r,
    text: (t = Date.now()) => progressText(r, t),
    end(result = "ok", detail) {
      if (ended) return;
      logLine(result, detail ?? r.detail);
      ended = true;
      if (file) open.delete(file);
      if (timer) clearInterval(timer);
      if (pending) clearTimeout(pending);
      if (file) {
        tidy(file);
        live.delete(file);
        taken.delete(file);
      }
    },
  };
  return p;
}

/** The label of an operation run in directory `cwd`: the ticket id inside a ticket worktree (<home>/wt-<id>), else the folder's name. */
export function labelOf(c: Config, cwd: string): string {
  const first = isInside(cwd, c.home) ? relative(c.home, cwd).split(/[\\/]/)[0] : "";
  return /^wt-(.+)$/.exec(first)?.[1] ?? basename(cwd);
}

/** A seam for tests: called right before the record of a process that is gone is removed. */
export const progressHooks: { beforeRemove?: (file: string) => void } = {};

/** The live records in `home`'s progress folder; those of processes that are gone are removed. */
export function readProgress(home: string): ProgressRecord[] {
  const dir = progressDir(home), out: ProgressRecord[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  sweepTemps(dir, names);
  for (const n of names.filter((x) => x.endsWith(".json"))) {
    const f = join(dir, n);
    let r: ProgressRecord, text: string;
    try {
      text = readFileSync(f, "utf8");
      r = JSON.parse(text);
    } catch {
      continue; // being replaced, or not ours
    }
    if (!r || typeof r.pid !== "number" || typeof r.phase !== "string") continue;
    if (gone({ pid: r.pid, host: r.host, started: r.started, at: r.startedAt, note: "" })) {
      progressHooks.beforeRemove?.(f);
      try {
        // Only that record: a new process with the same pid may have written its own meanwhile.
        if (readFileSync(f, "utf8") === text) tidy(f);
      } catch {} // removed by another reader
      continue;
    }
    out.push(r);
  }
  return out.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}
/** This project's running long operations. */
export const projectProgress = (c: Config) => readProgress(c.home);
/** Every project's on this machine (the homes in the machine's index; the index file of a home that is gone is removed). */
export function machineProgress(): ProgressRecord[] {
  const out: ProgressRecord[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(homesDir()).filter((n) => n.endsWith(".json"));
  } catch {
    return out;
  }
  const seen = new Set<string>();
  for (const n of names) {
    try {
      const { home } = JSON.parse(readFileSync(join(homesDir(), n), "utf8"));
      if (typeof home !== "string" || seen.has(pathKey(home))) continue;
      if (!existsSync(home)) {
        tidy(join(homesDir(), n));
        continue;
      }
      seen.add(pathKey(home));
      out.push(...readProgress(home));
    } catch {}
  }
  return out.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}
