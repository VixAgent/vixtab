// What the merge worker (batch.ts), ticket finish --push-branch, vixtab gate and the verification of main share: a worktree's
// state before a merge, the selection and environment of a test run, the run itself (gateRun: through the test cache, in a
// heavy slot, retried on timeouts under load), its timings; and the one push to main that is no merge: a legacy board's done.
//  - Each run (gateTests) first waits for a heavy slot of the machine (merge.heavy, src/core/heavy.ts), at low CPU priority,
//    capped by merge.mem when set; it holds no lock meanwhile.
//  - Through the test cache (src/core/testcache.ts): with `tests` configured, the cached steps (a unit green on identical
//    inputs — in the session, another worktree, a batch before — does not run again); else the test command keyed on the
//    whole tree. A full run (--full, vixtab gate --full) runs everything and refreshes the records. What the cache and a
//    selection skip wrongly, the verification of main finds afterwards (src/core/verify.ts).
//  - merge.retry (src/core/retry.ts): a run red only on timeouts while the machine was under load runs its timed-out tests
//    once more — the cached steps inside runCachedTests, a whole command here (merge.retry.whole) — as the phase tests-retry.
//  - commitOnMain (maingit.ts): legacy-board edits, committed straight onto main with git plumbing: no checkout at all.
// Fetch and push try again while the remote cannot be reached (gitRemote); a git step that still fails stops the command with
// git's message (exit NETWORK_EXIT when the remote was unreachable).
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { basename, dirname, join } from "node:path";
import { platform } from "../platform/index.ts";
import { type Config, type TestStep, mainRef } from "./config.ts";
import { inCpuGroup, runCpus } from "./cpugroups.ts";
import { fmtDuration } from "./format.ts";
import { type HeavyRelease, type SlotCpus, type SlotWork, inheritedSlot, setCpusEnv, takeHeavySlot } from "./heavy.ts";
import { SLOT_ENV, slotMarker } from "./heavyenv.ts";
import { ConflictError, MERGE_LOCK, fetchMainOk, locksOf } from "./maingit.ts";
import { type Progress, readStepHistory, remainingMs } from "./progress.ts";
import { type InRun, type SaidRed, type SameRun, aboutOf, byRun, redOfRun, saidOf, unitsOfRun } from "./redrun.ts";
import { which } from "./program.ts";
import { FREES, NoRoomError, readTook, writesTo } from "./room.ts";
import { type RunBox, commandAfterDashes, commandText, git, gitDirs, gitOk, gitRemoteOk, headBranch, printTee, refAt, runBounded, shellCommand, withPipefail } from "./run.ts";
import { overCap } from "./resources.ts";
import { type Selection, fillPackages, fullSelection, lockedSelection, select, selectionLine, treeAt } from "./select.ts";
import {
  type RetryRecord, type RetryTiming, OutputWatch, cpuAvgSince, cpuClock, failureList, loadOf, recordFlaky, retryLabel, retryLine, retryRecord, retryVerdict, timeoutRegex,
} from "./retry.ts";
import { type CachePreview, type CachedTestsResult, type Final, type GreenRecord, Planner, LOST, type StepSlot, type TreeGate, type UnitOutcome, cachePreview, neededHere, quickUnits, recordOrigin, redBelow, runCachedTests, ticketOf, treeGate, uncoveredLine, uncoveredTestFiles, wholeTreeStep } from "./testcache.ts";
import { ignoredInTheWay } from "./ticketwt.ts";
import { type RedTest, learnedAmong, readVerify, redSince } from "./verifystate.ts";
import { IS_WIN, VixError, fail, fmtLimit, fmtMB, fmtSec, native } from "./util.ts";

/** A rebase stopped half way in worktree W (a conflict): git's rebase-merge or rebase-apply folder is there. */
export function rebasing(W: string): boolean {
  try {
    return ["rebase-merge", "rebase-apply"].some((p) => existsSync(join(gitDirs(W).dir, p)));
  } catch {
    return false; // no repository git knows
  }
}

/**
 * What a push from worktree W would leave out: tracked files changed (staged or not) and untracked files git does not
 * ignore (.gitignore, .git/info/exclude — where claim puts the files VixTab writes into a worktree). A test run sees both, a
 * push of HEAD neither. Both lists empty: what is tested is what is pushed.
 */
export function worktreeDirt(W: string): { changed: string[]; untracked: string[] } {
  const parts = gitOk(W, "status", "--porcelain=v1", "-z", "--untracked-files=normal").split("\0");
  const changed: string[] = [], untracked: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    if (e.startsWith("??")) untracked.push(e.slice(3));
    else if (e.startsWith("!!")) continue;
    else {
      changed.push(e.slice(3));
      if (/[RC]/.test(e.slice(0, 2))) i++; // -z: a rename's or copy's source path is the next field
    }
  }
  return { changed, untracked };
}
/** What is changed in worktree W, each file with its size and its time: the same later, nobody has touched any of them since. */
export const changesIn = (W: string): string[] =>
  gitOk(W, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all").split("\0").filter(Boolean).map((e) => {
    const s = statSync(join(W, e.slice(3)), { throwIfNoEntry: false });
    return `${e}\0${s?.size}\0${s?.mtimeMs}`;
  });
/**
 * Take back what a git that could not go on from `branch` to commit `other`, or back, has left half done in worktree W, where nothing was changed before: files of the other commit, whole or cut short, and a rebase in
 * its middle. `left`: changesIn, right after it. Nothing is touched when one of the files is somebody's (theirs: which), as its session may save one at any moment: it was changed after that, it is alike in both
 * commits, or it says something that neither has (not in a rebase, which also writes what comes of both: there a file of the ticket that its session saved in the second in which git stopped, before `left` was read,
 * is taken for git's, and goes). A new file that neither of the two holds stays, and is in nobody's way here.
 * why: what git says when it cannot, also when it cannot tell whose a file is; on a full drive this needs room, too. Neither: W is on the branch as that has it.
 */
