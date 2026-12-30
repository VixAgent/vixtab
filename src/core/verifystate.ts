// What the verification of main (src/core/verify.ts) found, for everybody who only reads it: the test planner, merges, status,
// wait. Light on purpose: it imports nothing of the merge or the test cache.
//  - <home>/verify/state.json: the newest commit whose whole suite was green, the newest one judged, the tests that are red on
//    main now (RedTest) and those that were (closed).
//  - <home>/verify/units.json: per test file, the newest commit of main it passed on, where a search for the commit that broke
//    it starts.
//  - <home>/learned-deps.json: dependencies learned from red tests (LearnedDep). The planner reads them like `deps`.
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { platform } from "../platform/index.ts";
import { startLog } from "./bglog.ts";
import type { Config } from "./config.ts";
import { CPUS_ENV, SLOT_ENV } from "./heavyenv.ts";
import { locksOf, mainSeen } from "./maingit.ts";
import { projectProgress } from "./progress.ts";
import { type InRun, type RedUnit, type SameRun, aboutOf, byRun, idOf, runKey, togetherText, unitsOfRun } from "./redrun.ts";
import { git } from "./run.ts";
import { selfArgv } from "./self.ts";
import { nowIso, writeAtomic } from "./util.ts";

/** The verification's worktree: not a ticket id, so no ticket worktree ever has its name. */
export const VERIFY_WORKTREE = "wt-verify";
export const verifyWorktreeOf = (c: Pick<Config, "home">) => `${c.home}/${VERIFY_WORKTREE}`;
/** Held by the verification of the project that runs now. */
export const VERIFY_LOCK = "verify";
/** Held for a read and a write of the files below. */
const STATE_LOCK = "verify-state";

/**
 * A test that is red on main. why: "commit" — `sha` broke it; "no-commit" — it is red on the last commit it passed on too, so
 * nothing in the repository broke it; "no-base" — no earlier commit is known to pass it; "unsteady" — on the commits in between
 * it did not fail the same way twice; "new" — in no listed one: nobody has looked for the commit yet (Early, and what a merge has seen).
 */
