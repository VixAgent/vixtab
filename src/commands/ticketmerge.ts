// The steps of `vixtab ticket merge` and `ticket finish`. ticket.ts loads this module only for these two (`await import`), so
// that the other ticket commands do not load the merge code.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Args, has, str } from "../core/args.ts";
import { STATUS } from "../core/board.ts";
import { commitOnBoard, readBoard } from "../core/boardstore.ts";
import { noBatches } from "../core/checkout.ts";
import { holderOf, statusEdit } from "../core/claims.ts";
import { type Config, branchOf, mainRef, worktreeOf } from "../core/config.ts";
import { configNow, requireConfig, waitsForConfig } from "../core/confignow.ts";
import { emitEvent } from "../core/events.ts";
import { type HandOver, type HowTested, type Outcome, type Returned, ensureWorker, forget, handOver, keepCommits, lackHere, leftThere, pending, readHandOver, readOutcome, readPush, startWorker, thisProcess, withdraw, workerLives, workerLog, workerPid } from "../core/handover.ts";
import { inheritedSlot } from "../core/heavy.ts";
import { CPUS_ENV, SLOT_ENV } from "../core/heavyenv.ts";
import { ConflictError, conflictFiles, fetchMain, mainAt } from "../core/maingit.ts";
import { NO_MEMORY, TEST_TIMEOUT_EXIT, dirtReason, fetchMainShared, gateRun, mergeTestsOf, quickTests, rebaseOnMain, rebasing, selectionOf } from "../core/mainline.ts";
import { medianPreMs } from "../core/mergehistory.ts";
import { lastOutput } from "../core/bglog.ts";
import { alive } from "../core/proc.ts";
import { barsOn, errorLine, gateLine, intervalSecOf, nameFor, progress, progressText, projectProgress, resultOfError } from "../core/progress.ts";
import { git, gitOk, gitRemote, headBranch, gitRemoteOk, refAt, refOk, remoteFailure } from "../core/run.ts";
import { FREES, NoRoomError, lackLine } from "../core/room.ts";
import { aboutVerify } from "../core/verifystate.ts";
import { VixError, fail, fmtLimit, native, parseDurationSec, sleep, tidy, today } from "../core/util.ts";
import { doneTicket, requireAnswer } from "./ticketdone.ts";

/**
 * A worktree a merge (or finish) may start from: no uncommitted change and no untracked file git does not ignore — the tests
 * would see such a file, the push would leave it out. Exit 2 with the files otherwise.
 */
export function requireMergeable(W: string, what: string): void {
  const why = dirtReason(W);
  if (why) fail(`${why} — ${what}`, 2);
}

/** A commit as `ticket finish --json` lists it: the files it changes and its added/deleted lines (binary files count 0). */
type FinishCommit = { sha: string; title: string; files: string[]; added: number; deleted: number };

/** The commits base..head of worktree W, oldest first, each with its files and line counts. */
function commitDetails(W: string, base: string, head = "HEAD"): FinishCommit[] {
  if (!base) return [];
  const r = git(W, "-c", "core.quotePath=false", "log", "--reverse", "--no-renames", "--numstat", "--format=%x00%H%x09%s", `${base}..${head}`);
  return r.out.split("\0").filter((x) => x.trim()).map((chunk) => {
    const [first, ...lines] = chunk.split("\n");
    const [sha, ...t] = first.split("\t");
    const out: FinishCommit = { sha, title: t.join("\t"), files: [], added: 0, deleted: 0 };
    for (const l of lines) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l);
      if (!m) continue;
      out.files.push(m[3]);
      out.added += Number(m[1]) || 0;
      out.deleted += Number(m[2]) || 0;
    }
    return out;
  });
}