export function takeBack(W: string, branch: string, other: string, left: string[]): { why?: string; theirs?: string } {
  const nameOf = (e: string) => e.slice(3, e.indexOf("\0")), now = changesIn(W), rebase = rebasing(W);
  const both = [branch, other].map((k) => ({ k, files: new Set(left.length ? gitOk(W, "ls-tree", "-r", "-z", "--name-only", k).split("\0") : []) })), held = (f: string) => both.some((x) => x.files.has(f));
  const fresh = left.filter((e) => e.startsWith("?? ")).map(nameOf).filter(held), own = left.map(nameOf).filter(held);
  const moves = new Set(own.length ? [gitOk(W, "diff", "--name-only", "--no-renames", "-z", branch, other), gitOk(W, "log", "--format=", "--name-only", "--no-renames", "-z", `${other}..${branch}`)].flatMap((t) => t.split("\0")) : []);
  let why: string | undefined;
  /** It says something that neither has: it is not there, or as one of them has it, whole or cut short. */
  const says = (f: string) => {
    const at = join(W, f);
    if (rebase || !statSync(at, { throwIfNoEntry: false })?.isFile()) return false;
    const is = readFileSync(at, "utf8").replace(/\uFFFD+$/, ""), has = both.filter((x) => x.files.has(f)).map(({ k }) => git(W, "cat-file", "--filters", `${k}:${f}`));
    if (has.some((r) => r.code === 0 && r.out.startsWith(is))) return false;
    const not = has.find((r) => r.code);
    if (not) why ??= `git cat-file --filters (${f} in ${W}) failed:\n${(not.err || not.out).trim()}`;
    return !not;
  };
  const theirs = [...new Set([...now.filter((e) => !left.includes(e)).map(nameOf), ...left.filter((e) => !now.includes(e)).map(nameOf), ...own.filter((f) => !moves.has(f) || says(f))])];
  if (theirs.length) return { theirs: `a full drive stopped git there half way, and ${someFiles(theirs)} changed meanwhile, so nothing was taken back: keep what is yours, then run ${rebase ? "git rebase --quit && " : ""}git checkout --force ${branch} there` };
  if (why) return { why };
  for (const f of fresh) rmSync(join(W, f), { force: true });
  const r = left.length || headBranch(W) !== branch ? git(W, "checkout", "-q", "--force", branch) : null;
  if (r?.code) return { why: `git checkout --force ${branch} (in ${W}) failed:\n${(r.err || r.out).trim()}` };
  if (rebase) git(W, "rebase", "--quit"); // last: until then the next call knows that it was one
  return {};
}
const someFiles = (fs: string[]) => fs.slice(0, 10).join(", ") + (fs.length > 10 ? ` (+${fs.length - 10} more)` : "");
/** Why worktree W cannot be merged as it is (worktreeDirt), or null when it can. */
export function dirtReason(W: string): string | null {
  const d = worktreeDirt(W);
  if (d.changed.length) return `the worktree has uncommitted changes (${someFiles(d.changed)})`;
  if (d.untracked.length)
    return `the worktree has untracked files that git does not ignore (${someFiles(d.untracked)}): the tests would see them, the push would not — commit them, or ignore them in .gitignore / .git/info/exclude`;
  return null;
}

/**
 * Why the commits of worktree W up to `head` cannot be put on `onto` in it (ignoredInTheWay, or `files` of these), or null when they can. On top of it already, they
 * stay as they are and git touches nothing: so a session gets there by itself.
 */
export function rebaseLoses(c: Config, W: string, onto: string, head: string, files = ignoredInTheWay(W, onto, head)): string | null {
  if (!files.length || (git(W, "merge-base", "--is-ancestor", onto, head).code === 0 && !gitOk(W, "rev-list", "--merges", "-1", `${onto}..${head}`).trim())) return null;
  return `${native(W)} has files that git ignores there and that ${c.branch} or a commit of the ticket holds (${someFiles(files)}): a rebase would overwrite them — move them away, run git rebase ${mainRef(c)} there, and put back those that git still ignores`;
}

/** Exit code of a merge whose test command ran past its time limit (merge.testTimeout): it was stopped, nothing was pushed. */
export const TEST_TIMEOUT_EXIT = 124;

/** How long each step of a merge took, in ms; null = the step did not run. */
export type MergeTimings = {
  /** Waiting for a heavy slot of the machine; not part of pre and locked. null: no slot asked for. */
  waitSlot: number | null;
  /** From the hand-over until its batch began. */
  waitLock: number | null;
  /** Tests without the merge lock, and under it (main had moved while the first ran); a red run's search for the ticket is not in them. */
  pre: number | null;
  locked: number | null;
  /** What their tests were under merge.select ("affected 3/45", "full", "docs", "skipped"); null: not set. */
  preKind: string | null;
  lockedKind: string | null;
  /** What the test cache saved ("3/29 run", "already green"); null: no cache, or a whole-tree run that ran. */
  preRun: string | null;
  lockedRun: string | null;
  /** The retries on timeouts under load (merge.retry), part of the time; null: none. */
  preRetry: RetryTiming | null;
  lockedRetry: RetryTiming | null;
  /** The setup command in the gate worktree; null: it did not run. */
  setup: number | null;
  /** Looking for the ticket that made a test red (tests-find). */
  find: number | null;
  /** merge.final; null: it did not run. */
  final: number | null;
  push: number | null;
  total: number | null;
};
export const newTimings = (): MergeTimings => ({
  waitSlot: null, waitLock: null, pre: null, locked: null, preKind: null, lockedKind: null, preRun: null, lockedRun: null, preRetry: null, lockedRetry: null, setup: null,
  find: null, final: null, push: null, total: null,
});
/** The timings in whole seconds, for the merged / failed event (setup, find and final only when they ran). */
export const timingSeconds = (t: MergeTimings) => {
  const s = (ms: number | null) => (ms === null ? null : Math.round(ms / 1000));
  const ran = (["setup", "find", "final"] as const).filter((k) => t[k] !== null).map((k) => [k, s(t[k])]);
  return { waitSlot: s(t.waitSlot), pre: s(t.pre), waitLock: s(t.waitLock), locked: s(t.locked), ...Object.fromEntries(ran), push: s(t.push), total: s(t.total) };
};
/**
 * One line: "merge timings: wait-batch 3m12s, wait-slot 1m10s, tests-pre 12m04s (3/29 run), push 4s, total 16m32s". Under
 * merge.select a phase says what it ran ("affected 3/45"), one that retried timeouts under load says that too.
 */
export function timingsLine(t: MergeTimings): string {
  const f = (ms: number) => fmtSec(ms / 1000), out: string[] = [];
  const add = (name: string, ms: number | null, ...k: (string | null)[]) => {
    if (ms !== null) out.push(`${name} ${f(ms)}${k.some(Boolean) ? ` (${k.filter(Boolean).join(", ")})` : ""}`);
  };
  add("wait-batch", t.waitLock);
  add("wait-slot", t.waitSlot);
  add("setup", t.setup);
  add("tests-pre", t.pre, t.preKind, t.preRun, t.preRetry && retryLabel(t.preRetry));
  add("tests-locked", t.locked, t.lockedKind, t.lockedRun, t.lockedRetry && retryLabel(t.lockedRetry));
  add("tests-find", t.find);
  add("final", t.final);
  add("push", t.push);
  add("total", t.total);
  return `merge timings: ${out.join(", ")}`;
}

/** One run of a merge's test command: where, in which phase, on top of which main commit. */
export type TestRun = {
  phase: "pre" | "locked";
  /** The main commit the worktree was just rebased on (VIXTAB_BASE; VIXTAB_CHANGED_FILES lists the changes against it). */
  base: string;
  /** The commit that passed when main moved and the tests run again under the lock (VIXTAB_TESTED). */
  tested?: string;
  timeoutSec: number;
  toStderr?: boolean;
  /** VIXTAB_HEAVY_SLOT for the command: the slot this run holds (otherwise the variable passes through as it is). */
  slot?: string;
  /**
   * The CPUs of the slot this run took itself: VIXTAB_HEAVY_CPUS is set when they were declared, removed when not. Absent (no
   * slot of its own: inside an inherited one, or no slot at all): the variable passes through as it is.
   */
  cpus?: SlotCpus;
  /** Low priority and the memory cap of the run, for its final command line (testBox). */
  box?: (cmd: string[]) => RunBox;
  /** What merge.select chose for this run: VIXTAB_SELECTION and, for affected, the packages (null: not set, no variables). */
  selection?: Selection | null;
  /** For what ends as a drive is full (NoRoomError): the config, for where it writes and what the last batches took. */
  room?: Config;
  /** What is tested is a commit of main without any ticket: see the top of room.ts. */
  main?: boolean;
  /** Each line of the run's stdout (which then goes through a pipe, passed on unchanged): the progress record's steps. */
  onLine?: (line: string) => void;
  /** merge.final's run: VIXTAB_FINAL=1 (otherwise the variable is removed). */
  final?: boolean;
  /** The run is not in the ticket's worktree (the gate worktree): VIXTAB_WORKTREE is set to where it runs. */
  worktree?: string;
  /** Gets every line of the run's stdout and stderr (a whole retry's output watch, merge.retry.whole). */
  capture?: (line: string) => void;
  /** A batch of several tickets: VIXTAB_TRAIN = their ids, newline-separated, in order (otherwise removed). */
  train?: string[];
  /** Stops the run and everything it started. */
  signal?: AbortSignal;
  /** Tests this merge found red on main (CachedTestsOptions.mainRed). */
  mainRed?: RedTest[];
  /** false: what is known red on main counts as red too (CachedTestsOptions.knownRed). */
  knownRed?: boolean;
  /** The private variables of the worktree it runs in (ports.ts): the merge worker has no session's environment. */
  vars?: Record<string, string>;
};
/** A test file (unit "": a step without files) that failed otherwise than it does on main; tests, below: RedTest; slow, inputs, noted: UnitOutcome. */
export type FailedUnit = SaidRed & InRun;

