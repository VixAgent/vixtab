// What makes a project's tests slow, and how to make them faster (src/core/testcache.ts runs them):
//
// - `vixtab test --stats`: per step, its slowest units with their last green time and the median of their recent green times,
//   the sum, and the longest part of its split (a number, or what split "auto" would choose now) — the floor when one unit
//   takes at least half of it.
// - `vixtab test --suggest-deps`: per `deps` entry, which test files actually reference each target glob — the folder or a
//   path under it in the test file or its import closure, as an import, a require, or a string literal ("extension/",
//   join(root, "extension", …)) — and a narrowed `deps` object to paste: a target referenced by more than half the test files
//   stays under the entry's glob (so does one the CLI the tests start is built from), one referenced by fewer becomes per-file
//   entries, one referenced by none is dropped. Static: what a process the tests start reads at run time is not seen.
// - depsWarnings (vixtab doctor, and vixtab test once a day): a target glob that matches many files while fewer than half the
//   test files reference it. splitHints (the same places): a step with files and no split that takes over 3 minutes.
import { readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join, posix } from "node:path";
import type { Config, SplitAuto, TestStep } from "./config.ts";
import { SPLIT_CPUS_PER_PART } from "./config.ts";
import { fmtDuration } from "./format.ts";
import { Planner, StepRuns, dealParts, floorLine, fmtSec, globMatcher, pickSteps, splitChoice, splitCpus, stepRunsFile, storeDir, stripHashbang } from "./testcache.ts";
import { nowIso } from "./util.ts";

// ── --stats ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One unit of a step in --stats: its last green time, the median of its recent green times and how many there are. */
export type UnitStat = { unit: string; lastMs: number; medianMs: number | null; runs: number };
/** One step in --stats (ms; null: no unit has a time yet). */
export type StepStats = {
  name: string;
  /** Its units: the files of a step with files, else 1. */
  units: number;
  /** Units with a last green time. */
  timed: number;
  /** Their last green times added up (a unit without one counts as the mean of the others); null: none. */
  sumMs: number | null;
  split: number | "auto" | SplitAuto | null;
  /** Parts a full run would use now (1 without split), the longest one's expected time, split "auto"'s note. */
  parts: number;
  longestPartMs: number | null;
  auto: string | null;
  /** The slowest unit when it takes at least half the longest part, and the line that says so. */
  floor: string | null;
  /** The slowest units (at most `top`), slowest first. */
  slowest: UnitStat[];
};

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

/** `vixtab test --stats`: per step (or only `step`), its slowest units and what a full run of it would take now. */
export function testStats(c: Config, W: string, o: { step?: string; top?: number; cpus?: number } = {}): StepStats[] {
  const pl = new Planner(c, W), cpus = o.cpus ?? splitCpus(c), top = o.top ?? 10;
  return pickSteps(c, o).map((step): StepStats => {
    const units = step.files ? pl.tree.files.filter(globMatcher(step.files)) : [""];
    const times = units.map((unit) => ({ unit, ms: pl.lastMsOf(step.name, unit) }));
    const known = times.filter((t): t is { unit: string; ms: number } => t.ms !== null);
    const mean = known.length ? known.reduce((a, t) => a + t.ms, 0) / known.length : 0;
    const sumMs = known.length ? Math.round(known.reduce((a, t) => a + t.ms, 0) + mean * (units.length - known.length)) : null;
    let parts = 1, longestPartMs = sumMs, auto: string | null = null;
    if (step.split && step.files && units.length > 1) {
      const ch = splitChoice(step.split, times.map((t) => t.ms), cpus), d = dealParts(times, ch.n);
      [parts, auto] = [d.parts.length, ch.note];
      longestPartMs = known.length ? Math.max(...d.parts.map((p) => p.ms)) : null;
    }
    const slowest = [...known]
      .sort((a, b) => b.ms - a.ms || (a.unit < b.unit ? -1 : 1))
      .slice(0, top)
      .map((t): UnitStat => {
        const recent = pl.recentMs(step.name, t.unit);
        return { unit: t.unit, lastMs: t.ms, medianMs: recent.length > 1 ? median(recent) : null, runs: recent.length };
      });
    const floor = step.files && longestPartMs !== null ? floorLine(known, longestPartMs) : null;
    const split = step.split === undefined ? null : typeof step.split === "number" ? step.split : step.split.max === null && (step.split.cpusPerPart ?? SPLIT_CPUS_PER_PART) === SPLIT_CPUS_PER_PART ? "auto" : { ...step.split, cpusPerPart: step.split.cpusPerPart ?? SPLIT_CPUS_PER_PART };
    return { name: step.name, units: step.files ? units.length : 1, timed: known.length, sumMs, split, parts, longestPartMs, auto, floor, slowest };
  });
}