/** How the tests of a merge run: the command after `--`, --test-timeout, --no-heavy, --full; `waits`: this process stays until they have run. */
export function howTested(c: Config, a: Args, waits = true): HowTested {
  const limit = str(a, "test-timeout"), timeoutSec = limit === undefined ? null : parseDurationSec(limit);
  if (limit !== undefined && timeoutSec === null) fail(`--test-timeout ${limit}: not a duration (45m, 2h, 900s, a number of seconds, 0 = none)`, 2);
  if (has(a, "no-pre")) console.log("--no-pre changes nothing any more: tests never run under the merge lock unless main moved while they ran.");
  const slot = waits ? inheritedSlot() : null; // vixtab heavy -- vixtab ticket merge
  if (slot) console.log(`   inside heavy slot ${slot}, held by the run that started this merge: no second slot`);
  const inside = slot ? Object.fromEntries([SLOT_ENV, CPUS_ENV].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []))) : null;
  return { command: a.rest.length ? a.rest : null, timeoutSec: timeoutSec ?? c.merge.testTimeoutSec, heavy: c.merge.heavy && !has(a, "no-heavy") && !slot, full: has(a, "full"), inside };
}

/** What the worker returned a ticket with, as the error it ends its merge with. */
class ReturnedError extends VixError {
  constructor(public outcome: Returned) {
    super(outcome.message, outcome.code);
  }
}

/** The merge worker is busy with ticket `id`. */
const workerHas = (c: Config, id: string) => projectProgress(c).some((x) => x.pid === workerPid(c) && x.phase !== "wait-batch" && (x.id === id || !!x.ids?.includes(id)));
/**
 * Says once, on stderr, why ticket `id` has to wait while its push is not settled and the remote does not answer: until it does, nobody knows
 * whether the ticket is on main.
 */
function sayAway(c: Config, id: string): () => void {
  let told = false;
  return () => {
    const x = told || !readPush(c)?.tickets.some((t) => t.id === id) ? undefined : projectProgress(c).find((r) => r.phase === "wait-remote" && r.pid === workerPid(c));
    if (!x) return;
    told = true;
    console.error(`${id}: waits until the remote answers, as the merge worker has pushed it and does not know yet whether that arrived — ${gateLine(x)}`);
  };
}
/** Whether a worker could work with the config that is there now; says on stderr, once for each reason, why ticket `id` waits when not. */
function sayConfig(c: Config, id: string): () => boolean {
  let told = "";
  return () => {
    const { not } = configNow(c);
    if (not && not !== told) console.error(`${id}: ${waitsForConfig(not)}`);
    told = not;
    return !not;
  };
}
/**
 * Worktree W of ticket `id` back from the merge worker, which has it at a commit that it tests for this very ticket (its merge was killed, or it was
 * handed over before): that is taken back, and the worker puts W on its branch again. A worker that was killed has left it there: done here as the
 * next one would.
 */
export async function takeBack(c: Config, id: string, W: string): Promise<void> {
  const away = () => existsSync(join(W, ".git")) && !headBranch(W), say = sayAway(c, id);
  for (let asked = false; away(); await sleep(200)) {
    if (workerHas(c, id)) {
      if (!asked) await withdraw(c, id);
      asked = true;
      say();
      continue;
    }
    if (!away() || !leftThere(c, { id, worktree: W })) return; // back by now, or moved by somebody else
    const branch = branchOf(c, id);
    keepCommits(c, { id, head: refOk(W, `refs/heads/${branch}`), worktree: W });
    gitOk(W, "checkout", "-q", branch);
  }
}
/** The branch worktree W of ticket `id` is on: its commits are what is handed over. */
async function branchIn(c: Config, id: string, W: string): Promise<string> {
  for (;;) {
    await takeBack(c, id, W);
    const on = headBranch(W);
    if (on) return on;
    if (!workerHas(c, id)) fail(`${native(W)} is on no branch (git status): switch to the ticket's branch first`, 2);
  }
}

/** Hand worktree W's branch over; while the worker pushes what was handed over before, that ends first. */
async function giveOver(c: Config, x: Pick<HandOver, "id" | "worktree" | "how" | "waiter">): Promise<HandOver> {
  const say = sayAway(c, x.id), canStart = sayConfig(c, x.id);
  for (let worker = 0; ; await sleep(200)) {
    const branch = await branchIn(c, x.id, x.worktree), h = await handOver(c, { ...x, branch, head: refOk(x.worktree, `refs/heads/${branch}`) });
    if (h) return h;
    if (!workerLives(c) && !alive(worker) && canStart()) worker = startWorker(c);
    say();
  }
}

