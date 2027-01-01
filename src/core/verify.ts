// The verification of main. Merges skip the tests whose known inputs did not change; a test that uses something no rule sees is
// then skipped wrongly. So the whole suite also runs on main's newest commit, without the cache, in the background:
//  - Verify: in a clean worktree of its own (<home>/wt-verify), each test file on the newest commit. Commits merged meanwhile
//    are covered by the next round. It works in pieces (nextChunk) and gives its heavy slot back between two of them when
//    another run needs it (YieldingSlot); a piece with more left than done stops at once. What passed is kept per file
//    (units.json), so a verification that was killed goes on where it was, from a clean checkout.
//  - First: what is listed as red, then each run that a merge has asked for, before the rest of the suite, as tickets wait for that. An answer is noted
//    as soon as it is as sure as at the end of the round: red twice, what is red only together judged as everywhere. A merge that asks while the suite
//    runs is answered between two pieces of it, on main's newest commit, whatever commit the suite is of; then that goes on where it was.
//    So a round may see what is said of a later commit than its own. What is noted (verifystate.ts), and by whom, keeps to 3 rules:
//      1. The list of what is red on main (red, closed) is written by the end of a round, and by a merge that has shown more of an entry. What is noted before the end has a list of its own,
//         by commit (Early): it says what that very commit is, to a merge on it (seenFrom), and nothing to anybody else. The end of the round lists it and drops it.
//      2. Each entry speaks of 1 commit (speaksOf): a listed red of the one on which it was red last, a closed one of that which mended it, a question of that on which it was asked, or red,
//         last. A round writes of its own commit only: an entry that speaks of a later one stays as it is (later). What main was seen to have red together in the run of a question
//         stays with that, of the commit it was seen on (AskedRun.onMain). Once the run is made on that one or a later one, it is what this one has shown: nothing, when it is green. It goes with the question.
//      3. A question that is answered green is over. One that is answered red stays until the end of a round has listed what is red in it, so a round that is killed, or main that moves on,
//         takes nothing with it. What is red on main only together with other files, listed or seen by the merge worker itself (AskedRun.apart), counts on a later commit while all that its run
//         ran on is known to be the same there (runInputs in redkey.ts); else that run is made with each ticket that changes something of it, and main is asked about the very run at hand before a
//         red in it, or like it in another run, excuses or stops anybody (holds in batch.ts), unless the ticket changes nothing of that run (blameless). 2 things nobody can tell, and both get in: a second red in a command that main has red and that names no test (no {report}); and that a file which main has red by itself is
//         red beside another one as well: that can show only once main has mended it, in a run that has both.
//  - Find: a red file runs again alone on a clean checkout, then alone on the last commit it passed on, then on the pushes in
//    between, halving them (several red files share the checkouts), then on the commits of the push that broke it.
//    What is red in a run with other files is judged as everywhere (redrun.ts), and looked for in that run when it is red only there. So are the runs that
//    the merge worker saw red and has asked for (askVerify), and those listed already.
//  - Report: the state (verifystate.ts: status, wait) and a main-red event with the test, the commit and its ticket.
//  - Learn: the files that commit changed and no rule connects to the test become its dependencies (learned-deps.json).
// One verification per project at a time: the caller holds VERIFY_LOCK. The one in the background is of one config and one build of VixTab: when one of
// them is another before a round, or while one waits for its slot, a new process goes on where this one was (longrun.ts).
import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { type Config, type TestStep } from "./config.ts";
import { emitEvent, readEvents } from "./events.ts";
import { fmtDuration } from "./format.ts";
import { type Lack, NoRoomError, RoomWatch, enoughText, goesOn, hadEnough, inRow, lackLine, lackOf, mayHave, noRoomText, ownLack, readTook, triesNow, writesTo } from "./room.ts";
import { gateRunEnded, prepareGateWorktree } from "./gatewt.ts";
import { type CpuClaim, type SlotWork, YieldingSlot, heavyPollMs, othersOn } from "./heavy.ts";
import { slotMarker } from "./heavyenv.ts";
import type { LongRun } from "./longrun.ts";
import { fetchMain, locksOf, mainAt, mainSeen } from "./maingit.ts";
import { boxWork, mergeTestsOf, sameRunPreview, testBox, testEnv } from "./mainline.ts";
import { VERIFY_NUMBER, privateEnv } from "./ports.ts";
import { type Progress, progress } from "./progress.ts";
import { waitedFor } from "./handover.ts";
import { runInputs } from "./redkey.ts";
import { type RedUnit, type SameRun, aboutOf, apartIn, askedIn, judgeRun, runKey, saidOf, togetherText, unitsOfRun } from "./redrun.ts";
import { NO_NAME, loadOf, recordFlaky, retryRecord } from "./retry.ts";
import { git, gitOk, refOk } from "./run.ts";
import { fullSelection } from "./select.ts";
import { type CachedTestsResult, Planner, StepRuns, basedOn, dealParts, hiddenBy, neededHere, redBelow, runCachedTests, sameRed, servedBy, splitChoice, splitCpus, stepClaim, stepRunsFile } from "./testcache.ts";
import { lacksOf } from "./ticketwt.ts";
import { fmtLimit, nowIso, sleep } from "./util.ts";
import {
  type AskedRun, type LearnedDep, type RedTest, VERIFY_LOCK, type VerifyState, askedOf, closeRed, entryOf, passedOn, questionOf, ranBefore, readUnits, readVerify, redText, saidLast, seenIn, seenLast, speaksOf, unitId, updateLearned, updateVerify, verifyWorktreeOf,
  waitedOf, waitsOn,
} from "./verifystate.ts";

type Unit = { unit: string; ms: number | null };
/** How a run went that a merge asked for, or that is listed as red. hidden: a step that it builds on is red (a suspect itself), so it was not made; unended: it was begun, and did not finish. Both say nothing. unjudged: it was red, and nobody can tell what was red in it, as it did not finish when it was made again: it is asked on the next commit. had: not made, as the runs of this verification have asked the same (askedIn). */
type Asked = "green" | "red" | "hidden" | "unended" | "unjudged" | "had";
/**
 * The next piece of a step's units: as many as `lanes` parts run side by side within `ms`, or within the longest unit's time
 * when that is more (its neighbours then fill the other parts), so that a piece ends soon and wastes little. Units never timed:
 * one per part. ms of the result: what it is expected to take (null: not known). first: these come before all others, which only fill what they leave.
 */
export function nextChunk(units: Unit[], lanes: number, ms: number, first?: ReadonlySet<string>): { units: string[]; ms: number | null } {
  const lead = first ? units.filter((u) => first.has(u.unit)) : units, fresh = lead.filter((u) => u.ms === null);
  if (fresh.length) return { units: fresh.slice(0, lanes).map((u) => u.unit), ms: null };
  const byTime = (us: Unit[]) => [...us].sort((a, b) => b.ms! - a.ms! || (a.unit < b.unit ? -1 : 1));
  const sorted = [...byTime(lead), ...(first ? byTime(units.filter((u) => u.ms !== null && !first.has(u.unit))) : [])], limit = Math.max(ms, sorted[0]?.ms ?? 0);
  const load = Array.from({ length: lanes }, () => 0), out: string[] = [];
  for (const u of sorted) {
    const k = load.indexOf(Math.min(...load));
    if (load[k] + u.ms! > limit) continue;
    load[k] += u.ms!;
    out.push(u.unit);
  }
  return { units: out, ms: Math.max(...load) };
}

/**
 * A red unit of a run; below, slow, inputs: UnitOutcome; run: that run. cut: it did not end in a run with others, which says nothing of it (saidOf): it is asked
 * alone, and only that counts. mute: its run was out of memory.
 */
type Answer = { unit: string; tests: string[] | null; below?: string; slow?: true; inputs?: string; run?: SameRun; cut?: true; mute?: boolean };
/**
 * A red file while the commit that broke it is looked for. seen: how each run of it on a commit ended, the suite's included. silent: the commits that say
 * nothing of it, as a step that it builds on is red there; below: that step, when the verified commit is one of them. green: it was, but after such a step.
 * there: its failed tests on the commit where it was red last; passes, lacks, but: as RedTest.passes, lacks, besides. runs: the ones it was red in; beside: InRun;
 * it is asked in that run then, and stands for what is red in it.
 */
type Suspect = Answer & {
  step: TestStep; ms: number | null; green: boolean; good: string | null; seen: Map<string, boolean[]>; silent: Set<string>; lo: number; hi: number;
  there?: string[] | null; passes?: string; lacks?: string[]; but?: { on: string; tests: string[] };
  runs: SameRun[]; beside?: SameRun;
};
const aboutIt = (x: Suspect) => aboutOf({ step: x.step.name, unit: x.unit, tests: x.tests, beside: x.beside });
const NO_ANSWER = (x: Answer) => `no answer from a run ${x.mute ? "out of memory" : "that did not finish"}, then green alone on the same commit`;
const isIt = (x: Suspect, u: { step: string; unit: string }) => x.step.name === u.step && x.unit === u.unit;
/** Whether `tests` have names and are all among `of`. */
const among = (tests: string[] | null | undefined, of: string[] | null | undefined): boolean => !!tests?.length && !!of?.length && tests.every((t) => of.includes(t));
/** Failed tests without those that are red in the verification's worktree only. */
const without = (tests: string[] | null, but?: { tests: string[] }) => (but && tests ? tests.filter((t) => !but.tests.includes(t)) : tests);
const short = (sha: string) => sha.slice(0, 10);
const isAncestor = (c: Config, a: string, b: string) => git(c.repo, "merge-base", "--is-ancestor", a, b).code === 0;
/** Whether `of` is a later commit of main than `sha`: not one that main has had, and has no more, as it was set back. */
const laterOf = (c: Config, sha: string, of: string, main = mainSeen(c)) => of !== sha && isAncestor(c, sha, of) && isAncestor(c, of, main);

/** What is left to run of a step, and in how many parts. */
type Todo = { step: TestStep; units: Unit[]; lanes: number; claim: CpuClaim };
/** The steps the verification runs: the ones merges run. */
export function verifySteps(c: Config): TestStep[] {
  const cache = mergeTestsOf(c, []).cache;
  return !cache ? [] : cache.kind === "steps" ? cache.steps : [cache.step];
}