/** What changedNames found for the last pairs of commits: what lies between 2 commits never changes. */
const between = new Map<string, string[]>();
/** The files the branch of worktree W changes against `base` (added, modified, deleted; a rename as its old and new path). */
export function changedNames(W: string, base: string): string[] {
  const head = refAt(W, "HEAD"), pair = `${base}...${head}`, named = /^([0-9a-f]{40}|[0-9a-f]{64})\.\.\.[0-9a-f]+$/.test(pair); // base may be a name, which moves
  if (named && base === head) return [];
  const was = named ? between.get(pair) : undefined;
  if (was) return [...was];
  const is = gitOk(W, "diff", "--name-only", "--no-renames", "-z", head ? pair : `${base}...HEAD`).split("\0").filter(Boolean);
  for (const old of [...between.keys()].slice(0, -20)) between.delete(old); // a worker lives long
  if (named) between.set(pair, is);
  return [...is];
}
/**
 * The file that lists, one per line, the files the branch changes against `base` (changedNames). It lives in the worktree's
 * own git folder, outside the tracked tree; each run rewrites it.
 */
export function changedFilesList(W: string, base: string): string {
  const file = `${gitDirs(W).dir}/vixtab/changed-files`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, changedNames(W, base).map((n) => `${n}\n`).join(""));
  return file;
}

/** The variables of merge.select; a test run sets them from its selection, or removes them (never a parent's stale values). */
export const SELECT_VARS = ["VIXTAB_SELECTION", "VIXTAB_AFFECTED_PACKAGES", "VIXTAB_AFFECTED_DIRS"] as const;

/**
 * What a test run of worktree W (on `base`) needs under merge.select; null when it is not set (the test command in full).
 * `full` (--full) makes it full, and so does a changed file that a red test on main taught to be a dependency
 * (learned-deps.json) when the selection would leave that test out. `since`: what passed before main moved, its selection and
 * the main it was on: then main's changes since count too (lockedSelection). Never throws: when the selection cannot be computed
 * it is full, with why.
 */
export function selectionOf(c: Config, W: string, base: string, o: { full?: boolean; since?: { pre: Selection; main: string; changed: boolean } } = {}): Selection | null {
  const cfg = c.merge.select;
  if (!cfg) return null;
  let s: Selection;
  try {
    const files = changedNames(W, base);
    if (o.since) {
      const moved = gitOk(W, "diff", "--name-only", "--no-renames", "-z", o.since.main, base).split("\0").filter(Boolean);
      return withLearned(c, lockedSelection(cfg, o.since.pre, files, moved, o.since.changed, treeAt(W)), [...files, ...moved]);
    }
    s = withLearned(c, select(cfg, files, treeAt(W)), files);
  } catch (e) {
    s = fullSelection(`selection failed: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`);
  }
  return o.full ? { ...s, ...whole("--full"), forced: true } : s;
}
const whole = (reason: string) => ({ kind: "full" as const, reason, packages: [], dirs: [], changed: [] });
/**
 * A selection that runs no unit of the project's `tests` (skip, docs) or only some packages' command knows nothing of the
 * learned dependencies: full when one of `files` is one. An affected selection with `tests` plans every unit anyway.
 */
function withLearned(c: Config, s: Selection, files: string[]): Selection {
  const why = s.kind === "full" || (s.kind === "affected" && c.tests) ? null : learnedAmong(c, files);
  return why ? { ...s, ...whole(why) } : s;
}

/**
 * The command a selection runs: docs → merge.select.docs; affected → merge.select.affected with {packages} and
 * {packages:<prefix>} filled in (fillPackages), else `test`; full (or no merge.select) → `test`.
 */
export function selectedCommand(c: Config, test: string[], s: Selection | null | undefined): string[] {
  const cfg = c.merge.select;
  if (!s || !cfg) return test;
  if (s.kind === "docs" && cfg.docs) return shellCommand(cfg.docs);
  if (s.kind === "affected" && cfg.affected) return shellCommand(fillPackages(cfg.affected, s.packages));
  return test;
}

/**
 * How a merge's tests go through the test cache (src/core/testcache.ts): `steps` — the project's `tests`, run by the cached
 * runner, each unit already green on identical inputs skipped; `tree` — one test command keyed on the whole tree (the `test`
 * string without `tests`, or a command given after `--`), skipped when it is green on this exact tree.
 */
export type MergeCache = { kind: "steps"; steps: TestStep[] } | { kind: "tree"; step: TestStep };

/**
 * The tests of ticket merge / finish and vixtab gate: a command after `--` (keyed on the whole tree, for that command only),
 * else the project's `tests` (cached steps; `test` stays what a docs check falls back on), else the `test` string keyed on
 * the whole tree as vixtab test keys it, else none.
 */
export function mergeTestsOf(c: Config, rest: string[]): { test: string[]; cache: MergeCache | null } {
  if (rest.length) return { test: commandAfterDashes(rest), cache: { kind: "tree", step: wholeTreeStep(rest.length === 1 ? rest[0] : rest.join(" ")) } };
  const test = c.test ? shellCommand(c.test) : [];
  if (c.tests) return { test, cache: { kind: "steps", steps: c.tests.steps } };
  return { test, cache: c.test ? { kind: "tree", step: wholeTreeStep(c.test) } : null };
}

/** What one test run did through the test cache: units run, units already green on identical inputs (a whole tree: 1 unit). */
export type CacheCounts = { ran: number; cached: number };
/**
 * Run the test command once, in worktree W, with VIXTAB_PHASE, VIXTAB_BASE, VIXTAB_TESTED and VIXTAB_CHANGED_FILES set (so a
 * project's gate can test less), within the time limit. The one place a merge runs its tests.
 * Under merge.select also VIXTAB_SELECTION (full | affected | docs) and, for affected, VIXTAB_AFFECTED_PACKAGES and
 * VIXTAB_AFFECTED_DIRS (newline-separated); without it these 3 are removed from the environment. merge.final's run also gets
 * VIXTAB_FINAL=1 (removed otherwise); a run in the gate worktree gets VIXTAB_WORKTREE set to it. One that met a full drive throws (NoRoomError).
 */