/** Where to look when workers die: what was written last, by one that held the lock or by a start that never got it. */
function outputTail(c: Config): string {
  const file = lastOutput(workerLog(c));
  return `its output (${native(file)}) ends:\n${existsSync(file) ? readFileSync(file, "utf8").trim().slice(-2000) : ""}`;
}

/** What the worker decides about `h`; meanwhile its progress on stderr (each new phase, and every progress.intervalSec), and a new worker for one that died. */
async function decision(c: Config, h: HandOver): Promise<Outcome> {
  const every = intervalSecOf(c) * 1000, canStart = sayConfig(c, h.id), state = () => JSON.stringify([pending(c), readPush(c)]);
  let worker = 0, was = "", idle = 0, told = Date.now(), looked = 0, phase = "", full = "";
  for (;; await sleep(200)) {
    // In this order: the worker writes the outcome before it removes the record.
    const now = readHandOver(c, h.id), o = readOutcome(c, h.id);
    if (o && o.head === h.head) return o;
    if (!now) fail(`${h.id} was taken back while it waited for its merge (ticket claim --takeover, ticket release)`);
    if (now.at !== h.at) fail(`${h.id} was handed over anew by another process while this one waited`);
    if (!workerLives(c) && !(worker && alive(worker)) && canStart()) {
      idle = worker && state() === was ? idle + 1 : 0;
      if (idle > 1) fail(`the merge worker ended twice without a decision about ${h.id}; ${outputTail(c)}`);
      was = state();
      worker = startWorker(c);
    }
    if (Date.now() - looked < 1000) continue;
    looked = Date.now();
    const lack = lackHere(c);
    if (lack && lack.since !== full) console.error(`${h.id}: ${lackLine(lack)}`);
    full = lack?.since ?? "";
    // Its own record, and while that is a wait, what the worker does now.
    const pid = workerPid(c), rs = projectProgress(c).filter((x) => x.pid === pid && x.phase !== "starting"), own = rs.find((x) => x.id === h.id || x.ids?.includes(h.id));
    const runs = own && own.phase !== "wait-batch" ? [own] : [...(own ? [own] : []), ...rs.filter((x) => x.phase !== "wait-batch")];
    const is = runs.map((x) => `${x.pid} ${x.phaseStartedAt} ${x.phase}`).join(" ");
    if (!runs.length || (phase === (phase = is) && !(every && looked - told >= every))) continue;
    told = looked;
    for (const x of runs) console.error(`${x === own ? "" : "  now: "}${progressText(x, looked, barsOn(), nameFor(x, h.id))}`);
  }
}

/** For the end of a merge and of a hand-over: what keeps the project's tickets from being tested together, and once what runs after a merge. */
async function sayMore(c: Config, command: string[] | null): Promise<void> {
  const why = noBatches(c, command), about = await aboutVerify(c).catch(() => null); // said the next time: nothing after the outcome changes how the command ends
  if (why) console.log(`  one ticket at a time, tested in its own worktree, not in batches: ${why}`);
  if (about) console.log(about);
}

/** The ticket's status on the board: `cell`, unless it is that already. */
async function boardStatus(c: Config, id: string, cell: string, why: string): Promise<void> {
  if (readBoard(c).rows.find((r) => r.id === id)?.status === cell) return;
  await commitOnBoard(c, `tickets: ${id} ${why}`, statusEdit(c, id, cell, `${cell} — ${why} (${today()})`));
}

/**
 * `ticket merge`: hand the ticket over to the merge worker (src/core/batch.ts) and wait until it is on main; its commits
 * there. What the worker decides otherwise ends it with the exit code a merge always had: the tests' own, 4 (a rebase
 * conflict, left in the worktree to resolve), 9, 124. The worker writes the events.
 */