export type RedTest = {
  step: string;
  /** The test file; "" for a step without files. */
  unit: string;
  /** Its failed tests; null: none was named, or `below`; []: it gave no result of its own (it did not end, or shared a red run that names no test). */
  tests: string[] | null;
  /**
   * The step it builds on that was red in the same run (redBelow in testcache.ts): what the file itself says of that commit is not known. It equals no
   * other red, so it excuses nobody (sameRed), and its commit is looked for once that step is green.
   */
  below?: string;
  /** A step without files: the steps of which nothing is known while it is red, as they build on it; silent: those that do not say what they build on. */
  hides?: { steps: string[]; silent: string[] };
  /** What it was red on when it was found (inputsOf in redkey.ts; of what is red only together, all that its run ran on: runInputs); absent: that says nothing of it. */
  inputs?: string;
  /** When it was found red. */
  at: string;
  /** The round that found it (VerifyState.rounds): only a green run recorded after that round counts for merges. */
  round?: number;
  /** The commit of main it was seen red on first. */
  seen: string;
  /** The newest one since on which a run in a clean checkout has shown it red again, in which of its tests, and on what (inputs). What excuses a ticket is what main is now, not what it was (redOn). */
  on?: { sha: string; tests: string[] | null; inputs?: string };
  why: "commit" | "no-commit" | "no-base" | "unsteady" | "new";
  /** why "commit": the commit, its title, its ticket (null: no ticket merged it), what it taught (learned paths). */
  sha?: string;
  title?: string;
  ticket?: string | null;
  learned?: string[];
  /** The last commit it passed on. */
  good?: string | null;
  /** why "commit": how many commits right before `sha` say nothing of it (not set up, or a step that it builds on is red there): it may be one of them. */
  over?: number;
  /** A run elsewhere (a merge, a question about main) passed it on this commit of main, and the verification has not run it there since. */
  passed?: string;
  /**
   * It was red in the verification's worktree on this very commit of main, which it had passed on elsewhere: it is red in that worktree only, excuses nobody,
   * and stays listed until it is green there. lacks: what git does not hold that was in the other worktree and is not in the verification's.
   */
  passes?: string;
  lacks?: string[];
  /** Other tests of the file, red in that worktree only, as they were on commit `on`: they are not in `tests`. */
  besides?: { on: string; tests: string[] };
} & InRun;
/** A run in which the merge worker saw something red, for the verification to make on main: its own runs put other files together. seen: the commit of main; apart: it was red there, and green file by file; hid: `reds` were red by themselves in it, with a ticket that is on main now (redrun.ts); cut: the commit on which it could not be made, or did not finish; tried: the one on which it was red since a merge has asked last, which the end of that round lists; inputs: apart, all that it ran on there (runInputs in redkey.ts); begun: it did not finish there, which is listed until it is made again, or no ticket waits for it any more (verify.ts); onMain: what main was seen to have red together in this run (seenIn) before a merge asked about it, or by the verification since. */
export type AskedRun = { run: SameRun; reds: RedUnit[]; seen: string; apart?: true; inputs?: string; hid?: true; cut?: string; tried?: string; begun?: true; onMain?: SeenIn };
type SeenIn = Pick<AskedRun, "reds" | "seen" | "inputs">;
/** What main was seen to have red together in the run of `a`, and on which commit: by the merge worker itself, or before a merge asked about that run, or in an answer that no round has listed yet (answer in verify.ts). */
export const seenIn = (a: AskedRun): SeenIn | undefined => (a.apart ? { reds: a.reds, seen: speaksOf(a), inputs: a.inputs } : a.onMain);
/** The runs that are asked of commit `sha` still. */
export const askedOf = (s: Pick<VerifyState, "ask">, sha: string): AskedRun[] => (s.ask ?? []).filter((a) => a.cut !== sha);
/** The commit of main of which every listed red, and every run asked before that, has been asked: what is not noted by now, only the end of its verification says. */
export const saidOn = (s: Pick<VerifyState, "said" | "judged" | "error">, sha: string): boolean => [s.said, s.judged, s.error?.sha].includes(sha);
/** The runs of which a merge waits to hear what commit `sha` of main says; for one that was red there in the merge worker's own run nobody waits. */
export const waitedOf = (s: Pick<VerifyState, "ask">, sha: string): AskedRun[] => askedOf(s, sha).filter((a) => !a.hid && !a.apart && !a.tried);
/** Whether a merge waits for what commit `sha` of main says of a red: the verification answers that before anything else (first in verify.ts). */
export const waitsOn = (s: VerifyState, sha: string): boolean => (s.want === sha && !saidOn(s, sha)) || waitedOf(s, sha).length > 0;
/** Whether `run` was begun on commit `sha` for that, and did not finish there. */
export const wasCut = (s: Pick<VerifyState, "ask">, sha: string, run: SameRun): boolean => !!s.ask?.some((a) => a.cut === sha && a.begun && runKey(a.run) === runKey(run));
export type ClosedRed = RedTest & { fixed: string; closedAt: string };
/**
 * What commit `sha` of main has shown of the listed reds, and of the runs that a merge has asked for, while its round is not over: red (twice, as what the end of the round lists), and green
 * (questionOf). It speaks of that commit only. For the merge worker (seenFrom) and the round itself; everybody else goes by the list.
 */
export type Early = { sha: string; red: RedTest[]; green: string[] };
export type VerifyState = {
  v: 1;
  /**
   * How many rounds have ended here, judged or not able to run. What came first is told by this number: times are whole
   * seconds, and a round, or the merge that fixes a test, may begin and end within one.
   */
  rounds: number;
  /** ms: how long its tests ran. */
  verified: { sha: string; at: string; ms: number } | null;
  /** Of the `of` test files of `sha`, how many had run on it before its verification did (batch.ts: in the batch that brought it to main). */
  before?: { sha: string; files: number; of: number };
  /** The newest commit whose suite ran to the end, green or red, and when. */
  judged: string | null;
  judgedAt?: string;
  red: RedTest[];
  closed: ClosedRed[];
  /** Runs that the next verification makes too. */
  ask?: AskedRun[];
  early?: Early[];
  /** The commit of main of which a merge wants to know whether what is listed as red is red there. */
  want?: string;
  /** saidOn. */
  said?: string;
  /** Those of them that were green on commit `sha` (runKey): nobody asks again there. */
  answered?: { sha: string; runs: string[] };
  /** The verification of `sha` could not run (its setup failed). */
  error: { sha: string; at: string; text: string } | null;
  /** The line that says what this is was printed once in this project. */
  announced?: boolean;
};
/**
 * A dependency the static rules miss, learned from a commit that broke a test: `path` (kind "dir": the names in that folder)
 * belongs to the inputs of test file `unit` of `step`. runs / red: how often a change of it alone made the test run, and how
 * often that run was red.
 */