/** Thrown out of a round that is for a new process (LongRun). */
const OLD = Symbol();

/** One round: main's commit `sha`, verified and, when a test is red, explained. */
class Round {
  private G: string;
  private slot: YieldingSlot;
  private at = "";
  /** The steps without files that were red on the commit that is checked out: what builds on them says nothing of it (redBelow). */
  private redHere = new Set<string>();
  /** Those that were red twice on a commit, by commit: they would be again, so no other test has them run there. */
  private redTwice = new Map<string, Set<string>>();
  /** The files that were green, but only after such a step, which is not red in the end: they have not passed on this commit. */
  private unproven: Suspect[] = [];
  /** The runs of step after step so far that came to their end. */
  private made: SameRun[] = [];
  /** What was red so far: new, and what is left of it once it was asked again (confirm). */
  private fresh: Suspect[] = [];
  private suspects: Suspect[] = [];
  /** What is listed as red, as this round found it. */
  private known: RedTest[] = [];
  /** How the runs went that were asked for or are listed (runKey). */
  private how = new Map<string, Asked>();
  /** It answers what comes first (first), or has another round answer it. */
  private answering = false;
  /** What each file passed on last, and the commit verified last, before this round. */
  private good: Record<string, string>;
  private base: string | null;
  /** The suite is over: it looks for the commits of what is red (judge). */
  private searching = false;
  /** Another run than that of the suite has had the worktree since. */
  private lent = false;
  /** The round of a newer commit that a merge has asked about: it goes on from what it has said by then (verifyMain). */
  next: Round | null = null;
  private done = 0;
  private total: number | null = null;
  private ranMs = 0;
  private phase: { name: string; detail?: string } = { name: "starting" };
  private waiting = false;
  /** Who has the slot of this round: itself, or the one that answers in it (answerOn). A wait for the slot is said in the phase of that one. */
  private has: Round = this;
  private steps: TestStep[];
  /** The steps' recent runs: what CPUs they use. */
  private runs: StepRuns;
  /** How long the longest stopped run of a step's units went: at least that much is ahead of it. */
  private tried = new Map<string, number>();
  /** The units (unitId) of a piece that has stopped for a question: they do not again, or a suite would not end while merges ask. */
  private stopped = new Set<string>();
  /** How many units each step has. */
  private of = new Map<string, number>();
  /** So many units of a step in so many parts, for the slot. */
  private work = (step: TestStep, lanes: number, files: number) => boxWork(this.c, `verify ${step.name}`, lanes, { files, of: this.of.get(step.name) ?? files });
  /** own: its port and the config's "env" values, as a ticket has them; they replace what this process was started with. */
  constructor(private c: Config, readonly sha: string, private p: Progress, private own: Record<string, string>, private waited: () => boolean, private long?: LongRun, without = 0) {
    this.G = verifyWorktreeOf(c);
    this.steps = verifySteps(c);
    [this.good, this.base] = [readUnits(c), readVerify(c).verified?.sha ?? null];
    this.runs = new StepRuns(stepRunsFile(c));
    this.slot = new YieldingSlot(c, {
      capMB: c.merge.memMB ?? c.heavy.memMB, note: `verify ${c.branch} ${short(sha)}`,
      // A merge that waits for an answer would have made that run itself, in the ordinary line: also while this one is at an older commit still.
      waited: () => waited() || this.answers(),
      place: () => Math.min(...locksOf(c).waiters(VERIFY_LOCK).map((w) => w.slotSince ?? Infinity)),
      onWait: (reason) => {
        if (long?.due()) throw OLD;
        if (this.has.waiting) return this.p.detail(reason);
        this.has.waiting = true;
        this.p.phase("wait-room", { detail: reason, quiet: true });
        console.log(`   waiting for a heavy slot: ${reason}`);
      },
    }, without);
  }
  /** How long it has been without a slot (ms): whoever goes on with it does not give way for that long again. */
  get without() {
    return this.slot.gone;
  }

  /** The progress record's phase: a new one, or the one a wait for the slot interrupted. */
  private enter(name = this.phase.name, detail = this.phase.detail): void {
    if (name === this.phase.name && detail === this.phase.detail && !this.waiting) return;
    this.phase = { name, detail };
    this.waiting = false;
    this.p.phase(name, { quiet: true, detail, ...(name === "tests-verify" && this.total ? { total: this.total, unit: "files" } : {}), expectedMs: Number.isFinite(this.slot.rest) ? this.slot.rest : null });
    if (name === "tests-verify" && this.total) this.p.tick(this.done);
  }

  /**
   * Make the worktree commit `sha`, clean and set up, then run the whole-command steps that `steps` need there (neededHere; one that is red: redHere), but for
   * those among them; why it cannot be used, or null. A test run may leave files behind: each question about a commit starts here.
   */
  private async checkout(sha: string, steps: TestStep[] = []): Promise<string | null> {
    const c = this.c, limit = fmtLimit(c.merge.testTimeoutSec), main = this.asked();
    if (main && main !== this.sha) await this.answerOn(main); // one about this commit is answered between 2 pieces of its suite
    this.lent = true;
    const { setup } = await prepareGateWorktree(c, sha, { timeoutSec: c.merge.testTimeoutSec, by: "verify", dir: this.G, what: "verification worktree", env: this.own, main: true });
    this.at = setup?.timedOut || setup?.code ? "" : sha; // nothing runs there before a setup has worked
    this.redHere.clear();
    if (setup?.timedOut) return `the setup timed out after ${limit}`;
    if (setup?.code) return `the setup failed (exit ${setup.code})`;
    await this.builds(steps);
    return null;
  }
  /** The whole-command steps that `steps` need and that are not in the worktree, but for those among them and one that was red in it. */
  private async builds(steps: TestStep[]): Promise<void> {
    const has = (name: string) => steps.some((s) => s.name === name), needed = steps.length ? neededHere(new Planner(this.c, this.G), this.steps, (u) => has(u.step)) : null;
    for (const s of this.steps) if (needed?.has(s.name) && !has(s.name) && !this.redHere.has(s.name)) await this.run(s, [""], null);
  }

  /** Whether it works for what a merge waits for. A question about the very commit whose reds are looked for is for the next round: the search is nobody's hurry. */
  private answers(): boolean {
    const main = mainSeen(this.c);
    return !(this.searching && main === this.sha) && waitsOn(readVerify(this.c), main);
  }
  /** Main's newest commit when a merge waits for what it says of a red, and this is not what is being answered; null: nobody asks. */
  private asked(): string | null {
    const main = this.answering ? "" : mainSeen(this.c);
    return main && waitsOn(readVerify(this.c), main) ? main : null;
  }
  /**
   * Answer that before anything else, on that commit, in the slot of this round. Why this round's own commit cannot be set up any more, or null: of a later one its own round says that.
   * That one has this one's slot, worktree and progress record meanwhile, and this one gets each back as it needs it to go on; all else that a round knows is its own.
   */
  private async answerOn(main: string): Promise<string | null> {
    const { c, slot } = this, { rest } = slot, r = main === this.sha ? this : this.next?.sha === main ? this.next : (this.next = new Round(c, main, this.p, this.own, this.waited, this.long)), own = r.slot;
    console.log(`   a merge waits for what ${c.branch} ${short(main)} says: that comes first`);
    this.answering = r.answering = true;
    [r.slot, this.has] = [slot, r];
    if (r !== this) r.known = readVerify(c).red;
    try {
      await dropUnwaited(c, main);
      await slot.take();
      if (r.at !== main) r.enter("setup");
      const bad = (r.at === main ? null : await r.checkout(main)) ?? (await r.first(r.plan(true), true));
      if (!bad || r === this) return bad;
      console.log(`   ${c.branch} ${short(main)} says nothing: ${bad}`);
      await updateVerify(c, (s) => {
        s.said = main;
        s.ask = s.ask?.map((a) => (a.hid || a.cut === main ? a : { ...a, cut: main, begun: undefined }));
      });
      return null;
    } finally {
      [r.slot, this.has] = [own, this];
      this.answering = r.answering = false;
      slot.rest = rest; // what is left of this one: for so long it gives way
      if (r !== this) [this.at, r.at, this.lent] = ["", "", true]; // the worktree has the other commit: this one has to set it up before it runs anything
      this.waiting = true; // the progress record says what that was: enter() writes this one's phase again
      this.enter();
    }
  }