export async function mergeTicket(c: Config, id: string, W: string, how: HowTested): Promise<{ start: string; end: string }> {
  if (/^⏳ (HANDED OVER|RETURNED)/.test(readBoard(c).rows.find((r) => r.id === id)?.status ?? "")) await boardStatus(c, id, STATUS.doing(holderOf(c, id)), "merging");
  for (;;) {
    const h = await giveOver(c, { id, worktree: W, how, waiter: thisProcess() }), o = await decision(c, h);
    await forget(c, id).catch((e) => {
      if (o.result !== "merged") throw e;
      console.error(`Warning: ${id} is on ${c.branch}, but what the merge worker said of it could not be put away: ${errorLine(e)}`);
    });
    if (o.result === "merged") {
      // The output has most of what the tests said of themselves; the timings come last.
      const log = o.log && existsSync(o.log) ? o.log : null, output = log ? readFileSync(log, "utf8").trimEnd() : "", said = o.said.filter((l) => !output.includes(l));
      for (const l of [...said.slice(0, -1), ...(log ? [output] : []), ...said.slice(-1)]) console.log(l);
      if (log) tidy(log);
      console.log(`Pushed to ${c.branch}: ${gitOk(c.repo, "log", "-1", "--format=%h %s", o.end).trim().slice(0, 90)}${o.batch.length > 1 ? ` (one batch: ${o.batch.join(", ")})` : ""}`);
      await sayMore(c, how.command);
      if (o.note) console.log(`${id}: ${o.note}`);
      if (refAt(W, "HEAD") !== o.end) fail(`${id} is on ${c.branch} as it was handed over (${h.head.slice(0, 10)}), but ${native(W)} has changed since: merge again`);
      return o;
    }
    if (o.timings) console.log(o.timings);
    if (o.reason === "conflict") {
      fetchMainShared(c, W, `NOT pushed to ${c.branch}.`);
      rebaseOnMain(c, W); // stops here, in the middle of the rebase
      console.log(`${c.branch} moved again and the conflict is gone: handed over once more.`);
      continue;
    }
    if (o.log && existsSync(o.log)) console.log(readFileSync(o.log, "utf8").trimEnd());
    throw new ReturnedError(o);
  }
}

/**
 * `ticket hand-over`: the ticket is the worker's from here on; nobody waits. A conflict with main as it is now is found at
 * once (exit 4, as a merge), and so is a red test that its own changes reach (quickTests; not with a command of its own).
 */
export async function handOverTicket(c: Config, id: string, W: string, how: HowTested): Promise<void> {
  fetchMainShared(c, W, `${id} was not handed over.`);
  if (conflictFiles(W, mainAt(c))?.length) rebaseOnMain(c, W);
  const { cache } = mergeTestsOf(c, how.command ?? []), not = `${id} was not handed over`;
  if (cache?.kind === "steps") {
    const p = progress(c, { kind: "test", label: id, id, worktree: W, note: "vixtab ticket hand-over: quick tests" });
    try {
      await quickTests(c, W, cache.steps, git(W, "merge-base", mainRef(c), "HEAD").out.trim(), { timeoutSec: how.timeoutSec, heavy: how.heavy, progress: p, not });
    } catch (e) {
      p.end(resultOfError(e), errorLine(e));
      throw e;
    }
    p.end("ok");
  }
  // The board first: the worker may be done with the ticket before this command ends.
  await boardStatus(c, id, STATUS.handedOver(holderOf(c, id)), "handed over");
  const h = await giveOver(c, { id, worktree: W, how, waiter: null });
  emitEvent(c, "handed-over", id, { branch: h.branch, head: h.head });
  ensureWorker(c);
  const ahead = pending(c).filter((x) => x.id !== id).map((x) => x.id);
  console.log(`${id} is handed over (${h.head.slice(0, 10)}), NOT on ${c.branch} yet: the merge worker tests it${ahead.length ? ` with ${ahead.join(", ")}` : ""}, pushes it and marks it done, or returns it.`);
  await sayMore(c, how.command);
  console.log(`  what came of it: vixtab wait --as ${id} ${id}   (done ${id} | returned ${id} …)`);
}