export async function runTestCommand(W: string, test: string[], r: TestRun): Promise<{ code: number; timedOut: boolean; outOfMemory: string | null }> {
  const env = testEnv(W, r);
  if (r.slot) env[SLOT_ENV] = r.slot;
  if (r.cpus) setCpusEnv(env, r.cpus);
  const cmd = withPipefail(test), room = r.room && { paths: writesTo(r.room, W, env), took: readTook(r.room), main: r.main };
  const { noRoom, ...res } = await runBounded(cmd, W, env, !!r.toStderr, r.timeoutSec * 1000, r.box?.(cmd), r.onLine, { capture: r.capture, signal: r.signal, room });
  if (noRoom) throw new NoRoomError(noRoom, r.final ? "merge.final" : "the test command", res.code, undefined, W);
  return res;
}

/** The environment of a merge's test run (runTestCommand), without its slot: the cached runner sets that per step. */
export function testEnv(W: string, r: TestRun): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env, ...r.vars, VIXTAB_PHASE: r.phase, VIXTAB_BASE: r.base, VIXTAB_TESTED: r.tested, VIXTAB_CHANGED_FILES: changedFilesList(W, r.base),
  };
  if (!r.tested) delete env.VIXTAB_TESTED;
  for (const k of SELECT_VARS) delete env[k];
  const s = r.selection;
  if (s && s.kind !== "skip") {
    env.VIXTAB_SELECTION = s.kind;
    if (s.kind === "affected") Object.assign(env, { VIXTAB_AFFECTED_PACKAGES: s.packages.join("\n"), VIXTAB_AFFECTED_DIRS: s.dirs.join("\n") });
  }
  if (r.final) env.VIXTAB_FINAL = "1";
  else delete env.VIXTAB_FINAL;
  if (r.worktree) env.VIXTAB_WORKTREE = r.worktree;
  if (r.train?.length) env.VIXTAB_TRAIN = r.train.join("\n");
  else delete env.VIXTAB_TRAIN;
  return env;
}

let boxes = 0;
/**
 * How a merge's test command `cmd` is held besides its slot: low CPU priority; with merge.mem a memory cap by heavy.cap's
 * mechanism (as vixtab heavy). Linux: the cap's wrappers or nice, which exec the command (its process group, which the timeout
 * stops, stays the same). Windows: the started process gets BELOW_NORMAL (what it starts inherits it) and, with a cap, a job
 * object with that memory limit, which the timeout terminates before the tree kill.
 */
export function testBox(c: Config, cmd: string[]): RunBox {
  const capMB = c.merge.memMB, RAISES = "merge.mem in vixtab.config.json";
  if (!IS_WIN) {
    const capped = capMB && platform.cappedArgv(cmd, capMB, c.heavy.cap, true);
    if (capped) return { argv: capped.argv, outOfMemory: () => overCap(capped.cap, capMB, RAISES) };
    const nice = which("nice");
    return nice ? { argv: [nice, "-n", "10", ...cmd] } : {};
  }
  const job = `Local\\vixtab-merge-tests-${process.pid}-${++boxes}`;
  return {
    started: (pid) => {
      try {
        setPriority(pid, 10);
      } catch {} // ended already
      if (capMB && !platform.contain(pid, job, capMB)) console.error(`  vixtab: the tests could not be put in a job object — not capped at ${fmtMB(capMB)}`);
    },
    stop: (pid) => void (capMB && platform.stopGroup(pid, job, true)),
    outOfMemory: async () => (capMB ? overCap(job, capMB, RAISES) : null),
  };
}

/** `atOnce` commands that run at a time in testBox, for the slot that they run in: each has the cap of merge.mem, without one nothing is enforced. */
export const boxWork = (c: Config, names: string, atOnce: number, size?: SlotWork["size"]): SlotWork =>
  ({ what: `${names} x${atOnce}`, size, boundMB: c.merge.memMB && platform.capsWhole(c.heavy.cap) ? c.merge.memMB * atOnce : null });
/** The tests of a merge: its cached steps that run (v), else the test command; final: merge.final runs in the same slot. */
export const testsWork = (c: Config, v?: CachePreview | null, final = false): SlotWork =>
  boxWork(c, `merge ${[...(v?.steps ?? ["tests"]), ...(final ? ["final"] : [])].join("+")}`, v?.atOnce ?? 1, v ? { files: v.toRun, of: v.of } : undefined);

/** The cached steps of one gate run: the steps, a full run (noCache), and the planner and preview made before it. */
export type CachedSteps = {
  steps: TestStep[]; noCache: boolean; planner: Planner; preview: CachePreview;
  /** Only these units. everyUnit: CachedTestsOptions. */
  units?: string[];
  everyUnit?: boolean;
  /** CachedTestsOptions. */
  like?: SameRun;
  records?: (u: { step: string; unit: string }) => boolean;
  /** See neededHere. */
  final?: Final;
};

/**
 * One run of a merge's test command (a batch, or ticket finish --push-branch): with `heavy`, first a heavy slot of the machine
 * — none when it runs inside a run that holds one (VIXTAB_HEAVY_SLOT) — held until the run ends, red, timed out or thrown;
 * `held`: a slot the caller holds and gives back itself. Waiting prints one line with the reason. The slot's admission counts
 * the run at merge.mem, else heavy.mem, and at the project's heavy.cpus (heavy.minCpus); declared CPUs reach the command as
 * VIXTAB_HEAVY_CPUS (the grant). waitedMs: how long it waited, null when it took no slot. `progress`: the wait is its phase
 * wait-slot (the reason as detail), the run its phase `phase` (default tests-<pre|locked>) expected to take `expectedMs`, and
 * the run's ::vixtab-step lines its steps. `cached`: the project's `tests` steps through the cached runner instead of `test`,
 * with the same environment, time limit, priority and cap; the slot is taken only when the preview has units to run (held
 * over every step), the phase expects what those units took last time, and each step sets the phase's file counts (ran,
 * cached: the units; failed: the red ones that main does not have too; units, mute: CachedTestsResult). A retry of a
 * step's timeouts (merge.retry) is the phase tests-retry, then the run's phase again; retried / retry: what it ran again. outOfMemory: a run came up against its
 * memory cap (which one, and what raises it): it says nothing about the tests. A run that met a full drive says nothing either, whatever else was red: it throws (NoRoomError).
 * Without `cached`: runMs and cpuAvg (the machine's average CPU during the run), for a whole retry's load signal.
 */