  /**
   * Run these units of a step on the checkout until each has an answer or the run had to give way (`left`: not answered), in
   * at most `lanes` parts side by side, whose CPUs the slot holds (`claim`); work: what the slot is held for. asks: it gives way to what a merge asks too.
   */
  private async once(step: TestStep, units: string[], ms: number | null, lanes = 1, claim = stepClaim(this.c, step, lanes, this.runs), work = this.work(step, lanes, units.length), asks = false): Promise<{ passed: string[]; red: Answer[]; left: string[]; unproven: Answer[] }> {
    const below = redBelow(this.steps, step.name, this.redHere), id = unitId(step.name, units.join("\0")), ids = units.map((u) => unitId(step.name, u)), stops = asks && !ids.some((u) => this.stopped.has(u));
    return await this.tests([{ ...step, split: lanes > 1 ? lanes : undefined }], units, { claim, work, expected: ms ?? this.tried.get(id) ?? null, below, asks: stops ? ids : [] }, (r, el, stopped) => {
      const said = saidOf(r, units.map((unit) => ({ step: step.name, unit })));
      let left = said.silent.map((u) => u.unit);
      const red = said.reds.map((u): Answer => ({ unit: u.unit, tests: u.tests, below: u.below, slow: u.slow, inputs: u.inputs, run: r.run }));
      if (stopped && left.length) {
        this.gaveWay(id, el, left.length);
      } else {
        if (!left.length && r.run) this.made.push(r.run);
        this.ranMs += el;
        // Out of time, or of memory: to be judged alone. One that was alone is red by that: nothing else ended it.
        red.push(...left.map((unit): Answer => ({ unit, tests: [], below, mute: !!r.outOfMemory && !r.timedOut, ...(units.length > 1 ? { cut: true } : {}) })));
        left = [];
      }
      if (red.length) this.slot.red();
      if (!step.files) red.length ? this.redHere.add(step.name) : this.redHere.delete(step.name);
      return { passed: r.units.filter((u) => u.ok && !u.unproven).map((u) => u.unit), red, left, unproven: below ? r.units.filter((u) => u.ok).map((u) => ({ unit: u.unit, tests: null, below })) : [] };
    });
  }
  private gaveWay(id: string, el: number, files: number): void {
    this.tried.set(id, Math.max(el, this.tried.get(id) ?? 0));
    this.slot.lost(el);
    console.log(`   gave way after ${fmtDuration(el)}: ${files} file${files === 1 ? "" : "s"} of this piece run again later`);
  }
  /** One run on the checkout in the slot, and what `then` makes of it: how long it took, and whether it had to give way. asks: its units (unitId), when it gives way to what a merge asks too. */
  private async tests<T>(
    steps: TestStep[], units: string[], o: { claim: CpuClaim; work: SlotWork; expected: number | null; below?: string; like?: SameRun; asks?: string[] }, then: (r: CachedTestsResult, el: number, stopped: boolean) => T,
  ): Promise<T> {
    const c = this.c, had = await this.slot.take(o.claim, o.work), t0 = Date.now(), ac = new AbortController(), { expected, below, like } = o;
    this.enter();
    const watch = setInterval(() => {
      const el = Date.now() - t0;
      if (ac.signal.aborted || (expected !== null && expected - el <= el)) return;
      if (this.slot.needed()) return ac.abort();
      if (!o.asks?.length || !this.asked()) return;
      for (const u of o.asks) this.stopped.add(u);
      ac.abort();
    }, heavyPollMs());
    try {
      const r = await runCachedTests(c, this.G, {
        steps, units, everyUnit: true, noCache: true, knownRed: false, main: true, below, like, uncovered: false, phase: "verify", timeoutSec: c.merge.testTimeoutSec, signal: ac.signal,
        baseEnv: { ...testEnv(this.G, { phase: "pre", base: this.at, timeoutSec: c.merge.testTimeoutSec, selection: c.merge.select ? fullSelection("the verification of main") : null }), ...this.own },
        slot: async () => ({ marker: had && slotMarker(had.slot), release: () => {}, ...(had ? { cpus: { cpus: had.cpus, declared: had.declared, used: had.used } } : {}) }),
        box: (cmd) => testBox(c, cmd),
        progress: { step: () => {}, done: (n) => this.total && this.p.tick(Math.min(this.total, this.done + n)) },
      });
      if (r.noRoom) throw new NoRoomError(r.noRoom.room, r.noRoom.what, r.code);
      return then(r, Date.now() - t0, ac.signal.aborted && !r.timedOut);
    } finally {
      clearInterval(watch);
      if (this.slot.needed()) this.slot.release();
    }
  }
  private stepsOf = (run: SameRun) => this.steps.filter((s) => run.some((x) => x.step === s.name));
  /** That very run once more on the checkout, from its start when it had to give way: what of it was red; null: it did not finish. */
  private async again(run: SameRun): Promise<(Answer & { step: string })[] | null> {
    const { c } = this, id = runKey(run), lanes = (s: TestStep) => run.find((x) => x.step === s.name)!.parts.length, steps = this.stepsOf(run).map((s) => ({ ...s, split: lanes(s) > 1 ? lanes(s) : undefined }));
    const v = sameRunPreview(new Planner(c, this.G), steps, [run]), work = boxWork(c, `verify ${v.steps.join("+")}`, v.atOnce, { files: v.toRun, of: v.of });
    for (;;) {
      const got = await this.tests(steps, [...new Set(unitsOfRun(run).map((u) => u.unit))], { claim: v.claim, work, expected: v.expectedMs ?? this.tried.get(id) ?? null, like: run }, (r, el, stopped) => {
        if (stopped) return this.gaveWay(id, el, v.toRun), null;
        this.ranMs += el;
        if (r.code) this.slot.red();
        const { reds, done } = saidOf(r, v.units);
        return { reds: done ? reds.map((u) => ({ step: u.step, unit: u.unit, tests: u.tests, below: u.below })) : null };
      });
      if (got) return got.reds;
    }
  }
  /** once(), again until every unit has its answer. */
  private async run(step: TestStep, units: string[], ms: number | null): Promise<{ red: Answer[] }> {
    const red: Answer[] = [];
    for (let left = units; left.length; ) {
      const r = await this.once(step, left, ms);
      red.push(...r.red);
      left = r.left;
    }
    return { red };
  }

  /** The asked runs that were green (greenRuns). */
  private greenRuns = () => [...this.how].filter(([, x]) => x === "green").map(([key]) => key);
  /**
   * The asked runs that were green here are answered, and nobody asks for one of them here again; one that was red is when the round is over with a list (listed), and stays until then. ended: the
   * round is over, with or without one, and what was asked when it began and has no answer stays so, of another commit.
   */
  private answer(s: VerifyState, round?: "ended" | "listed"): void {
    const { sha, how } = this, passed = this.greenRuns();
    s.ask = (s.ask ?? []).flatMap((a) => {
      const x = how.get(runKey(a.run)), said = x === "green" || (x === "red" && !round), now = said ? { ...a, onMain: x === "red" ? this.shownIn(s, a.run) : undefined } : a;
      // Asked of a later commit: that is open still, but what main has in this run is what is said here, unless a later one was seen to have something in it.
      if (this.later(a)) return [a.apart || (a.onMain && this.later(a.onMain)) ? a : now];
      if (x === "green" || (round === "listed" && (x === "red" || x === "had"))) return [];
      if (x === "red" && !round) return [{ ...now, tried: sha, apart: undefined, inputs: undefined }];
      return x || (round && this.took.has(runKey(a.run))) ? [{ ...a, cut: sha, begun: x === "unended" ? true : undefined }] : [a];
    });
    if (passed.length && !(s.answered && this.later({ seen: s.answered.sha }))) s.answered = { sha, runs: [...new Set([...(s.answered?.sha === sha ? s.answered.runs : []), ...passed])] };
  }
  /** What this commit has shown red only together in `run` (say), with all that it ran on here. undefined: nothing, as each red of it is one by itself: that says nothing of the others' together. */
  private shownIn(s: VerifyState, run: SameRun): AskedRun["onMain"] {
    const reds = (s.early?.find((e) => e.sha === this.sha)?.red ?? []).filter((r) => r.beside && runKey(r.beside) === runKey(run)).map(seenLast);
    return reds.length ? { reds: reds.map(({ step, unit, tests }) => ({ step, unit, tests })), seen: this.sha, inputs: this.ranOn(run) } : undefined;
  }
  /** The runs that were asked for when this round began. */
  private took = new Set<string>();

  /**
   * Throws (NoRoomError) when it met a full drive: nothing is said of the commit then, and it is verified again once there is room (verifyMain). Not when it had room enough, or may have had, and met one the
   * time before too (was): it could end so each time, with a heavy run of somebody else beside it or not.
   */
  async verify(was: Lack | null = null): Promise<void> {
    const { c, sha } = this, before = readVerify(c), limit = c.merge.testTimeoutSec ? c.merge.testTimeoutSec * 1000 : Infinity, took = readTook(c), room = new RoomWatch(writesTo(c, this.G, this.own), { took, batch: true, main: true, others: othersOn });
    console.log(`== Verifying ${c.branch} ${short(sha)}: ${git(c.repo, "log", "-1", "--format=%s", sha).out.trim().slice(0, 90)}`);
    this.slot.rest = before.verified?.ms ?? limit;
    [this.known, this.good, this.base] = [before.red, readUnits(c), before.verified?.sha ?? null];
    let green = false;
    const silent = (key: string) => this.how.get(key) === "hidden" || this.how.get(key) === "unended", hid = (before.ask ?? []).filter((a) => a.hid && !this.isListed(runKey(a.run)));
    for (const a of before.ask ?? []) this.took.add(runKey(a.run));
    const cannot = async (why: string) => {
      console.log(`Not verified: ${why}.`);
      await updateVerify(c, (s) => void (s.rounds++, this.answer(s, "ended"), (s.error = { sha, at: nowIso(), text: why })));
    };
    try {
      if ((await this.anythingLeft()) || this.runsAsked(false).length || hid.length) {
        await this.slot.take();
        room.begins();
        this.enter("setup");
        let bad = (await this.checkout(sha)) ?? (await this.suite(limit));
        if (bad) return void (await cannot(bad));
        for (const { run, reds, onMain } of hid) {
          if (askedIn(this.made, run, [...reds, ...(onMain?.reds ?? [])])) this.how.set(runKey(run), "had");
          else if ((bad = await this.ask(run))) return void (await cannot(bad));
        }
      }
      const red: RedTest[] = [];
      if (this.fresh.length || this.suspects.length) red.push(...(await this.judge()));
      const same = (r: RedTest) => (x: RedTest) => entryOf(x) === entryOf(r);
      this.noteUnjudged();
      if (!red.length && this.unsaid) return void (await cannot(this.unsaid));
      if (!red.length && this.unproven.length)
        return void (await cannot(`${this.unproven.map((x) => x.unit || `step ${x.step.name}`).join(", ").slice(0, 200)} ran only after step ${this.unproven[0].below}, which is red one time and green the next`));
      red.push(...this.known.filter((r) => r.apart && silent(runKey(r.beside!)) && !red.some(same(r)))); // as it was
      let fixed: RedTest[] = [];
      /** What an entry says: found again with the same, it is the one that is listed, and nobody is told a second time. */
      const saying = (r: RedTest) => JSON.stringify([r.why, r.sha, r.below, r.tests]), listed = (r: RedTest) => this.known.some((x) => same(r)(x) && saying(x) === saying(r));
      let fresh = red.filter((r) => !listed(r));
      await updateVerify(c, (s) => {
        s.rounds++;
        for (const r of fresh) r.round = s.rounds;
        fixed = closeRed(s, sha, (r) => !red.some(same(r)) && !this.later(r));
        // What a later commit has said of it meanwhile stands: that it is red there, that it has passed in a merge, or that it is mended, which leaves nothing to report.
        fresh = fresh.filter((r) => {
          const x = s.red.find(same(r)), mended = x ? null : this.mended(s, r);
          if (x && this.later(x)) r.on = x.on;
          if (x?.passed && this.later({ seen: x.passed })) Object.assign(r, { passed: x.passed, lacks: x.lacks });
          if (mended) s.closed = [...s.closed.filter((y) => y !== mended), { ...r, fixed: mended.fixed, closedAt: mended.closedAt }];
          if (mended) console.log(`   ${r.unit || `step ${r.step}`}: red on ${c.branch} ${short(sha)}, mended on ${short(mended.fixed)}`);
          return !mended;
        });
        // One that was known and is gone from the list: a merge on a newer commit made it green meanwhile.
        s.red = [
          ...red.flatMap((r) => (fresh.includes(r) ? [r] : s.red.filter(same(r)).map((x) => ({ ...x, ...(r.passes && !x.passes ? { passes: r.passes, passed: undefined } : {}), on: this.later(x) || r.below || this.known.includes(r) ? (x.on ?? { sha: x.seen, tests: x.tests, inputs: x.inputs }) : (r.on ?? { sha, tests: r.tests, inputs: r.inputs }) })))),
          ...s.red.filter((x) => !red.some(same(x))),
        ];
        // The step below which it is hidden is red here only: so it is hidden here only.
        for (const r of fresh) {
          const under = r.below ? s.red.find((x) => !x.unit && x.step === r.below) : undefined;
          if (under?.passes) Object.assign(r, { passes: under.passes, lacks: under.lacks });
        }
        for (const r of s.red) if (!r.unit) r.hides = hiddenBy(this.steps, r.step);
        [s.judged, s.judgedAt, s.error] = [sha, nowIso(), null];
        this.answer(s, "listed");
        s.early = s.early?.filter((e) => this.later({ seen: e.sha }));
        if (!red.length) s.verified = { sha, at: nowIso(), ms: this.ranMs || (before.verified?.ms ?? 0) };
      });
      green = !red.length;
      reportGreen(c, fixed, sha);
      for (const r of fresh) {
        emitEvent(c, "main-red", r.ticket ?? c.branch, {
          step: r.step, test: r.unit, tests: r.tests, why: r.why, commit: r.sha, title: r.title, ticket: r.ticket ?? undefined, good: r.good ?? undefined, seen: r.seen, learned: r.learned, below: r.below, over: r.over, passes: r.passes, ...(r.apart ? { together: aboutOf(r) } : {}),
        });
        console.log(`RED: ${redText(r)}${r.learned?.length ? ` — learned: ${r.learned.join(", ")}` : ""}`);
      }
      console.log(red.length ? `${c.branch} ${short(sha)} is red: ${red.length} test file${red.length === 1 ? "" : "s"}.` : `${c.branch} ${short(sha)} is verified (${fmtDuration(this.ranMs)} of tests).`);
    } catch (e) {
      const full = e === OLD ? null : room.failed(e, "The verification did not finish"), r = full?.room;
      if (!full || !r) throw e;
      if (mayHave(r, took, inRow(r, was))) r.next = true;
      if (!(hadEnough(r, took) || (r.next && !r.git)) || (!r.doubt && !was)) throw full;
      // main is not red by that: nothing is listed.
      await cannot(`${noRoomText(r)}${full.what && ` — ${full.what}`}${r.doubt ? "" : `; ${enoughText(r, took)}`}${r.beside ? `; a heavy run of somebody else was beside it on ${r.drive}` : ""}`);
    } finally {
      room.end();
      this.slot.release(green);
      gateRunEnded(c, this.G);
    }
  }