export type LearnedDep = {
  step: string; unit: string; path: string; kind: "file" | "dir"; from: string; ticket: string | null; at: string; runs: number; red: number;
};

type Home = Pick<Config, "home">;
const CLOSED_KEEP = 50;
const verifyFile = (c: Home, name: string) => join(c.home, "verify", name);
export const learnedFile = (c: Home) => join(c.home, "learned-deps.json");
const readJson = <T>(file: string): T | null => {
  try {
    const x = JSON.parse(readFileSync(file, "utf8"));
    return x && typeof x === "object" ? (x as T) : null;
  } catch {
    return null;
  }
};
const writeJson = (file: string, x: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(x, null, 1));
};

export function readVerify(c: Home): VerifyState {
  const s = readJson<VerifyState>(verifyFile(c, "state.json"));
  return {
    ...s, v: 1, rounds: s?.rounds ?? 0, verified: s?.verified ?? null, judged: s?.judged ?? null, error: s?.error ?? null, red: Array.isArray(s?.red) ? s.red : [],
    closed: Array.isArray(s?.closed) ? s.closed : [],
  };
}
/** Per "<step>\0<unit>", the newest commit of main the unit passed on. */
export const readUnits = (c: Home): Record<string, string> => readJson<Record<string, string>>(verifyFile(c, "units.json")) ?? {};
export const readLearned = (c: Home): LearnedDep[] => {
  const x = readJson<{ deps?: LearnedDep[] }>(learnedFile(c))?.deps;
  return Array.isArray(x) ? x.filter((d) => d && typeof d.step === "string" && typeof d.unit === "string" && typeof d.path === "string") : [];
};
export const unitId = (step: string, unit: string) => `${step}\0${unit}`;
/** Which entry of the list a red is: 1 for what a file is by itself, and 1 for each run that it is red in only together with others. */
export const entryOf = (r: { step: string; unit: string } & InRun) => `${idOf(r)}\0${r.beside ? runKey(r.beside) : ""}`;
/** What is run to ask about a red: the run that it is red in only together with others (runKey), or the file by itself. */
export const questionOf = (r: { step: string; unit: string } & InRun) => (r.beside ? runKey(r.beside) : entryOf(r));

async function locked<T>(c: Config, fn: () => T): Promise<T> {
  const release = await locksOf(c).take(STATE_LOCK, Infinity, "writing what main's verification found");
  try {
    return fn();
  } finally {
    release();
  }
}
/** Change the state (read again under its lock); returns it as written. */
export const updateVerify = (c: Config, change: (s: VerifyState) => void): Promise<VerifyState> =>
  locked(c, () => {
    const s = readVerify(c);
    change(s);
    s.closed = s.closed.slice(-CLOSED_KEEP);
    writeJson(verifyFile(c, "state.json"), s);
    return s;
  });
/** Units that passed on main's commit `sha`. */
export const passedOn = (c: Config, sha: string, units: { step: string; unit: string }[]): Promise<void> =>
  locked(c, () => writeJson(verifyFile(c, "units.json"), { ...readUnits(c), ...Object.fromEntries(units.map((u) => [unitId(u.step, u.unit), sha])) }));
/** Whether listed red `r` says nothing of commit `sha` of main outside of a clean checkout, as it passes there elsewhere. */
export const onlyThere = (r: RedTest, sha: string): boolean => !!r.passes || r.passed === sha;
/** The commit of main that an entry speaks of (rule 1 in verify.ts). */
export const speaksOf = (x: Pick<RedTest, "seen" | "on"> & { fixed?: string; tried?: string }): string => x.fixed ?? x.on?.sha ?? x.tried ?? x.seen;
/** Whether commit `a` of main is `b` or one before it (isBefore in maingit.ts). */
type Before = (a: string, b: string) => boolean;
/** What the newest of these commits that have said anything of red `r` before the end of a round has said: red there, or green; null: none has. since: only that commit and later ones count. */
export function saidLast(early: Early[], r: RedTest, before: Before, since?: string): { sha: string; red: boolean } | null {
  const said = early.map((e) => ({ sha: e.sha, red: e.red.some((x) => entryOf(x) === entryOf(r)), green: e.green.includes(questionOf(r)) })).filter((e) => (e.red || e.green) && (!since || before(since, e.sha)));
  return said.length ? said.reduce((a, e) => (before(e.sha, a.sha) ? a : e)) : null;
}
/**
 * The state as a merge on commit `sha` of main has to see it, which is the only one to look at what is noted before the end of a round: the list, without what a commit has said is green since,
 * and with what `sha` itself has shown to be red. What is said of a commit that is not `sha` or one before it is said of a main that was set back since.
 */