/** --stats for people: one head line per step, its slowest units, its floor. */
export function statsLines(stats: StepStats[]): string[] {
  const out: string[] = [];
  for (const s of stats) {
    if (!s.timed) {
      out.push(`${s.name}: ${s.units === 1 && !s.slowest.length ? "1 unit" : `${s.units} files`}, no green run recorded yet`);
      continue;
    }
    if (s.slowest.length === 1 && s.slowest[0].unit === "") {
      const u = s.slowest[0];
      out.push(`${s.name}: last green ${fmtSec(u.lastMs)}${u.medianMs !== null ? ` (median ${fmtSec(u.medianMs)} of ${u.runs} runs)` : ""}`);
      continue;
    }
    const sum = `${fmtSec(s.sumMs!)} in all${s.timed < s.units ? ` (${s.timed} with a time, the others counted as their mean)` : ""}`;
    const how = s.split === null
      ? `no split: one run of ~${fmtSec(s.longestPartMs!)}`
      : `${typeof s.split === "number" ? `split ${s.split}` : "split auto"} ⇒ ${s.parts} part${s.parts === 1 ? "" : "s"}${s.auto ? ` (${s.auto})` : ""}, longest part ~${fmtSec(s.longestPartMs!)}`;
    out.push(`${s.name}: ${s.units} files, ${sum}; ${how}`);
    const w = Math.max(...s.slowest.map((u) => u.unit.length));
    for (const u of s.slowest) out.push(`  ${u.unit.padEnd(w)}  ${fmtSec(u.lastMs).padStart(7)}${u.medianMs !== null ? `  (median ${fmtSec(u.medianMs)} of ${u.runs} runs)` : ""}`);
    if (s.floor) out.push(`  ${s.floor}`);
  }
  return out;
}

// ── --suggest-deps ───────────────────────────────────────────────────────────────────────────────────────────────────────

/** One target glob of a deps entry: which units of the entry reference it, and what to do with it. */
export type TargetUse = {
  /** The entry's unit glob and the target glob. */
  units: string;
  glob: string;
  /** The entry's units (test files) and those that reference the target. */
  total: number;
  refs: string[];
  /** Files of the tree the target matches. */
  files: number;
  /**
   * kept: stays under the entry's glob; narrowed: per-file entries; dropped: no unit references it; covered: every unit of the
   * entry has an observed set, which records what it uses of the target at run time (refs: the units that used it) — the
   * target stays too, as tracing is experimental and can miss a use.
   */
  verdict: "kept" | "narrowed" | "dropped" | "covered";
  why: string;
};
/** observed: of an observed step, how many of its test files have an observed set. */
export type DepsSuggestion = { step: string; total: number; targets: TargetUse[]; deps: Record<string, string[]>; changed: boolean; observed?: number };

const JS = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const LITERAL = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
const JOIN_CALL = /\b(?:join|resolve)\s*\(((?:[^()]|\([^()]*\))*)\)/g;
const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The folder (or file) a glob names before its first glob character: "extension/**" → "extension"; "" when none. */
export function staticBase(glob: string): string {
  const g = glob.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  const i = g.search(/[*?[\]{}]/);
  if (i < 0) return g;
  const head = g.slice(0, i);
  return head.includes("/") ? head.slice(0, head.lastIndexOf("/")) : "";
}

/** The string literals of a JS/TS source (its comments stripped first by the transpiler) and the literals passed to join()/resolve(). */
export function sourceLiterals(code: string, path: string): { all: string[]; joined: string[] } {
  let js = code;
  try {
    const loader = /\.tsx$/i.test(path) ? "tsx" : /\.[cm]?ts$/i.test(path) ? "ts" : /\.jsx$/i.test(path) ? "jsx" : "js";
    js = new Bun.Transpiler({ loader, trimUnusedImports: false }).transformSync(stripHashbang(code));
  } catch {} // the raw text: comments may add literals, which only keeps more targets
  const lits = (text: string) => [...text.matchAll(LITERAL)].map((m) => (m[1] ?? m[2] ?? m[3] ?? "").replace(/\$\{[^}]*\}/g, "\0").replace(/\\\\/g, "/").replace(/\\/g, "/"));
  return { all: lits(js), joined: [...js.matchAll(JOIN_CALL)].flatMap((m) => lits(m[1])) };
}