  /**
   * What is left to run of the commit in the worktree: not a file that ran and passed on this very commit, in a clean checkout, in the
   * batch that brought it to main or in a verification that was stopped. A step without files (a build) runs for the steps that build on it
   * too, as the checkout was just cleaned (neededHere).
   */
  private left(pl: Planner): { step: TestStep; units: Unit[]; of: number }[] {
    const good = readUnits(this.c), open = (u: { step: string; unit: string }) => good[unitId(u.step, u.unit)] !== this.sha, needed = neededHere(pl, this.steps, open);
    return this.steps.map((step) => {
      const all = pl.plan(step, { noCache: true }).units;
      return { step, units: all.filter((u) => needed.has(step.name) || open(u)).map((u): Unit => ({ unit: u.unit, ms: pl.lastMs(u) })), of: all.length };
    });
  }
  /** Why nothing can be said of the commit when nothing else is red. */
  private unsaid = "";
  /** The runs (runKey) of which nobody could tell what is red in them. */
  private unjudged = new Set<string>();
  /** Whether this commit has anything left to run, asked before the slot of the machine; false: its batch ran everything on it. */
  private async anythingLeft(): Promise<boolean> {
    const { c, sha } = this;
    if (!Object.values(readUnits(c)).includes(sha)) return true;
    await prepareGateWorktree(c, sha, { timeoutSec: c.merge.testTimeoutSec, by: "verify", dir: this.G, what: "verification worktree", setup: false });
    const left = this.left(new Planner(c, this.G)), files = left.filter((x) => x.step.files), of = files.reduce((n, x) => n + x.of, 0);
    const before = { sha, files: of - files.reduce((n, x) => n + x.units.length, 0), of };
    if (of) {
      console.log(`   ${ranBefore(before)}`);
      await updateVerify(c, (s) => void (s.before = before));
    }
    return left.some((x) => x.units.length > 0);
  }

  /** What the entry of a red run says is listed (runKey). */
  private isListed = (key: string) => this.known.some((r) => r.apart && runKey(r.beside!) === key);
  /** The runs that are listed as red, or that a merge has asked for, and that this round has not made. waited: those only that a merge asks on this very commit. */
  private runsAsked(waited: boolean): SameRun[] {
    const s = readVerify(this.c), asks = (waited ? waitedOf(s, this.sha) : (s.ask ?? []).filter((a) => !a.hid)).map((a) => a.run);
    return [...new Map([...(waited ? [] : this.known.flatMap((r) => (r.apart ? [r.beside!] : []))), ...asks].map((r) => [runKey(r), r])).values()].filter((r) => !this.how.has(runKey(r)));
  }
  /** Make one of these (askRun) and keep how it went; why the commit cannot be set up, or null. */
  private async ask(run: SameRun): Promise<string | null> {
    const key = runKey(run), x = await this.askRun(run);
    if (typeof x === "object") return x.bad;
    this.how.set(key, x);
    if ((x === "hidden" || x === "unended") && !this.isListed(key)) this.unsaid ||= `a run of ${unitsOfRun(run).length} files that was red in a merge could not be made to its end`;
    return null;
  }
  /** A run asked for (askVerify), or listed as red, on a clean checkout: what is red in it joins the suspects. bad: the commit cannot be set up. */
  private async askRun(run: SameRun): Promise<Asked | { bad: string }> {
    const { sha, known } = this, steps = this.stepsOf(run);
    if (!steps.length) return "green"; // the config has none of its steps any more
    const bad = await this.checkout(sha, steps);
    if (bad) return { bad };
    if (steps.some((s) => redBelow(this.steps, s.name, this.redHere))) return "hidden";
    this.enter("tests-verify", steps.map((s) => s.name).join("+"));
    const reds = await this.again(run);
    if (!reds) return console.log(`   a run of ${unitsOfRun(run).length} files that was red before did not finish: it says nothing`), "unended";
    for (const r of reds) {
      // Listed like that: that is what is known of it, whatever the file is by itself.
      const old = known.find((k) => apartIn([k], run, r)), was = [...this.suspects, ...this.fresh].find((x) => isIt(x, r) && !x.beside);
      if (old && old.unit !== r.unit && reds.some((x) => x.step === old.step && x.unit === old.unit)) continue; // the listed one stands for all of its command
      if (old || !was) this.fresh.push(old ? this.besides(this.suspect(r, run), run) : this.suspect(r, run));
      // The suite says nothing of it: it did not end there, or ran below a red step. This run does.
      else if (!was.seen.get(sha)?.length) {
        Object.assign(was, { ...this.suspect(r, run), good: was.good, seen: new Map([...was.seen, [sha, [true]]]), slow: undefined, inputs: undefined, cut: undefined, mute: undefined });
        [this.suspects, this.fresh] = [this.suspects.filter((x) => x !== was), [...this.fresh.filter((x) => x !== was), was]];
      } else was.runs.push(run);
    }
    const files = unitsOfRun(run);
    console.log(`   a run of ${files.length} file${files.length === 1 ? "" : "s"} that was red before: ${reds.length ? `red (${reds.map((r) => r.unit || `step ${r.step}`).slice(0, 10).join(", ")})` : "green"}`);
    return reds.length ? "red" : "green";
  }