export function seenFrom({ early: all = [], ...s }: VerifyState, sha: string, before: Before): VerifyState {
  const early = all.filter((e) => before(e.sha, sha)), here = early.filter((e) => e.sha === sha), shown = here.flatMap((e) => e.red), same = (r: RedTest) => (x: RedTest) => entryOf(x) === entryOf(r);
  // What this very commit says counts; else what the one says that the red speaks of, or a later one: it may have been seen red since an earlier one was green.
  const list = s.red.filter((r) => (saidLast(here, r, before) ?? saidLast(early, r, before, speaksOf(r)))?.red !== false).map((r) => ({ ...r, on: shown.find(same(r))?.on ?? r.on }));
  // One that a merge has passed on this very commit since is red in the verification's worktree only.
  return { ...s, red: [...list, ...shown.filter((r) => !s.red.some(same(r)) && !s.closed.some((x) => x.fixed === sha && same(r)(x)))] };
}
/** A listed red as it was seen last. */
export const seenLast = (r: RedTest): RedTest => (r.on ? { ...r, tests: r.on.tests, inputs: r.on.inputs } : r);
/** The listed tests that a run has shown red on commit `sha` of main, with those of their tests that were red then. Without `on`: found on the commit judged last, or listed by an older vixtab. */
export const redOn = ({ red, judged }: VerifyState, sha: string): RedTest[] =>
  red.filter((r) => !onlyThere(r, sha) && !r.below && !r.apart && (r.on ? r.on.sha === sha : r.seen === sha || judged === sha)).map(seenLast);
/** What was seen red on main only together with other files, each on its commit (speaksOf). Whether it is one of a later commit too, the merge worker finds out (holds in batch.ts). */
export const apartOn = ({ red, ask }: Pick<VerifyState, "red" | "ask">): RedTest[] =>
  [...red.filter((r) => r.apart), ...(ask ?? []).flatMap((a) => ((x) => x?.reds.map((u): RedTest => ({ ...u, beside: a.run, apart: true, inputs: x.inputs, seen: x.seen, at: "", why: "new" })) ?? [])(seenIn(a)))];
/** Have the verification make the runs that these reds belong to on main too, each once and not one that was green on commit `sha`; whether there is one to make. What main was seen to have in one stays known (seenIn). While it is off nobody makes them, and none is noted, but `byHand`: when somebody is told to start it (vixtab verify). */
export async function askVerify(c: Config, sha: string, reds: (RedUnit & InRun & { inputs?: string })[], { hid, byHand }: { hid?: true; byHand?: boolean } = {}): Promise<boolean> {
  const of = byRun(reds).map(({ run, units }): AskedRun => ({ run, reds: units.map(({ step, unit, tests }) => ({ step, unit, tests })), seen: sha, ...(units.some((u) => u.apart) ? { apart: true, inputs: units.find((u) => u.apart)!.inputs } : {}), ...(hid ? { hid } : {}) }));
  if (!(verifyOn(c) || byHand) || !of.length) return false;
  let asked = false;
  await updateVerify(c, (s) => {
    const fresh = of.filter((a) => !(s.answered?.sha === sha && s.answered.runs.includes(runKey(a.run))) && !wasCut(s, sha, a.run) && !(hid && s.ask?.some((x) => !x.begun && runKey(x.run) === runKey(a.run)))); // hid: it is asked already, for a better reason
    asked = fresh.length > 0;
    const same = (a: AskedRun, b: AskedRun) => runKey(a.run) === runKey(b.run), was = s.ask ?? [];
    s.ask = [...was.filter((a) => !fresh.some((b) => same(a, b))), ...fresh.map((b) => {
      const a = was.find((a) => same(a, b)), onMain = a && !b.apart ? seenIn(a) : undefined; // what the worker has seen now is said of a newer main
      return { ...b, ...(a?.tried === sha ? { tried: sha } : {}), ...(onMain ? { onMain } : {}) }; // tried: it was red there, and nobody asks again
    })];
  });
  return asked;
}
/** What was asked for these runs (runKey), and that no round has listed yet, is asked of commit `sha` now. */
export const askAgain = (c: Config, sha: string, runs: string[]): Promise<unknown> =>
  updateVerify(c, (s) => void (s.ask = s.ask?.map((a) => (a.hid || a.apart || a.tried === sha || !runs.includes(runKey(a.run)) ? a : { ...a, seen: sha, tried: undefined }))));
