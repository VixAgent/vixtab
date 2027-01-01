// The merge worker: one process per project puts everything handed over (src/core/handover.ts) on main, tests it once and pushes
// it. One round is one batch:
//  - Build: fetch main, put the tickets on it one after the other (batchbuild.ts). A ticket that conflicts with main goes back;
//    one that conflicts with a ticket before it waits for the next batch, as that one may still fail.
//  - Test: what the whole batch needs, through the test cache, in one heavy slot taken in the machine's ordinary line. The batch
//    is what is handed over when the slot is granted; what comes later is the next batch.
//  - Red: the red files alone say which ticket made them red (findCulprits). It goes back, the others are built and tested again,
//    mostly from the cache. A file that main has red too is nobody's fault here: the verification of main names its commit.
//  - Push: only then "merge-main" is taken. Main still the commit it was built on ⇒ pushed; it moved ⇒ built and tested once more,
//    now under the lock, so that it ends. What is pushed is the commit that was tested, never a branch.
// Where it tests: in the project's gate worktree (gatewt.ts), a clean checkout. For tests that name no file it can only say yes there: green is
// pushed. Red says nothing about a ticket, as the checkout lacks what git ignores: each ticket of the batch is tested in its own worktree, one
// at a time, and that alone decides. When it lets all of them pass, nobody explains the red, and the gate worktree has a pause (checkout.ts).
// A ticket whose red may be main's, where only the verification of main can say so, waits for that answer in its place while the others go on (waitForMain).
// A run that met a full drive (room.ts) says nothing: no ticket is looked for or comes back, all keep their places, and the next round begins once there is room. When there was
// room enough, its tickets are tested alone after all others: the one that fills the drive alone comes back (metFull).
// The process may be killed at any point: until a ticket is decided its record stays, and the push note says what was on its way.
// It is of one config and one build of VixTab: when one of them is another before a round starts, or before the first test of a round while that waits for
// its slot, a new worker goes on (longrun.ts). Not later in a round, and not while nobody knows whether a push arrived.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Batch, type Conflict, buildBatch, findCulprits } from "./batchbuild.ts";
import { type What, doesNotWork, hasPassed, hasTaken, noBatches, sameWhat, setupWorked, some, wasGreen, whereTests } from "./checkout.ts";
import { isDone } from "./claims.ts";
import { type Config, type TestStep, mainRef } from "./config.ts";
import { requireConfig } from "./confignow.ts";
import { emitEvent, readEvents } from "./events.ts";
import { fmtDuration } from "./format.ts";
import { type GatePrep, gateRunEnded, gateWorktreeOf, prepareGateWorktree } from "./gatewt.ts";
import {
  type HandOver, type Outcome, type PushNote, type ReturnReason, type Returned, abandoned, announcePush, clearPush, decide, dropRun, handoverDir, hidIn, keepCommits, keepRun, leftThere, madeText, notHidIn, outputOf, pending, readHandOver, readPush, readRuns,
  sameHandOver, sweep, testedAt, workWaits, workerLog,
} from "./handover.ts";
import { type CpuClaim, type HeavyRelease, type SlotWork, heavyPollMs, othersOn, takeHeavySlot } from "./heavy.ts";
import type { LongRun } from "./longrun.ts";
import { madeEnds } from "./made.ts";
import { MERGE_LOCK, isBefore, locksOf, mainAt } from "./maingit.ts";
import {
  type FailedUnit, type GateResult, type MergeCache, NO_MEMORY, type Planned, TEST_TIMEOUT_EXIT, type TestRun, type UnitsAnswer, askUnits, changedNames, changesIn, dirtReason, dueIn, notEnded, boxWork, fetchMainShared, gateRun, gateTests, mainWas, mergeTestsOf, newTimings, plannedSteps, testsWork, runUnits, sameRunPreview,
  rebaseLoses, selectionOf, takeBack, timingSeconds, timingsLine, worktreeDirt,
} from "./mainline.ts";
import { medianFinalMs, medianPreMs, recordLockedRun } from "./mergehistory.ts";
import { MERGE_NUMBER, privateEnv, readPrivateEnv } from "./ports.ts";
import { alive } from "./proc.ts";
import { type Progress, type ProgressRecord, errorLine, progress } from "./progress.ts";
import { type OnInputs, onLater, runInputs, sameInputs } from "./redkey.ts";
import { type KnownRun, type RedUnit, type SameRun, aboutOf, apartIn, apartLike, byRun, idOf, judgeRun, only, runKey, togetherText, unitsOfRun } from "./redrun.ts";
import { NO_NAME, addRetry, loadOf, recordFlaky, retryRecord } from "./retry.ts";
import { NoRoomError, RoomWatch, batchTook, enoughText, type Lack, goesOn, hadEnough, inRow, lackLine, lackOf, mayHave, noRoomText, ownLack, pauseAfter, readLack, readTook, spaceOf, triesNow, writeLack, writesTo } from "./room.ts";
import { resetKeep } from "./gitleft.ts";
import { NETWORK_EXIT, git, gitOk, gitRemoteOk, headBranch, refAt, shellCommand, teeOutput } from "./run.ts";
import { type Selection, selectionLabel, selectionSummary } from "./select.ts";
import { Planner, TestStore, basedOn, distrust, finalOn, recordOrigin, redAsKnown, sameRed, storeDir, treeGate } from "./testcache.ts";
import { changedFiles, ignoredInTheWay, isWorktree, lacksOf } from "./ticketwt.ts";
import { VixError, fmtLimit, native, nowIso, samePath, sleep } from "./util.ts";
import { closeFixed, stillRed } from "./verify.ts";
import {
  type RedTest, type VerifyState, apartOn, askAgain, askListed, askVerify, askedOf, entryOf, onlyThere, passedOn, readVerify, redOn, saidOn, seenFrom, seenLast, speaksOf, startVerification, startVerify, verifyOn, verifyWorktreeOf, verifying, wasCut,
} from "./verifystate.ts";

/** What the commands give the worker, for a ticket nobody waits for: the steps of `ticket done`; telling its session that it came back. */
export type AfterMerge = { done: (id: string, W: string) => Promise<void>; returned: (h: HandOver, o: Returned) => Promise<void> };
/**
 * The worktree of ticket h back on its branch, which nothing here has moved; what was committed meanwhile is kept (keepCommits). "", or what is in the way. A file that
 * git ignores at the tested commit and the branch holds gives way: the branch's own was there before, so the tests have made this one.
 */
function onBranch(c: Config, h: HandOver): string {
  keepCommits(c, h);
  const r = git(h.worktree, "checkout", "-q", h.branch), why = r.code ? `\n${native(h.worktree)} is still at the commit that was tested (git checkout ${h.branch}): ${(r.err || r.out).trim()}` : "";
  if (why) console.log(`${h.id}:${why}`);
  return why;
}
/** Where git has stopped half way in a worktree and somebody has worked there meanwhile: what its session has to do. For as long as this worker lives, and that worktree is not clean. */
const mixed = new Map<string, string>();
/** dirtReason, and what it comes from. */
function dirtOf(W: string): string | null {
  const why = dirtReason(W), more = mixed.get(W);
  if (!why) mixed.delete(W);
  return why && more ? `${why}: ${more}` : why;
}
/** The same after a git that could not go on there, with all that it has left half done (takeBack). "": done, or it is not VixTab's to do (mixed). */
function backOnBranch(c: Config, { h, other, left }: HalfDone): string {
  keepCommits(c, h);
  const { why = "", theirs } = takeBack(h.worktree, h.branch, other, left);
  if (theirs) {
    mixed.set(h.worktree, theirs);
    console.log(`${h.id}: ${native(h.worktree)}: ${theirs}`);
  }
  return why;
}
/** Git could not bring the worktree of ticket h, where nothing was changed, to commit `other` or back. What it has left half done there goes, or it is kept in mind until there is room for that (mergeWork). */
function halfDone(c: Config, half: HalfDone[], h: HandOver, other: string): void {
  const x = { h, other, left: changesIn(h.worktree) };
  if (backOnBranch(c, x)) half.push({ ...x, left: changesIn(h.worktree) });
}
/** `e` is about a drive without room, also when only a file of VixTab's own could not be written: nobody has to do anything, and it is done once there is some. */
const lackIn = (c: Config, e: unknown): NoRoomError | null => (e instanceof NoRoomError ? e : ownLack(e, c.home));
/** Nothing that goes wrong with telling one ticket's session stops the others. */
async function tell(after: AfterMerge, h: HandOver, o: Returned): Promise<void> {
  try {
    await after.returned(h, o);
  } catch (e) {
    console.log(`Warning: ${h.id} came back, and its session was not told: ${errorLine(e)}`);
  }
}

/** A run in the gate worktree that was red as a whole: what it was, how many tickets it had, and which of them have passed in their own worktrees since. */
type RedRun = { what: What; text: string; last: string; ms: number; final: boolean; timedOut: boolean; of: number; passed: string[]; lacks: string[] };
/**
 * What one round leaves for the next ones. of: the tickets one of which made a run red as a whole, where the project says that its tests pass in the
 * gate worktree: none of the others joins them until it is found, halving them each time. own: tickets whose tests run in their own worktree next,
 * why, and the red run they had there (room: a batch with it has filled a drive on which there was room enough, or may have been: it comes after the others; again: it did so alone too, 1 time that may have been somebody else's
 * doing; met: it did so alone while nobody knows how much a batch takes, so those that did not yet come before it). lack: the drive that all wait for, or were waiting for before this round. onMain: the tests that main has red without any ticket, each at its commit (seen). waits: the ticket whose
 * round stood in the machine's line for a slot, since when: a round that takes its place keeps that place, that of a new worker too. asked: AsksMain. half: the tickets in whose
 * worktree git has left something half done that could not be taken back yet, and what (halfDone).
 */
type Suspects = { of: HandOver[]; own: { h: HandOver; why: string; red?: RedRun; room?: { again?: true; met?: true } }[]; lack: Lack | null; onMain: RedTest[]; waits?: { h: HandOver; since: number }; mainRuns: { on: string; said: Map<string, UnitsAnswer> }; asked: AsksMain[]; half: HalfDone[] };
/** On the way of ticket h's own worktree to commit `other`, or back from there, git has left this (changesIn). */
type HalfDone = { h: HandOver; other: string; left: string[] };
/**
 * A ticket that has asked the verification what main is (waitForMain), of commit `on`: whether what is listed as red is red there still (listed), and what these runs say there (runKey).
 * waits: it has no answer yet, and is in no round. pid: the verification that was started for it; gone: none ran when it was looked for last, that one neither.
 * passed: main has moved past it, and it is asked again: no round begins before this answer (firstOf).
 */
type AsksMain = { h: HandOver; on: string; listed: boolean; runs: string[]; waits: boolean; pid?: number; gone?: boolean; passed?: true };
/** The tickets of a round and where it tests them. lone: in its own worktree only because too few wait with it (Verdict.from). */
type Turn = { hs: HandOver[]; gate: boolean; why: string; lone?: boolean };
/** The gate worktree cannot be used now: it cannot be made, or the setup fails while a culprit is looked for. */
class Unusable extends Error {}
/**
 * A run that is red as a whole: a command without units, one that was stopped, merge.final, the setup of the gate worktree. more: said after what failed.
 * outOfMemory, unended: GateResult. known: it is this one of testKnown, and finishes on main.
 */
type Whole = { what: "tests" | "final" | "setup"; code: number; timedOut: boolean; outOfMemory?: string | null; unended?: { step: string; unit: string }[]; last?: string; ms?: number; more?: string; known?: KnownRun };
/** What a batch's tests need of the machine, and what they are. */
type Needs = { claim?: CpuClaim; expectedMs: number | null; work: SlotWork };
/** run: what ran in it, and how; known: it is one of testKnown. */
type Red = { units: FailedUnit[]; code: number; run: SameRun; known?: true } | Whole;
/** A run of several files that was to say something of its red ones did not finish: it says nothing (redrun.ts). */
class Unfinished extends Error {
  constructor(readonly whole: Whole, readonly more: string) { super(more); }
}
const nameOf = (u: { step: string; unit: string }) => u.unit || `step ${u.step}`;
/** What did not end in the run of answer `a`, for a message that names `said`: nothing when that is the same. */
const unendedBut = (a: UnitsAnswer, said: { step: string; unit: string }[]) => (a.unended.length === said.length && a.unended.every((u) => said.some((x) => idOf(x) === idOf(u))) ? [] : a.unended);
const short = (sha: string) => sha.slice(0, 10);
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isNetwork = (e: unknown) => e instanceof VixError && e.code === NETWORK_EXIT;
/** Thrown out of a round whose tickets were all withdrawn, or that lets one go first (goesFirst), or a new worker (LongRun). */
const GONE = Symbol();
/** Its tests take no slot (--no-heavy, or whoever waits for it holds one: it must not wait for a run that waits for a slot). */
const goesFirst = (h: HandOver) => !h.how.heavy;