  /** What was red in run `run` on the verified commit. */
  private suspect(r: Answer & { step: string }, run: SameRun): Suspect {
    const step = this.steps.find((s) => s.name === r.step)!, pl = new Planner(this.c, this.G), u = pl.plan(step, { noCache: true }).units.find((x) => x.unit === r.unit);
    return this.found(step, { unit: r.unit, tests: r.tests, below: r.below }, u ? pl.lastMs(u) : null, [run]);
  }
  /** A red unit as a suspect: red here once, when this run says something of it, and green on the last commit that it passed on. */
  private found(step: TestStep, x: Answer, ms: number | null, runs: SameRun[]): Suspect {
    const { c, base, sha } = this, last = this.good[unitId(step.name, x.unit)] ?? null;
    // A file that main did not have on the last verified commit: that commit is as good as one it passed on.
    const good = last ?? (base && x.unit && git(c.repo, "cat-file", "-e", `${base}:${x.unit}`).code !== 0 ? base : null);
    const seen = new Map<string, boolean[]>([...(good ? [[good, [false]] as [string, boolean[]]] : []), ...(x.below || x.cut ? [] : [[sha, [true]] as [string, boolean[]]])]);
    return { step, ...x, runs, green: false, ms, good, seen, silent: new Set(), lo: -1, hi: -1 };
  }
  /** x as what is red only together in `run`, which need not be seen twice (inRun). Where its file passed last it may have been alone: what counts is the last commit where all of the run did. */
  private besides(x: Suspect, run: SameRun): Suspect {
    const { c, base, sha } = this;
    const good = [x.good, base].filter((g): g is string => !!g && g !== sha && isAncestor(c, g, sha)).sort((a, b) => (a === b ? 0 : isAncestor(c, a, b) ? -1 : 1))[0] ?? null;
    return { ...x, beside: run, good, seen: new Map([[sha, [true, true]], ...(good ? [[good, []] as [string, boolean[]]] : [])]), silent: new Set() };
  }
  /** What is left to run of the commit in the worktree, but for what is red here. lead: only what is listed as red, with the steps that it builds on. */
  private plan(lead: boolean): Todo[] {
    const { c } = this, pl = new Planner(c, this.G), left = this.left(pl), first = lead ? this.leads(left) : null;
    pl.save();
    return left.map(({ step, units: all, of }) => {
      const units = all.filter((u) => !this.isRed(step, u.unit) && (!first || first.has(unitId(step.name, u.unit))));
      const lanes = !step.split ? 1 : typeof step.split === "number" ? step.split : splitChoice(step.split, units.map((u) => u.ms), splitCpus(c)).n;
      this.of.set(step.name, of);
      return { step, units, lanes, claim: stepClaim(c, step, lanes, this.runs) };
    });
  }
  /** Red here, and red again when it was asked alone (confirm): it need not run once more. */
  private isRed = (step: TestStep, unit: string) => this.suspects.some((x) => !x.beside && !x.below && isIt(x, { step: step.name, unit }) && Round.verdict(x, this.sha) === "red");
  /** Of what is left, by unitId: what is listed as red by itself, and the whole-command steps that this builds on. What is hidden below a red step says nothing before that is green. */
  private leads(left: { step: TestStep; units: Unit[] }[]): Set<string> {
    const units = left.flatMap(({ step, units }) => units.map((u) => ({ step: step.name, unit: u.unit }))), listed = units.filter((u) => this.known.some((r) => !r.apart && !r.below && r.step === u.step && r.unit === u.unit));
    const on = new Set(listed.flatMap((u) => basedOn(this.steps, u.step).map((s) => s.name)));
    return new Set([...listed, ...units.filter((u) => !u.unit && on.has(u.step))].map((u) => unitId(u.step, u.unit)));
  }
  /**
   * What comes first (see the top of this file), on the checkout: `todo` has what the suite has left, whose other files fill the pieces of the listed ones, or only these (plan).
   * waited: a merge has asked in the middle of a suite. Why the commit cannot be set up any more, or null.
   */
  private async first(todo: Todo[], waited: boolean): Promise<string | null> {
    if (!waited && !this.known.length && !this.runsAsked(false).length) return null;
    const lead = this.leads(todo), of = (t: Todo) => new Set(t.units.flatMap((u) => (lead.has(unitId(t.step.name, u.unit)) ? [u.unit] : [])));
    for (const t of todo) for (let us = of(t); us.size; us = of(t)) await this.piece(t, todo, { first: us });
    await this.confirm();
    await this.say(false);
    for (let run; (run = this.runsAsked(waited)[0]); ) {
      const bad = await this.ask(run);
      if (bad) return bad;
      await this.confirm();
      await this.say(false);
    }
    await this.say(true);
    return null;
  }
  /**
   * Note what is sure by now of what was listed or asked, for a merge on this commit (Early): what is red here twice, also in what way a listed one is (RedTest.on), and what is green. The list
   * stays as it is until the round is over, and so does what is said there only: what has passed elsewhere, or was hidden by a red step. all: every one of them has been asked.
   */
  private async say(all: boolean): Promise<void> {
    const { c, sha } = this, units = readUnits(c), { closed } = readVerify(c), red: RedTest[] = [];
    this.noteUnjudged();
    for (const x of this.suspects) {
      if (Round.verdict(x, sha) !== "red" || x.below || this.seenOnce(x)) continue;
      const old = this.listed(x), was = closed.findLast((r) => entryOf(r) === this.entry(x));
      if (old ? old.below || (old.passed && !old.passes) : !x.beside && (was?.passed ?? was?.passes ?? was?.besides?.on)) continue;
      red.push(old ? this.still(old, x) : { step: x.step.name, unit: x.unit, tests: x.tests, at: nowIso(), seen: sha, good: x.good, why: "new", on: { sha, tests: x.tests, inputs: this.inputs(x) }, ...(x.beside ? { beside: x.beside, apart: true as const } : {}) });
    }
    const passed = (r: RedTest) => {
      const x = this.suspects.find((x) => !x.beside && isIt(x, r));
      return x ? !x.below && Round.verdict(x, sha) === "mixed" : units[unitId(r.step, r.unit)] === sha;
    };
    const green = [...this.greenRuns(), ...this.known.filter((r) => !r.beside && !r.below && passed(r)).map(questionOf)], same = (r: RedTest) => (x: RedTest) => entryOf(x) === entryOf(r);
    let fresh: RedTest[] = [];
    await updateVerify(c, (s) => {
      const was = s.early?.find((e) => e.sha === sha) ?? { sha, red: [], green: [] }; // of a round of this commit that was killed, too
      fresh = red.filter((r) => !was.red.some(same(r)));
      if (red.length || green.length)
        s.early = [...(s.early ?? []).filter((e) => e.sha !== sha), {
          sha, red: [...was.red.filter((r) => !green.includes(questionOf(r)) && !red.some(same(r))), ...red],
          green: [...new Set([...was.green.filter((q) => !red.some((r) => questionOf(r) === q)), ...green])],
        }];
      this.answer(s);
      if (all) s.said = sha;
    });
    for (const r of fresh) console.log(`   ${r.unit || `step ${r.step}`}: red on ${c.branch} ${short(sha)}, noted`);
  }
  /** The worktree for the rest of the suite again, once something else has had it: this commit, with what the rest builds on. Why it cannot be set up, or null. */
  private async back(todo: Todo[]): Promise<string | null> {
    for (const t of todo) {
      const units = t.units.filter((u) => !this.isRed(t.step, u.unit));
      [this.done, t.units] = [this.done + t.units.length - units.length, units];
    }
    if (!this.lent) return null;
    const steps = todo.filter((t) => t.units.length).map((t) => t.step), here = this.at === this.sha;
    const bad = here || !steps.length ? null : await this.checkout(this.sha, steps);
    if (here) await this.builds(steps);
    this.lent = false;
    return bad;
  }
  /** Every step's units on the checkout, a red one stopping nobody: what comes first, then the rest, which gives way to what a merge asks. Why the commit cannot be set up any more, or null. */
  private async suite(limit: number): Promise<string | null> {
    const todo = this.plan(false);
    this.limit = limit;
    [this.total, this.done] = [todo.reduce((n, t) => n + t.units.length, 0), 0]; // of what is left now: an answer may have run some before
    this.answering = true;
    this.lent = false;
    let bad = await this.first(todo, false).finally(() => (this.answering = false));
    for (;;) {
      const main = bad ? null : this.asked();
      if (main && todo.some((t) => t.units.length)) bad = await this.answerOn(main);
      if ((bad ??= await this.back(todo))) return bad;
      const t = todo.find((t) => t.units.length);
      if (!t) return null;
      await this.piece(t, todo, { asks: true });
    }
  }
  private limit = Infinity;
  /** The next piece of step `t` (nextChunk): what is red in it joins the suspects. first: these units come first in it; asks: it gives way to what a merge asks. */
  private async piece(t: Todo, todo: Todo[], o: { first?: ReadonlySet<string>; asks?: boolean }): Promise<void> {
    const { c, sha } = this;
    /** What is left, by the last times (a unit never timed counts as the mean of its step's); a step with none known: the time limit. */
    this.slot.rest = todo.reduce((ms, { units, lanes }) => ms + (!units.length ? 0 : units.every((u) => u.ms === null) ? this.limit : Math.max(...dealParts(units, lanes).parts.map((x) => x.ms))), 0);
    this.enter("tests-verify", t.step.name);
    const work = this.work(t.step, t.lanes, t.units.length), got = await this.slot.take(t.claim, work), g = servedBy(t.step, t.lanes, this.runs, got);
    /** The parts that the CPUs of the slot serve: fewer than planned when split "auto" was granted fewer than it asked for. */
    const lanes = g ? Math.min(t.lanes, splitChoice(t.step.split!, t.units.map((u) => u.ms), splitCpus(c), g).n) : t.lanes;
    const next = nextChunk(t.units, lanes, heavyPollMs(), o.first), r = await this.once(t.step, next.units, next.ms, lanes, t.claim, work, o.asks);
    for (const x of [...r.red, ...r.unproven]) {
      const was = [...this.suspects, ...this.fresh].find((y) => !y.beside && isIt(y, { step: t.step.name, unit: x.unit }));
      if (was) {
        // Red before in a run that was asked for, and not every time: this run of it is judged too.
        if (r.red.includes(x) && !x.below && !x.cut) was.seen.set(sha, [...(was.seen.get(sha) ?? []), true]), was.runs.push(...(x.run ? [x.run] : []));
        continue;
      }
      this.fresh.push({ ...this.found(t.step, x, t.units.find((u) => u.unit === x.unit)!.ms, x.run ? [x.run] : []), green: !r.red.includes(x) });
    }
    if (r.passed.length) await passedOn(c, sha, r.passed.map((unit) => ({ step: t.step.name, unit })));
    const left = new Set(r.left);
    this.done += next.units.length - left.size;
    t.units = t.units.filter((u) => !next.units.includes(u.unit) || left.has(u.unit));
    this.slot.open = t.units.length > 0;
  }

  // ── Find ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