/** What `ticket finish` did; --json prints it. message: why it stopped (tests-failed, conflict). */
export type FinishResult = {
  result: "merged" | "pushed" | "tests-failed" | "conflict"; id: string; branch: string; commits: FinishCommit[];
  /** tests-failed: whether the branch reached the remote (false: its push was refused, see message). */
  branch_pushed?: boolean;
  /** tests-failed because the test command ran past merge.testTimeout and was stopped (message: "Tests timed out …"). */
  timed_out?: boolean;
  /** tests-failed because the tests came up against their memory cap and wrote no report (message: "Tests did not finish: out of memory …"). */
  out_of_memory?: boolean;
  message?: string;
};
/** Exit codes of ticket finish (2: it could not start — no worktree, uncommitted changes, an empty Answer; 1: other errors). */
export const FINISH_CODES: Record<FinishResult["result"], number> = { merged: 0, pushed: 0, "tests-failed": 3, conflict: 4 };

/** console.log to stderr while `run` runs (--json: stdout carries the JSON alone). */
export async function stdoutToStderr<T>(on: boolean, run: () => Promise<T>): Promise<T> {
  if (!on) return run();
  const log = console.log;
  console.log = (...x: unknown[]) => console.error(...x);
  try {
    return await run();
  } finally {
    console.log = log;
  }
}

/**
 * Push worktree W's HEAD to <remote>/<branch>: a fast-forward, or over a branch tip whose every change HEAD already has (the
 * branch as it was before a rebase onto main). Never over commits that HEAD lacks: those are reported, not replaced.
 */
function pushBranch(c: Config, W: string, branch: string): void {
  const ref = `refs/heads/${branch}`, tracking = `refs/remotes/${c.remote}/${branch}`;
  // --exit-code: 2 = no such branch on the remote, 0 = found.
  const ask = ["ls-remote", "--exit-code", c.remote, ref], notPushed = `Branch ${branch} NOT pushed to ${c.remote}.`;
  const r = gitRemote(W, ...ask);
  if (r.code !== 0 && r.code !== 2) throw remoteFailure(W, ask, r, notPushed);
  let lease: string | null = null;
  if (r.code === 0) {
    gitRemoteOk(W, ["fetch", "-q", c.remote, `+${ref}:${tracking}`], notPushed);
    const tip = refOk(W, tracking);
    if (git(W, "merge-base", "--is-ancestor", tip, "HEAD").code !== 0) {
      const missing = gitOk(W, "cherry", "HEAD", tip).split("\n").filter((l) => l.startsWith("+"));
      if (missing.length) fail(`${c.remote}/${branch} has ${missing.length} commit(s) that the worktree does not have — not replaced`);
      lease = tip;
    }
  }
  gitRemoteOk(W, ["push", "-q", ...(lease ? [`--force-with-lease=${ref}:${lease}`] : []), c.remote, `HEAD:${ref}`], `Branch ${branch} NOT pushed to ${c.remote} (or not confirmed).`);
  console.log(`Pushed branch ${branch} to ${c.remote}${lease ? ` (replacing ${lease.slice(0, 10)}, its changes are in the new tip)` : ""}.`);
}

/**
 * `ticket finish`: what the program that started a headless session runs after the session exits. Default: the steps of
 * `ticket merge`, then those of `ticket done`. pushOnly (--push-branch): the tests (if any) without a rebase, the branch pushed
 * to the remote, then done. Red tests: the branch is pushed anyway, main and the ticket stay as they are. A rebase conflict:
 * the worktree is left mid-rebase for a session that resolves it.
 */