export async function gateTests(
  c: Config,
  W: string,
  test: string[],
  r: TestRun,
  o: { heavy: boolean; progress?: Progress; phase?: string; expectedMs?: number | null; cached?: CachedSteps; detail?: string; held?: HeavyRelease | null },
): Promise<{
  code: number; timedOut: boolean; waitedMs: number | null; ran?: number; cached?: number; runMs?: number; cpuAvg?: number | null; retried?: RetryRecord[]; known?: FailedUnit[];
  retry?: RetryTiming | null; red?: string[]; failed?: FailedUnit[]; units?: UnitOutcome[]; mute?: CachedTestsResult["mute"]; passed?: { step: string; unit: string }[]; said?: string[]; run?: SameRun; died?: true; outOfMemory?: string | null; unended?: { step: string; unit: string }[];
}> {
  const p = o.progress, k = o.cached;
  const what = k ? `the steps of tests (${k.steps.map((s) => s.name).join(", ")})` : commandText(withPipefail(test));
  let release: HeavyRelease | null = o.held ?? null, waitedMs: number | null = null, took = !!o.held, ok = false;
  const expectMs = (k?.preview.expectedMs ?? o.expectedMs) || null; // how long it holds the slot, for the runs that wait
  const cpusHeld = (s: SlotCpus, sep = "") => (s.declared ? `${sep}${s.cpus} CPUs (VIXTAB_HEAVY_CPUS)` : s.used ? `${sep}${s.cpus} CPUs, what its steps used before` : "");
  const take = async () => {
    if (took) return;
    took = true;
    const inside = o.heavy ? inheritedSlot() : null;
    if (inside) console.log(`   inside heavy slot ${inside}, held by the run that started this merge: no second slot`);
    else if (o.heavy) {
      const t0 = Date.now();
      let told = false;
      release = await takeHeavySlot(c, {
        capMB: c.merge.memMB ?? c.heavy.memMB,
        ...testsWork(c, k?.preview),
        claim: k?.preview.claim, // the CPUs its steps are known to use, held over every step
        expectMs,
        note: `merge tests (${r.phase}) in ${basename(W)}: ${what}`.slice(0, 160),
        onWait: (reason) => {
          if (told) return void p?.detail(reason);
          told = true;
          p?.phase("wait-slot", { detail: reason });
          console.log(`== Waiting for a heavy slot of this machine (no lock held): ${reason}`);
        },
      });
      waitedMs = Date.now() - t0;
      if (release.declared || release.used) console.log(`   heavy slot ${release.slot}: ${cpusHeld(release)}`);
    }
  };
  const own = () => (release ? { slot: slotMarker(release.slot), cpus: { cpus: release.cpus, declared: release.declared, used: release.used, want: release.want } } : null);
  try {
    const box = (cmd: string[]) => testBox(c, cmd);
    if (!k) {
      await take();
      p?.phase(o.phase ?? `tests-${r.phase}`, { expectedMs: o.expectedMs, ...(o.detail ? { detail: o.detail } : {}) });
      const onLine = p ? (l: string) => p.line(l) : undefined;
      let group: number | null = null;
      const placed = (cmd: string[]) => {
        const b = inCpuGroup(box(cmd), runCpus(c, own()?.cpus.cpus)); // several processor groups: the one with the most room now
        group = b.group ?? null;
        return b;
      };
      const clock = cpuClock(), t0 = Date.now();
      const res = await runTestCommand(W, test, { ...r, ...own(), box: placed, onLine, room: c });
      ok = !res.code;
      return { ...res, waitedMs, runMs: Date.now() - t0, cpuAvg: cpuAvgSince(clock, group) };
    }
    if (k.preview.toRun) await take();
    const phaseName = o.phase ?? `tests-${r.phase}`;
    p?.phase(phaseName, { expectedMs: k.preview.toRun ? (k.preview.expectedMs ?? o.expectedMs) : null, ...(o.detail ? { detail: o.detail } : {}) });
    const slot = async (): Promise<StepSlot> => {
      await take(); // at once: taken before the run (a slot is needed only when a unit runs, which the preview said)
      const s = own();
      return { marker: s?.slot ?? null, release: () => {}, ...(s ? { cpus: s.cpus } : {}) };
    };
    let later = 0;
    const res = await runCachedTests(c, W, {
      ...(k.units ? { units: k.units } : {}), everyUnit: k.everyUnit, like: k.like, records: k.records, signal: r.signal, mainRed: r.mainRed, knownRed: r.knownRed, main: r.main, changed: () => changedNames(W, r.base),
      uncovered: false, steps: k.steps, final: k.final, noCache: k.noCache, planner: k.planner, phase: r.phase, baseEnv: testEnv(W, r), toStderr: r.toStderr,
      timeoutSec: r.timeoutSec, slot, box,
      onLine: (l) => {
        console.log(l);
        p?.line(l);
      },
      progress: p && {
        step: (s) => {
          const counted = s.files && s.toRun > 0;
          p.counts(counted ? 0 : null, counted ? s.toRun : null, counted ? "files" : null);
          later = remainingMs(readStepHistory(c), s.i, s.n, s.name, 0, true) ?? 0;
          if (s.toRun && s.expectedMs !== null) p.until(Date.now() + s.expectedMs + later);
        },
        done: (n) => p.tick(n),
        // The step's rest from its files' times as they run, then the medians of the steps after it.
        rest: (ms) => p.until(Date.now() + ms + later),
        parts: (list) => p.parts(list), // a split step: one bar per part
        retry: (s) =>
          s.start
            ? p.phase(retryPhase(phaseName), { total: s.files || null, unit: s.files ? "files" : null, expectedMs: s.expectedMs, detail: `${s.name}: timeouts under load` })
            : p.phase(phaseName, { quiet: true }),
      },
    });
    if (res.noRoom) throw new NoRoomError(res.noRoom.room, res.noRoom.what, res.code, undefined, W);
    ok = !res.code;
    const passed = res.units.filter((u) => u.ok && !u.known && !u.unproven && !u.retried).map((u) => ({ step: u.step, unit: u.unit }));
    const red = res.units.flatMap((u) => (u.known ? [`${u.unit || u.step}, ${redSince(u.known)}`] : []));
    return { code: res.code, timedOut: res.timedOut, waitedMs, ran: res.ran, cached: res.cached, retried: res.retried, retry: res.retry, red, known: res.units.filter((u) => u.known).map(redOfRun), failed: res.units.filter((u) => !u.ok && !u.known).map(redOfRun), units: res.units, mute: res.mute, passed, said: res.summary, run: res.run, died: res.died, outOfMemory: res.outOfMemory, unended: saidOf(res, unitsOfRun(res.run)).unended };
  } finally {
    if (!o.held) (release as HeavyRelease | null)?.(ok);
  }
}

/**
 * What a gate run did. ran: something ran; counts: what the test cache saved (null: not through it); label: that for the
 * timings line ("3/29 run", "already green"; null: nothing to say).
 */
export type GateResult = {
  code: number; timedOut: boolean; waitedMs: number | null; ran: boolean; counts: CacheCounts | null; label: string | null;
  /** The test cases run again on timeouts under load (merge.retry), and the time and files of those retries (null: none). */
  retried: RetryRecord[]; retry: RetryTiming | null;
  /** Test files of the project that no step's files matches (absent: none). */
  uncovered?: string[];
  /** Tests that failed as they do on main, which stops nobody ("test/a.test.ts, since 1234567890 (T-012 …)"). */
  red?: string[];
  /** The same with the names that they had in this run. */
  known?: FailedUnit[];
  /** What made the run red, when its steps ran through the test cache and said it. */
  failed?: FailedUnit[];
  /** The units that ran now and passed at once, when its steps ran through the test cache. */
  passed?: { step: string; unit: string }[];
  /** What ran in it, and how, when its steps ran through the test cache. */
  run?: SameRun;
  /** The lines in which it says what it runs, skips and runs again. */
  said: string[];
  /** See gateTests. */
  outOfMemory?: string | null;
  /** The units of the steps that it began which did not come to their end (saidOf), when its steps ran through the test cache. */
  unended?: { step: string; unit: string }[];
};