  /** Run each of these files alone, or in its run when it is red only there (Suspect.beside), on a clean checkout of `sha` and note how it went (nothing where a step that it builds on is red twice); false: the commit cannot be set up, twice. */
  private async probe(sha: string, xs: Suspect[]): Promise<boolean> {
    this.p.detail(`${xs.map((x) => x.unit || x.step.name).join(", ").slice(0, 200)} on ${short(sha)}`);
    const ran = new Map<string, (Answer & { step: string })[] | "cut">();
    for (const x of xs) {
      const inRun = x.beside && ran.get(runKey(x.beside));
      if (inRun) {
        this.note(x, sha, inRun);
        continue;
      }
      const known = redBelow(this.steps, x.step.name, this.redTwice.get(sha) ?? new Set());
      if (known && (!x.unit || git(this.c.repo, "cat-file", "-e", `${sha}:${x.unit}`).code === 0)) {
        x.silent.add(sha);
        console.log(`   ${short(sha)} says nothing of ${x.unit || x.step.name} either: step ${known} is red there`);
        continue;
      }
      let bad: string | null = null, below: string | undefined, there = true;
      // Red by chance, it would have another commit named: only what is red twice keeps this one from being asked.
      for (let n = 0; n < 2; n++) {
        bad = await this.checkout(sha, x.beside ? this.stepsOf(x.beside) : [x.step]);
        // A commit without the file yet has nothing red in it.
        there = (x.beside ? aboutIt(x) : [x.unit]).some((f) => !f || existsSync(join(this.G, f)));
        below = !bad && there ? redBelow(this.steps, x.step.name, this.redHere) : undefined;
        if (!bad && !below) break;
      }
      if (bad) {
        console.log(`   ${short(sha)} says nothing: ${bad}, twice`);
        return false;
      }
      if (below) {
        x.silent.add(sha);
        this.redTwice.set(sha, (this.redTwice.get(sha) ?? new Set()).add(below));
        console.log(`   ${short(sha)} says nothing of ${x.unit || x.step.name}: step ${below} is red there, twice`);
        continue;
      }
      if (x.beside && there) {
        const reds = await this.inRun(sha, x.beside, xs.filter((y) => y.beside && runKey(y.beside) === runKey(x.beside!)));
        ran.set(runKey(x.beside), reds ?? "cut");
        this.note(x, sha, reds ?? "cut");
        continue;
      }
      const red = there ? (await this.run(x.step, [x.unit], x.ms)).red[0] : undefined;
      const only = !!red && among(red.tests, x.but?.tests);
      if (red) (x.there = red.tests), (x.mute &&= red.mute);
      if (red && !only && sha === this.sha) [x.tests, x.inputs] = [red.tests, red.inputs];
      x.seen.set(sha, [...(x.seen.get(sha) ?? []), !!red && !only]);
      console.log(`   ${x.unit || x.step.name} alone on ${short(sha)}: ${only ? "red only in what is red in this worktree alone" : red ? "red" : "green"}`);
    }
    return true;
  }
  /**
   * What is red only together in `run` on commit `sha`, by the rule of redrun.ts: a file may be red by itself there, or by chance. What is so on the verified
   * commit (`xs`) need not be seen twice. null: it did not finish, or that commit cannot be set up again.
   */
  private async inRun(sha: string, run: SameRun, xs: Suspect[]): Promise<(Answer & { step: string })[] | null> {
    const first = await this.again(run);
    let away = false;
    const j = first && (await judgeRun(run, first, {
      whole: false,
      alone: async (us) => {
        const own: typeof us = [];
        for (const u of us) {
          const step = this.steps.find((s) => s.name === u.step)!;
          if ((away ||= !!(await this.checkout(sha, [step])))) break;
          own.push(...(await this.run(step, [u.unit], null)).red.map((r) => ({ ...r, step: u.step })));
        }
        return own;
      },
      again: async (doubt) => (away ? null : doubt.some((u) => xs.some((x) => x.step.name === u.step && aboutIt(x).includes(u.unit))) ? first : (await this.checkout(sha, this.stepsOf(run))) ? null : await this.again(run)),
    }));
    return away || !j ? null : j.together;
  }
  /** What its run says of a suspect on commit `sha`: `reds` is what was red only together in it. Any of them counts, whichever file it is. */
  private note(x: Suspect, sha: string, reds: (Answer & { step: string })[] | "cut"): void {
    const about = aboutIt(x), names = about.map((u) => u || x.step.name).slice(0, 10).join(", ");
    if (reds === "cut") return x.silent.add(sha), console.log(`   ${short(sha)} says nothing of ${names}: its run did not finish`);
    const red = reds.find((r) => r.step === x.step.name && about.includes(r.unit)) ?? reds[0];
    if (red) x.there = red.tests;
    x.seen.set(sha, [...(x.seen.get(sha) ?? []), !!red]);
    console.log(`   ${names} in the same run on ${short(sha)}: ${red ? "red" : "green"}`);
  }
  /** Each new suspect, and one that could not be run a 2nd time so far, once more, alone: first what says something itself. Red again: what builds on it says nothing here, and is not asked. Then the runs they were red in (together). */
  private async confirm(): Promise<void> {
    const { sha } = this, all = [...this.suspects, ...this.fresh], xs = [...this.suspects.filter((x) => Round.verdict(x, sha) === "red" && this.seenOnce(x)), ...this.fresh];
    const redStep = (name?: string): boolean => all.some((x) => !x.unit && x.step.name === name && (x.below ? redStep(x.below) : Round.verdict(x, sha) === "red")), last = xs.filter((x) => x.below);
    await this.probe(sha, xs.filter((x) => !x.below && !x.beside));
    await this.probe(sha, last.filter((x) => !redStep(x.below)));
    await this.probe(sha, xs.filter((x) => (x.below || (x.cut && !x.beside)) && Round.verdict(x, sha) === "red")); // it was that once so far
    this.suspects = await this.together(all);
    this.fresh = [];
    for (const x of this.suspects) if (!this.seenOnce(x)) x.runs = []; // judged
  }
  private noteUnjudged(): void {
    for (const [key, x] of this.how) if (x === "red" && this.unjudged.has(key)) this.how.set(key, "unjudged");
  }
  /** Whether an entry speaks of a later commit of main than this round: it stays as it is then, whatever this one says. */
  private later(x: Parameters<typeof speaksOf>[0]): boolean {
    const of = speaksOf(x);
    if (of === this.sha) return false;
    const main = mainSeen(this.c), key = `${of} ${main}`;
    if (!this.newer.has(key)) this.newer.set(key, laterOf(this.c, this.sha, of, main));
    return this.newer.get(key)!;
  }
  private newer = new Map<string, boolean>();
  /** What says of red r that a later commit has mended it, and when: a closed entry, or what a merge was told of that one while this round ran. */
  private mended(s: VerifyState, r: RedTest): { fixed: string; closedAt: string } | null {
    const x = s.closed.findLast((x) => entryOf(x) === entryOf(r) && this.later(x)), last = x ? null : saidLast((s.early ?? []).filter((e) => this.later({ seen: e.sha })), r, (a, b) => isAncestor(this.c, a, b));
    return x ?? (last && !last.red ? { fixed: last.sha, closedAt: nowIso() } : null);
  }
  private entry = (x: Suspect) => entryOf({ step: x.step.name, unit: x.unit, beside: x.beside });
  /** The listed red of a suspect, or of an entry. */
  private listed = (x: Suspect | RedTest) => this.known.find((r) => entryOf(r) === (typeof x.step === "string" ? entryOf(x as RedTest) : this.entry(x as Suspect)));
  /** x is red as `old` says; or nothing new is known of it. */
  private asListed = (old: RedTest, x: Suspect) => (x.below ? !old.below || old.below === x.below : sameRed(old, without(x.tests, old.besides)) || (!!x.unit && old.tests?.length === 0 && x.tests?.length === 0));
  private still = (old: RedTest, x: Suspect): RedTest => ({ ...old, on: { sha: this.sha, tests: without(x.tests, old.besides), ...(old.besides ? {} : { inputs: this.inputs(x) }) } });
  /** What x was red on here (RedTest.inputs). */
  private inputs = (x: Suspect): string | undefined => (x.beside ? this.ranOn(x.beside) : x.inputs);
  /** All that a run ran on here (runInputs), each asked until it is known: a file that is green again leaves its trace later in the round. */
  private ranOn(run: SameRun): string | undefined {
    const { ran } = this, key = runKey(run);
    if (!ran.of.get(key)) ran.of.set(key, runInputs((ran.pl ??= new Planner(this.c, this.G, undefined, this.sha)), this.steps, (s) => basedOn(this.steps, s), run));
    return ran.of.get(key);
  }
  private ran: { pl?: Planner; of: Map<string, string | undefined> } = { of: new Map() };
  /**
   * Judge the runs that the suspects were red in, each by the rule of redrun.ts. What is red only in such a run becomes a suspect of its own (Suspect.beside), for
   * each such run 1; of the files of one command that names no test, the first stands for all. Returns the suspects that there is something left to say of.
   */
  private async together(xs: Suspect[]): Promise<Suspect[]> {
    const { c, sha } = this, all = [...xs], plain = (u: Suspect) => all.find((x) => !x.beside && isIt(x, { step: u.step.name, unit: u.unit })), alone = (x: Suspect) => Round.verdict(x, sha) === "red";
    type InIt = RedUnit & { slow?: true; x: Suspect };
    const inIt = (x: Suspect): InIt => ({ step: x.step.name, unit: x.unit, tests: x.tests, slow: x.slow, x }), asked = all.filter((x) => !x.beside && !x.below);
    const runs = new Map(asked.flatMap((x) => (Round.verdict(x, sha) === "mixed" ? x.runs : [])).filter((r) => unitsOfRun(r).length > 1).map((r) => [runKey(r), r])), gone = new Set<Suspect>();
    for (const [key, run] of runs) {
      const first = asked.filter((x) => x.runs.some((r) => runKey(r) === key));
      const j = await judgeRun<InIt>(run, first.map(inIt), {
        whole: false,
        alone: async (us) => {
          const xs = us.map((u) => plain(u.x) ?? (all.push(u.x), u.x));
          await this.probe(sha, xs.filter((x) => (x.seen.get(sha)?.length ?? 0) < 2));
          return xs.filter(alone).map(inIt);
        },
        again: async () => ((await this.checkout(sha, this.stepsOf(run))) ? null : ((await this.again(run))?.map((r) => inIt(this.suspect(r, run))) ?? null)),
      });
      if (!j) {
        const open = first.filter((x) => !alone(x));
        this.unsaid = `${open.map((x) => x.unit || x.step.name).join(", ").slice(0, 200)}: red in a run with other files and green alone, and that run did not finish when it was made again`;
        this.unjudged.add(key);
        for (const x of open) gone.add(x);
        continue;
      }
      for (const u of j.said) if (!gone.has(u.x)) await passedOn(c, sha, [{ step: u.step, unit: u.unit }]);
      for (const u of [...j.said, ...j.open, ...j.together]) if (!alone(plain(u.x) ?? u.x)) gone.add(plain(u.x) ?? u.x);
      const stands: InIt[] = [];
      for (const u of j.together) {
        const about = aboutOf({ ...u, beside: run });
        if (stands.some((y) => y.step === u.step && !y.tests?.length && about.includes(y.unit))) continue;
        stands.push(u);
        if (all.some((x) => x.beside && isIt(x, u) && runKey(x.beside) === key)) continue; // listed already
        all.push(this.besides({ ...u.x, tests: u.tests }, run));
      }
      if (stands.length) console.log(`   ${stands.map((u) => u.unit || u.step).join(", ")}: ${togetherText(stands.map((u) => ({ step: u.step, unit: u.unit, tests: u.tests, beside: run })))}`);
    }
    return all.filter((x) => !gone.has(x));
  }
  /** How the runs of a suspect on a commit ended: red, green, or not the same every time ("mixed"); null: it never ran there, or none of them said anything. */
  private static verdict(x: Suspect, sha: string): "red" | "green" | "mixed" | null {
    const s = x.seen.get(sha);
    return !s?.length ? null : s.every(Boolean) ? "red" : s.some(Boolean) ? "mixed" : "green";
  }