class Round {
  private slot: HeavyRelease | null = null;
  /** Something of the work that it is held for now was red. */
  private redInSlot = false;
  private lock: (() => void) | null = null;
  private lockedAt = 0;
  private began = 0;
  private t = newTimings();
  /** Red in a run, then green alone on the same tree: `<tree> <unit>`. The next time on that tree they are red. A tree, as each build makes new commits. */
  private flaky = new Set<string>();
  /** The tree on which --full has run everything, and the one merge.final passed on. */
  private fullOn = "";
  private finalOn = "";
  /** The last batch commit whose tests were green, and what it was. */
  private tested = "";
  /** It has run something or decided about a ticket: the next turn is not this one again (Repeats). */
  public did = false;
  private passed: { b: Batch; s: Selection | null } | null = null;
  private facts: Record<string, unknown> = {};
  /** What needs() found out about the commit in the worktree. */
  private planned: Planned | null = null;
  /** What the gate worktree says of this tree, which is main's once it is pushed. units: they ran and passed, so the verification of main need not run them again; red: as main was, in its last run. */
  private ran: { tree: string; units: { step: string; unit: string }[]; red: FailedUnit[] } = { tree: "", units: [], red: [] };
  /** What the runs say of themselves ("tests: unit 3/29 files to run …"), for whoever waits. */
  private said: string[] = [];
  /** All of that so far: no line of what ran. */
  private told = new Set<string>();
  /** Its test runs so far, and in the gate worktree its last setup (ms), and whether that had nothing to go on from. */
  private runs = 0;
  private prep: { setup?: number; cold: boolean } = { cold: false };
  /** A commit was put in the ticket's own worktree. */
  private there = false;
  /** The runs that were made on exactly this main with these tickets, and had nothing red but main's (passKey). */
  private passedRuns = new Set<string>();
  private log: string;
  private gate: boolean;
  public hs: HandOver[];
  private first: HandOver;
  private stop = new AbortController();
  private vars: Record<string, string> = {};
  /** The drives it writes to, from its start: what a batch takes of them, and whether git or VixTab itself failed for want of room. */
  private room!: RoomWatch;
  constructor(private c: Config, private turn: Turn, private p: Progress, private after: AfterMerge, private suspects: Suspects, private worker: LongRun) {
    this.gate = turn.gate;
    this.hs = turn.hs; // the tickets in it now
    this.first = turn.hs[0];
    this.log = join(handoverDir(c), "run.log");
  }
  private get how() {
    return this.hs[0]?.how ?? this.first.how;
  }
  private get tests(): { test: string[]; cache: MergeCache | null } {
    return mergeTestsOf(this.c, this.how.command ?? []);
  }
  private get heavy() {
    return this.how.heavy;
  }
  private get timeoutSec() {
    return this.how.timeoutSec;
  }
  /** A red in the gate worktree may be the checkout's: always, unless the project says that its tests pass there (merge.gateWorktree). */
  private get asks() {
    return this.gate && this.c.merge.gateWorktree === null;
  }
  /** What a run in a clean checkout has shown red on this very commit of main, the verification's or the worker's own, or on an earlier one with all that it was red on as it is now (carry, holds): red the same way (asKnown), it stops nobody there. Any other red of an earlier one only says what to ask. */
  private redOn = (main: string) => {
    const s = this.state(main);
    return [...redOn(s, main), ...apartOn(s).filter((r) => this.holds(main, r)), ...this.suspects.onMain.filter((r) => r.seen === main), ...this.notTheirs.reds.filter((r) => r.seen === main)];
  };
  /** All that a run runs on (runInputs), in commit `main` and in the one of a batch on it, each planned once. */
  private commits = new Map<string, { pl: Planner; of: Map<string, string | undefined> }>();
  private ranOn(sha: string, run: SameRun, main = sha): string | undefined {
    const { c, commits } = this, { cache } = this.tests, key = runKey(run);
    if (cache?.kind !== "steps") return undefined;
    if (!commits.has(sha)) for (const [old, { of }] of commits) {
      if (old !== main) commits.delete(old); // a worker lives long
      else for (const [k, is] of of) if (!is) of.delete(k); // what was not known may be by now
    }
    const { pl, of } = commits.get(sha) ?? commits.set(sha, { pl: new Planner(c, this.dir, undefined, sha), of: new Map() }).get(sha)!;
    if (!of.has(key)) of.set(key, runInputs(pl, cache.steps, (s) => basedOn(cache.steps, s), run));
    return of.get(key);
  }
  /**
   * Whether `r`, red only together with other files on an earlier commit of main, is so on `main` too, as all that its run ran on is the same there. If it is not, or nobody knows, `r` is open: that
   * run is made with each batch that changes something of it (openRuns), and main is asked before a red in it, or like it in another run (wasTogether), stops anybody, or excuses anybody.
   */
  private holds(main: string, r: RedTest): boolean {
    if (speaksOf(r) === main) return true;
    const { inputs } = seenLast(r);
    return !!inputs && inputs === this.ranOn(main, r.beside!);
  }
  /** The open red together that unit `u`, red beside others in whatever run, is no more than: nobody knows whether main has it, in that run either. */
  private wasTogether = (main: string, u: FailedUnit, run?: SameRun): RedTest | undefined => run && apartOn(this.state(main)).find((r) => apartLike(r, u) && !this.holds(main, r));
  /** The runs of the open ones, with what was red in them, but those to which batch b changes nothing. */
  private openRuns(b: Batch): KnownRun[] {
    const all = apartOn(this.state(b.main));
    if (!all.length || this.tests.cache?.kind !== "steps") return [];
    const known = new Set(this.redOn(b.main).filter((r) => r.apart).map(entryOf)), open = new Map(all.filter((r) => !known.has(entryOf(r))).map((r) => [entryOf(r), r]));
    return byRun([...open.values()]).filter(({ run }) => !this.leaves(b, run)).map(({ run, units }) => ({ run, tickets: [], reds: units.map(({ step, unit, tests }) => ({ step, unit, tests })) }));
  }
  /** Whether batch b is known to change nothing of what `run` runs on. */
  private leaves(b: Batch, run: SameRun): boolean {
    const is = this.ranOn(b.main, run);
    return !!is && is === this.ranOn(b.end, run, b.main);
  }
  /** What was red with the batch of this tree and cannot be its fault (blameless). It is not noted as main's: a ticket's own worktree has what git ignores as well. */
  private notTheirs: { tree: string; reds: RedTest[] } = { tree: "", reds: [] };
  /**
   * What is red in run `R` like an open red of main (wasTogether) is not the fault of batch b when that changes nothing of what the run runs on: it stops nobody, and nobody is asked first. The
   * verification makes that run on main when it is there next. false: there is none such.
   */
  private async blameless(b: Batch, R: SameRun, reds: FailedUnit[]): Promise<boolean> {
    const { c } = this, of = reds.map((u) => (this.isKnown(b.main, u, R) ? undefined : this.wasTogether(b.main, u, R))), was = of.find((r) => r);
    if (!was || !this.leaves(b, R)) return false;
    const units = reds.filter((_, i) => of[i]).map(({ step, unit, tests }): FailedUnit => ({ step, unit, tests, beside: R }));
    this.notTheirs = { tree: b.tree, reds: [...(this.notTheirs.tree === b.tree ? this.notTheirs.reds : []), ...units.map((u): RedTest => ({ ...u, apart: true, at: nowIso(), seen: b.main, why: "new" }))] };
    console.log(`   ${units.map(nameOf).join(", ")}: red in the same way on ${c.branch} ${short(speaksOf(was))}, in a run with other files too, and ${b.cars.map((k) => k.h.id).join(", ")} change${b.cars.length > 1 ? "" : "s"} nothing of this run: that stops nobody`);
    if (await askVerify(c, b.main, units)) this.toVerify = true;
    if (reds.every((u) => this.isKnown(b.main, u, R))) this.passedRuns.add(this.passKey(b, R));
    return true;
  }
  /** What was red only together, as on main, with the batch of this tree: main has it on that commit too, once it is pushed. */
  private together: { tree: string; units: FailedUnit[] } = { tree: "", units: [] };
  private isTogether(b: Batch, units: FailedUnit[]): void {
    if (this.gate) this.together = { tree: b.tree, units: [...(this.together.tree === b.tree ? this.together.units : []), ...units] };
  }
  /** What the verification has said of main, for a batch on this commit of it. */
  private state = (main: string): VerifyState => seenFrom(readVerify(this.c), main, (a, b) => isBefore(this.c, a, b));
  /** What the last test run was told of main (TestRun.mainRed): a red is judged by that. */
  private knew: RedTest[] = [];
  /** Whether main was looked at since that run began, and one of `xs` is red there in the same way: it stops nobody then, so the batch is tested once more. */
  private learned(main: string, xs: FailedUnit[], run?: SameRun): boolean {
    const now = this.redOn(main), of = xs.filter((u) => asKnown(now, u, run) && !asKnown(this.knew, u, run));
    if (of.length) console.log(`   ${of.map(nameOf).join(", ")}: ${this.c.branch} ${short(main)} was verified meanwhile, and is red there in the same way`);
    return of.length > 0;
  }
  /** Main is known to be red like that, by itself or in that very run: whoever has it red changes nothing. */
  private isKnown = (main: string, u: FailedUnit, run?: SameRun) => asKnown(this.redOn(main), u, run);
  /** The gate worktree has shown `units` red on commit `main`: nobody asks again on that one. */
  private async isRedOn(main: string, reds: FailedUnit[]): Promise<void> {
    const units = reds.map((u) => (u.apart ? { ...u, inputs: this.ranOn(main, u.beside!) } : u));
    this.suspects.onMain = [...this.suspects.onMain.filter((r) => r.seen === main), ...units.map((u) => ({ ...u, at: nowIso(), seen: main, why: "new" as const }))];
    if (units.length) await stillRed(this.c, main, units);
    if (await askVerify(this.c, main, units)) this.toVerify = true;
  }
  /** The verification has a run to make (askVerify): it starts when this round is over, also when nothing is pushed. */
  private toVerify = false;
  /** The listed red that unit `u` is no more than, last seen on an earlier commit than `main`: nobody knows whether main still has it. One that names no test: when the tickets change nothing of what it runs on. */
  private wasRed(main: string, u: FailedUnit): RedTest | undefined {
    const like = (r: RedTest) => sameRed(r, u.tests) || (this.openRed.has(idOf(u)) && !!u.inputs && !r.tests && !u.tests);
    return this.redOn(main).some((r) => idOf(r) === idOf(u)) ? undefined : this.state(main).red.find((r) => !onlyThere(r, main) && !r.beside && idOf(r) === idOf(u) && like(r));
  }
  /** The listed reds that nobody has seen on this main, and whose inputs the tickets do not change (onLater). */
  private openRed = new Set<string>();
  /** Batch b is in the worktree: what was red on an earlier commit of main is red on this one too while all that it was red on is as it was. Nothing runs for it. */
  private carry(b: Batch): void {
    const { c } = this, { cache } = this.tests, on = this.redOn(b.main);
    this.openRed.clear();
    const old = cache?.kind !== "steps" ? [] : this.state(b.main).red.filter((r) => !onlyThere(r, b.main) && !r.beside && !r.apart && !r.below && !on.some((x) => idOf(x) === idOf(r))).map(seenLast);
    if (!old.length || cache?.kind !== "steps") return;
    const { same, open } = onLater(new Planner(c, this.dir), cache.steps, (s) => basedOn(cache.steps, s), old, changedNames(this.dir, b.main));
    this.suspects.onMain.push(...same.map((r) => ({ ...r, seen: b.main, on: r.on ?? { sha: r.seen, tests: r.tests, inputs: r.inputs } })));
    this.openRed = new Set(open.map(idOf));
  }
  /** What the last test run was, and how long it took. */
  private last: { w: What; ms: number } = { w: { command: null }, ms: 0 };
  private get ids() {
    return this.hs.map((h) => h.id).join(", ");
  }
  /** Where this round builds and tests. */
  private get dir() {
    return this.gate ? gateWorktreeOf(this.c) : this.first.worktree;
  }

  /** Still handed over as it was when this round took it, and wanted by whoever handed it over. */
  private wanted = (h: HandOver) => !abandoned(h) && sameHandOver(h, readHandOver(this.c, h.id));
  private async back(h: HandOver, reason: ReturnReason, code: number, message: string, more: Partial<Extract<Outcome, { result: "returned" }>> = {}): Promise<void> {
    if (reason === "error") this.noRoom(message); // git could not write: nobody's fault
    this.did = true;
    const c = this.c, o = { v: 1 as const, id: h.id, head: h.head, at: nowIso(), result: "returned" as const, reason, code, message, timings: timingsLine({ ...this.t, total: Date.now() - Date.parse(h.at) }), ...more };
    if (!this.gate) o.message += this.restore();
    else if (isWorktree(c, h.worktree) && leftThere(c, h)) o.message += onBranch(c, h);
    o.message += madeText(c, h.id);
    this.hs = this.hs.filter((x) => x !== h);
    if (!(await decide(c, h, o))) return;
    console.log(`RETURNED ${h.id}: ${o.message}`);
    emitEvent(c, "failed", h.id, { step: "merge", reason, code, message: o.message.split("\n")[0], returned: true, files: more.files, with: more.with, log: more.log ?? undefined, timings: this.seconds(h), ...this.facts });
    if (!h.waiter) await tell(this.after, h, o);
  }
  private seconds(h: HandOver) {
    return { ...timingSeconds({ ...this.t, waitLock: Math.max(0, this.began - Date.parse(h.at)) }), total: Math.round((Date.now() - Date.parse(h.at)) / 1000) };
  }
  /**
   * The ticket's own worktree back on its branch: whenever no test runs in it, as its session may go on working there. For its message: what is in the way.
   */
  private restore(clean?: true): string {
    const { c, first } = this, { worktree: W, branch } = first;
    if (this.gate || !this.there || !isWorktree(c, W) || headBranch(W) === branch || this.suspects.half.some((x) => x.h.worktree === W)) return "";
    const why = this.goBack(first, this.full, clean);
    this.there = !!why;
    return why;
  }
  /** onBranch. full: a drive was, so git may stop in the middle of that. clean: nothing is changed there. */
  private goBack(h: HandOver, full: boolean, clean = full && !changesIn(h.worktree).length): string {
    const other = refAt(h.worktree, "HEAD"), why = onBranch(this.c, h);
    if (why && clean) this.halfDone(h, other);
    return why;
  }
  /** A round of it has met a full drive. */
  private full = false;
  private halfDone = (h: HandOver, other: string) => halfDone(this.c, this.suspects.half, h, other);
  /** What main, or a commit of the ticket, has as a file and git ignores in the ticket's own worktree: what was there when it was built, and what its tests have made since, which may be overwritten. */
  private inWay: string[] = [];
  private made = new Set<string>();
  /** Commit `sha` is in the ticket's own worktree now. */
  private putThere(sha: string): void {
    this.there = true;
    testedAt(this.c, this.first.id, sha);
  }