/** A look at what a gate run of a worktree would do, made before it (whether it needs a slot): the run goes by it. */
export type Planned = { planner: Planner; preview: CachePreview } | { gate: TreeGate };

/**
 * One gate run of worktree W (a batch, ticket finish --push-branch, vixtab gate --full): under
 * merge.select first the selection's line, and nothing for a skip; then the tests, headed "== Tests (<head>): <command>".
 * Through the test cache when `cache` says so: the `tests` steps by the cached runner — also for a full or affected
 * selection, since the cache already narrows to changed inputs — after one line of what it saves ("tests: unit 3/29 files to
 * run (26 already green on identical inputs), types already green"); or the test command's whole-tree key ("tests: already
 * green on this exact tree (T-012, 4m ago)" and no run; a green run is recorded). A docs check or an affected command runs as
 * it is. `forced` (--full, gate --full): every unit runs, and the records are refreshed. A red run of a
 * whole command (not the cached steps, which retry inside runCachedTests) may run again on timeouts under load (retryWhole).
 */
export async function gateRun(
  c: Config,
  W: string,
  test: string[],
  r: TestRun,
  head: string,
  o: { heavy: boolean; progress?: Progress; phase?: string; expectedMs?: number | null; cache?: MergeCache | null; forced?: boolean; detail?: string; held?: HeavyRelease | null; planned?: Planned | null; final?: Final },
): Promise<GateResult> {
  const s = r.selection, said: string[] = [], none = { waitedMs: null, ran: false, counts: null, label: null, retried: [], retry: null, said };
  const say = (l: string) => (said.push(l), console.log(l));
  if (s) say(selectionLine(s));
  if (s?.kind === "skip") return { code: 0, timedOut: false, ...none };
  const cache = s?.kind === "docs" ? null : (o.cache ?? null), forced = !!o.forced, title = head ? `== Tests (${head})` : "== Tests";
  if (cache?.kind === "steps") {
    const { planner, preview } = o.planned && "preview" in o.planned ? o.planned : plannedSteps(c, W, cache.steps, forced, o.final);
    let uncovered: string[] = [];
    try {
      uncovered = uncoveredTestFiles(c, planner.tree);
    } catch {} // a warning only
    if (uncovered.length) say(uncoveredLine(uncovered));
    say(`tests: ${preview.line}`);
    console.log(`${title}: ${preview.toRun ? `the steps of tests through the test cache (${cache.steps.map((x) => x.name).join(", ")})` : "nothing to run"}`);
    const g = await gateTests(c, W, test, r, { ...o, cached: { steps: cache.steps, noCache: forced, planner, preview, final: o.final } });
    const counts = { ran: g.ran ?? 0, cached: g.cached ?? 0 };
    return {
      code: g.code, timedOut: g.timedOut, waitedMs: g.waitedMs, ran: counts.ran > 0, counts, label: `${counts.ran}/${counts.ran + counts.cached} run`, retried: g.retried ?? [],
      retry: g.retry ?? null, red: g.red, known: g.known, failed: g.failed, passed: g.passed, run: g.run, outOfMemory: g.outOfMemory, unended: g.unended, said: [...said, ...(g.said ?? []).filter((l) => !preview.line.includes(l.replace(": ", " ")))], ...(uncovered.length ? { uncovered } : {}),
    };
  }
  const cmd = selectedCommand(c, test, s);
  const gate = cache?.kind !== "tree" || cmd !== test ? null : o.planned && "gate" in o.planned ? o.planned.gate : treeGate(c, W, cache.step, forced, o.final);
  if (gate?.green) {
    say(`tests: already green on this exact tree (${recordOrigin(gate.green)}, ${fmtDuration(Date.now() - Date.parse(gate.green.at))} ago) — not run again`);
    return { code: 0, timedOut: false, ...none, counts: { ran: 0, cached: 1 }, label: "already green" };
  }
  try {
    gate?.starts();
    printTee(`${title}: ${commandText(withPipefail(cmd))}`);
    const R = c.merge.retry, watch = R.timeouts && R.whole ? new OutputWatch(timeoutRegex(R)) : null;
    const first = await gateTests(c, W, cmd, watch ? { ...r, capture: (l) => watch.push(l) } : r, o);
    const { g, retried, retry } = first.code !== 0 && !first.timedOut && !first.outOfMemory ? await retryWhole(c, W, cmd, r, o, first, watch, gate?.expectedMs ?? null, say) : { g: first, retried: [], retry: null };
    if (g.outOfMemory) say(`tests: did not finish: out of memory — ${(g.outOfMemory = `the test command ${g.outOfMemory}`)}`);
    // Green only on retry: not recorded (a command must pass the first time to be cached).
    if (gate && g.code === 0 && !g.timedOut && !retry) gate.record(first.runMs ?? 0, r.phase);
    else if (gate && g.code && gate.red(g, r.phase, !!retry)) say(`tests: ${LOST}`);
    return { ...g, ran: true, counts: gate ? { ran: 1, cached: 0 } : null, label: null, retried, retry, said };
  } finally {
    gate?.ends();
  }
}

/** `final`: see neededHere. */
export function plannedSteps(c: Config, W: string, steps: TestStep[], forced: boolean, final?: Final): { planner: Planner; preview: CachePreview } {
  const planner = new Planner(c, W);
  return { planner, preview: cachePreview(planner, steps, forced, final) };
}

/** The units that such a plan has run, when nothing is forced. */
export function dueIn(planner: Planner, steps: TestStep[], final?: Final): { step: string; unit: string }[] {
  const needed = neededHere(planner, steps, undefined, final);
  return steps.flatMap((s) => planner.plan(s, { needed }).units.filter((u) => !u.green).map((u) => ({ step: s.name, unit: u.unit })));
}

/** How a run of some units goes. noCache: whatever is green; counts: which green records count (absent: each), the others are as if they were not there; records: CachedTestsOptions. */
type UnitsRun = { heavy: boolean; progress?: Progress; phase?: string; held?: HeavyRelease | null; noCache?: boolean; counts?: (r: GreenRecord) => boolean; records?: CachedSteps["records"] };
/**
 * One run of only these units of the steps in worktree W, with `everyUnit` each to its end, leaving out what is green already (null: all of it), and of the steps they need there
 * (neededHere). `like` instead: that very run, all of it unless all of it is green already.
 */
async function gateUnits(c: Config, planner: Planner, steps: TestStep[], what: SameRun | { step: string; unit: string }[], r: TestRun, { noCache = false, counts, records, everyUnit, ...o }: UnitsRun & Pick<CachedSteps, "everyUnit">) {
  const like = isRun(what) ? what : undefined, units = isRun(what) ? unitsOfRun(what) : what, asked = steps.filter((s) => units.some((u) => u.step === s.name));
  const all = asked.flatMap((s) => planner.plan(s, { noCache }).units.filter((u) => units.some((x) => sameUnit(x, u)))), due = all.filter((u) => !(u.green && (counts?.(u.green) ?? true))), todo = like && due.length ? all : due;
  if (!todo.length) return { all, todo, g: null };
  if (counts || like) noCache = true;
  const needed = neededHere(planner, steps, (u) => todo.some((x) => sameUnit(x, u))), of = steps.filter((s) => needed.has(s.name) || asked.includes(s));
  const run = [...of.filter((s) => needed.has(s.name) && !todo.some((u) => u.step === s.name)).flatMap((s) => planner.plan(s).units), ...todo];
  const preview = { ...cachePreview(planner, of, noCache), toRun: run.length, expectedMs: planner.expectedMs(run) };
  return { all, todo, g: await gateTests(c, planner.W, [], r, { ...o, cached: { steps: of, noCache, planner, preview, units: (noCache ? todo : units).map((u) => u.unit), everyUnit, like, records } }) };
}
const isRun = (x: SameRun | { step: string; unit: string }[]): x is SameRun => x.length > 0 && "parts" in x[0];
/**
 * What a run of some units said (saidOf). reds: what of them was red, also where main is known to have it: whoever asks compares the two; the only file asked for
 * is red too when it began and did not end, as nothing else ended it. done: the run came to its end, with an answer for all of them; else what was red in one of
 * several files says nothing either (redrun.ts). answered: all of them have an answer, also by a run that is not done: that of the only file asked for. unended:
 * GateResult, with the steps that they need. made: false: green records answered for all of them. there: the ones that this commit has.
 */