/** Have the verification say of commit `sha` whether what is listed as red is red there, before anything else; false: it is off, or has said by now what it can. */
export async function askListed(c: Config, sha: string): Promise<boolean> {
  if (!verifyOn(c)) return false;
  return !saidOn(await updateVerify(c, (s) => void (saidOn(s, sha) || (s.want = sha))), sha);
}
/** Change the learned dependencies (read again under their lock). */
export const updateLearned = (c: Config, change: (deps: LearnedDep[]) => LearnedDep[] | void): Promise<void> =>
  locked(c, () => {
    const deps = readLearned(c);
    writeJson(learnedFile(c), { v: 1, deps: change(deps) ?? deps });
  });

/** What the planner needs, by unitId: the learned dependencies and the tests red on main; those red there only together with others (apartOn); and how many rounds have ended. */
export type MainFacts = { learned: Map<string, LearnedDep[]>; red: Map<string, RedTest>; apart: RedTest[]; rounds: number };
export function mainFacts(c: Home): MainFacts {
  const learned = new Map<string, LearnedDep[]>();
  for (const d of readLearned(c)) learned.set(unitId(d.step, d.unit), [...(learned.get(unitId(d.step, d.unit)) ?? []), d]);
  const s = readVerify(c);
  return { learned, red: new Map(s.red.filter((r) => !r.apart).map((r) => [unitId(r.step, r.unit), r])), apart: apartOn(s), rounds: s.rounds };
}
/** The first learned dependency one of these changed files is ("learned from <sha>: <path>"), or null. */
export function learnedAmong(c: Home, changed: string[]): string | null {
  const files = new Set(changed), dirs = new Set(changed.map((p) => dirname(p)));
  const hit = readLearned(c).find((d) => (d.kind === "dir" ? dirs.has(d.path || ".") : files.has(d.path)));
  return hit ? `${hit.path || "."} is a dependency of ${hit.unit || hit.step}, learned from ${hit.from.slice(0, 10)}` : null;
}

// ── For people ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const named = (r: RedUnit) => `${r.unit || `step ${r.step}`}${r.tests?.length ? ` (${r.tests.slice(0, 3).map((t) => `"${t}"`).join(", ")}${r.tests.length > 3 ? `, +${r.tests.length - 3} more` : ""})` : ""}`;
const lacking = (files: string[]) =>
  files.length
    ? `which lacks files git does not hold: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` (+${files.length - 5} more)` : ""} (have "setup" make what the test needs)`
    : "which lacks no file (a setting of the environment, or what else ran beside it?)";
/** "since 1234567890 (T-012 Title)", or why no commit is named. */
export const redSince = (r: RedTest): string =>
  r.below ? `after the red step ${r.below}, which it builds on: what it says itself is known once that is green`
  : r.passes ? `but passed in the merge of ${r.passes.slice(0, 10)}: it is red only in ${VERIFY_WORKTREE}, ${lacking(r.lacks ?? [])}`
  : r.why === "commit" ? `since ${r.sha!.slice(0, 10)} (${[r.ticket, r.title].filter(Boolean).join(" ")})${r.over ? `, or ${r.over === 1 ? "the commit right before it, which says" : `one of the ${r.over} commits right before it, which say`} nothing of it: a step that it builds on is red there, or the setup fails` : ""}`
  : r.why === "no-commit" ? `and on ${r.good!.slice(0, 10)}, where it passed before: no commit broke it (the environment, the date, a tool's update?)`
  : r.why === "new" ? "found just now: its verification has not looked for the commit yet"
  : r.why === "no-base" ? "no earlier commit is known to pass it"
  : "and not the same way on every run of the commits before: no commit is named";
/** What the red step `r` leaves unknown, and what to write when it need not. */
const hidden = ({ hides: h }: RedTest): string =>
  h?.steps.length ? `; until it is green, nothing is known of ${h.steps.join(", ")}${h.silent.length ? ` ("after" of ${h.silent.join(", ")} says what it builds on, [] = nothing)` : ""}` : "";