  /** x ran 1 time only on this commit, and was to run again: that could not be made. Red 1 time is no answer, as it may be by chance. */
  private seenOnce = (x: Suspect) => (x.seen.get(this.sha)?.length ?? 0) < 2;

  /**
   * x is red, and has passed elsewhere on commit `p` of main: here it is run on that very commit. Red in the same way, twice: only this worktree has it
   * (passes). Green: that is the last good commit, from which the search goes on. Red there in fewer of its tests: so it does, for the others (but).
   * Whether it goes on from `p`; not when `p` says nothing, or is older than the last good commit.
   */
  private async elsewhere(x: Suspect, p: string): Promise<boolean> {
    if (!isAncestor(this.c, p, this.sha) || (x.good && x.good !== p && isAncestor(this.c, p, x.good))) return false;
    let tests = x.tests;
    if (p !== this.sha) {
      for (let n = 0; n < 2; n++) {
        if (!(await this.probe(p, [x])) || x.silent.has(p)) return false;
        if (x.seen.get(p)!.at(-1)) continue;
        if (n) return false; // red, then green
        x.seen.set(p, [false, false]); // there and here
        x.good = p;
        return true;
      }
      tests = x.there!;
    }
    if (x.tests?.length ? among(x.tests, tests) : !tests?.length) return (x.passes = p), false;
    if (!x.tests?.length || !tests?.length) return false; // nothing to compare
    x.but = { on: p, tests };
    x.seen.set(p, [false, false]);
    x.good = p;
    return true;
  }

  /**
   * Halve `points` (commits of main, oldest first) for each suspect between lo, where it is green, and hi, where it is red,
   * until they are neighbours: hi broke it. Suspects share the checkouts; a commit that cannot be set up, or says nothing of a suspect, is passed over.
   */
  private async halve(points: string[], xs: Suspect[]): Promise<void> {
    const useless = new Set<number>();
    const between = (x: Suspect) => points.map((_, i) => i).filter((i) => i > x.lo && i < x.hi && !useless.has(i) && !x.silent.has(points[i]));
    for (;;) {
      const x = xs.filter((y) => between(y).length).sort((a, b) => between(b).length - between(a).length)[0];
      if (!x) return;
      const open = between(x), mid = open[open.length >> 1], on = xs.filter((y) => mid > y.lo && mid < y.hi && !y.silent.has(points[mid]));
      if (!(await this.probe(points[mid], on))) useless.add(mid);
      else for (const y of on) if (!y.silent.has(points[mid])) Round.verdict(y, points[mid]) === "green" ? (y.lo = mid) : (y.hi = mid);
    }
  }

  /** The red files, each told apart from a flaky one and explained: the ones red on main (a known one as it was reported). */
  private async judge(): Promise<RedTest[]> {
    const { c, sha, entry, listed, asListed, still } = this, out: RedTest[] = [];
    let xs = [...this.suspects, ...this.fresh];
    [this.total, this.searching] = [null, true];
    for (const x of xs) if (x.good && !isAncestor(c, x.good, sha)) x.good = null; // main was rewritten
    const upTo = () => pushesOf(c, sha, xs.flatMap((x) => x.good ?? [])), lasts = () => pushes.map((p) => p.shas[p.shas.length - 1]);
    let pushes = upTo(), heads = lasts();
    const ms = (x: Suspect) => x.ms ?? 0;
    /** At most: alone here, on the last good commit, or the one it has passed on elsewhere, the halving, the commits of the push, both ends once more. */
    this.slot.rest = xs.reduce((t, x) => t + ms(x) * (4 + 2 * Math.ceil(Math.log2(2 + heads.length))), 0);
    this.enter("tests-find", "");
    const flaky = async (x: Suspect) => {
      const load = loadOf(null, 0, null, 0), tests = without(x.tests, x.but);
      console.log(`   ${x.unit || x.step.name}: ${x.mute ? NO_ANSWER(x) : "red, then green alone on the same commit — flaky (vixtab flaky)"}`);
      if (!x.mute) recordFlaky(c.home, null, (tests?.length ? tests : [NO_NAME]).map((test) => retryRecord({ unit: x.unit, test, type: "", message: "", ms: null }, load, x.step.name, "verify", "passed")));
      // The file has not passed when others of its tests are red here only: those are what is left of it.
      if (x.but) red({ ...x, tests: x.but.tests, passes: x.but.on, but: undefined }, { why: "no-commit" });
      else await passedOn(c, sha, [{ step: x.step.name, unit: x.unit }]);
    };
    const red = (x: Suspect, more: Pick<RedTest, "why"> & Partial<RedTest>) => out.push({
      step: x.step.name, unit: x.unit, tests: without(x.tests, x.but), ...(x.below ? { below: x.below } : {}), ...(x.but ? {} : { inputs: this.inputs(x) }), at: nowIso(), seen: sha, good: x.good,
      ...(x.beside ? { beside: x.beside, apart: true as const } : {}), ...(x.passes ? { passes: x.passes, lacks: x.lacks } : {}), ...(x.but ? { besides: x.but, lacks: x.lacks } : {}), ...more,
    });

    await this.confirm();
    xs = this.suspects;
    let open: Suspect[] = [];
    /** Nobody knows of it whether it is red here: what is listed stays, and so does the question about a run that it was red in. */
    const unknown = (x: Suspect, why: string) => {
      const old = listed(x), text = `${x.unit || `step ${x.step.name}`} ${why}`;
      if (old) out.push(old);
      else this.unsaid ||= text;
      for (const r of x.runs) this.unjudged.add(runKey(r));
      console.log(`   ${text}`);
    };
    for (const x of xs) {
      const old = listed(x), v = Round.verdict(x, sha);
      if (v) x.below = undefined; // it has said something itself, the other time
      if (!v && x.cut && !x.below) {
        unknown(x, "did not end in its run, and could not be run alone"); // nobody has seen it red, or green
        continue;
      }
      if (v === "red" && this.seenOnce(x)) {
        unknown(x, "was red 1 time, and could not be run again");
        continue;
      }
      if (v === "mixed") await flaky(x);
      else if (v === "green") {
        if (x.cut) console.log(`   ${x.unit || x.step.name}: ${NO_ANSWER(x)}`);
        await passedOn(c, sha, [{ step: x.step.name, unit: x.unit }]);
      }
      else if (old && asListed(old, x) && (x.below || !old.passed || old.passes)) out.push(x.below ? old : still(old, x)); // reported already
      else if (x.below) x.green ? this.unproven.push(x) : red(x, { why: "no-base" }); // its commit is looked for once that step is green
      else open.push(x);
    }
    // It has passed elsewhere since it was found: is it red only here?
    const { closed } = readVerify(c);
    for (const x of [...open]) {
      const old = listed(x), was = old ?? closed.findLast((r) => entryOf(r) === entry(x)), p = was && !x.beside && (was.passed ?? was.passes ?? was.besides?.on);
      if (!p) continue;
      x.lacks = was.lacks;
      if ((await this.elsewhere(x, p)) || !old || !asListed(old, x)) continue;
      out.push({ ...still(old, x), ...(x.passes ? { passes: x.passes } : {}) });
      open = open.filter((y) => y !== x);
    }
    pushes = upTo();
    heads = lasts();
    // On the last commit it passed on: red there too ⇒ no commit broke it.
    for (const g of new Set(open.map((x) => x.good).filter((g): g is string => !!g))) {
      const set = await this.probe(g, open.filter((x) => x.good === g && x.seen.get(g)!.length < 2));
      for (const x of open) if (x.good === g && (!set || x.silent.has(g))) x.good = null;
    }
    for (const x of open) {
      [x.lo, x.hi] = [x.good ? heads.indexOf(x.good) : -1, heads.length - 1];
      if (!x.good || (x.lo < 0 && x.good !== pushes[0].base)) red(x, { why: "no-base" });
      else if (Round.verdict(x, x.good) !== "green") red(x.beside ? { ...x, good: null } : x, { why: x.beside ? "no-base" : "no-commit" }); // nobody has seen that run green there
      else continue;
      x.hi = -2; // answered
    }
    open = open.filter((x) => x.hi !== -2);
    // The push that broke it, then the commit of that push. A commit inside a push was never main: only its last one counts first.
    await this.halve(heads, open);
    for (const x of open) {
      // Commits passed over between the two belong to the question again.
      const { lo, hi } = x, points = pushes.slice(lo + 1, hi + 1).flatMap((p) => p.shas), before = lo < 0 ? x.good! : heads[lo];
      [x.lo, x.hi] = [-1, points.length - 1];
      await this.halve(points, [x]);
      const culprit = points[x.hi], prev = x.lo < 0 ? before : points[x.lo], over = x.hi - x.lo - 1; // over: passed over, as they say nothing
      // Both ends must give the same answer twice before a commit is named.
      for (const end of [prev, culprit]) if ((x.seen.get(end)?.length ?? 0) < 2) await this.probe(end, [x]);
      if (Round.verdict(x, prev) === "green" && Round.verdict(x, culprit) === "red") {
        const ticket = pushes.find((p) => p.shas.includes(culprit))!.ticket;
        const learned = await this.learn(x, prev, culprit, ticket);
        if (learned.length) x.inputs = undefined; // they were not all: what it was red on is known once it has run with these
        red(x, { why: "commit", sha: culprit, title: git(c.repo, "log", "-1", "--format=%s", culprit).out.trim(), ticket, good: prev, ...(over ? { over } : {}), learned });
        continue;
      }
      await this.probe(sha, [x]);
      if (Round.verdict(x, sha) === "mixed" && !x.beside) await flaky(x);
      else red(x, { why: "unsteady" });
    }
    const at = (r: RedTest) => xs.findIndex((x) => entry(x) === entryOf(r));
    return out.sort((a, b) => at(a) - at(b)); // a step before what builds on it
  }