export type UnitsAnswer = { reds: FailedUnit[]; done: boolean; answered: boolean; unended: { step: string; unit: string }[]; made: boolean; there: { step: string; unit: string }[]; code: number; timedOut: boolean; outOfMemory?: string | null };
export async function askUnits(c: Config, W: string, steps: TestStep[], what: SameRun | { step: string; unit: string }[], r: TestRun, o: UnitsRun): Promise<UnitsAnswer> {
  const { all, todo, g } = await gateUnits(c, new Planner(c, W), steps, what, { ...r, knownRed: false }, { ...o, everyUnit: true }), there = all.map((u) => ({ step: u.step, unit: u.unit }));
  if (!g) return { reds: [], done: true, answered: true, unended: [], made: false, there, code: 0, timedOut: false };
  // Red with others, and which one nobody says: it is that run's.
  /** Its command names no test, and had other files: it is red beside them. The only file of its command is red by itself. */
  const inRun = (f: FailedUnit): FailedUnit => ((x) => (f.tests?.length === 0 && !f.below && aboutOf(x).length > 1 ? x : f))({ ...f, beside: isRun(what) ? what : g.run });
  const { reds, silent, done } = saidOf({ ...g, units: g.units ?? [], mute: g.mute ?? [] }, todo), one = (isRun(what) ? unitsOfRun(what) : what).length === 1 && silent.every((u) => g.run?.some((x) => x.step === u.step));
  const names = new Set(g.failed?.map((f) => f.step)), own = one ? silent.map((u): FailedUnit => ({ step: u.step, unit: u.unit, tests: [], below: redBelow(steps, u.step, names) })) : [];
  return { reds: [...reds.map(inRun), ...own], done, answered: done || one, unended: g.unended ?? [], made: true, there, code: g.code, timedOut: g.timedOut, outOfMemory: g.outOfMemory };
}
/** What making these runs once more needs of the machine, as cachePreview says it of what is due, and what is there of them. */
export function sameRunPreview(planner: Planner, steps: TestStep[], runs: SameRun[]): CachePreview & { units: { step: string; unit: string }[] } {
  const of = steps.filter((s) => runs.some((r) => r.some((x) => x.step === s.name))), units = of.flatMap((s) => planner.plan(s, { noCache: true }).units.filter((u) => runs.some((r) => unitsOfRun(r).some((x) => sameUnit(x, u)))));
  return { ...cachePreview(planner, of, true), toRun: units.length, expectedMs: planner.expectedMs(units), units };
}
const sameUnit = (a: { step: string; unit: string }, b: { step: string; unit: string }) => a.step === b.step && a.unit === b.unit;

/** Which of these units are red in worktree W (askUnits), each in the run that its red belongs to (InRun); null: a run did not answer for all of its own. */
export async function runUnits(c: Config, W: string, steps: TestStep[], units: FailedUnit[], r: TestRun, o: UnitsRun): Promise<FailedUnit[] | null> {
  const alone = units.filter((u) => !u.beside), first = alone.length ? await askUnits(c, W, steps, alone, r, o) : null, out = first?.reds ?? [];
  if (first && !first.answered) return null;
  for (const { run, units: of } of byRun(units)) {
    const a = await askUnits(c, W, steps, run, r, { ...o, noCache: true });
    if (!a.answered) return null;
    out.push(...a.reds.flatMap((f) => of.filter((u) => sameUnit(u, f)).map((u) => ({ ...f, beside: run, ...(u.apart ? { apart: u.apart } : {}) }))));
  }
  return out;
}

/**
 * Said to a ticket whose `units` are red: which of them were red on main in a way that names no test to compare, so that it excuses nobody (sameRed), gave
 * no result of their own there, or were hidden by a red step (below: it was red here too), each with the commit; "": none. Of 2 reds of the same unit the first is told. Files that were
 * only red together there run alone, each with a name of its own, as soon as the verification has listed what is red: that is enough then.
 */
export function mainWas(branch: string, reds: RedTest[], units: { step: string; unit: string; tests: string[] | null; below?: string }[]): string {
  /** What ran after red step `r` here, and is not listed itself. */
  const under = (r: RedTest) => (r.unit ? [] : units.filter((u) => u.below === r.step && !reds.some((x) => x.step === u.step && x.unit === u.unit)).map((u) => u.unit || `step ${u.step}`));
  const of = reds.filter((r) => !r.passes && !r.passed && !r.apart && (under(r).length || units.some((u) => (u.step === r.step && u.unit === r.unit && !(r.tests?.length && u.tests?.length)) || (!u.unit && u.step === r.below)))), what = new Map<string, string[]>(), told = new Set<string>();
  for (const r of of) {
    const name = r.unit || `step ${r.step}`, none = !r.below && r.tests?.length === 0, at = `at ${r.seen.slice(0, 10)}`;
    if (told.has(name)) continue;
    const said = none ? `gave no result of its own on ${branch} ${at}` : `${branch} was red in ${r.below ? `step ${r.below}` : name} ${at}`;
    told.add(name), what.set(said, [...(what.get(said) ?? []), ...(none || r.below ? [name] : under(r))]);
  }
  return of.length ? `; ${[...what].map(([said, us]) => (said.startsWith("gave ") ? `${someFiles(us)} ${us.length > 1 ? said.replace("its", "their") : said}` : us.length ? `${said}, which hid ${someFiles(us)}` : said)).join("; ")}: ${of.every((r) => r.beside) ? `hand over again once ${branch} is verified (vixtab verify)` : `hand over again when ${branch} is green, or mend it in this ticket`}` : "";
}

/**
 * Before worktree W is handed over: the tests that its own changes against `base` reach by imports or learned dependencies, so that a
 * plain mistake is found by the session that made it and not by the batch. Throws when one is red (the tests' exit code). What only the
 * patterns of `deps` or a step's inputs ask for is the batch's.
 */