/** A list of these reds for people: the same tests of the same files, red only together with others in several runs since the same commit, are 1 line. It says the first of them; more: in how many others it is so. */
export function eachOnce(reds: RedTest[]): (RedTest & { more?: number })[] {
  const out = new Map<string, RedTest & { more?: number }>();
  for (const r of reds) {
    const key = r.apart ? JSON.stringify([r.step, aboutOf(r).toSorted(), r.tests?.toSorted(), r.sha ?? r.seen]) : entryOf(r), had = out.get(key);
    out.set(key, had ? { ...had, more: (had.more ?? 0) + 1 } : r);
  }
  return [...out.values()];
}
export const redText = (r: RedTest & { more?: number }): string => `${r.apart ? aboutOf(r).slice(0, 10).map((unit) => named({ ...r, unit })).join(", ") : named(r)} is red on ${r.seen.slice(0, 10)}, ${r.apart ? `${togetherText([r])}${r.more ? `, and so in ${r.more} other run${r.more > 1 ? "s" : ""}` : ""}, ` : ""}${redSince(r)}${hidden(r)}`;

/** The verification of this project that runs now: how far it is, in words; null: none runs. */
function runningText(c: Config): string | null {
  const r = projectProgress(c).find((x) => x.kind === "verify");
  if (!r) return null;
  const pct = r.total && r.done !== null ? ` ${Math.floor((100 * r.done) / r.total)} %` : "";
  return r.phase === "wait-room" ? `waiting (${r.detail})` : r.phase === "tests-find" ? `looking for the commit that broke a test` : `running${pct}`;
}
/**
 * "main 1234567890: verified", or "main: verified up to 1234567890, 3 commits since, running 40 %", then one line per test red
 * on main; [] when the project has no verification and never had one.
 */
export function verifyLines(c: Config): string[] {
  const s = readVerify(c), on = verifyOn(c);
  if (!on && !s.verified) return [];
  const main = mainSeen(c), now = runningText(c);
  let head: string;
  if (s.verified && s.verified.sha === main && s.error?.sha !== main) head = `${c.branch} ${main.slice(0, 10)}: verified`;
  else {
    const since = s.verified && main ? Number(git(c.repo, "rev-list", "--count", "--first-parent", `${s.verified.sha}..${main}`).out.trim()) : 0;
    const state = [
      s.verified ? `verified up to ${s.verified.sha.slice(0, 10)}, ${since} commit${since === 1 ? "" : "s"} since` : "not verified yet",
      now ?? (s.error ? `the last verification could not run: ${s.error.text}` : s.red.length ? "red" : ""),
      on ? "" : "verification is off",
    ];
    head = `${c.branch}: ${state.filter(Boolean).join(", ")}`;
  }
  if (s.before?.sha === main) head += ` (${ranBefore(s.before)})`;
  return [head, ...eachOnce(s.red).map((r) => `  red: ${redText(r)}`), ...unended(s).map((l) => `  ${l}`)];
}
/** What the round that is not over has found and nobody has listed yet, for vixtab verify status. */
export const earlyLines = (s: VerifyState): string[] => (s.early ?? []).flatMap((e) => eachOnce(e.red.filter((r) => !s.red.some((x) => entryOf(x) === entryOf(r)))).map((r) => `  red: ${redText(r)}`));
/** The asked runs that did not finish on main. */
const unended = (s: VerifyState): string[] =>
  (s.ask ?? []).filter((a) => a.begun).map((a) => `not finished on ${a.cut!.slice(0, 10)}: the run of ${unitsOfRun(a.run).length} files in which ${a.reds.slice(0, 10).map(named).join(", ")} ${a.reds.length > 1 ? "were" : "was"} red in a merge`);

/**
 * What the verification says of commit `sha` of main; null: nothing yet. Judged on it or on a later commit; red when a test was
 * red on it (one broken after it does not count), or when the verification of that commit could not run. round: the number of the round that says so (VerifyState.rounds).
 */