  async run(): Promise<void> {
    this.room = new RoomWatch(writesTo(this.c, this.dir), { took: readTook(this.c), batch: true, others: othersOn });
    const wanted = setInterval(() => this.hs.some(this.wanted) || this.stop.abort(), 1000), inside = this.first.how.inside ?? {};
    Object.assign(process.env, inside);
    this.t.waitLock = Math.max(0, (this.began = Date.now()) - Date.parse(this.first.at));
    try {
      this.vars = this.gate ? (await privateEnv(this.c, { ticket: "merge", n: MERGE_NUMBER, W: this.dir })).vars : readPrivateEnv(this.dir);
      await this.rounds();
    } catch (e) {
      if (e === GONE) return;
      if (!readPush(this.c)) await this.metFull(e);
      if (e instanceof Unusable) return this.toOwn(this.hs, message(e));
      if (isNetwork(e) || readPush(this.c)) throw e;
      for (const h of [...this.hs]) await this.back(h, "error", e instanceof VixError ? e.code : 1, message(e));
    } finally {
      clearInterval(wanted);
      this.room.end();
      for (const k in inside) delete process.env[k];
      this.slot?.();
      this.unlock();
      if (this.gate) gateRunEnded(this.c);
      else this.restore();
      if (this.toVerify) await this.verify();
    }
  }
  /** The ticket of this round is tested alone, as one with which a drive was filled though there was room enough. */
  private get alone() {
    return this.gate ? undefined : this.suspects.own.find((o) => o.room && sameHandOver(o.h, this.first))?.room;
  }
  /**
   * noRoom, and what follows for the tickets: nothing, unless there was room enough (hadEnough). Then they are tested alone, after all others, where main is not asked. One that fills the
   * drive alone, in a run of its tests or when git puts it on main, comes back; when that may have been somebody else's doing (a heavy run of others beside it there, a git that was refused for a moment, main's
   * run that could not tell), the 2nd time. While nothing is known of what a batch takes (mayHave), it keeps its place, behind those that were not tested alone yet; when all were, they wait for twice as much.
   */
  private async metFull(e: unknown): Promise<void> {
    try {
      this.noRoom(e);
    } catch (x) {
      if (!(x instanceof NoRoomError)) throw x;
      const { c, first: h, suspects, alone } = this, took = readTook(c), { room } = x, sure = hadEnough(room, took), maybe = !sure && mayHave(room, took, !!alone || inRow(room, suspects.lack));
      if (alone && maybe) {
        alone.met = true;
        const all = suspects.own.flatMap((o) => o.room ?? []);
        if (all.every((r) => r.met)) for (const r of all) r.met = undefined;
        else room.next = true;
      } else if (maybe) room.next = true;
      if (!sure && (alone || !maybe)) throw x;
      const { drive, doubt, beside, git, main } = room, had = enoughText(room, took), here = !!x.where && samePath(x.where, this.dir);
      if (!alone) {
        const met = (k: HandOver) => !!x.where && !git && !main && this.runOf.some((r) => sameHandOver(r, k));
        const why = (k: HandOver) => (doubt ? `${c.branch} could not say what it has red without it, as ${noRoomText(room)}` : `${drive} was full${met(k) ? " with it" : ""}, ${sure ? "though there was room enough" : "and it is not known yet how much a batch takes"}`);
        console.log(`   ${this.ids}: next alone, after the others — ${doubt ? `${c.branch} says nothing in such a run` : had}`);
        for (const k of this.hs) suspects.own = [...suspects.own.filter((o) => !sameHandOver(o.h, k)), { ...suspects.own.find((o) => sameHandOver(o.h, k)), h: k, why: why(k), room: {} }];
      } else if ((!here || beside || git || main) && !alone.again) {
        alone.again = true;
        console.log(`   ${h.id}: once more — ${!here ? `neither git, on its way to ${c.branch}, nor a run of its tests met it` : beside ? `a heavy run of somebody else was beside it on ${drive}` : git ? `${drive} may have been full for a moment only` : `that was ${c.branch}'s own run`}`);
      } else {
        const others = beside ? `, as the time before; a heavy run of somebody else was beside it on ${drive}: hand it over again when there is none` : main ? `, as the time before, in ${c.branch}'s own run` : here && !git ? ": it takes all there is" : ", as the time before";
        await this.back(h, "no-room", x.code, `${message(x)}. It was tested alone, and ${had}${others}. NOT pushed to ${c.branch}: let it take less, or free more, and hand it over again`);
        room.found = true;
      }
      throw x;
    }
  }
  /** The ticket's own worktree, while git puts it on main there: what fails is about that. */
  private at = "";
  /** Throws when `e` is about a full drive (RoomWatch.failed): no ticket is at fault. */
  private noRoom(e: unknown): void {
    const full = this.room.failed(e, "The merge did not finish", this.at);
    this.full ||= !!full;
    if (full) throw full;
  }
  private verify = () => startVerify(this.c).catch((e) => console.log(`Warning: ${this.c.branch} is not verified in the background: ${errorLine(e)}`));
  private passKey = (b: Batch, run: SameRun, k = b.cars.length) => [runKey(run), b.main, ...b.cars.slice(0, k).map((x) => x.h.head)].join(" ");
  /**
   * The runs that were red with a ticket of batch b, not explained yet (KnownRun), or on main before something of them changed (openRuns), and not made with these very tickets: they are made besides what is due. Without
   * the files that are red on main by themselves and name no test, unless the batch changes them: they run apart, and would end the others' run.
   */
  private knownRuns(b: Batch): { run: SameRun; kept: KnownRun }[] {
    if (this.tests.cache?.kind !== "steps") return [];
    const own = readRuns(this.c).filter((r) => r.tickets.some((id) => b.cars.some((k) => k.h.id === id))), runs = [...own, ...this.openRuns(b).filter((o) => !own.some((r) => runKey(r.run) === runKey(o.run)))], nameless = runs.length ? this.redOn(b.main).filter((r) => !r.beside && !r.tests?.length) : [];
    const mute = new Set(nameless.map(idOf));
    if (mute.size) {
      const pl = new Planner(this.c, this.dir), changed = changedNames(this.dir, b.main);
      for (const s of this.tests.cache.steps) for (const u of pl.plan(s).units) if (changed.some((f) => u.reaches?.(f) ?? true)) mute.delete(idOf(u));
    }
    return runs.map((kept) => ({ kept, run: only(kept.run, unitsOfRun(kept.run).filter((u) => !mute.has(idOf(u)))) })).filter((r) => unitsOfRun(r.run).length > 1 && !this.passedRuns.has(this.passKey(b, r.run)));
  }
  private async rounds(): Promise<void> {
    const { c } = this, notPushed = `NOT pushed to ${c.branch}.`;
    for (;;) {
      this.hs = this.hs.filter(this.wanted);
      if (!this.hs.length) return;
      this.p.tickets(this.hs.map((h) => h.id));
      this.p.phase("rebase", { quiet: true });
      fetchMainShared(c, c.repo, notPushed);
      const main = mainAt(c), b = await this.build(main);
      this.at = "";
      if (!b) continue;
      if (b.end !== this.tested) {
        if (!(await this.setUp(b))) continue;
        const need = this.heavy ? this.needs(b) : null;
        if (need && this.slot) this.slot.next(need.work, !this.redInSlot); // the batch may be another one than it was taken for
        if (need) this.redInSlot = false;
        if (need && !this.slot) {
          const waited = await this.takeSlot(need), was = this.hs;
          if (this.gate && !this.suspects.of.length) this.hs = batchOf(c, pending(c), this.first, this.suspects); // what was handed over meanwhile rides along
          this.notAlone();
          if (waited || this.hs.some((h, i) => !was[i] || !sameHandOver(h, was[i]))) continue;
        }
        const red = await this.test(b);
        if (red) this.redInSlot = true;
        if (this.stop.signal.aborted) throw GONE;
        if (!this.gate) for (const f of ignoredInTheWay(this.dir, main, this.first.head)) if (!this.inWay.includes(f)) this.made.add(f);
        if (red) {
          this.unlock(); // nobody waits for main while a culprit is looked for
          await this.blame(b, red);
          continue;
        }
        if (!this.gate) {
          const why = refAt(this.dir, "HEAD") !== b.end ? "a commit that was not tested" : dirtOf(this.dir);
          if (why) {
            await this.back(this.first, "error", 1, `${native(this.dir)} changed while its tests ran (${why}) — NOT pushed to ${c.branch}`);
            continue;
          }
          const left = this.restore(true);
          if (left) this.noRoom(left.trim());
        }
        this.passed = { b, s: this.selection(b) };
        this.tested = b.end;
      }
      if (!this.lock) {
        await this.lockMain();
        fetchMainShared(c, c.repo, notPushed);
        if (mainAt(c) !== main) {
          console.log(`${c.branch} moved while the batch was tested: built again, and tested under the merge lock.`);
          continue;
        }
      }
      if (await this.push(b)) return;
    }
  }
  private unlock(): void {
    this.lock?.();
    this.lock = null;
  }
  private async lockMain(): Promise<void> {
    const L = locksOf(this.c), note = `merge ${this.ids}`;
    this.lock = L.tryTake(MERGE_LOCK, note);
    this.lockedAt = Date.now();
    if (this.lock) return;
    // Nobody waits holding a slot: whoever has the lock may be waiting for one.
    this.slot?.(!this.redInSlot);
    this.slot = null;
    this.p.phase("wait-lock");
    this.lock = await L.take(MERGE_LOCK, Infinity, note, { queue: true });
    this.lockedAt = Date.now();
  }
  /** A slot of the machine for this round; true: it had to wait for it. */
  private async takeSlot({ claim, expectedMs, work }: Needs): Promise<boolean> {
    const c = this.c, t0 = Date.now();
    let waited = false;
    this.unlock(); // see lockMain
    const w = this.suspects.waits, since = w && this.hs.some((h) => sameHandOver(h, w.h)) ? w.since : t0;
    this.suspects.waits = { h: this.first, since };
    this.slot = await takeHeavySlot(c, {
      capMB: c.merge.memMB ?? c.heavy.memMB, ...work, claim, expectMs: expectedMs, since, note: `merge tests of ${this.ids}`.slice(0, 160),
      onWait: (reason) => {
        if (this.stop.signal.aborted || (!goesFirst(this.first) && pending(c).some(goesFirst))) throw GONE;
        this.notAlone();
        this.notOld();
        if (waited) return void this.p.detail(reason);
        waited = true;
        this.p.phase("wait-slot", { detail: reason, quiet: true });
        console.log(`== Waiting for a heavy slot of this machine (no lock held): ${reason}`);
        if (!this.gate) this.restore();
      },
    });
    this.suspects.waits = undefined;
    this.room.begins();
    this.t.waitSlot = (this.t.waitSlot ?? 0) + Date.now() - t0;
    const { slot, cpus, declared, used } = this.slot;
    if (declared || used) this.say(`   heavy slot ${slot}: ${cpus} CPUs${declared ? " (VIXTAB_HEAVY_CPUS)" : ", what its steps used before"}`);
    return waited;
  }
  /** Others have come that its run could be shared with: it goes to the gate worktree with them. */
  private notAlone(): void {
    if (this.turn.lone && turns(this.c, pending(this.c), this.suspects).some((t) => t.gate && t.hs.some((h) => sameHandOver(h, this.first)))) throw GONE;
  }
  /** Nothing of this round has been tested: it is for a worker of the config and the build that are there now. */
  private notOld(): void {
    if (this.runs || !this.worker.due()) return;
    this.did = true; // the next turn is not this one again, whoever takes it
    throw GONE;
  }
  private say(line: string): void {
    console.log(line);
    this.said.push(line);
    this.told.add(line.trim());
  }

  /** The batch in the worktree it is tested in; null: a ticket went back meanwhile, or nothing is left of it. */
  private async build(main: string): Promise<Batch | null> {
    const { c, gate, dir: D } = this, h = this.hs[0];
    this.at = gate ? "" : D;
    if (gate) {
      await this.prepared(main, false);
    } else {
      // Its branch is what was handed over, with nothing beside it.
      const at = existsSync(D) ? refAt(D, `refs/heads/${h.branch}`) : "";
      const moved = !at ? `no worktree ${native(D)}` : at !== h.head ? `branch ${h.branch} moved after it was handed over (${short(h.head)} → ${short(at)})` : dirtOf(D);
      this.inWay = moved ? [] : ignoredInTheWay(D, main, h.head).filter((f) => !this.made.has(f));
      const why = moved ?? rebaseLoses(c, D, main, h.head, this.inWay);
      if (why) return await this.back(h, "error", 1, `${why} — NOT pushed to ${c.branch}: merge it again`), null;
      keepCommits(c, h);
    }
    this.planned = null;
    const known = this.hs.length;
    let b: Batch;
    try {
      this.there = !gate;
      b = buildBatch(c, D, main, this.hs);
    } catch (e) {
      if (!gate) this.halfDone(h, main);
      throw e;
    }
    if (!gate) this.putThere(b.end);
    for (const x of b.failed) await this.back(x.h, "error", 1, `${x.text}\nNOT pushed to ${c.branch}.`);
    for (const x of b.conflicts) if (x.on === "main") await this.back(x.h, "conflict", 4, conflictText(c, x), { files: x.files, with: x.with });
    for (const x of b.conflicts) if (x.on === "batch") {
      console.log(`${x.h.id} waits for the next batch: it conflicts with ${x.with.map((w) => w.ticket).join(", ")} (${x.files.join(", ")})`);
      this.hs = this.hs.filter((k) => k !== x.h);
    }
    if (!b.cars.length) return null;
    if (this.notTheirs.tree !== b.tree) this.notTheirs = { tree: "", reds: [] };
    if (known > 1 || !this.slot) console.log(`== ${b.cars.length > 1 ? `Batch of ${b.cars.length}` : b.cars[0].h.id} on ${short(main)}: ${b.cars.map((k) => `${k.h.id} ${short(k.end)}`).join(" → ")}`);
    return b;
  }
  /** The worktree at `sha`, set up; its red setup. `always`: also when none is due. */
  private async checkout(sha: string, always = false): Promise<Whole | null> {
    if (!this.gate) {
      keepCommits(this.c, this.first);
      gitOk(this.dir, "checkout", "-q", "--detach", sha);
      return this.putThere(sha), null;
    }
    const { setup } = await this.prepared(sha, always ? "always" : true);
    if (this.stop.signal.aborted) throw GONE;
    if (!setup) return null;
    [this.did, this.t.setup] = [true, (this.t.setup ?? 0) + setup.ms];
    if (!setup.timedOut && !setup.code) return setupWorked(this.c), null;
    return { what: "setup", code: setup.timedOut ? TEST_TIMEOUT_EXIT : setup.code, timedOut: setup.timedOut, last: ending(setup.last), ms: setup.ms };
  }
  /**
   * Batch b in its worktree, set up; false: not, and its tickets go elsewhere. A setup knows nothing of tickets, so on main it is the same question:
   * red there too, no ticket is at fault and they go to their own worktrees. Green there and red with them once more: the first one with
   * which it is red comes back. Green with them now: what it needs was away for a moment.
   */
  private async setUp(b: Batch): Promise<boolean> {
    if (!this.gate) return true; // as its session has set it up; the build has left it at that commit
    const red = await this.checkout(b.end), { c } = this, on = `${c.branch} ${short(b.main)}`;
    if (!red) return true;
    this.unlock(); // nobody waits for main while a culprit is looked for
    if (!this.asks) return await this.asWhole(b, red), false;
    const main = await this.checkout(b.main, true);
    if (main) return this.toOwn(b.cars.map((k) => k.h), `${this.setupFails(main)} in the gate worktree, on ${on} too${ended(main.last)}`), false;
    const again = await this.checkout(b.end, true);
    if (!again) return true;
    const k = (await findCulprits(b.cars.length, [""], async (k) => new Set(k && (await this.checkout(b.cars[k - 1].end, true)) ? [""] : []))).get("")!, before = b.cars.slice(0, k - 1).map((x) => x.h.id);
    await this.sendBack(b, k - 1, again, `${whatFailed(again, this.timeoutSec)} with ${b.cars[k - 1].h.id}, and is green on ${on}${before.length ? ` with ${before.join(", ")}` : ""}${ended(again.last)}`);
    return false;
  }
  /** The setup is red in the gate worktree on main itself, which has a pause then; says so. */
  private setupFails({ timedOut, code, last = "", ms }: Pick<Whole, "timedOut" | "code" | "last" | "ms">): string {
    const text = `the project's setup ${timedOut ? "timed out" : `failed (exit ${code})`}`;
    doesNotWork(this.c, "setup", { text, last, passed: "", lacks: [], ms: ms! });
    return text;
  }
  /** The gate worktree at `sha`. One that cannot be made is no error of the tickets, unless the project says that they are tested there. */
  private async prepared(sha: string, setup: boolean | "always" = true): Promise<GatePrep> {
    try {
      const p = await prepareGateWorktree(this.c, sha, { timeoutSec: this.timeoutSec, by: this.ids, progress: this.p, env: this.vars, setup, main: sha === mainAt(this.c) });
      this.prep = { setup: p.setup?.ms ?? this.prep.setup, cold: this.prep.cold || p.created || !!p.setup?.fresh };
      return p;
    } catch (e) {
      this.noRoom(e);
      throw this.asks ? new Unusable(`the gate worktree cannot be used: ${errorLine(e)}`) : e;
    }
  }
  /** Nothing says that these tickets are at fault: they are tested in their own worktrees next. */
  private toOwn(hs: HandOver[], why: string, red?: RedRun): void {
    console.log(`   ${hs.map((h) => h.id).join(", ")}: next in ${hs.length > 1 ? "their own worktrees" : "its own worktree"} — ${why}`);
    this.suspects.own.push(...hs.map((h) => ({ h, why, red })));
    this.hs = this.hs.filter((h) => !hs.some((k) => sameHandOver(h, k)));
  }
  /** The ticket has passed in its own worktree. When all have that were red together in the gate worktree, nobody explains that red. */
  private passedAlone(): void {
    const { c, first: h } = this, red = this.gate ? null : this.suspects.own.find((o) => sameHandOver(o.h, h))?.red;
    if (!red) return;
    red.passed.push(h.id);
    if (!red.lacks.length) red.lacks = lacksOf(gateWorktreeOf(c), h.worktree);
    if (red.passed.length === red.of) this.checkoutFails(red.what, { ...red, passed: red.passed.join(", ") });
  }
  private checkoutFails(w: What, x: Parameters<typeof doesNotWork>[2]): void {
    doesNotWork(this.c, w, x);
    console.log(`== For now each ticket is tested in its own worktree: ${noBatches(this.c, w.command) || x.text}`);
  }

  /** What batch b needs under merge.select; when main has moved since the same tickets passed, main's changes count too. */
  private selection(b: Batch): Selection | null {
    const was = this.passed, ends = (x: Batch) => x.cars.map((k) => k.h.head).join(" ");
    const since = was?.s && was.b.main !== b.main ? { pre: was.s, main: was.b.main, changed: ends(was.b) !== ends(b) } : undefined;
    return selectionOf(this.c, this.dir, b.main, { full: this.how.full, since });
  }
  /** The tickets that the last run was made with. */
  private runOf: HandOver[] = [];
  /** The run of the first `n` tickets of batch b, which are checked out. */
  private testRun(b: Batch, n = b.cars.length): TestRun {
    this.runOf = b.cars.slice(0, n).map((k) => k.h);
    return {
      phase: this.lock ? "locked" : "pre", base: b.main, timeoutSec: this.timeoutSec, selection: this.selection(b), signal: this.stop.signal, vars: this.vars, mainRed: this.redOn(b.main), main: !n,
      ...(this.tested ? { tested: this.tested } : {}), ...(this.gate ? { worktree: this.dir } : {}), ...(b.cars.length > 1 ? { train: b.cars.slice(0, n).map((k) => k.h.id) } : {}),
    };
  }
  /** --full: every unit runs, once on each commit; what is red then is asked again on its own (blame). */
  private forced(b: Batch): boolean {
    return this.how.full && this.fullOn !== b.tree;
  }
  private finalRuns(b: Batch, s: TestRun["selection"]): Config["merge"]["final"] {
    return s?.kind !== "docs" && s?.kind !== "skip" && this.finalOn !== b.tree ? this.c.merge.final : null;
  }
  /** The steps without files that were green before and did not run here, as the config says that merge.final needs none of them: what it may miss all the same. */
  private notRunHere(ran: boolean, broken: string[]): string {
    const { cache } = this.tests, pl = new Planner(this.c, this.dir), steps = cache?.kind === "steps" ? cache.steps : cache && !ran ? [cache.step] : [];
    const names = steps.filter((s) => !s.files && !broken.includes(s.name) && !pl.ranHere(pl.plan(s).units[0])).map((s) => s.name);
    return names.length ? `; green before, so not run again here: ${some(names)} — name in its "after" what it needs of them ("final": { "run": "…", "after": ${JSON.stringify(names.slice(0, 1))} })` : "";
  }
  /** What the tests of batch b need of the machine; null: nothing of them runs. */
  private needs(b: Batch): Needs | null {
    const { c, dir: D } = this, { test, cache } = this.tests, s = this.selection(b), after = this.finalRuns(b, s), final = after ? medianFinalMs(c) : 0;
    if (s?.kind === "skip") return null;
    if (cache?.kind === "steps" && s?.kind !== "docs") {
      const plan = plannedSteps(c, D, cache.steps, this.forced(b), after), again = this.knownRuns(b), w = again.length ? sameRunPreview(plan.planner, cache.steps, again.map((r) => r.run)) : null;
      const v = !w ? plan.preview : { ...(w.toRun > plan.preview.toRun ? w : plan.preview), expectedMs: w.expectedMs === null && plan.preview.expectedMs === null ? null : (w.expectedMs ?? 0) + (plan.preview.expectedMs ?? 0) };
      this.planned = plan;
      if (v.toRun) return { claim: v.claim, work: testsWork(c, v, !!after), expectedMs: v.expectedMs === null ? null : v.expectedMs + (final ?? 0) };
    } else if (test.length) {
      const g = cache?.kind === "tree" && !s ? treeGate(c, D, cache.step, this.forced(b), after) : null;
      if (g) this.planned = { gate: g };
      if (!g?.green) return { work: testsWork(c, null, !!after), expectedMs: g?.expectedMs ?? medianPreMs(c) };
    }
    return final === 0 ? null : { work: boxWork(c, "merge final", 1), expectedMs: final };
  }
  /**
   * What `run` says on main without any ticket: made once for each commit of main and `nth` time, however the batch is split meanwhile. real: it has to be made; what green records have said of its
   * files, for a red that names its tests, is no answer then (ofItsCommand).
   */
  private async onMain<A extends UnitsAnswer | null>(b: Batch, run: SameRun, nth: 1 | 2, real: boolean, make: () => Promise<A>): Promise<A | UnitsAnswer> {
    if (this.suspects.mainRuns.on !== b.main) this.suspects.mainRuns = { on: b.main, said: new Map() };
    const { said } = this.suspects.mainRuns, key = `${nth} ${runKey(run)}`, had = said.get(key), a = had && (had.made || !real) ? had : await make();
    if (a) said.set(key, a);
    return a;
  }
  /**
   * Whether `run`, which did not finish with batch b, finishes on main; in a ticket's own worktree only the verification of main can say so. That one makes a run
   * that does not in any case, and lists it.
   */
  private async endsOnMain(b: Batch, run: SameRun, reds: RedUnit[], steps: TestStep[]): Promise<boolean> {
    if (wasCut(readVerify(this.c), b.main, run)) return false;
    const a = this.gate && (await this.onMain(b, run, 1, true, async () => {
      if (await this.checkout(b.main)) return null;
      const a = await askUnits(this.c, this.dir, steps, run, this.testRun(b, 0), { heavy: this.heavy, held: this.slot, progress: this.p, phase: "tests-find", noCache: true });
      if (this.stop.signal.aborted) throw GONE;
      await this.checkout(b.end);
      return a;
    })), done = !a || a.done;
    if ((!this.gate || !done) && (await askVerify(this.c, b.main, reds.map((u) => ({ ...u, beside: run }))))) this.toVerify = true;
    return done;
  }
  /**
   * The known runs of batch b, before all else, until one is red: in anything that main does not have. Nothing of them is recorded green, as what is due runs
   * together, but of one that has all that is due: it is that run.
   */
  private async testKnown(b: Batch, r: TestRun, phase: "pre" | "locked"): Promise<Red | null> {
    const { c, t } = this, { cache } = this.tests;
    if (cache?.kind !== "steps" || r.selection?.kind === "docs" || r.selection?.kind === "skip") return null;
    const again = this.knownRuns(b), plan = this.planned && "planner" in this.planned && !this.forced(b) && !r.selection?.forced ? this.planned.planner : null, due = again.length && plan ? dueIn(plan, cache.steps, this.finalRuns(b, r.selection)) : null;
    for (const { run, kept } of again) {
      const all = !!due?.every((u) => unitsOfRun(run).some((x) => idOf(x) === idOf(u))), t0 = Date.now(), were = `${some(kept.reds.map(nameOf))} ${kept.reds.length > 1 ? "were" : "was"} red`;
      this.say(`tests: ${were} in a run with other files${kept.tickets.length ? "" : ` on ${c.branch}, before something of it changed`}, so that run is made again`);
      const a = await askUnits(c, this.dir, cache.steps, run, r, { heavy: this.heavy, held: this.slot, progress: this.p, phase: `tests-${phase}`, noCache: true, records: all ? undefined : () => false }).finally(() => (t[phase] = (t[phase] ?? 0) + Date.now() - t0));
      if (this.stop.signal.aborted) return null;
      if (all) this.planned = null; // less is due now
      if (all && a.done && this.gate) this.ran = { tree: b.tree, units: a.there.filter((u) => !a.reds.some((x) => idOf(x) === idOf(u))), red: [] };
      if (!a.done) {
        const what = `the run in which ${were} before`, whole: Whole = { what: "tests", code: a.code || 1, timedOut: a.timedOut, outOfMemory: a.outOfMemory, unended: unendedBut(a, kept.reds) };
        const blamed = b.cars.map((k) => k.h.id).filter((id) => kept.blamed?.includes(id)).join(", "); // whatever main does: see the rule
        if (blamed) return { ...whole, more: `: ${what} with ${blamed}; only that run, made to its end, clears it (if it does not end on ${c.branch} either, ${c.branch} has to be mended first)` };
        if (await this.endsOnMain(b, run, kept.reds, cache.steps)) return { ...whole, more: `: ${what}${this.gate ? `, which finishes on ${c.branch}` : ""}`, ...(this.gate ? { known: kept } : {}) };
        this.say(`tests: ${what} does not finish on ${c.branch} ${short(b.main)} either: that is no fault of these tickets`);
      }
      const units = a.done ? a.reds.filter((u) => !this.isKnown(b.main, u, run)).map((u) => ({ ...u, beside: undefined })) : [];
      if (units.length) return { units, code: a.code || 1, run, known: true };
      this.passedRuns.add(this.passKey(b, run));
    }
    return null;
  }
  /** What the batch needs, once; what is red and not red on main as well. */
  private async test(b: Batch): Promise<Red | null> {
    this.carry(b);
    const { c, t } = this, { test, cache } = this.tests, r = this.testRun(b), runs = test.length > 0 || cache?.kind === "steps", phase = this.lock ? "locked" : "pre", ids = b.cars.map((k) => k.h.id).join(", "), began = Date.now(), final = this.finalRuns(b, r.selection);
    this.last = { w: { command: this.how.command, docs: r.selection?.kind === "docs" }, ms: 0 };
    this.knew = r.mainRed ?? [];
    this.did = true;
    /**
     * What ran and was green shows that the tests pass there. Also when they changed files of the commit: the same tests do the same to the same
     * commit anywhere, and a step whose inputs they changed is not recorded green. How long it took counts of the first run of a round: the
     * next ones find most of it done.
     */
    const green = (): null => {
      if (!ran && !final) return null;
      const { w } = this.last, ms = Date.now() - began, { setup, cold } = this.prep, changed = this.gate ? changedFiles(this.dir, b.end) : [], measured = first && c.merge.gateWorktree === null;
      if (changed.length) this.say(`tests: they changed files that git holds (${some(changed)}); ${c.branch} gets them as they are committed`);
      if (this.asks) wasGreen(c, w);
      if (measured && !this.gate) hasTaken(c, w, ms, 0);
      else if (measured && !cold && (!c.setup || setup !== undefined)) hasTaken(c, w, ms + (setup ?? 0), b.cars.length);
      return null;
    };
    const first = !this.runs++;
    let ran = false;
    /** The steps without files that are red here as they are on main. */
    const broken: string[] = [];
    writeFileSync(this.log, `${ids} on ${c.branch} ${b.main}\n`);
    teeOutput((s) => appendFileSync(this.log, s));
    try {
      const known = await this.testKnown(b, r, phase);
      if (known) return known;
      if (runs) {
        const t0 = Date.now(), g = await gateRun(c, this.dir, test, r, `${b.cars.length > 1 ? `batch of ${b.cars.length}` : ids}, on ${short(b.main)}`, {
          heavy: this.heavy, held: this.slot, progress: this.p, cache, forced: this.how.full ? this.forced(b) : !!r.selection?.forced, phase: `tests-${phase}`,
          expectedMs: medianPreMs(c), planned: this.planned, final,
        }).finally(() => (t[phase] = (t[phase] ?? 0) + Date.now() - t0));
        ran = g.ran;
        this.note(phase, g, r);
        if (this.how.full) this.fullOn = b.tree;
        if (this.gate) this.ran = { tree: b.tree, units: [...(this.ran.tree === b.tree ? this.ran.units : []), ...(g.passed ?? [])], red: g.known ?? [] };
        const red = this.redOf(g);
        if (red) return red;
        broken.push(...(g.known ?? []).filter((u) => !u.unit).map((u) => u.step));
      }
      if (!final) return green();
      const cmd = shellCommand(final.run), t1 = Date.now();
      console.log(`== Final (merge.final): ${final.run}`);
      const f = await gateTests(c, this.dir, cmd, { ...r, final: true }, { heavy: this.heavy, held: this.slot, progress: this.p, phase: "final", expectedMs: medianFinalMs(c) });
      t.final = (t.final ?? 0) + Date.now() - t1;
      madeEnds(this.dir);
      const steps = cache?.kind === "steps" ? cache.steps : cache ? [cache.step] : [];
      if (f.code || f.timedOut) {
        const said = !f.timedOut && !f.outOfMemory, on = finalOn(steps, final), needs = broken.filter((s) => on.some((x) => x === s || basedOn(steps, x).some((y) => y.name === s)));
        const more = `${said ? this.notRunHere(ran, broken) : ""}${needs.length ? `; it builds on step ${needs.join(", ")}, which ${needs.length > 1 ? "are" : "is"} red on ${c.branch}${final.after ? "" : ' ("after": [] on it = it needs nothing)'}: hand over again when ${c.branch} is green, or mend it in this ticket` : ""}`; // read before the records go
        if (said) distrust(this.dir, steps, on, ["merge.final"]);
        return { what: "final", code: f.code, timedOut: f.timedOut, outOfMemory: f.outOfMemory, more };
      }
      this.finalOn = b.tree;
      return green();
    } finally {
      this.last.ms = Date.now() - began;
      teeOutput(null);
    }
  }
  /** What the merged and failed events say of the runs. */
  private note(phase: "pre" | "locked", g: GateResult, r: TestRun): void {
    const f = this.facts as { cache?: object; selection?: object; retried?: unknown[] };
    [this.t[`${phase}Run`], this.t[`${phase}Kind`]] = [g.label, r.selection ? selectionLabel(r.selection) : null];
    this.t[`${phase}Retry`] = addRetry(this.t[`${phase}Retry`], g.retry);
    this.said.push(...g.said);
    for (const l of g.said) this.told.add(l.trim());
    if (g.said.length) appendFileSync(this.log, `${g.said.join("\n")}\n`);
    if (g.counts) f.cache = { pre: null, locked: null, ...f.cache, [phase]: g.counts };
    if (r.selection) f.selection = { pre: null, locked: null, ...f.selection, [phase]: selectionSummary(r.selection) };
    if (g.retried.length) f.retried = [...(f.retried ?? []), ...g.retried];
    if (g.uncovered?.length) this.facts.uncovered = g.uncovered;
    if (g.red?.length) this.facts.red_on_main = g.red;
  }
  /** Only a run that ended with code 0 is green: whatever else a red one says, not everything it had to run has passed. */
  private redOf(g: GateResult): Red | null {
    if (!g.code && !g.timedOut) return null;
    return g.failed?.length ? { units: g.failed, code: g.code, run: g.run! } : { what: "tests", code: g.code, timedOut: g.timedOut, outOfMemory: g.outOfMemory, unended: g.unended };
  }

  /**
   * A run that names no test was red. In the gate worktree that says nothing about a ticket: each goes to its own worktree, which decides. Where the
   * project says that its tests pass there, it is a ticket: half of them go on without the others until it is found.
   */
  private async asWhole(b: Batch, whole: Whole, more = ""): Promise<void> {
    const all = b.cars.map((k) => k.h), text = whatFailed({ ...whole, more: (whole.more ?? "") + more }, this.timeoutSec);
    if (this.asks) {
      const last = ending(readFileSync(this.log, "utf8").split("\n").slice(1).filter((l) => !this.told.has(Bun.stripANSI(l).trim()))), with_ = all.length > 1 ? ` with ${all.map((h) => h.id).join(", ")}` : "";
      return this.toOwn(all, `${text} in the gate worktree${with_}${ended(last)}`, { what: this.last.w, text, last, ms: this.last.ms, final: whole.what === "final", timedOut: whole.timedOut, of: all.length, passed: [], lacks: [] });
    }
    if (all.length === 1) return this.sendBack(b, 0, whole, text);
    this.suspects.of = all;
    this.hs = firstHalf(all);
    console.log(`   ${whole.timedOut ? "timed out" : whole.outOfMemory ? "out of memory" : "red"} as a whole${more}: ${this.hs.map((h) => h.id).join(", ")} without the others`);
  }

  /**
   * The tickets that made batch b red go back, by the red tests alone; a flaky one and one that main has red too stop nobody. In a project that says
   * nothing about its checkout (asks), of a test file that is red there again, alone:
   *
   *   on main there          in an own worktree
   *   red                    the same red on main         main's: it stops nobody
   *   red                    green on main                the checkout's: recorded, the tickets go to their own worktrees
   *   red                    red otherwise on main        nobody can tell: the tickets go to their own worktrees
   *   green, or it is new    red, or it lacks nothing     the ticket's with which it is red: that one comes back
   *   green, or it is new    green                        that ticket's, which needs something that git ignores: it comes back with that
   *   new, and nothing has   green                        the checkout's
   *   been green there yet
   *
   * What is red in a run with others is judged by the rule of redrun.ts: every question above is asked in the run of the red files only, or in that very run when
   * the file is green there. A run that does not finish leaves it to each ticket (asWhole).
   *
   * "The same red": by the names of its tests (sameRed), or without any by what it was red on (redkey.ts). Red on main too, but not known to be the same:
   * nobody can tell what a ticket added, and one of them may mend main. As for a run that names no test at all, each is decided by itself (asWhole), and
   * what is red with 1 ticket is that ticket's. Its message says what main was (mainWas).
   */
  private async blame(b: Batch, red: Red): Promise<void> {
    this.did = true;
    this.said = []; // of the batch as it was
    if ("what" in red) return this.asWhole(b, red);
    try {
      await this.judge(b, red.run, red);
    } catch (e) {
      if (!(e instanceof Unfinished)) throw e;
      await this.asWhole(b, e.whole, e.more);
    }
  }
  private async judge(b: Batch, R: SameRun, red: { units: FailedUnit[]; code: number; known?: true }): Promise<void> {
    const { c } = this, n = b.cars.length, { w } = this.last, on = `${c.branch} ${short(b.main)}`, ids = b.cars.map((k) => k.h.id), before = readRuns(c), blameless = await this.blameless(b, R, red.units);
    await keepRun(c, R, ids, red.units.filter((u) => !u.slow && !this.isKnown(b.main, u, R)));
    if (blameless || this.learned(b.main, red.units, R) || (await this.askMain(b, R, red))) return; // tested again, by what main is
    // A step without files is a command as any other, unless the verification of main has seen it pass in a clean checkout.
    if (this.asks && !readVerify(c).verified && red.units.some((u) => !u.unit)) return this.asWhole(b, { what: "tests", code: red.code, timedOut: false }, `: ${red.units.map(nameOf).join(", ")}`);
    const elsewhere = this.greenElsewhere(red.units), first = only(R, red.units), whole = unitsOfRun(first).length === unitsOfRun(R).length;
    /** The run in which each red is asked, and what the runs said with the first k tickets. */
    const of = new Map<string, SameRun>(), said = new Map<string, UnitsAnswer>(), answer = (k: number, i: string) => said.get(`${k} ${runKey(of.get(i)!)}`);
    const at = (k: number, i: string) => answer(k, i)?.reds.find((u) => idOf(u) === i);
    /** Not there with k tickets: green, and no sign that anything is green in a clean checkout. */
    const absent = (k: number, i: string) => !answer(k, i)!.there.some((u) => idOf(u) === i);
    /** Make this run on main with the first k tickets, once but for "again"; what is red in it. "alone": of files that were red in R. */
    const ask = async (k: number, run: SameRun, how?: "alone" | "again"): Promise<FailedUnit[]> => {
      const had = said.get(`${k} ${runKey(run)}`), same = run === R && !whole, noCache = same || k === n || this.how.full || ofItsCommand(run, red.units), us = unitsOfRun(run), names = us.map(nameOf).join(", ").slice(0, 200);
      if (had && how !== "again") return had.reds;
      this.p.phase("tests-find", { quiet: true, detail: `${names} with ${k} of ${n} tickets` });
      const make = async () => {
        const setup = await this.checkout(k ? b.cars[k - 1].end : b.main);
        if (setup) throw this.asks ? new Unusable(`${whatFailed(setup, this.timeoutSec)} while a red test's ticket was looked for${ended(setup.last)}`) : new VixError(`Setup ${setup.timedOut ? "timed out" : `failed (exit ${setup.code})`} in ${native(this.dir)} — NOT pushed to ${c.branch}.`, setup.code);
        const cache = this.tests.cache, t0 = Date.now();
        const a = await askUnits(c, this.dir, cache?.kind === "steps" ? cache.steps : [], run, this.testRun(b, k), {
          heavy: this.heavy, held: this.slot, progress: this.p, phase: "tests-find", noCache,
          // Green without the others says nothing of the run with them: it is recorded green when it is green in that. Nothing is of a known run (testKnown).
          records: red.known ? () => false : how === "alone" && !(whole && k === n) ? (u) => red.units.some((x) => x.slow && idOf(x) === idOf(u)) : undefined, ...(this.asks ? { counts: this.clean } : {}),
        });
        this.t.find = (this.t.find ?? 0) + Date.now() - t0;
        if (this.stop.signal.aborted) throw GONE;
        return a;
      };
      const a = { ...(k || us.length < 2 ? await make() : await this.onMain(b, run, how === "again" ? 2 : 1, noCache, make)) };
      if (!a.answered) throw new Unfinished({ what: "tests", code: a.code || 1, timedOut: a.timedOut, outOfMemory: a.outOfMemory, unended: unendedBut(a, red.units) }, `: ${red.units.map(nameOf).join(", ")}, run again${same ? " in the same run" : ""} with ${k ? b.cars.slice(0, k).map((y) => y.h.id).join(", ") : `${c.branch} alone`}`);
      if (same) a.reds = a.reds.map((u) => ({ ...u, beside: R, apart: true as const }));
      said.set(`${k} ${runKey(run)}`, a);
      if (k && a.made && !a.reds.some((u) => !this.isKnown(b.main, u, run))) this.passedRuns.add(this.passKey(b, run, k));
      const isRed = (u: { step: string; unit: string }) => a.reds.some((r) => idOf(r) === idOf(u));
      console.log(`   with ${k ? b.cars.slice(0, k).map((y) => y.h.id).join(", ") : `${c.branch} alone`}${same ? `, in the same run: ${a.reds.map(nameOf).join(", ") || "nothing"} red` : `: ${us.map((u) => `${nameOf(u)} ${isRed(u) ? "red" : "green"}`).join(", ")}`}`);
      return a.reds;
    };
    const j = await judgeRun<FailedUnit>(R, red.units, {
      whole,
      alone: async (us) => {
        const run = only(R, us), reds = await ask(n, run, "alone");
        for (const u of reds) of.set(idOf(u), run);
        return reds;
      },
      again: async () => (console.log(`   ${red.units.map(nameOf).join(", ")}: green without the others — the same run once more (${unitsOfRun(R).length} files)`), (await ask(n, R, "again")).filter((u) => !this.isKnown(b.main, u, R))),
    });
    if (!j) throw new Error("a run that did not finish has thrown");
    for (const u of j.together) of.set(idOf(u), R);
    let open = [...j.own.keys(), ...j.together.map(idOf)];
    /** The runs that say something of what is open, with their reds: kept, until those are explained. */
    const runs = byRun(open.map((i) => ({ ...at(n, i)!, beside: of.get(i)! })));
    /** This red of it is explained: what an earlier hand-over left of that run is not. */
    const dropAll = (run: SameRun, but: string[] = []) => dropRun(c, run, ids.filter((id) => !but.includes(id) && !before.some((r) => r.tickets.includes(id) && runKey(r.run) === runKey(run))));
    for (const x of runs) await keepRun(c, x.run, ids, x.units);
    if (j.open.length) await keepRun(c, R, ids, j.open);
    else if (!runs.some((x) => runKey(x.run) === runKey(R)) && !j.flaky.some((u) => u.slow)) await dropAll(R);
    if (j.own.size) await hidIn(c, R, ids, [...j.own.values()]);
    if (j.together.length) console.log(`   ${j.together.map(nameOf).join(", ")}: ${togetherText(j.together)}`);
    const flaky = this.flaky.size;
    /** Asked again on the same commits and nothing learned: another run would end the same way. */
    const noEnd = (why: string) => this.asWhole(b, { what: "tests", code: red.code, timedOut: false }, `: ${red.units.map(nameOf).join(", ")}, red with the other tests twice and ${why}`);
    if (j.flaky.length) {
      for (const x of j.flaky) this.flaky.add(`${b.tree} ${idOf(x)}`);
      console.log(`   ${j.flaky.map(nameOf).join(", ")}: red, then green alone on the same commit${said.has(`${n} ${runKey(R)}`) ? ", and in the same run once more" : ""} — flaky (vixtab flaky)`);
      const load = loadOf(null, 0, null, 0);
      recordFlaky(c.home, n === 1 ? b.cars[0].h.id : null, j.flaky.filter((x) => !x.noted).flatMap((x) => (x.tests?.length ? x.tests : [NO_NAME]).map((test) => retryRecord({ unit: x.unit, test, type: "", message: "", ms: null }, load, x.step, this.lock ? "locked" : "pre", "passed"))));
    }
    if (!open.length) return this.flaky.size > flaky ? undefined : noEnd("green alone");
    const list = (us: FailedUnit[]) => us.map((u) => {
      const ts = u.tests ?? [];
      return `${nameOf(u)}${ts.length ? ` (${ts.slice(0, 3).map((x) => `"${x}"`).join(", ")}${ts.length > 3 ? `, +${ts.length - 3} more` : ""})` : ""}`;
    }).join(", "), listed = (is: string[]) => list(is.map((i) => at(n, i)!));
    const failed = `Tests failed (exit ${red.code}): `;
    /** What is said of those among these reds that are red only together with others. */
    const besides = (us: FailedUnit[]) => byRun(us.filter((u) => u.apart)).map(({ units }) => `; ${units.length < us.length ? `${some(units.map(nameOf))} ` : ""}${togetherText(units)}`).join("");
    /** 1 ticket, where its own run decides: all that is not known to be main's is the ticket's. */
    const theTickets = async (is: string[]) => {
      const mine = is.map((i) => at(n, i)!);
      if (this.learned(b.main, mine)) return;
      const was = mine.flatMap((u) => this.wasRed(b.main, u) ?? (((r) => (r ? [{ ...r, unit: u.unit }] : []))(this.wasTogether(b.main, u, u.beside)))), sure = mine.filter((u) => !was.some((r) => idOf(r) === idOf(u)));
      if (await this.waitForMain(b, mine, was)) return;
      const unsure = was.length ? `; ${some(was.map(nameOf))} ${was.length > 1 ? "were" : "was"} red in the same way on ${c.branch} ${short(was[0].on?.sha ?? was[0].seen)}, and nobody has looked on ${short(b.main)} yet: ${sure.length ? `it may be no fault of this ticket (vixtab verify)` : `hand over again once ${c.branch} is verified (${verifyOn(c) ? "" : "the verification is off, so run "}vixtab verify)`}` : "";
      // Before the ticket is back: its session may ask for that verification at once.
      if (await askVerify(c, b.main, this.onMainToo(b, mine), { byHand: was.length > 0 })) this.toVerify = true;
      await this.sendBack(b, 0, { units: mine, code: red.code, run: R }, failed + list(mine) + besides(mine) + mainWas(c.branch, [...this.redOn(b.main), ...this.state(b.main).red], sure) + unsure);
      if (was.length) await this.verify(); // a push past VixTab starts none
    };
    if (!this.gate) return theTickets(open);
    const guilty = new Map<string, number>(), inR = new Map([[n, j.together]]);
    /** What is red only together in R with the first k tickets, judged as with all of them. What was so there need not be seen twice with fewer; on main it has to, as that clears them. */
    const apart = async (k: number): Promise<FailedUnit[]> => {
      const had = inR.get(k), seen = (u: FailedUnit) => j.together.some((x) => idOf(x) === idOf(u));
      if (had) return had;
      const first = (await ask(k, R)).filter((u) => !this.isKnown(b.main, u, R)), all = unitsOfRun(only(R, first)).length === unitsOfRun(R).length;
      const at = all ? null : await judgeRun<FailedUnit>(R, first, {
        whole: false, alone: (us) => ask(k, only(R, us), "alone"),
        again: async (doubt) => (k && doubt.some(seen) ? first : (await ask(k, R, "again")).filter((u) => !this.isKnown(b.main, u, R))),
      });
      inR.set(k, at?.together ?? first.filter(seen));
      return inR.get(k)!;
    };
    const find = async (is: string[], bad: (k: number, i: string) => boolean) => {
      const probe = async (k: number, us: string[]) => {
        for (const run of new Set(us.map((i) => of.get(i)!))) await (run === R && !whole ? apart(k) : ask(k, run));
        return new Set(us.filter((i) => bad(k, i)));
      };
      for (const [i, k] of await findCulprits(n, is, probe)) guilty.set(i, k);
    };
    /** Of that, what is not so on main in the same way: whichever file it is, that run is not green. */
    const inRun = (k: number) => inR.get(k)!.filter((u) => !inR.get(0)!.some((x) => idOf(x) === idOf(u) && alike(x, u)));
    const isApart = (i: string) => of.get(i) === R && !whole;
    if (j.together.length) for (const u of await apart(0)) if (j.together.some((x) => idOf(x) === idOf(u))) guilty.set(idOf(u), 0);
    await find(open.filter((i) => !guilty.has(i)), (k, i) => (isApart(i) ? k > 0 && inRun(k).length > 0 : !!at(k, i)));
    const main = open.filter((i) => guilty.get(i) === 0), same = main.filter((i) => alike(at(0, i)!, at(n, i)!));
    const isNew = (i: string) => {
      const x = at(0, i)!, noted = this.knew.filter((r) => idOf(r) === i);
      return !redAsKnown(noted, x.tests) && !noted.some((r) => r.below === x.below && String(r.tests) === String(x.tests) && r.inputs === x.inputs);
    }, news = same.filter(isNew);
    // Red on main, and more of it red here: the ticket that added to it, when both name tests.
    const more = main.filter((i) => !same.includes(i)), named = more.filter((i) => at(0, i)!.tests?.length && at(n, i)!.tests?.length), blind = more.filter((i) => !named.includes(i));
    // Red there without any ticket: is main red, or the checkout? The same commit elsewhere tells, when the red has a name to compare.
    const onList = this.state(b.main).red.filter((r) => !onlyThere(r, b.main)), asking = this.asks ? main.filter((i) => isNew(i) && hasName(at(0, i)!) && !onList.some((r) => idOf(r) === i && (sameRed(r, at(0, i)!.tests) || sameInputs(seenLast(r), at(0, i)!)))) : [];
    if (asking.length) {
      const xs = asking.map((i) => at(0, i)!), all = b.cars.map((k) => k.h), own = await this.unitsInOwn(b, b.main, all, xs);
      if (!own) return this.toOwn(all, `${listed(asking)}: red in the gate worktree on ${on} too, and no ticket's worktree is as it was handed over, to ask there`);
      const there = xs.filter((x) => !own.red.some((r) => idOf(r) === idOf(x))), other = xs.filter((x) => !own.red.some((r) => idOf(r) === idOf(x) && alike(r, x)));
      if (there.length) this.checkoutFails(w, this.unexplained(`${listed(there.map(idOf))} is red`, own.h, there));
      if (other.length) return this.toOwn(all, `${listed(other.map(idOf))} is red in the gate worktree on ${on} too, and ${there.length ? "green" : "not in the same way"} on it in ${own.h.id}'s own`);
      console.log(`   ${listed(asking)}: red on ${on} in ${own.h.id}'s own worktree too`);
    }
    await this.isRedOn(b.main, [...news, ...blind.filter(isNew)].map((i) => at(0, i)!));
    this.isTogether(b, same.filter(isApart).map((i) => at(n, i)!));
    for (const x of runs) if (x.units.every((u) => same.includes(idOf(u)))) await dropAll(x.run);
    if (j.own.size && [...j.own.keys()].every((i) => same.includes(i))) await notHidIn(c, R, ids.filter((id) => !before.some((r) => r.hid?.includes(id) && runKey(r.run) === runKey(R))));
    if (same.length) console.log(`   ${listed(same)}: red on ${c.branch} ${short(b.main)} without any of these tickets — it stops none of them; the verification of ${c.branch} looks for its commit`);
    if (blind.length && n === 1 && !this.asks) return theTickets(open.filter((i) => !same.includes(i)));
    if (blind.length) {
      const why = `red on ${on} too${[...new Set(blind.map((i) => at(0, i)!.below).filter(Boolean))].map((s) => `, where step ${s} is red`).join("")}`;
      return this.asWhole(b, { what: "tests", code: red.code, timedOut: false }, `: ${listed(blind)}, ${why}`);
    }
    if (named.length) await find(named, (k, i) => {
      const x = at(k, i);
      return !!x && k > 0 && !alike(at(0, i)!, x);
    });
    open = open.filter((i) => !same.includes(i));
    if (!open.length && !news.length && this.flaky.size === flaky) return noEnd(`alone only as on ${c.branch}`);
    const culprits = [...new Set(open.map((i) => guilty.get(i)!))].sort((x, y) => x - y);
    // Named in a run of the red files alone: with its ticket found, it is no other one's.
    for (const x of runs) if (x.units.every((u) => !u.apart && u.tests?.length)) await dropAll(x.run, x.units.flatMap((u) => (guilty.get(idOf(u)) ? [ids[guilty.get(idOf(u))! - 1]] : [])));
    for (const k of culprits) {
      const mine = open.filter((i) => guilty.get(i) === k), { h, end } = b.cars[k - 1], prior = ids.slice(0, k - 1), units = [...mine.filter((i) => !isApart(i)).map((i) => at(n, i)!), ...(mine.some(isApart) ? inRun(k) : [])];
      // Green without it only because the test is new, and nothing has been green there: the checkout may be to blame.
      const unproven = this.asks && mine.every((i) => absent(k - 1, i)) && !hasPassed(c, w) && !this.ran.units.length && ![...said.values()].some((a) => a.there.some((u) => !a.reds.some((r) => idOf(r) === idOf(u))));
      // Else its own worktree is asked only when it holds something that the checkout lacks.
      const files = unproven ? units : units.filter((u) => u.unit), lacks = this.asks && files.length && isWorktree(c, h.worktree) ? lacksOf(this.dir, h.worktree) : [];
      const own = this.asks && (unproven || lacks.length) ? await this.unitsInOwn(b, end, [h], files) : null, needs = own ? files.filter((u) => !own.red.some((r) => idOf(r) === idOf(u))) : [];
      if (unproven && (!own || needs.length === units.length)) {
        if (own) this.checkoutFails(w, this.unexplained(`${list(units)} is red`, h, units));
        this.toOwn([h], `${list(units)}: red in the gate worktree, where nothing has been green yet${own ? ", and green in its own" : ""}`);
        continue;
      }
      const why = needs.length ? `; ${needs.map(nameOf).join(", ")}: green in its own worktree, red in a clean checkout, so ${NEEDS}${lacking(lacks)}` : units.map((u) => (u.apart ? "" : (elsewhere.get(idOf(u)) ?? ""))).join("");
      const old = mine.filter((i) => !answer(k - 1, i)!.made && !absent(k - 1, i)).map((i) => nameOf(at(n, i)!));
      await this.sendBack(b, k - 1, { units, code: red.code, run: R }, `${failed}${list(units)} — red with ${h.id}, green without it, on ${on}${prior.length ? ` and ${prior.join(", ")}` : ""}${old.length ? ` (${old.length < mine.length ? `${some(old)}: ` : ""}by an earlier run on the same inputs)` : ""}${besides(units)}${why}`);
    }
  }
  /** Whether main has these too, the verification can say: its own runs put other files together. In the gate worktree main was asked. */
  private onMainToo = (b: Batch, mine: FailedUnit[]): FailedUnit[] =>
    this.gate ? [] : mine.filter((u) => u.beside && git(this.c.repo, "cat-file", "-e", `${b.main}:${u.unit}`).code === 0).map((u) => ({ ...u, apart: undefined }));
  /**
   * All that is red with the only ticket of batch b, `mine`, may be main's, and only the verification of main can tell. So it is with a test that was red there on an earlier commit (`was`);
   * with one that is red on this commit in a run that names no test; and with one that is red only together with other files, when it was so on an earlier commit (`was` too), or main has been asked
   * about just that and has not given its final answer (another ticket has it too, or this one is back already). Then the verification is asked, which answers that before anything
   * else, and the ticket keeps its place: it holds no lock, no slot and no worktree meanwhile, and the others go on. Once for each commit of main. A red of which main
   * knows nothing is the ticket's, as before. false: it is, or nobody can be asked: the verification is off, or has said by now all that it can, or it says this at the end of its
   * round only (what has passed elsewhere since). Nor does a ticket wait whose waiter may hold the very slot that the verification needs (goesFirst).
   */
  private async waitForMain(b: Batch, mine: FailedUnit[], was: RedTest[]): Promise<boolean> {
    const { c, suspects } = this, { h } = b.cars[0], v = readVerify(c), asked = askedOf(v, b.main).flatMap((a) => (a.hid ? [] : a.reds));
    if (!verifyOn(c) || goesFirst(h) || suspects.asked.some((a) => a.on === b.main && sameHandOver(a.h, h))) return false;
    const runs = new Set<string>(), here = this.redOn(b.main);
    for (const u of mine) {
      const old = was.find((r) => idOf(r) === idOf(u));
      if (old && !old.apart && !old.passed) continue;
      const nameless = u.tests?.length ? undefined : here.find((r) => r.beside && !r.apart && !r.tests?.length && idOf(r) === idOf(u));
      const run = nameless?.beside ?? (old?.apart || asked.some((r) => idOf(r) === idOf(u) && alike(r, u)) ? u.beside : undefined);
      if (!run) return false;
      runs.add(runKey(run));
    }
    const before = suspects.asked.find((x) => sameHandOver(x.h, h));
    if (await askVerify(c, b.main, this.onMainToo(b, mine))) this.toVerify = true;
    const a: AsksMain = { h, on: b.main, listed: was.some((r) => !r.apart), runs: [...runs], waits: true, ...(before?.passed ? { passed: true } : {}) };
    if (a.listed) await askListed(c, b.main);
    suspects.asked = [...suspects.asked.filter((x) => !sameHandOver(x.h, h)), a];
    if (!unsaid(c, a)) return (a.waits = false);
    this.hs = this.hs.filter((x) => !sameHandOver(x, h)); // not x !== h: they are read again when a slot is there (rounds)
    console.log(`   ${h.id} waits in its place for what ${c.branch} ${short(b.main)} says of ${some(mine.map(nameOf))}: its verification answers that first`);
    return true;
  }
  /** A green record of a clean checkout. */
  private clean = (r: { worktree: string }) => [gateWorktreeOf(this.c), verifyWorktreeOf(this.c)].some((G) => samePath(G, r.worktree));
  /**
   * All that was red in run `R`. When each is red as main was on an earlier commit, by itself or in that run, main is asked whether it still is, before anything else: in the gate worktree,
   * set up for main, wherever the tickets are tested, as a ticket's own has the ticket's packages. true: it is, in one of them, so they are judged once
   * more. false also when nobody can be asked: that worktree is not used, or has a pause.
   */
  private async askMain(b: Batch, R: SameRun, { units, known }: { units: FailedUnit[]; known?: true }): Promise<boolean> {
    const xs = units.map((u): FailedUnit => (this.wasTogether(b.main, u, R) ? { ...u, beside: R, apart: true } : u)), like = (main: FailedUnit, x: FailedUnit) => (x.apart ? apartIn([main], R, x) : alike(main, x));
    const { c, timeoutSec } = this, cache = this.tests.cache, G = gateWorktreeOf(c), t0 = Date.now();
    if (cache?.kind !== "steps" || !xs.every((u) => u.apart || this.wasRed(b.main, u)) || whereTests(c, whatOf(c, this.first)).state === "own") return false;
    this.p.phase("tests-find", { quiet: true, detail: `${xs.map(nameOf).join(", ").slice(0, 200)} on ${c.branch}` });
    try {
      const { vars } = await privateEnv(c, { ticket: "merge", n: MERGE_NUMBER, W: G }), { setup } = await prepareGateWorktree(c, b.main, { timeoutSec, main: true, by: this.ids, progress: this.p, env: vars });
      if (setup?.code || setup?.timedOut) return console.log(`   ${this.setupFails({ ...setup, last: ending(setup.last) })} in the gate worktree, on ${c.branch} ${short(b.main)}: it cannot be asked`), false;
      const red = await runUnits(c, G, cache.steps, xs, { ...this.testRun(b, 0), worktree: G, vars }, { heavy: this.heavy, held: this.slot, progress: this.p, phase: "tests-find", counts: this.clean });
      if (this.stop.signal.aborted) throw GONE;
      if (!red) return console.log(`   ${c.branch} ${short(b.main)}, asked in the gate worktree: that run did not finish, so it says nothing`), false;
      const same = xs.filter((x) => red.some((r) => idOf(r) === idOf(x) && like(r, x)));
      console.log(`   ${c.branch} ${short(b.main)}, asked in the gate worktree: ${xs.map((x) => `${nameOf(x)} ${same.includes(x) ? "red in the same way" : red.some((r) => idOf(r) === idOf(x)) ? "red in another way" : "green"}`).join(", ")}`);
      await this.isRedOn(b.main, red);
      this.isTogether(b, same.filter((x) => x.apart));
      if (known && same.length === xs.length) this.passedRuns.add(this.passKey(b, R)); // all that was red in it is main's
      await closeFixed(c, G);
      return same.length > 0;
    } catch (e) {
      // Where waiting is no answer (hadEnough) main says nothing, and the ticket is judged by its own red: main's run would end in the same way each time.
      if (e === GONE || (e instanceof NoRoomError && !hadEnough(e.room, readTook(c)))) throw e;
      return console.log(`   ${c.branch} cannot be asked in the gate worktree: ${errorLine(e)}`), false;
    } finally {
      gateRunEnded(c);
      this.t.find = (this.t.find ?? 0) + Date.now() - t0;
    }
  }
  /** The test files `xs` were red in the gate worktree and are green in the worktree of ticket h. */
  private unexplained(text: string, h: HandOver, xs: FailedUnit[]): Parameters<typeof doesNotWork>[2] {
    return { text, last: "", passed: h.id, lacks: lacksOf(gateWorktreeOf(this.c), h.worktree), ms: this.last.ms, units: xs.map((u) => u.unit) };
  }
  /** Which of the units `xs` are red on commit `sha` in the own worktree of one of the tickets `hs`, where what git ignores is still there; null: none of them can be asked. */
  private async unitsInOwn(b: Batch, sha: string, hs: HandOver[], xs: FailedUnit[]): Promise<{ red: FailedUnit[]; h: HandOver } | null> {
    const { c } = this, cache = this.tests.cache;
    if (cache?.kind !== "steps") return null;
    for (const h of hs) {
      const red = await this.inOwn(h, sha, xs.map(nameOf).join(", "), (W) => runUnits(c, W, cache.steps, xs, { ...this.testRun(b, 1), main: sha === b.main, worktree: W, vars: readPrivateEnv(W) }, { heavy: this.heavy, held: this.slot, progress: this.p, phase: "tests-find" }));
      if (!red) continue;
      console.log(`   ${short(sha)} in ${h.id}'s own worktree: ${xs.map((x) => `${nameOf(x)} ${red.some((r) => idOf(r) === idOf(x)) ? "red" : "green"}`).join(", ")}`);
      return { red, h };
    }
    return null;
  }
  /** `run` in the own worktree of ticket h, with commit `sha` in it; null: it is not as it was handed over, or its session moved it meanwhile. It is back on its branch afterwards. */
  private async inOwn<T>(h: HandOver, sha: string, what: string, run: (W: string) => Promise<T>): Promise<T | null> {
    const { c } = this, W = h.worktree, t0 = Date.now();
    if (!isWorktree(c, W) || !(headBranch(W) === h.branch || (leftThere(c, h) && !onBranch(c, h))) || dirtReason(W)) return null;
    this.p.phase("tests-find", { quiet: true, detail: `${what.slice(0, 200)} in ${h.id}'s own worktree` });
    testedAt(c, h.id, sha);
    if (git(W, "checkout", "-q", "--no-overwrite-ignore", "--detach", sha).code) return this.halfDone(h, sha), null; // a file of its session, that git ignores and that commit has, is in the way
    let full = false;
    try {
      if (worktreeDirt(W).changed.length) return await resetKeep(W, sha, h.head), null; // Windows: git leaves a file as it was that somebody holds open, and reports no error
      const out = await run(W);
      if (this.stop.signal.aborted) throw GONE;
      return refAt(W, "HEAD") === sha ? out : null;
    } catch (e) {
      full = e instanceof NoRoomError;
      throw e;
    } finally {
      this.goBack(h, full);
      this.t.find = (this.t.find ?? 0) + Date.now() - t0;
    }
  }
  /** Of the units just red here, those that were green on the same inputs in another worktree (only --full asks again): not the ticket's change, but the place. */
  private greenElsewhere(xs: FailedUnit[]): Map<string, string> {
    const cache = this.tests.cache, out = new Map<string, string>();
    if (!this.how.full || !this.gate || cache?.kind !== "steps") return out;
    const pl = new Planner(this.c, this.dir);
    for (const s of cache.steps) for (const u of pl.plan(s).units) {
      const green = u.green ?? (u.key ? pl.store.peek(u.key) : null); // the red here has taken it
      if (green && xs.some((x) => idOf(x) === `${s.name}\0${u.unit}`)) out.set(`${s.name}\0${u.unit}`, `; ${u.unit || `step ${s.name}`}: green on the same inputs elsewhere (${recordOrigin(green)}), red in a clean checkout, so ${NEEDS}`);
    }
    return out;
  }
  private async sendBack(b: Batch, i: number, red: Red, why: string): Promise<void> {
    this.suspects.of = []; // found
    const { c } = this, { h } = b.cars[i], log = outputOf(c, h.id), whole = "what" in red ? red : null;
    if (whole?.known) await keepRun(c, whole.known.run, [h.id], whole.known.reds, true);
    for (const { run: r, units } of "what" in red ? [] : byRun(red.units.filter((u) => u.apart))) {
      await keepRun(c, r, [h.id], units, true);
      appendFileSync(this.log, `\n== The run in which they are red, each line one command:\n${r.flatMap((s) => s.parts.flatMap((p, k) => p.map((fs) => `${s.step}${s.parts.length > 1 ? `#${k + 1}` : ""}: ${fs.join(" ")}`))).join("\n")}\n`);
    }
    try {
      copyFileSync(this.log, log);
    } catch {} // the message names what is red
    const full = this.suspects.own.find((o) => o.room && sameHandOver(o.h, h));
    const reason: ReturnReason = whole?.timedOut ? "timeout" : whole?.outOfMemory ? "out-of-memory" : whole?.what === "setup" ? "error" : "tests-failed";
    await this.back(h, reason, whole?.timedOut ? TEST_TIMEOUT_EXIT : red.code || 1, `${why}${full ? `; tested alone: ${full.why}` : ""} — NOT pushed to ${c.branch}. Output: ${native(log)}`, {
      ...(whole ? {} : { files: (red as { units: FailedUnit[] }).units.filter((u) => u.unit).map((u) => u.unit) }), with: b.cars.slice(0, i).map((k) => ({ commit: k.end, ticket: k.h.id })), log,
    });
  }

  /** The same turn has come again and again (Repeats): its tickets come back. */
  async stuck(): Promise<void> {
    for (const h of [...this.hs]) await this.back(h, "error", 1, `VixTab came to its turn ${Repeats.MAX} times in a row without testing or deciding anything: a defect of VixTab, please report it with ${native(workerLog(this.c))}. NOT pushed to ${this.c.branch}: hand it over again`);
  }

  /** Push the tested commit of batch b; false: a ticket of it was withdrawn or handed over anew meanwhile, nothing was pushed. */
  private async push(b: Batch): Promise<boolean> {
    const { c, t } = this, hs = b.cars.map((k) => k.h);
    const note = { from: b.main, to: b.end, tickets: b.cars.map((k) => ({ id: k.h.id, head: k.h.head, start: k.start, end: k.end })) };
    if ((await announcePush(c, note, hs)).length) return false;
    this.did = true;
    this.p.phase("push", { quiet: true });
    const t0 = Date.now();
    if (b.end !== b.main) {
      try {
        gitRemoteOk(c.repo, ["push", "-q", c.remote, `${b.end}:refs/heads/${c.branch}`], `NOT pushed to ${c.branch} (or not confirmed).`);
      } catch (e) {
        fetchMainShared(c, c.repo, ""); // the remote away: whether it arrived, settlePush finds out once it answers
        if (mainAt(c) !== b.main) return true; // it arrived, or somebody else pushed: settlePush
        await clearPush(c);
        throw e;
      }
    }
    t.push = Date.now() - t0;
    this.passedAlone();
    if (this.runs) batchTook(c, this.room.took());
    t.total = Date.now() - Date.parse(this.first.at);
    if (this.lock) recordLockedRun(c, { at: nowIso(), holdMs: Date.now() - this.lockedAt, lockedMs: t.locked, ...(t.pre !== null ? { preMs: t.pre } : {}), ...(t.final !== null ? { finalMs: t.final } : {}) });
    this.unlock();
    this.slot?.(!this.redInSlot);
    this.slot = null;
    console.log(`Pushed to ${c.branch}: ${short(b.end)} (${hs.map((h) => h.id).join(", ")}) ${fmtDuration(t.total)} after ${this.first.id} was handed over`);
    try {
      if (this.ran.tree === b.tree && this.ran.units.length) await passedOn(c, b.end, this.ran.units);
      await this.isRedOn(b.end, [this.ran.tree === b.tree ? this.ran.red : [], this.together.tree === b.tree ? this.together.units : []].flat());
      if (readVerify(c).red.length) {
        await (this.gate ? this.prepared(b.end, false) : this.checkout(b.end)); // nothing runs: no setup; its own worktree is back on its branch
        await closeFixed(c, this.dir);
        this.restore();
      }
    } catch (e) {
      console.log(`Warning: what its tests say of ${c.branch} was not noted: ${errorLine(e)}`); // the next verification finds it
    }
    if (this.tests.cache?.kind !== "steps") for (const h of hs) if (h.waiter && existsSync(this.log)) copyFileSync(this.log, outputOf(c, h.id));
    await landed(c, readPush(c)!, this.after, this.suspects.half, (h) => ({ timings: this.seconds(h), ...this.facts }), [...this.said, timingsLine(t)]);
    return true;
  }
}
const whatFailed = ({ what, timedOut, outOfMemory, unended, code, more = "" }: Whole, limitSec: number) => {
  const of = what === "setup" ? "Setup in the gate worktree" : "Tests", final = what === "final" ? "merge.final" : "";
  if (outOfMemory && !timedOut) return `${NO_MEMORY} — ${final && `${final} `}${outOfMemory}${more}`;
  return timedOut ? `${of} timed out after ${fmtLimit(limitSec)}${final && ` (${final})`}${more}${notEnded(unended)}` : `${of} failed (${final && `${final}, `}exit ${code})${more}${notEnded(unended)}`;
};
/** What a ticket has to do about a test that is green in its own worktree only. */
const NEEDS = 'it needs something that git ignores: commit it, or let "setup" create it';
const lacking = (files: string[]) => (files.length ? ` (the checkout lacks ${some(files)})` : "");
const ended = (last?: string) => (last ? `; it ended: ${last}` : "");
/** The last lines of an output, as many as fit in a message. */
function ending(lines: string[]): string {
  const out: string[] = [];
  for (const l of lines.map((x) => Bun.stripANSI(x).trim()).filter((x) => x && !x.startsWith("== ") && !x.startsWith("::vixtab-")).reverse()) {
    if (out.join(" / ").length + l.length > 300) break;
    out.unshift(l);
  }
  return out.join(" / ");
}
/** Whether one of main's `reds` is red `u`: what the file is by itself, or what it is in run `run`. */
function asKnown(reds: RedTest[], u: FailedUnit, run?: SameRun): boolean {
  const of = reds.filter((r) => !r.beside && idOf(r) === idOf(u));
  return (!!run && apartIn(reds, run, u)) || !!redAsKnown(of, u.tests) || of.some((r) => sameInputs(r, u));
}
const alike = (main: OnInputs & FailedUnit, here: FailedUnit) => (!here.below && sameRed(main, here.tests)) || sameInputs(main, here);
/**
 * Whether one of these reds names no test and had other files in its command of `run`: it is that command's, and nobody knows which of its files is red, or whether any is without the others. What
 * these were with fewer tickets, or on main, in other runs, each alone maybe, says nothing of the command: so it is made there, not put together from their records.
 */
const ofItsCommand = (run: SameRun, reds: FailedUnit[]): boolean => reds.some((u) => u.tests?.length === 0 && !u.below && unitsOfRun(run).some((x) => idOf(x) === idOf(u)) && aboutOf({ ...u, beside: run }).length > 1);
/** It can be the same red as another one of its unit: it is like itself (sameRed, sameInputs). */
const hasName = (u: FailedUnit) => alike(u, u);

const conflictText = (c: Config, x: Conflict) =>
  `Rebase conflict in ${x.files.join(", ") || "its commits"}${x.with.length ? ` with ${x.with.map((w) => `${short(w.commit)}${w.ticket ? ` (${w.ticket})` : ""}`).join(", ")}` : ""} on ${c.branch} — resolve it in ${native(x.h.worktree)} (git fetch; git rebase ${mainRef(c)}), then hand it over again.`;

/** What ticket a waits for is not said yet, on the commit that it was asked of. */
function unsaid(c: Config, a: AsksMain): boolean {
  const v = readVerify(c);
  return v.error?.sha !== a.on && ((a.listed && !saidOn(v, a.on)) || askedOf(v, a.on).some((x) => a.runs.includes(runKey(x.run)) && x.tried !== a.on));
}
/**
 * Who of these waits no more: it has its answer, or there is none to come, as the verification was started for it and has ended without one. When main has moved it is what
 * main is now that counts: that is asked instead.
 */
async function askedMain(c: Config, s: Suspects): Promise<void> {
  const main = mainAt(c);
  for (const a of s.asked) {
    if (!a.waits) continue;
    if (a.on !== main) {
      // A 2nd time: what moves main does not wait for this answer, so nobody does (a push from elsewhere, goesFirst). It is tested on what main is now.
      if (a.passed) {
        [a.waits, a.passed] = [false, undefined];
        continue;
      }
      a.passed = true;
      if (a.listed) await askListed(c, main);
      await askAgain(c, main, a.runs);
      // Nothing is open there: it is tested on that, and may still wait for what it says (waitForMain), before the others then.
      if (!unsaid(c, { ...a, on: main })) {
        a.waits = false;
        continue;
      }
      [a.on, a.pid] = [main, undefined];
    }
    if (!verifyOn(c) || !unsaid(c, a)) a.waits = false;
    else if (verifying(c) || (a.pid && alive(a.pid))) a.gone = false;
    else if (a.pid === undefined) {
      try {
        a.pid = s.asked.find((x) => x.on === main && x.pid && alive(x.pid))?.pid ?? startVerification(c);
      } catch (e) {
        console.log(`Warning: ${c.branch} is not verified in the background: ${errorLine(e)}`);
        a.waits = false;
      }
    }
    // Seen twice: between 2 rounds nobody holds its lock for a moment.
    else if (a.gone) a.waits = false;
    else a.gone = true;
  }
}
const waitsForMain = (s: Suspects, h: HandOver) => s.asked.some((a) => a.waits && sameHandOver(a.h, h));
/** The ticket whose answer comes before any other round: others have gone past it once already. None while one waits that has to go first itself. */
const firstOf = (s: Suspects, hs: HandOver[]): HandOver | undefined => (hs.some(goesFirst) ? undefined : s.asked.find((a) => a.waits && a.passed)?.h);

const firstHalf = (hs: HandOver[]) => hs.slice(0, Math.ceil(hs.length / 2));
/** Of which commit it is known whether merge.select sends its own changes to the docs check. */
const docsCheck = new Map<string, boolean>();
/** What runs for ticket `h`. The docs check is a command of its own, unless the project says that all of it passes in the gate worktree. */
function whatOf(c: Config, h: HandOver): What {
  const command = h.how.command;
  if (c.merge.gateWorktree !== null || !c.merge.select?.docs) return { command };
  if (!docsCheck.has(h.head)) docsCheck.set(h.head, selectionOf(c, h.worktree, git(c.repo, "merge-base", mainRef(c), h.head).out.trim(), { full: h.how.full })?.kind === "docs");
  return { command, docs: docsCheck.get(h.head) };
}
/** Where the tests of the tickets run, each kind of tests looked up once. */
function places(c: Config, s: Suspects) {
  const known = new Map<string, ReturnType<typeof whereTests>>();
  return (h: HandOver) => {
    const own = s.own.find((o) => sameHandOver(o.h, h));
    if (own) return { state: "own" as const, why: own.why, from: Infinity, few: own.why };
    const w = whatOf(c, h), id = JSON.stringify(w);
    if (!known.has(id)) known.set(id, whereTests(c, w));
    return known.get(id)!;
  };
}
/** The tickets of `hs` that are tested together with `first` in the gate worktree: in order, those whose tests run like its own. */
function batchOf(c: Config, hs: HandOver[], first: HandOver, s: Suspects, where = places(c, s)): HandOver[] {
  return hs.filter((h) => !waitsForMain(s, h) && JSON.stringify(h.how) === JSON.stringify(first.how) && sameWhat(c, whatOf(c, h), whatOf(c, first)) && where(h).state !== "own");
}
/** The rounds `hs` make as things are, the next one first; not those that wait for what main says. */
function turns(c: Config, all: HandOver[], s: Suspects): Turn[] {
  const out: Turn[] = [], where = places(c, s), hs = all.filter((h) => !waitsForMain(s, h));
  const last = (h: HandOver) => ((r) => (r?.met ? 2 : r ? 1 : 0))(s.own.find((o) => o.room && sameHandOver(o.h, h))?.room);
  for (let line = [...hs.filter(goesFirst), ...hs.filter((h) => !goesFirst(h))].sort((a, b) => last(a) - last(b)); line.length; ) {
    const left = s.of.filter((h) => line.some((k) => sameHandOver(h, k)) && where(h).state !== "own"), first = line[0], { state, why, from, few } = where(first);
    const halved = left.length && goesFirst(left[0]) === goesFirst(first);
    const together = state === "own" || halved ? [] : batchOf(c, line, first, s, where);
    const t: Turn =
      state === "own" ? { hs: [first], gate: false, why }
      : halved ? { hs: firstHalf(left), gate: true, why: "" } // also a single one: one of them made it red there
      : together.length < from ? { hs: [first], gate: false, why: few, lone: true }
      : { hs: together, gate: true, why: "" };
    out.push(t);
    line = line.filter((h) => !t.hs.some((k) => k.id === h.id));
  }
  return out;
}

/** What waits while a batch runs, as progress records (vixtab progress, the status bar, its own ticket merge): its place, when its turn may come. */
class Line {
  private of = new Map<string, Progress>();
  constructor(private c: Config) {}
  /** `run`: the progress of the batch that runs, null: none does; asks: those that wait for what main says (waitForMain), behind all others, or before them when these wait for that too (`first`: firstOf); lack: all wait for room on a drive (lackLine). */
  show(turns: Turn[], run: Readonly<ProgressRecord> | null, asks: HandOver[], first?: HandOver, lack = ""): void {
    const c = this.c, others = turns.map((t) => t.hs), alone = asks.map((h) => [h]), line = first ? [...alone, ...others] : [...others, ...alone], final = c.merge.final ? (medianFinalMs(c) ?? 0) : 0, own = medianPreMs(c), now = Date.now();
    // Past its estimate nobody knows when it ends.
    const rest = !run || run.expectedMs === null ? 0 : Date.parse(run.phaseStartedAt) + run.expectedMs - now, left = rest > 0 ? rest + (run!.phase === "final" ? 0 : final) : null;
    for (const [i, hs] of line.entries())
      for (const h of hs) {
        let p = this.of.get(h.id);
        if (!p) {
          this.of.set(h.id, (p = progress(c, { kind: "merge", label: h.id, id: h.id, note: "waits for the merge worker", intervalSec: 0, log: false })));
          p.phase("wait-batch", { quiet: true, since: h.since });
        }
        p.place(i + 1, line.length);
        p.detail(lack || (asks.includes(h) ? `the verification of ${c.branch} says whether what is red in it is red there too` : first ? `${first.id} goes first: it waits for what ${c.branch} says of its red tests` : hs.length > 1 ? `with ${hs.filter((k) => k !== h).map((k) => k.id).join(", ")}` : ""));
        p.until(left === null || lack || asks.includes(h) || (i && own === null) ? null : now + left + i * ((own ?? 0) + final));
      }
    for (const [id, p] of this.of) if (!line.flat().some((h) => h.id === id)) {
      p.end();
      this.of.delete(id);
    }
  }
  /** Another worker says it from here on. */
  end(): void {
    for (const p of this.of.values()) p.end();
    this.of.clear();
  }
}

/**
 * The worktree of ticket h, brought by `move` from commit `other` to its branch, or from there to that; what git says when it cannot, null: it is there. Throws (NoRoomError) when it had no room for that: what it has left half
 * done is taken back. Not where something was changed before: that is somebody's.
 */
async function moved(c: Config, h: HandOver, other: string, half: HalfDone[], move: (said: (text: string) => void) => Promise<boolean>): Promise<string | null> {
  const clean = !changesIn(h.worktree).length, room = new RoomWatch([h.worktree]);
  let why = "";
  try {
    if (await move((text) => (why = text))) return null;
    const full = room.failed(`git (in ${native(h.worktree)}) failed:\n${why}`, "VixTab cannot write");
    if (!full) return why;
    if (clean) halfDone(c, half, h, other);
    throw full;
  } finally {
    room.end();
  }
}
/**
 * What follows the push of one ticket, handed over as `h` and on main as `x`: its branch moved to its commits there, and when nobody waits
 * for it the steps of ticket done. Returns what its session still has to do about it, "" when nothing. Throws (NoRoomError) where a drive is full: it is all done again then.
 */
async function afterPush(c: Config, x: PushNote["tickets"][number], h: HandOver, after: AfterMerge, half: HalfDone[]): Promise<string> {
  const W = h.worktree, on = `it is on ${c.branch} as handed over (${short(x.head)})`, again = "commit them and hand it over again";
  const there = isWorktree(c, W); // not: gone, or half deleted by a worker that was killed
  if (there) {
    if (headBranch(W) !== h.branch) {
      keepCommits(c, h); // tested in its own worktree: back on its branch
      const why = await moved(c, h, refAt(W, "HEAD"), half, async (said) => ((r) => (r.code && said((r.err || r.out).trim()), !r.code))(git(W, "checkout", "-q", h.branch)));
      if (why !== null) return `${on}, but ${native(W)} is still at the commit that was tested (git checkout ${h.branch}): ${why}`;
    }
    const at = refAt(W, `refs/heads/${h.branch}`);
    if (at !== x.head && at !== x.end) return `${on}, but ${h.branch} has commits made after that: hand it over again`;
    // Where nobody waits, the worktree goes next, with all that git ignores in it.
    const lost = at !== x.end && (h.waiter || madeText(c, x.id)) ? ignoredInTheWay(W, x.end) : [];
    if (lost.length) return `${on}, but ${native(W)} has files that git ignores there and that ${c.branch} holds now (${some(lost)}): move them away and hand it over again`;
    if (at !== x.end && (await moved(c, h, x.end, half, (said) => resetKeep(W, at, x.end, said))) !== null) return `${on}, but ${native(W)} has changes in files the merge changed, made after that: ${again}`;
    // Its removal would delete them.
    const dirt = h.waiter ? null : dirtOf(W);
    if (dirt) return `${on}, but ${mixed.has(W) ? `${dirt};` : `${dirt.split(":")[0]},`} made after that. ${native(W)} is kept: ${again}, or drop them and run vixtab ticket done ${x.id}`;
  } else git(c.repo, "update-ref", `refs/heads/${h.branch}`, x.end, x.head); // only a branch that is as it was handed over
  if (h.waiter) return "";
  if (madeText(c, x.id)) return on;
  // Done already, by a worker that was killed before it noted so; not when only its worktree is gone: then the rest of ticket done is left.
  if (!there && isDone(c, x.id)) return "";
  try {
    await after.done(x.id, W);
    return "";
  } catch (e) {
    if (lackIn(c, e)) throw e;
    return `${on}, but it could not be marked done: ${errorLine(e)} — run vixtab ticket done ${x.id}`;
  }
}

/**
 * Everything after the push of `note`, each step once however often this runs: the tickets' merged events, afterPush, the outcome; then the
 * verification of main. Nothing that goes wrong with one ticket stops the ones after it, or the next worker; but on a full drive the note stays, and all that is left is done once there is room (NoRoomError).
 */
async function landed(c: Config, note: PushNote, after: AfterMerge, half: HalfDone[], more: (h: HandOver) => Record<string, unknown> = () => ({}), said: string[] = []): Promise<void> {
  const events = readEvents(c.home), batch = note.tickets.map((x) => x.id);
  for (const x of note.tickets) {
    const h = readHandOver(c, x.id);
    if (h?.head !== x.head) continue; // decided before this worker, or handed over anew since
    try {
      if (!events.some((e) => e.type === "merged" && e.id === x.id && e.handed_over === x.head)) {
        const commits = gitOk(c.repo, "log", "--reverse", "--format=%H%x09%s", `${x.start}..${x.end}`).split("\n").filter(Boolean).slice(-50).map((l) => ({ sha: l.split("\t")[0], title: l.split("\t").slice(1).join("\t").slice(0, 120) }));
        emitEvent(c, "merged", x.id, { branch: h.branch, commits, pushed_to: `${c.remote}/${c.branch}`, handed_over: x.head, batch, ...more(h) });
      }
      await askVerify(c, note.to, readRuns(c).filter((r) => r.hid?.includes(x.id)).flatMap((r) => r.reds.map((u) => ({ ...u, beside: r.run }))), { hid: true });
      const todo = await afterPush(c, x, h, after, half).catch((e) => {
        if (lackIn(c, e)) throw e;
        return `it is on ${c.branch}, but not everything after the push was done: ${errorLine(e)}`;
      }), text = `${todo}${madeText(c, x.id)}`.trim();
      if (text) console.log(`${x.id}: ${text}`);
      const base = { v: 1 as const, id: x.id, head: x.head, at: nowIso() };
      if (text && !h.waiter) {
        const o = { ...base, result: "returned" as const, reason: "error" as const, code: 1, message: text };
        if (await decide(c, h, o)) await tell(after, h, o);
      } else await decide(c, h, { ...base, result: "merged", start: x.start, end: x.end, batch, said, note: text, log: h.waiter && existsSync(outputOf(c, x.id)) ? outputOf(c, x.id) : null });
    } catch (e) {
      const full = lackIn(c, e);
      if (full) throw full;
      console.log(`Warning: ${x.id} is on ${c.branch}, but its outcome could not be written: ${errorLine(e)}`); // still handed over: the next batch finds its commits on main
    }
  }
  await clearPush(c);
  try {
    await startVerify(c);
  } catch (e) {
    console.log(`Warning: ${c.branch} is not verified in the background: ${errorLine(e)}`);
  }
}

/** A push whose worker died: did it arrive? Yes ⇒ the steps after it; no ⇒ its tickets are handed over as before. */
async function settlePush(c: Config, after: AfterMerge, half: HalfDone[]): Promise<void> {
  const note = readPush(c);
  if (!note) return;
  fetchMainShared(c, c.repo, "");
  if (git(c.repo, "merge-base", "--is-ancestor", note.to, mainRef(c)).code === 0) {
    console.log(`The push of ${note.tickets.map((x) => x.id).join(", ")} arrived (${short(note.to)}): what follows it was not all done yet.`);
    await landed(c, note, after, half);
  } else await clearPush(c);
}

/** Wait before the remote is asked again: as long as it has been away, so that nothing waits more than twice as long as it had to; a new hand-over ends the wait. */
async function remoteAway(c: Config, since: number): Promise<void> {
  const until = Date.now() + pauseAfter(since), asked = () => pending(c).map((h) => `${h.id} ${h.at}`).join("\n"), was = asked();
  while (Date.now() < until && asked() === was) await sleep(Math.min(1000, until - Date.now()));
}

/**
 * Whether the worker goes round in circles: the same turn of the same line comes again and again and nothing runs or is decided in it. That is a
 * defect, whatever its cause, and ends here. More than once, as a ticket may come and be withdrawn in between.
 */
export class Repeats {
  static MAX = 3;
  private was = "";
  private n = 0;
  /** After a turn: `turn` says which it was and what waited; `did`: something ran or was decided in it. true: end it. */
  again(turn: string, did: boolean): boolean {
    this.n = did ? 0 : turn === this.was ? this.n + 1 : 1;
    this.was = turn;
    return this.n >= Repeats.MAX;
  }
}

/** One batch after another until nothing is handed over, or a new worker has taken over; the caller holds WORKER_LOCK (`worker`). */
export async function mergeWork(c: Config, { done, returned }: AfterMerge, worker: LongRun): Promise<void> {
  mkdirSync(handoverDir(c), { recursive: true });
  new TestStore(storeDir(c)).pruneLater(); // the test commands it runs leave it to the worker
  const suspects: Suspects = { of: [], own: [], lack: readLack(c), onMain: [], waits: worker.left as Suspects["waits"], mainRuns: { on: "", said: new Map() }, asked: [], half: [] }, line = new Line(c), repeats = new Repeats();
  if (!suspects.lack) writeLack(c, null); // not whole, if there is one; else one that ended while it waited for room has left it
  /** Nobody could be told of it, with so much free on that drive: once there is more, they are (-1: at the next look). told: since when they waited when they were told last; tries in a row are 1 wait (lackOf). */
  let untold: number | null = null, told = "";
  const tellLack = () => {
    const l = suspects.lack!, free = spaceOf(l.at)?.free ?? 0, wrote = writeLack(c, l);
    if (wrote && (l.brief || told === l.since)) return void (untold = null);
    untold = !wrote ? -1 : emitEvent(c, "no-room", l.tickets[0], { drive: l.drive, free: l.left, need: l.need, what: l.what, tickets: l.tickets, message: `${l.text}${l.what && ` — ${l.what}`}` }) ? null : free;
    if (untold === null) told = l.since;
  };
  /** All wait for room, unless there is some again already, and nobody has to do anything. */
  const waitFor = (e: NoRoomError, tickets: string[]) => {
    const lack = (suspects.lack = lackOf(e, suspects.lack, tickets, readTook(c)));
    untold = tickets.length ? -1 : null; // told when it is full again by the next look
    console.log(message(e));
    if (goesOn(lack) || !tickets.length) return;
    console.log(`   ${lackLine(lack)}`);
    tellLack();
  };
  /** They came back while the board could not be written for want of room: it still says that they are handed over, and their sessions were not told. That is tried again by itself (late), whatever the others wait for. */
  const later: { h: HandOver; o: Returned; full: NoRoomError }[] = [];
  let late: Lack | null = null;
  const after: AfterMerge = {
    done,
    returned: (h, o) => returned(h, o).catch((e) => {
      const full = lackIn(c, e);
      if (!full) throw e;
      later.push({ h, o, full });
    }),
  };
  const tellThem = async () => {
    for (const { h, o } of later.splice(0)) await tell(after, h, o);
    if (later.length && !late) console.log(`${message(later[0].full)}. The board does not say yet that ${later.map((x) => x.h.id).join(", ")} came back: tried again until it does`);
    late = later.length ? lackOf(later[0].full, late, [], []) : null;
  };
  /** What it writes between 2 rounds. On a full drive it cannot: then it waits for room as for a batch, and while it does that already it goes on without. */
  const writes = async (work: Promise<unknown>): Promise<void> => {
    try {
      await work;
    } catch (e) {
      const full = lackIn(c, e);
      if (!full) throw e;
      if (!suspects.lack || goesOn(suspects.lack)) waitFor(full, pending(c).map((h) => h.id));
    }
  };
  for (let away = 0, waited = false; ; ) {
    await writes(sweep(c));
    if (later.length && (!late || triesNow(late))) await tellThem();
    const hs = pending(c), note = readPush(c);
    if (!hs.length && !note && !later.length) {
      for (const x of suspects.half) if (isWorktree(c, x.h.worktree)) backOnBranch(c, x); // its ticket was withdrawn
      return void writeLack(c, null);
    }
    suspects.asked = suspects.asked.filter((a) => hs.some((k) => sameHandOver(a.h, k)));
    await writes(askedMain(c, suspects));
    const { lack } = suspects;
    const on = lack && triesNow(lack), asks = hs.filter((h) => waitsForMain(suspects, h)), first = firstOf(suspects, hs), idle = !note && (!!first || asks.length === hs.length), full = !!lack && !on, why = note || suspects.half.length || later.length ? null : worker.due(!idle && !full);
    if (why && (await worker.passOn(why, suspects.waits))) return line.end();
    requireConfig(c);
    waited ||= full;
    if (idle || full) {
      if (full && lack!.brief && Date.now() >= lack!.until! && !goesOn(lack!)) lack!.brief = undefined, tellLack(); // it is time, and now there is none
      else if (full && untold !== null && (spaceOf(lack!.at)?.free ?? 0) > untold) tellLack();
      line.show(turns(c, hs, suspects), null, asks, first, full ? lackLine(lack!) : "");
      await sleep(Math.min(1000, heavyPollMs()));
      continue;
    }
    suspects.of = suspects.of.filter((h) => hs.some((k) => sameHandOver(h, k)));
    suspects.own = suspects.own.filter((o) => hs.some((k) => sameHandOver(o.h, k)));
    if (on && waited) console.log(`== ${on}`);
    waited = false;
    const turn = turns(c, hs, suspects)[0], these = turn?.hs ?? [], ids = note ? note.tickets.map((x) => x.id) : these.map((h) => h.id);
    if (turn?.why && hs.length > 1) console.log(`${these[0].id} is tested alone, in its own worktree: ${turn.why}.`);
    const p = progress(c, { kind: "merge", label: ids[0], id: ids[0], worktree: null, note: "vixtab ticket merge" });
    p.tickets(ids);
    const round = note ? null : new Round(c, turn, p, after, suspects, worker), inIt = () => round?.hs.map((h) => h.id) ?? ids;
    const show = () => {
      const others = pending(c).filter((h) => !inIt().includes(h.id));
      line.show(turns(c, others, suspects), p.now(), others.filter((h) => waitsForMain(suspects, h)));
    }, shown = setInterval(show, 1000);
    try {
      show();
      for (let x; (x = suspects.half[0]); suspects.half.shift()) {
        const W = x.h.worktree, room = new RoomWatch([W]), why = isWorktree(c, W) ? backOnBranch(c, x) : "", full = why && room.failed(why, "VixTab cannot write");
        room.end();
        if (full) x.left = changesIn(W);
        if (full) throw full;
        if (why) console.log(`Warning: ${why}`);
      }
      if (round) await round.run();
      else await settlePush(c, after, suspects.half);
      if (round && repeats.again(JSON.stringify([turn, hs]), round.did)) await round.stuck();
      away = 0;
      if ((!round || round.did) && suspects.lack) writeLack(c, (suspects.lack = null));
    } catch (e) {
      const noRoom = lackIn(c, e);
      if (noRoom) {
        p.end("fail", errorLine(noRoom));
        waitFor(noRoom, inIt().length ? inIt() : pending(c).map((h) => h.id)); // its only ticket has come back: the others wait
        continue;
      }
      if (!isNetwork(e)) {
        p.end("fail", errorLine(e));
        throw e;
      }
      away ||= Date.now();
      console.log(message(e));
      // Whoever waits for its merge is told (NETWORK_EXIT), unless its push may have arrived; the others stay handed over.
      if (!readPush(c)) for (const h of these) if (h.waiter) {
        await decide(c, h, { v: 1, id: h.id, head: h.head, at: nowIso(), result: "returned", reason: "error", code: NETWORK_EXIT, message: message(e) });
        emitEvent(c, "failed", h.id, { step: "merge", reason: "network", code: NETWORK_EXIT, message: errorLine(e) });
      }
      p.phase("wait-remote", { detail: errorLine(e) });
      if (workWaits(c)) await remoteAway(c, away);
    } finally {
      clearInterval(shown);
      p.end();
    }
  }
}