export async function finishTicket(c: Config, id: string, pushOnly: boolean, how: HowTested, toStderr: boolean): Promise<FinishResult> {
  requireConfig(c);
  const W = worktreeOf(c, id), branch = branchOf(c, id);
  if (!existsSync(W)) fail(`no worktree ${native(W)} (claim the ticket first)`, 2);
  const res = (result: FinishResult["result"], commits: FinishCommit[], more: Partial<FinishResult> = {}): FinishResult => ({ result, id, branch, commits, ...more });
  const ownCommits = (head = "HEAD") => commitDetails(W, git(W, "merge-base", mainRef(c), head).out.trim(), head);
  if (rebasing(W)) {
    fetchMain(c);
    const message = `a rebase is still in progress in ${native(W)}: resolve it (git add <files>; GIT_EDITOR=true git rebase --continue), then finish again`;
    console.log(message);
    return res("conflict", ownCommits(`refs/heads/${branch}`), { message });
  }
  await takeBack(c, id, W);
  requireMergeable(W, "the session commits its work before it ends");
  requireAnswer(c, id, W);
  /** Red tests: the branch goes to the remote so a person can look; main and the ticket's status stay as they are. */
  const red = (commits: FinishCommit[], message: string, why?: string): FinishResult => {
    let pushed = true, left = "";
    try {
      pushBranch(c, W, branch);
      emitEvent(c, "pushed", id, { branch, pushed_to: `${c.remote}/${branch}` });
    } catch (e) {
      pushed = false;
      left = ` — the branch was not pushed: ${e instanceof Error ? e.message.split("\n")[0] : e}`;
      console.log(`Warning${left}`);
    }
    return res("tests-failed", commits, { branch_pushed: pushed, message: message + left, ...(why === "timeout" ? { timed_out: true } : why === "out-of-memory" ? { out_of_memory: true } : why === "no-room" ? { no_room: true } : {}) });
  };
  if (pushOnly) {
    fetchMain(c);
    const { test, cache } = mergeTestsOf(c, how.command ?? []);
    if (test.length || cache?.kind === "steps") {
      // No rebase here: VIXTAB_BASE is where the branch leaves main.
      const base = git(W, "merge-base", mainRef(c), "HEAD").out.trim() || refOk(W, "HEAD");
      const timeoutSec = how.timeoutSec;
      const sel = selectionOf(c, W, base, { full: how.full });
      const p = progress(c, { kind: "merge", label: id, worktree: W, note: "finish --push-branch" });
      const ran = await (async () => {
        try {
          return await gateRun(c, W, test, { phase: "pre", base, timeoutSec, toStderr, selection: sel }, "", {
            heavy: how.heavy, progress: p, expectedMs: medianPreMs(c), cache, forced: how.full || !!sel?.forced,
          });
        } catch (e) {
          p.end(resultOfError(e), errorLine(e));
          if (e instanceof NoRoomError) return e;
          throw e;
        }
      })();
      if (ran instanceof NoRoomError) {
        const message = `${ran.message} — branch ${branch} pushed for a look, the ticket stays open. ${FREES}`;
        emitEvent(c, "failed", id, { step: "finish", reason: "no-room", code: ran.code, message });
        return red(ownCommits(), message, "no-room");
      }
      const { code, timedOut, retried, failed, outOfMemory } = ran;
      p.end(timedOut ? "timeout" : code !== 0 ? "fail" : "ok", timedOut ? "timed out" : code !== 0 ? `exit ${code}` : undefined);
      if (code !== 0 || timedOut) {
        const why = timedOut ? "timeout" : outOfMemory && !failed?.length ? "out-of-memory" : "tests-failed";
        const message = `${timedOut ? `Tests timed out after ${fmtLimit(timeoutSec)} (pre)` : why === "out-of-memory" ? `${NO_MEMORY} — ${outOfMemory}` : `Tests failed (exit ${code})`} — branch ${branch} pushed for a look, the ticket stays open.`;
        emitEvent(c, "failed", id, { step: "finish", reason: why, code: timedOut ? TEST_TIMEOUT_EXIT : code, message, ...(retried.length ? { retried } : {}) });
        return red(ownCommits(), message, why);
      }
    }
    pushBranch(c, W, branch);
    emitEvent(c, "pushed", id, { branch, pushed_to: `${c.remote}/${branch}` });
    const commits = ownCommits();
    await doneTicket(c, id, W, branch);
    return res("pushed", commits);
  }
  let on: { start: string; end: string };
  try {
    on = await mergeTicket(c, id, W, how);
  } catch (e) {
    const message = errorLine(e), why = e instanceof ReturnedError ? e.outcome.reason : null;
    if (e instanceof ConflictError) return res("conflict", ownCommits(`refs/heads/${branch}`), { message });
    if (why === "tests-failed" || why === "timeout" || why === "out-of-memory") return red(ownCommits(), message, why);
    throw e;
  }
  // The SHAs as they are on main, read before done removes the worktree.
  const commits = commitDetails(W, on.start, on.end);
  await doneTicket(c, id, W);
  return res("merged", commits);
}