export async function quickTests(c: Config, W: string, steps: TestStep[], base: string, o: { timeoutSec: number; heavy: boolean; progress?: Progress; not: string }): Promise<void> {
  const planner = new Planner(c, W), { units, rest, long } = quickUnits(planner, steps, changedNames(W, base)), later = `the merge worker runs what else is due${rest ? ` (${rest} now)` : ""}`;
  if (!units.length) return void console.log(`Quick tests: none to run for its own changes; ${later}`);
  console.log(`== Quick tests: ${units.length} tied to its own changes by imports or learned dependencies; ${later}`);
  if (long.length) console.log(`   left to the merge worker, as ${long.length === 1 ? "it" : "they"} may take longer in this worktree than those tests: ${long.length} ${long.length === 1 ? "step" : "steps"} without "files" (${someFiles(long)})`);
  const { g } = await gateUnits(c, planner, steps, units, { phase: "pre", base, timeoutSec: o.timeoutSec }, { heavy: o.heavy, progress: o.progress, phase: "tests-quick" }).catch((e) => {
    throw e instanceof NoRoomError ? new VixError(`${e.message} — ${o.not}: hand it over again once there is room (${FREES})`, e.code) : e;
  });
  if (g?.timedOut) throw new VixError(`Tests timed out after ${fmtLimit(o.timeoutSec)}${notEnded(g.unended)} — ${o.not}`, TEST_TIMEOUT_EXIT);
  if (g?.code && g.outOfMemory && !g.failed?.length) throw new VixError(`${NO_MEMORY} — ${g.outOfMemory} — ${o.not}`, g.code);
  if (g?.code) throw new VixError(`Tests failed (exit ${g.code})${g.failed?.length ? `: ${someFiles(g.failed.map((u) => u.unit || `step ${u.step}`))}${mainWas(c.branch, readVerify(c).red, g.failed)}` : ""} — ${o.not}`, g.code);
}

/** What a message says of a run that did not finish: which files, as the one that hangs or ends the runner is among them; "": not known. */
export const notEnded = (us: { step: string; unit: string }[] = []): string => (us.length ? `; ${someFiles(us.map((u) => u.unit || `step ${u.step}`))} did not end` : "");
/** How a message begins about tests that say nothing, as they used up their memory cap. */
export const NO_MEMORY = "Tests did not finish: out of memory";
/** The progress phase of a retry in phase `of`: tests-retry, or tests-locked-retry under the merge lock, which it still holds. */
export const retryPhase = (of: string) => (of === "tests-locked" ? "tests-locked-retry" : "tests-retry");

/**
 * merge.retry for a whole command that went red (`first`; its output watched when merge.retry.whole): only on timeouts seen
 * in its output under load (retryVerdict, which says why not otherwise), with merge.retry.whole, it runs again as the phase
 * tests-retry, at most merge.retry.max times. Returns the last run (its slot waits added up), the retried test cases (also
 * in flaky.jsonl) and the retries' time.
 */
async function retryWhole(
  c: Config, W: string, cmd: string[], r: TestRun, o: Parameters<typeof gateTests>[4], first: Awaited<ReturnType<typeof gateTests>>, watch: OutputWatch | null,
  expectedMs: number | null, say: (line: string) => void,
): Promise<{ g: Awaited<ReturnType<typeof gateTests>>; retried: RetryRecord[]; retry: RetryTiming | null }> {
  const R = c.merge.retry, load = (x: typeof first) => loadOf(x.cpuAvg ?? null, x.runMs ?? 0, expectedMs, R.minCpu);
  let v = retryVerdict(R, { code: first.code, watch, perUnit: false, load: load(first) });
  if (!v.retry) {
    if (v.why) say(`tests: ${v.why}`);
    return { g: first, retried: [], retry: null };
  }
  const recs: RetryRecord[] = [], t0 = Date.now();
  let g = first, waited = 0;
  for (let attempt = 1; ; attempt++) {
    say(`tests: ${retryLine(v.timeouts, v.load, null, attempt, R.max)}`);
    const w = new OutputWatch(timeoutRegex(R));
    const again = await gateTests(c, W, cmd, { ...r, capture: (l) => w.push(l) }, { ...o, phase: retryPhase(o.phase ?? `tests-${r.phase}`), expectedMs: first.runMs ?? null });
    waited += again.waitedMs ?? 0;
    const red = again.code !== 0 || again.timedOut;
    if (again.outOfMemory) {
      g = again; // no verdict about the tests that timed out
      break;
    }
    for (const f of v.timeouts) recs.push(retryRecord(f, v.load, "tests", r.phase, red ? "failed" : "passed"));
    g = { ...again, waitedMs: first.waitedMs === null && again.waitedMs === null ? null : (first.waitedMs ?? 0) + waited };
    if (!red) {
      say(`tests: passed on retry — ${failureList(v.timeouts)} (not recorded green: a command must pass the first time to be cached)`);
      break;
    }
    if (again.timedOut) break;
    const next = attempt < R.max ? retryVerdict(R, { code: again.code, watch: w, perUnit: false, load: load(again) }) : null;
    if (next?.retry) {
      say(`tests: failed again on retry, timeouts under load again — ${failureList(next.timeouts)}`);
      v = next;
      continue;
    }
    say(`tests: failed again on retry: ${w.timeouts.length ? failureList(w.timeouts) : `exit ${again.code}`}`);
    break;
  }
  recordFlaky(c.home, ticketOf(W) ?? null, recs);
  return { g, retried: recs, retry: { ms: Date.now() - t0 - waited, files: 0, passed: g.code === 0 && !g.timedOut } };
}

/** Rebase worktree W on main as fetched; a conflict stops the merge (exit 4) with the worktree mid-rebase. */
export function rebaseOnMain(c: Config, W: string): void {
  const why = rebaseLoses(c, W, mainRef(c), "HEAD");
  if (why) fail(`${why} — NOT pushed to ${c.branch}`);
  const rebase = git(W, "rebase", "-q", mainRef(c));
  if (rebase.code !== 0) {
    if (rebasing(W)) {
      const files = git(W, "diff", "--name-only", "--diff-filter=U").out.split("\n").map((l) => l.trim()).filter(Boolean);
      const shown = files.length ? ` in ${files.slice(0, 10).join(", ")}${files.length > 10 ? ` and ${files.length - 10} more` : ""}` : "";
      throw new ConflictError(`Rebase conflict${shown}. Resolve it in ${native(W)} (git add <files>; GIT_EDITOR=true git rebase --continue), then run merge again.`, files);
    }
    fail(`git rebase -q ${mainRef(c)} (in ${W}) failed — NOT pushed to ${c.branch}:\n${(rebase.err || rebase.out).trim()}`);
  }
}

/**
 * Fetch main while other fetches in this repository may run (a hand-over, wait, doctor):
 * one of them may hold the lock file of the remote-tracking ref for a moment — tried again a few times.
 */
export function fetchMainShared(c: Config, W: string, after: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      return fetchMainOk(c, W, after);
    } catch (e) {
      if (attempt >= 6 || !(e instanceof VixError) || !/cannot lock ref|\.lock'?: File exists/i.test(e.message)) throw e;
      Bun.sleepSync(250 * attempt);
    }
  }
}

/** Rebase worktree W on main and push it, untested, under the merge lock: a legacy board's ticket done, whose status cells `edit` commits after the rebase. */
export async function pushStatus(c: Config, W: string, edit: () => void): Promise<void> {
  const release = await locksOf(c).take(MERGE_LOCK, Infinity, `status of ${basename(W)}`, { queue: true });
  try {
    fetchMainShared(c, W, `NOT pushed to ${c.branch}.`);
    rebaseOnMain(c, W);
    edit();
    gitRemoteOk(W, ["push", "-q", c.remote, `HEAD:${c.branch}`], `NOT pushed to ${c.branch} (or not confirmed): run the command again.`);
  } finally {
    release();
  }
}