/**
 * Whether literals reference the path `base`: a literal with base as whole path segments next to a separator ("extension/",
 * "../extension/x", `${root}/extension`) or that is base itself when it has a "/" or a "." (a file such as "install.sh"), or
 * base's first segment as an argument of join()/resolve() (join(root, "extension", …)). A bare word ("extension") is not a path.
 */
export function literalsReference(l: { all: string[]; joined: string[] }, base: string): boolean {
  const segs = base.split("/"), re = new RegExp(`(?:^|[/\\0])${segs.map(escapeRe).join("/")}(?:[/\\0]|$)`);
  const pathy = segs.length > 1 || base.includes(".");
  return l.all.some((t) => re.test(t) && (pathy || t !== base)) || l.joined.includes(segs[0]);
}

/** The files the package's own CLI starts from: package.json bin (a path or each value) and main, as tree paths. */
function cliEntries(pl: Planner): string[] {
  try {
    const p = JSON.parse(readFileSync(join(pl.W, "package.json"), "utf8"));
    const bin = typeof p.bin === "string" ? [p.bin] : p.bin && typeof p.bin === "object" ? Object.values(p.bin) : [];
    return [...bin, p.main].filter((x): x is string => typeof x === "string").map((x) => posix.normalize(x.replace(/\\/g, "/")).replace(/^\.\//, "")).filter((x) => pl.tree.set.has(x));
  } catch {
    return [];
  }
}

/**
 * suggestDeps for one step with deps. Of an observed step, what a unit used at run time (its observed set) counts as a
 * reference too, and an entry whose units all have an observed set is covered: tracing records what they use of it, and the
 * entry stays (the tracer can miss a use).
 */
function suggestStep(pl: Planner, step: TestStep): DepsSuggestion {
  const units = pl.tree.files.filter(globMatcher(step.files!));
  const literals = new Map<string, { all: string[]; joined: string[] } | null>();
  const litsOf = (f: string) => {
    if (!literals.has(f)) {
      let v: { all: string[]; joined: string[] } | null = null;
      try {
        v = sourceLiterals(readFileSync(join(pl.W, f), "utf8"), f);
      } catch {}
      literals.set(f, v);
    }
    return literals.get(f);
  };
  // Each unit's closure (null: it could not be scanned — it then counts as referencing every target), and whether it starts processes.
  const info = new Map<string, { files: Set<string>; spawns: boolean } | null>();
  for (const u of units) {
    try {
      const cl = pl.closure(u);
      info.set(u, { files: cl.files, spawns: cl.wide.some((w) => w.startsWith("starts processes")) });
    } catch {
      info.set(u, null);
    }
  }
  // The package's CLI and its import closure: a unit that starts processes may start it, so what it references counts too.
  const cli = new Set<string>();
  // Files of that closure that could not be read as code: what the CLI is built from is then unknown, so every target stays.
  const unread = new Set<string>();
  if ([...info.values()].some((x) => x?.spawns))
    for (const e of cliEntries(pl)) {
      try {
        for (const f of pl.closure(e).files) cli.add(f);
      } catch (err) {
        cli.add(e);
        unread.add(/^cannot (?:parse|read) (.+?): /.exec((err as Error).message)?.[1] ?? e);
      }
    }
  for (const x of info.values()) if (x?.spawns) for (const f of cli) x.files.add(f);
  // Of an observed step, what each unit with an observed set used at run time (folders it listed end in "/").
  const used = new Map<string, string[]>();
  if (pl.observed(step)) for (const u of units) {
    const l = pl.lastUsed({ step: step.name, unit: u });
    if (l) used.set(u, l);
  }
  /** Whether a unit's observed set touches the target: a path it matches, or a folder listed at or under its base. */
  const usedIt = (u: string, gm: (p: string) => boolean, base: string) =>
    !!used.get(u)?.some((p) => (p.endsWith("/") ? !!base && (p === `${base}/` || p.startsWith(`${base}/`)) : gm(p)));
  /** Whether file f references the target (matcher gm, base): it is one of its files, or one of its literals names it. */
  const refMemo = new Map<string, boolean>();
  const refers = (f: string, glob: string, gm: (p: string) => boolean, base: string) => {
    const k = `${glob}\0${f}`;
    let v = refMemo.get(k);
    if (v === undefined) {
      const l = JS.test(f) ? litsOf(f) : undefined;
      v = gm(f) || l === null || (!!l && literalsReference(l, base));
      refMemo.set(k, v);
    }
    return v;
  };
  const targets: TargetUse[] = [], deps: Record<string, string[]> = {}, perFile = new Map<string, string[]>();
  const add = (map: Record<string, string[]> | Map<string, string[]>, k: string, globs: string[]) => {
    const cur = (map instanceof Map ? map.get(k) : map[k]) ?? [];
    for (const g of globs) if (!cur.includes(g)) cur.push(g);
    map instanceof Map ? map.set(k, cur) : (map[k] = cur);
  };
  for (const d of step.deps) {
    const mine = units.filter(globMatcher([d.units])), negs = d.globs.filter((g) => g.startsWith("!")), keep: string[] = [];
    // Every unit of the entry has an observed set: which files use a target is known better than from the static references.
    const covered = mine.length > 0 && mine.every((u) => used.has(u));
    for (const glob of d.globs.filter((g) => !g.startsWith("!"))) {
      const gm = globMatcher([glob]), base = staticBase(glob), files = pl.tree.files.filter(gm).length;
      const t: TargetUse = { units: d.units, glob, total: mine.length, refs: [], files, verdict: "kept", why: "" };
      targets.push(t);
      if (covered) {
        t.refs = mine.filter((u) => usedIt(u, gm, base));
        t.verdict = "covered";
        t.why = `kept: tracing saw ${t.refs.length} of its ${mine.length} file${mine.length === 1 ? "" : "s"} use it at run time, but tracing is experimental and can miss a use`;
        keep.push(glob);
        continue;
      }
      if (!base) {
        t.refs = mine;
        t.why = "kept: the glob names no folder, so references cannot be told";
        keep.push(glob);
        continue;
      }
      t.refs = mine.filter((u) => {
        const x = info.get(u);
        return !x || usedIt(u, gm, base) || [...x.files].some((f) => refers(f, glob, gm, base));
      });
      const n = t.refs.length, of = `${n} of ${mine.length} file${mine.length === 1 ? "" : "s"}`;
      if (unread.size) t.why = `kept: ${[...unread].join(", ")} could not be read as code, so the CLI the tests start may use any target`;
      else if ([...cli].some(gm)) [t.why] = [`kept: referenced by ${of} (the CLI the tests start is built from it)`];
      else if (n * 2 > mine.length) t.why = `kept: referenced by ${of}`;
      else if (n === 0) [t.verdict, t.why] = ["dropped", "dropped: referenced by no test file"];
      else [t.verdict, t.why] = ["narrowed", `per file: referenced by ${of} (${t.refs.slice(0, 5).join(", ")}${n > 5 ? `, … and ${n - 5} more` : ""})`];
      if (t.verdict === "kept") keep.push(glob);
      else if (t.verdict === "narrowed") for (const u of t.refs) add(perFile, u, [glob, ...negs]);
    }
    if (keep.length) add(deps, d.units, [...keep, ...negs]);
  }
  for (const u of [...perFile.keys()].sort()) add(deps, u, perFile.get(u)!);
  const before = JSON.stringify(Object.fromEntries(step.deps.map((d) => [d.units, d.globs])));
  return { step: step.name, total: units.length, targets, deps, changed: JSON.stringify(deps) !== before, ...(pl.observed(step) ? { observed: used.size } : {}) };
}

/** `vixtab test --suggest-deps`: for each step with deps (or only `step`), what its test files reference, and narrower deps. */
export function suggestDeps(c: Config, W: string, o: { step?: string } = {}): DepsSuggestion[] {
  const steps = pickSteps(c, o).filter((s) => s.files && s.deps.length);
  if (!steps.length) return [];
  const pl = new Planner(c, W);
  try {
    return steps.map((s) => suggestStep(pl, s));
  } finally {
    pl.save();
  }
}

/** --suggest-deps for people: per step, one line per target, then the deps object to paste (or that it is narrow already). */
export function suggestLines(list: DepsSuggestion[]): string[] {
  if (!list.length) return ['no step has "deps": nothing to narrow'];
  const out: string[] = [];
  for (const s of list) {
    out.push(`${s.step}: deps for ${s.total} test files (static: an import, require or string literal naming the target in the test file, its import closure, or for a test that starts processes the CLI's closure; what other programs read at run time is not seen, so check before pasting)`);
    if (s.observed)
      out.push(`  observed: ${s.observed} of ${s.total} files have an observed set (what they used at run time counts as a reference)`);
    for (const t of s.targets) out.push(`  "${t.units}" → "${t.glob}": ${t.why}`);
    if (!s.changed) {
      out.push(`  the deps of ${s.step} are as narrow as these references allow`);
      continue;
    }
    out.push(`suggested "deps" for step ${s.step} (paste over its "deps"):`);
    const keys = Object.keys(s.deps);
    out.push("{", ...keys.map((k, i) => `  ${JSON.stringify(k)}: [${s.deps[k].map((g) => JSON.stringify(g)).join(", ")}]${i < keys.length - 1 ? "," : ""}`), "}");
  }
  return out;
}

/** A target glob matching at least this many files, read by fewer than half the test files, is worth a warning. */
export const DEPS_MANY_FILES = 10;

/**
 * The broad deps of a project: per target glob that matches at least DEPS_MANY_FILES files while fewer than half of its entry's
 * test files reference it (and the CLI the tests start is not built from it) — 'deps "test/**" → "extension/**": only 5 of
 * 46 test files read it; run vixtab test --suggest-deps'.
 */
export function depsWarnings(c: Config, W: string): string[] {
  if (!c.tests) return [];
  return suggestDeps(c, W).flatMap((s) =>
    s.targets
      .filter((t) => (t.verdict === "narrowed" || t.verdict === "dropped") && t.files >= DEPS_MANY_FILES)
      .map((t) => `deps "${t.units}" → "${t.glob}": only ${t.refs.length} of ${t.total} test files read it; run vixtab test --suggest-deps`),
  );
}

/** Steps with "observe": true: what the project accepted by turning on an experimental rule (doctor and the daily hint say it). */
export const observeWarnings = (c: Config): string[] =>
  (c.tests?.steps ?? [])
    .filter((s) => s.files && s.observe === true)
    .map((s) => `${s.name}: "observe": true is experimental — a use the tracer does not see can leave a test that should run skipped as green; remove it for the static rules, or run vixtab test --no-cache before you rely on a green result`);

/** A step with files and no split taking longer than this (its last run, or its files' recorded times added up) gets a hint. */
export const SPLIT_HINT_MS = 180_000;

/**
 * Steps that would run faster split: a step with files and no split whose last run, or whose files' last green times added up,
 * took over 3 minutes, and for which split "auto" would choose 2 parts or more — 'unit: 12m in one process; if its test files
 * are independent, add "split": "auto" (≈ 3m with 8 parts by the recorded times)'. split stays opt-in: parts that run at the
 * same time break test files that share ports or temporary folders.
 */
export function splitHints(c: Config, W: string, o: { cpus?: number } = {}): string[] {
  const steps = (c.tests?.steps ?? []).filter((s) => s.files && !s.split);
  if (!steps.length) return [];
  const pl = new Planner(c, W), runs = new StepRuns(stepRunsFile(c)), cpus = o.cpus ?? splitCpus(c), out: string[] = [];
  for (const step of steps) {
    const times = pl.tree.files.filter(globMatcher(step.files!)).map((unit) => ({ unit, ms: pl.lastMsOf(step.name, unit) }));
    const known = times.filter((t) => t.ms !== null);
    const recorded = known.length ? Math.round((known.reduce((a, t) => a + t.ms!, 0) / known.length) * times.length) : 0;
    const took = Math.max(runs.get(step.name).at(-1)?.ms ?? 0, recorded);
    if (took <= SPLIT_HINT_MS || times.length < 2) continue;
    const ch = splitChoice({ max: null, cpusPerPart: SPLIT_CPUS_PER_PART }, times.map((t) => t.ms), cpus);
    if (ch.n < 2) continue;
    const d = dealParts(times, ch.n), by = known.length ? `≈ ${fmtDuration(Math.max(...d.parts.map((p) => p.ms)))} with ${ch.n} parts by the recorded times` : `${ch.n} parts by count`;
    out.push(`${step.name}: ${fmtDuration(took)} in one process; if its test files are independent, add "split": "auto" (${by})`);
  }
  return out;
}

/**
 * vixtab test's daily look at its config: observeWarnings, splitHints and depsWarnings at most once a day per project
 * (<home>/test-cache/.deps-checked), one line each ([] when there is nothing to say, it is not time yet, or the check failed:
 * never in the way of the tests).
 */
export function dailyTestHints(c: Config, W: string, now = Date.now()): string[] {
  const marker = join(storeDir(c), ".deps-checked");
  try {
    if (now - statSync(marker).mtimeMs < 86_400_000) return [];
  } catch {}
  const one = (w: string[], more: string) => (w.length ? [`tests: ${w[0]}${w.length > 1 ? ` (+${w.length - 1} more: ${more})` : ""}`] : []);
  try {
    mkdirSync(storeDir(c), { recursive: true });
    writeFileSync(marker, nowIso());
  } catch {
    return [];
  }
  const out: string[] = one(observeWarnings(c), "vixtab doctor");
  try {
    out.push(...one(splitHints(c, W), "vixtab doctor"));
  } catch {}
  try {
    out.push(...one(depsWarnings(c, W), "vixtab doctor"));
  } catch {}
  return out;
}