export function verdictOn(c: Config, sha: string): { ok: boolean; lines: string[]; round: number } | null {
  const s = readVerify(c), before = (a: string, b: string) => a === b || git(c.repo, "merge-base", "--is-ancestor", a, b).code === 0;
  if (s.error && before(sha, s.error.sha) && !(s.judged && s.judged !== s.error.sha && before(s.error.sha, s.judged)))
    return { ok: false, lines: [`${c.branch} ${s.error.sha.slice(0, 10)} could not be verified: ${s.error.text} (${verifyLog(c)})`], round: s.rounds };
  if (!s.judged || !before(sha, s.judged) || askedOf(s, s.judged).some((a) => before(a.seen, sha))) return null;
  // From the commit that broke it on (every commit, when none is named), up to the one that fixed it.
  const red = [...s.red, ...s.closed.filter((r) => !before(r.fixed, sha))].filter((r) => (r.sha ? before(r.sha, sha) : before(r.good ?? r.seen, sha) || s.red.includes(r)));
  return { ok: !red.length, lines: [...red.map((r) => `red: ${redText(r)}`), ...(red.length ? unended(s) : [])], round: s.rounds };
}

// ── Starting it ──────────────────────────────────────────────────────────────────────────────────────────────────────────

/** "41 of 65 files ran on it in its batch, 24 to run". */
export const ranBefore = (b: NonNullable<VerifyState["before"]>) => `${b.files} of ${b.of} file${b.of === 1 ? "" : "s"} ran on it in its batch, ${b.of - b.files} to run`;

/** Whether main is verified: tests a merge may skip (steps, or a selective gate), unless "verify" is false (or VIXTAB_VERIFY=0). */
export const verifyOn = (c: Config): boolean => c.verify && process.env.VIXTAB_VERIFY !== "0" && !!(c.tests || (c.merge.select && c.test.trim()));
export const verifying = (c: Config) => locksOf(c).held(VERIFY_LOCK).some((h) => h.name === VERIFY_LOCK);
export const verifyLog = (c: Home) => join(c.home, "logs", "verify.log");

/** What a session, a merge or a test run tells the commands it starts: its slot, ticket and phase are not the verification's. */
export const RUN_ENV = [
  SLOT_ENV, CPUS_ENV, "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_PORT", "VIXTAB_HEADLESS", "VIXTAB_PHASE", "VIXTAB_BASE", "VIXTAB_TESTED", "VIXTAB_FINAL",
  "VIXTAB_TRAIN", "VIXTAB_CHANGED_FILES", "VIXTAB_LOCKED_ESTIMATE", "VIXTAB_SELECTION", "VIXTAB_AFFECTED_PACKAGES", "VIXTAB_AFFECTED_DIRS", "VIXTAB_TEST_STEP",
  "VIXTAB_TEST_FILES", "VIXTAB_TEST_PART",
];
/**
 * Start the verification of main in the background, a process of its own that outlives this one; nothing when one runs (it
 * looks at main again after it lets go of its lock, so a push before this call is always seen).
 */
export async function startVerify(c: Config): Promise<void> {
  if (verifyOn(c) && !verifying(c)) startVerification(c);
}
/** Its process, with these variables too; its pid. */
export function startVerification(c: Config, more: Record<string, string> = {}): number {
  const env: Record<string, string | undefined> = { ...process.env, ...more };
  for (const k of RUN_ENV) delete env[k];
  const out = startLog(verifyLog(c), env);
  // From the main checkout, never a worktree: Windows cannot delete a folder that is a process's current folder.
  return platform.startBackground([...selfArgv(), "verify", "--background"], { cwd: c.repo, env: out.env, stdout: out.file, stderr: out.file });
}
/** Once per project, for the first command that hands a ticket to the merge worker: what runs after a merge. */
export async function aboutVerify(c: Config): Promise<string | null> {
  if (!verifyOn(c) || readVerify(c).announced) return null;
  let first = false;
  await updateVerify(c, (s) => {
    first = !s.announced;
    s.announced = true;
  });
  return first
    ? `VixTab now runs the whole test suite on ${c.branch} after merges, in the background when the machine has room, and names the commit that broke a test a merge skipped (vixtab status shows it; "verify": false in vixtab.config.json turns it off).`
    : null;
}

/** Take the red entries that pass on `fixed` off the list of main's red tests. */
export const closeRed = (s: VerifyState, fixed: string, is: (r: RedTest) => boolean): RedTest[] => {
  const gone = s.red.filter(is);
  s.red = s.red.filter((r) => !gone.includes(r));
  s.closed.push(...gone.map((r) => ({ ...r, fixed, closedAt: nowIso() })));
  return gone;
};