  // ── Learn ──────────────────────────────────────────────────────────────────────────────────────────────────────────────

  /**
   * The files `culprit` changed (since `prev`) that nothing connected to the test become its dependencies: a merge that changes
   * one again runs it. A file added or removed: the names in its folder too (the test may list the folder). Returns their paths.
   */
  private async learn(x: Suspect, prev: string, culprit: string, ticket: string | null): Promise<string[]> {
    const c = this.c, fields = gitOk(c.repo, "diff", "--name-status", "--no-renames", "-z", prev, culprit).split("\0").filter(Boolean);
    const changed = fields.flatMap((f, i) => (i % 2 ? [] : [{ status: f[0], path: fields[i + 1] }]));
    const reach: ((p: string) => boolean)[] = [];
    for (const at of [culprit, prev]) {
      // Often the commit its last run left there; what a test run leaves behind says nothing about what the test depends on.
      if (this.at !== at) await prepareGateWorktree(c, at, { timeoutSec: 0, by: "verify", dir: this.G, what: "verification worktree", setup: false });
      this.at = at;
      const u = new Planner(c, this.G).plan(x.step, { noCache: true }).units.find((u) => u.unit === x.unit);
      if (u) reach.push(u.reaches ?? (() => true)); // could not be planned: it always runs
    }
    const unseen = changed.filter((f) => !reach.some((r) => r(f.path))), at = nowIso();
    const deps = unseen.flatMap((f): LearnedDep[] => {
      const dep = { step: x.step.name, unit: x.unit, from: culprit, ticket, at, runs: 0, red: 0 }, dir = posix.dirname(f.path);
      return [{ ...dep, path: f.path, kind: "file" }, ...(f.status === "M" ? [] : [{ ...dep, path: dir === "." ? "" : dir, kind: "dir" as const }])];
    });
    const name = (d: LearnedDep) => (d.kind === "dir" ? `${d.path || "."}/` : d.path);
    const fresh = deps.filter((d, i) => deps.findIndex((e) => name(e) === name(d)) === i);
    const same = (a: LearnedDep, b: LearnedDep) => a.step === b.step && a.unit === b.unit && name(a) === name(b);
    if (fresh.length) await updateLearned(c, (all) => [...all, ...fresh.filter((d) => !all.some((e) => same(d, e)))]);
    return fresh.map(name);
  }
}

/**
 * What was pushed to main up to `sha` since the oldest of `goods` (earlier commits of main), oldest first: the commits of one
 * merged event together (a ticket's), any other commit by itself. base: the commit before them.
 */
function pushesOf(c: Config, sha: string, goods: string[]): { shas: string[]; ticket: string | null; base: string }[] {
  const count = (g: string) => Number(git(c.repo, "rev-list", "--count", "--first-parent", `${g}..${sha}`).out.trim());
  const oldest = [...new Set(goods)].sort((a, b) => count(b) - count(a))[0];
  if (!oldest || oldest === sha) return [{ shas: [sha], ticket: null, base: "" }];
  const owner = new Map<string, { seq: number; id: string }>();
  for (const e of readEvents(c.home)) if (e.type === "merged" && Array.isArray(e.commits)) for (const x of e.commits as { sha?: string }[]) if (x?.sha) owner.set(x.sha, { seq: e.seq, id: e.id });
  const out: { shas: string[]; ticket: string | null; base: string; seq: number | null }[] = [];
  for (const s of gitOk(c.repo, "rev-list", "--first-parent", "--reverse", `${oldest}..${sha}`).split("\n").map((l) => l.trim()).filter(Boolean)) {
    const o = owner.get(s) ?? null, last = out[out.length - 1];
    if (o && last?.seq === o.seq) last.shas.push(s);
    else out.push({ shas: [s], ticket: o?.id ?? null, base: oldest, seq: o?.seq ?? null });
  }
  return out;
}

const reportGreen = (c: Config, fixed: RedTest[], sha: string) => {
  for (const r of fixed) {
    emitEvent(c, "main-green", r.ticket ?? c.branch, { step: r.step, test: r.unit, commit: sha, ticket: r.ticket ?? undefined });
    console.log(`${r.unit || `step ${r.step}`} is green again on ${c.branch} ${short(sha)}.`);
  }
};

/**
 * The commit of main that is in worktree W, after a push or a question about main: the tests that were red on main and have passed (a green record of its
 * tree's inputs, newer than the red) are green on main again; so is one that said nothing itself (below), as what it builds on is green now. Not one that no
 * commit broke, or that is red in the verification's worktree only: that is for the next verification to say, which runs it on this commit (RedTest.passed).
 */
export async function closeFixed(c: Config, W: string): Promise<void> {
  const pl = new Planner(c, W), steps = verifySteps(c), sha = refOk(W, "HEAD");
  const fixed = readVerify(c).red.filter((r) => {
    if (r.apart) return false; // alone it is green anyway
    const step = steps.find((s) => s.name === r.step);
    return !!step && pl.plan(step).units.some((u) => u.unit === r.unit && u.green);
  });
  if (!fixed.length) return;
  const is = (r: RedTest) => fixed.some((f) => f.step === r.step && f.unit === r.unit && f.at === r.at && f.round === r.round);
  const closes = (r: RedTest) => !r.passes && (r.why === "commit" || !!r.below), lacks = lacksOf(verifyWorktreeOf(c), W);
  let closed: RedTest[] = [];
  await updateVerify(c, (s) => {
    for (const r of s.red) if (is(r)) Object.assign(r, { passed: sha, lacks });
    closed = closeRed(s, sha, (r) => is(r) && closes(r));
  });
  reportGreen(c, closed, sha);
}
/**
 * A run in a clean checkout of commit `sha` of main has shown `units` red: a listed red that this is no more than is that of `sha` too (RedTest.on). So is one
 * that names no test when neither does this, whatever it ran on: that is written down with it.
 */
export const stillRed = (c: Config, sha: string, units: { step: string; unit: string; tests: string[] | null; below?: string; beside?: SameRun; inputs?: string }[]): Promise<unknown> =>
  updateVerify(c, (s) => {
    const past = mainSeen(c) !== sha; // main has moved meanwhile: what is said of a later commit stays
    for (const r of s.red) {
      if (past && laterOf(c, sha, speaksOf(r))) continue;
      const u = units.find((x) => x.step === r.step && x.unit === r.unit);
      if (u && !u.below && !u.beside && !r.below && !r.apart && (sameRed(r, u.tests) || (!r.tests && !u.tests))) r.on = { sha, tests: u.tests, inputs: u.inputs };
    }
  });

/**
 * An asked run that did not finish is made on another commit only while a ticket waits for it: it says nothing to anybody else, and may take its whole time limit each time. But for one in which main was
 * seen to have something red (seenIn), while it has a file of that: as with a listed red, main is not verified before that run has said on a commit what is so there.
 */
async function dropUnwaited(c: Config, sha: string): Promise<void> {
  const waits = waitedFor(c), cut = (a: AskedRun) => !!a.begun && a.cut !== sha, has = (unit: string) => !unit || git(c.repo, "cat-file", "-e", `${sha}:${unit}`).code === 0;
  const over = (readVerify(c).ask ?? []).filter((a) => cut(a) && !waits.has(runKey(a.run)) && !seenIn(a)?.reds.some((u) => aboutOf({ ...u, beside: a.run }).some(has))).map((a) => runKey(a.run));
  if (over.length) await updateVerify(c, (s) => void (s.ask = s.ask?.filter((a) => !(cut(a) && over.includes(runKey(a.run))))));
}
/**
 * Verify main's newest commit, then again while main moves on; the caller holds VERIFY_LOCK. `waited`: somebody waits for it.
 * `again`: also when that commit was judged red already (its red files run again). `run`: a new process may go on with it, which ends this.
 */
export async function verifyMain(c: Config, o: { waited: () => boolean; again?: boolean; run?: LongRun }): Promise<void> {
  const p = progress(c, { kind: "verify", label: c.branch, id: null, worktree: null, note: "vixtab verify", intervalSec: 0 });
  try {
    let lack: Lack | null = null, waited = false;
    for (let first = true, without = Number(o.run?.left ?? 0), next = null as Round | null; ; ) {
      const on = lack && triesNow(lack);
      if (lack && !on && !o.run?.due(true)) {
        waited = true;
        await sleep(Math.min(1000, heavyPollMs()));
        continue;
      }
      if (on && waited) console.log(`${on}.`);
      waited = false;
      let round: Round | undefined;
      try {
        fetchMain(c); // a remote that cannot be reached: main as the last merge pushed it
        const sha = mainAt(c);
        await dropUnwaited(c, sha);
        const s = readVerify(c);
        if (!askedOf(s, sha).length && !waitsOn(s, sha) && ((s.verified?.sha === sha && !s.error) || (!(first && o.again) && (s.judged === sha || s.error?.sha === sha)))) return;
        const why = o.run?.due(true);
        if (why && (await o.run!.passOn(why, without))) return;
        const { vars } = await privateEnv(c, { ticket: "verify", n: VERIFY_NUMBER, W: verifyWorktreeOf(c) });
        round = next?.sha === sha ? next : new Round(c, sha, p, vars, o.waited, o.run, without);
        without = 0;
        await round.verify(lack);
        lack = null;
      } catch (e) {
        const full = e instanceof NoRoomError ? e : ownLack(e, c.home);
        if (full) {
          lack = lackOf(full, lack, [], readTook(c));
          console.log(`${full.message}. ${goesOn(lack) ? "Once more" : `It waits for room: ${lackLine(lack)}`}.`);
          p.phase("wait-room", { detail: lackLine(lack), quiet: true });
          next = null;
          continue; // as if it had not begun: also when somebody asked for it once more (again)
        }
        if (e !== OLD || !round) throw e;
        without = round.without;
      }
      next = round.next; // it goes on from what it has said already
      first = false;
    }
  } finally {
    p.end();
  }
}
