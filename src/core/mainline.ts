// Writing to the main branch. Every write goes through the "merge-main" lock, so sessions never rebase and push at once.
// The lock is taken in arrival order (a queue, see locks.ts): a merge that waits is never overtaken by later ones.
//  - pushFromWorktree: rebase a ticket branch on main, optionally run tests, push; then, still under the lock, `afterPush`
//    (ticket merge's merged event). With a test command the tests run first WITHOUT the lock (the pre phase: merges of
//    several tickets test at once); under the lock they run again only when main or the branch moved meanwhile. On a legacy board, ticket done writes the status cells into the worktree by
//    `afterRebase`, AFTER the rebase, so two tickets finished at the same moment never conflict on adjacent board rows.
//    Ticket done on a private board does not come here: its code is already on main (checked), so it only edits the board.
//  - commitOnMain: legacy-board edits (new ticket, question, answer, release) and `board migrate`'s removal of a legacy board,
//    committed straight onto main with git plumbing and a temporary index: no checkout at all, fast even in huge repositories.
// Every git step checks its exit status. Fetch and push try again while the remote cannot be reached (gitRemote); a step that
// still fails stops the command with the git command and its message (exit NETWORK_EXIT when the remote was unreachable),
// and the lock is released on the way out.
// Each run of a merge's test command (gateTests) first waits for a heavy slot of the machine (merge.heavy, src/core/heavy.ts),
// so a burst of finished tickets of every project does not start more test runs than the machine holds; it runs at low CPU
// priority, capped by merge.mem when set. The locked phase is the project's critical path: its tests take a reserved slot at
// once (merge.lockedSlot) and run at normal priority (merge.lockedPriority). The line for the lock: src/core/mergequeue.ts.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setPriority, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { platform } from "../platform/index.ts";
import { type Config, mainRef } from "./config.ts";
import { type HeavyRelease, SLOT_ENV, inheritedSlot, slotMarker, takeHeavySlot, takeLockedSlot } from "./heavy.ts";
import { Locks } from "./locks.ts";
import { BOARD_EDIT, MERGE_LOCK, type QueueInfo, SHORT_HOLD_MS, expectedLockedMs, newQueueInfo, recordLockedRun, takeMergeLock } from "./mergequeue.ts";
import { type RunBox, git, gitOk, gitRemote, gitRemoteOk, remoteFailure, run, runBounded, unreachable, withPipefail } from "./run.ts";
import { IS_WIN, VixError, fail, fmtLimit, fmtMB, fmtSec, native, parseDurationSec } from "./util.ts";

export const locksOf = (c: Config) => new Locks(c.locks);
/** One fetch of main, its result for the caller to check (doctor, wait): no retries. */
export const fetchMain = (c: Config) => git(c.repo, "fetch", "-q", c.remote, c.branch);
/** Fetch main, trying again while the remote cannot be reached; throws when it still fails (NETWORK_EXIT when unreachable). */
export const fetchMainOk = (c: Config, cwd = c.repo, after = "") => void gitRemoteOk(cwd, ["fetch", "-q", c.remote, c.branch], after);

/** A rebase stopped half way in worktree W (a conflict): git's rebase-merge or rebase-apply folder is there. */
export const rebasing = (W: string) =>
  ["rebase-merge", "rebase-apply"].some((p) => {
    const at = git(W, "rev-parse", "--git-path", p).out.trim();
    return !!at && existsSync(isAbsolute(at) ? at : join(W, at));
  });

/** Exit code of a merge whose test command ran past its time limit (merge.testTimeout): it was stopped, nothing was pushed. */
export const TEST_TIMEOUT_EXIT = 124;

/** How long each step of a merge took, in ms; null = the step did not run. */
export type MergeTimings = {
  start: number;
  /** Waiting for a heavy slot of the machine, both phases together; not part of pre and locked. null: no slot asked for. */
  waitSlot: number | null;
  /** The phase before the lock: fetch, rebase, tests. */
  pre: number | null;
  waitLock: number | null;
  /** The re-test under the lock (rebase, tests); null with lockedSkipped when main and the branch had not moved. */
  locked: number | null;
  lockedSkipped: boolean;
  push: number | null;
  total: number | null;
};
export const newTimings = (): MergeTimings => ({ start: Date.now(), waitSlot: null, pre: null, waitLock: null, locked: null, lockedSkipped: false, push: null, total: null });
/** The timings in whole seconds, for the merged / failed event. */
export const timingSeconds = (t: MergeTimings) => {
  const s = (ms: number | null) => (ms === null ? null : Math.round(ms / 1000));
  return { waitSlot: s(t.waitSlot), pre: s(t.pre), waitLock: s(t.waitLock), locked: s(t.locked), push: s(t.push), total: s(t.total ?? Date.now() - t.start) };
};
/**
 * One line: "merge timings: wait-slot 1m10s, tests-pre 12m04s, wait-lock 3m12s, tests-locked skipped (main unchanged),
 * push 4s, total 16m32s".
 */
export function timingsLine(t: MergeTimings): string {
  const f = (ms: number) => fmtSec(ms / 1000), out: string[] = [];
  if (t.waitSlot !== null) out.push(`wait-slot ${f(t.waitSlot)}`);
  if (t.pre !== null) out.push(`tests-pre ${f(t.pre)}`);
  if (t.waitLock !== null) out.push(`wait-lock ${f(t.waitLock)}`);
  if (t.lockedSkipped) out.push("tests-locked skipped (main unchanged)");
  else if (t.locked !== null) out.push(`tests-locked ${f(t.locked)}`);
  if (t.push !== null) out.push(`push ${f(t.push)}`);
  out.push(`total ${f(t.total ?? Date.now() - t.start)}`);
  return `merge timings: ${out.join(", ")}`;
}

/** One run of a merge's test command: where, in which phase, on top of which main commit. */
export type TestRun = {
  phase: "pre" | "locked";
  /** The main commit the worktree was just rebased on (VIXTAB_BASE; VIXTAB_CHANGED_FILES lists the changes against it). */
  base: string;
  /** The commit that passed the pre phase, when the locked phase tests again (VIXTAB_TESTED). */
  tested?: string;
  timeoutSec: number;
  toStderr?: boolean;
  /** VIXTAB_HEAVY_SLOT for the command: the slot this run holds (otherwise the variable passes through as it is). */
  slot?: string;
  /** Low priority and the memory cap of the run, for its final command line (testBox). */
  box?: (cmd: string[]) => RunBox;
};

/**
 * The file that lists, one per line, the files the branch changes against `base` (added, modified, deleted; a renamed file
 * as its old and its new path). It lives in the worktree's own git folder, outside the tracked tree; each run rewrites it.
 */
export function changedFilesList(W: string, base: string): string {
  const file = gitOk(W, "rev-parse", "--path-format=absolute", "--git-path", "vixtab/changed-files").trim();
  const names = gitOk(W, "diff", "--name-only", "--no-renames", "-z", `${base}...HEAD`).split("\0").filter(Boolean);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, names.map((n) => `${n}\n`).join(""));
  return file;
}

/**
 * The file a pre run may write the expected length of its locked re-run into (VIXTAB_LOCKED_ESTIMATE): a duration such as
 * 15, 15s, 2m. In the worktree's own git folder, removed before each pre run.
 */
const estimateFile = (W: string) => gitOk(W, "rev-parse", "--path-format=absolute", "--git-path", "vixtab/locked-estimate").trim();
/** What the last pre run declared about its locked re-run, in ms; null: nothing (or not a duration). */
export function declaredEstimateMs(W: string): number | null {
  try {
    const sec = parseDurationSec(readFileSync(estimateFile(W), "utf8").trim());
    return sec === null ? null : sec * 1000;
  } catch {
    return null;
  }
}

/**
 * Run the test command once, in worktree W, with VIXTAB_PHASE, VIXTAB_BASE, VIXTAB_TESTED and VIXTAB_CHANGED_FILES set (so a
 * project's gate can test less), within the time limit. The one place a merge runs its tests. A pre run also gets
 * VIXTAB_LOCKED_ESTIMATE: a file where it may say how long its run under the lock would take (the merge line's order).
 */
export async function runTestCommand(W: string, test: string[], r: TestRun): Promise<{ code: number; timedOut: boolean }> {
  const env: Record<string, string | undefined> = {
    ...process.env, VIXTAB_PHASE: r.phase, VIXTAB_BASE: r.base, VIXTAB_TESTED: r.tested, VIXTAB_CHANGED_FILES: changedFilesList(W, r.base),
  };
  if (!r.tested) delete env.VIXTAB_TESTED;
  delete env.VIXTAB_LOCKED_ESTIMATE;
  if (r.phase === "pre") {
    const f = estimateFile(W);
    rmSync(f, { force: true });
    env.VIXTAB_LOCKED_ESTIMATE = f;
  }
  if (r.slot) env[SLOT_ENV] = r.slot;
  const cmd = withPipefail(test);
  return runBounded(cmd, W, env, !!r.toStderr, r.timeoutSec * 1000, r.box?.(cmd));
}

let boxes = 0;
/**
 * How a merge's test command `cmd` is held besides its slot: low CPU priority (unless `low` is false: the locked phase with
 * merge.lockedPriority "normal"); with merge.mem a memory cap by heavy.cap's mechanism (as vixtab heavy). Linux: the cap's
 * wrappers or nice, which exec the command (its process group, which the timeout stops, stays the same); not low: no nice.
 * Windows: the started process gets BELOW_NORMAL, or NORMAL when not low (what it starts inherits it) and, with a cap, a job
 * object with that memory limit, which the timeout terminates before the tree kill.
 */
export function testBox(c: Config, cmd: string[], low = true): RunBox {
  const capMB = c.merge.memMB;
  if (!IS_WIN) {
    if (capMB) return { argv: platform.cappedArgv(cmd, capMB, c.heavy.cap, low) ?? cmd };
    return low && Bun.which("nice") ? { argv: ["nice", "-n", "10", ...cmd] } : {};
  }
  const job = `Local\\vixtab-merge-tests-${process.pid}-${++boxes}`;
  return {
    started: (pid) => {
      try {
        setPriority(pid, low ? 10 : 0);
      } catch {} // ended already
      if (capMB && !platform.contain(pid, job, capMB)) console.error(`  vixtab: the tests could not be put in a job object — not capped at ${fmtMB(capMB)}`);
    },
    stop: (pid) => void (capMB && platform.stopGroup(pid, job, true)),
  };
}

/**
 * One run of a merge's test command (pre or locked phase, or ticket finish --push-branch): with `heavy`, first a heavy slot of
 * the machine — none when this merge runs inside a run that holds one (VIXTAB_HEAVY_SLOT) — held until the run ends, red,
 * timed out or thrown. Waiting prints one line with the reason. `lockHeld` (the locked phase, holding "merge-main"): a
 * reserved slot taken at once (merge.lockedSlot; false: it waits for a shared one holding the lock) and normal CPU priority
 * (merge.lockedPriority). The slot's admission counts the run at merge.mem, else heavy.mem. waitedMs: how long it waited,
 * null when it did not wait for a shared slot.
 */
export async function gateTests(
  c: Config,
  W: string,
  test: string[],
  r: TestRun,
  o: { heavy: boolean; lockHeld?: boolean },
): Promise<{ code: number; timedOut: boolean; waitedMs: number | null }> {
  let release: HeavyRelease | null = null, waitedMs: number | null = null;
  const inside = o.heavy ? inheritedSlot() : null;
  if (inside) console.log(`   inside heavy slot ${inside}, held by the run that started this merge: no second slot`);
  else if (o.heavy && o.lockHeld && c.merge.lockedSlot) {
    release = takeLockedSlot(c, { capMB: c.merge.memMB ?? c.heavy.memMB, note: `merge tests (${r.phase}, holding ${MERGE_LOCK}) in ${basename(W)}: ${withPipefail(test).join(" ")}`.slice(0, 160) });
    console.log(`   reserved slot ${release.slot} (the merge lock's holder does not wait for the shared slots)`);
  } else if (o.heavy) {
    const t0 = Date.now();
    let told = false;
    release = await takeHeavySlot(c, {
      capMB: c.merge.memMB ?? c.heavy.memMB,
      note: `merge tests (${r.phase}) in ${basename(W)}: ${withPipefail(test).join(" ")}`.slice(0, 160),
      onWait: (reason) => {
        if (told) return;
        told = true;
        console.log(
          o.lockHeld
            ? `== Waiting for a heavy slot of this machine, holding the merge lock "merge-main" (later merges of this project wait behind it): ${reason}`
            : `== Waiting for a heavy slot of this machine (no lock held): ${reason}`,
        );
      },
    });
    waitedMs = Date.now() - t0;
  }
  try {
    const low = !(o.lockHeld && c.merge.lockedPriority === "normal");
    const box = (cmd: string[]) => testBox(c, cmd, low);
    return { ...(await runTestCommand(W, test, { ...r, slot: release ? slotMarker(release.slot) : r.slot, box })), waitedMs };
  } finally {
    release?.();
  }
}

/** gateTests for a merge: red tests or a timeout stop it, nothing pushed. The slot wait goes into t.waitSlot. */
async function mergeTests(c: Config, W: string, test: string[], r: TestRun, why: string, t: MergeTimings, o: { heavy: boolean; lockHeld?: boolean }): Promise<void> {
  console.log(`== Tests (${r.phase}: ${why}): ${withPipefail(test).join(" ")}`);
  const { code, timedOut, waitedMs } = await gateTests(c, W, test, r, o);
  if (waitedMs !== null) t.waitSlot = (t.waitSlot ?? 0) + waitedMs;
  if (timedOut) fail(`Tests timed out after ${fmtLimit(r.timeoutSec)} (${r.phase}) — NOT pushed to ${c.branch}.`, TEST_TIMEOUT_EXIT);
  if (code !== 0) fail(`Tests failed (exit ${code}) — NOT pushed to ${c.branch}.`, code);
}

/** A rebase conflict (exit 4): `files` are the conflicting files, for the failed event. */
export class ConflictError extends VixError {
  constructor(message: string, public files: string[]) {
    super(message, 4);
  }
}

/** Rebase worktree W on main as fetched; a conflict stops the merge (exit 4) with the worktree mid-rebase. Returns main's sha. */
function rebaseOnMain(c: Config, W: string): string {
  const rebase = git(W, "rebase", "-q", mainRef(c));
  if (rebase.code !== 0) {
    if (rebasing(W)) {
      const files = git(W, "diff", "--name-only", "--diff-filter=U").out.split("\n").map((l) => l.trim()).filter(Boolean);
      const shown = files.length ? ` in ${files.slice(0, 10).join(", ")}${files.length > 10 ? ` and ${files.length - 10} more` : ""}` : "";
      throw new ConflictError(`Rebase conflict${shown}. Resolve it in ${native(W)} (git add <files>; GIT_EDITOR=true git rebase --continue), then run merge again.`, files);
    }
    fail(`git rebase -q ${mainRef(c)} (in ${W}) failed — NOT pushed to ${c.branch}:\n${(rebase.err || rebase.out).trim()}`);
  }
  return gitOk(W, "rev-parse", mainRef(c)).trim();
}

/**
 * Fetch main while other fetches in this repository may run (another merge's pre phase or its conflict watch, wait, doctor):
 * one of them may hold the lock file of the remote-tracking ref for a moment — tried again a few times.
 */
function fetchMainShared(c: Config, W: string, after: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      return fetchMainOk(c, W, after);
    } catch (e) {
      if (attempt >= 6 || !(e instanceof VixError) || !/cannot lock ref|\.lock'?: File exists/i.test(e.message)) throw e;
      Bun.sleepSync(250 * attempt);
    }
  }
}

export type PushHooks = {
  /** Runs after the rebase that is pushed (the one under the lock), never after the pre phase's. */
  afterRebase?: () => void;
  afterPush?: () => unknown;
  testsToStderr?: boolean;
  /** Test before taking the lock (default: the config's merge.pre). Without a test command there is no pre phase. */
  pre?: boolean;
  /** Time limit of each test run in seconds, 0 = none (default: the config's merge.testTimeout). */
  timeoutSec?: number;
  /** Each test run waits for a heavy slot of the machine (default: the config's merge.heavy; --no-heavy: false). */
  heavy?: boolean;
  /** Filled in as the merge goes (also when it fails), for the caller's timings line and events. */
  timings?: MergeTimings;
  /** Filled in while the merge waits in line for the lock (also when it fails), for the caller's events. */
  queue?: QueueInfo;
};

/**
 * Rebase worktree W's branch on main, test, push to main. With a test command, in 2 phases:
 *  - pre, without the lock: fetch, rebase, tests. Red ⇒ stop, the lock is never taken. Merges of several tickets test at once.
 *  - in line for "merge-main" (mergequeue.ts: shortest expected locked run first, with aging; leaves the line on a conflict
 *    with a main that moved meanwhile — exit 4, the lock never taken).
 *  - locked, under "merge-main": fetch again. Main still the commit the tests ran on and HEAD still the tested commit ⇒ push
 *    at once. Otherwise rebase on the new main and test again, under the lock (red ⇒ not pushed).
 * So the commit pushed has always passed the test command on top of the exact main it is pushed onto. Without a test command,
 * or with pre = false: the locked phase alone (fetch, rebase, afterRebase, tests, push), as before.
 */
export async function pushFromWorktree(c: Config, W: string, test: string[] = [], hooks: PushHooks = {}): Promise<void> {
  const t = hooks.timings ?? newTimings(), info = hooks.queue ?? newQueueInfo();
  const timeoutSec = hooks.timeoutSec ?? c.merge.testTimeoutSec, toStderr = hooks.testsToStderr;
  const heavy = hooks.heavy ?? c.merge.heavy;
  const notPushed = `NOT pushed to ${c.branch}: nothing was merged. Run the command again when ${c.remote} can be reached.`;
  let tested: { base: string; head: string } | null = null;
  // A phase's time without its wait for a heavy slot (that is t.waitSlot).
  const phaseMs = (t0: number, slotBefore: number) => Date.now() - t0 - ((t.waitSlot ?? 0) - slotBefore);
  try {
    if (test.length && (hooks.pre ?? c.merge.pre)) {
      const t0 = Date.now(), w0 = t.waitSlot ?? 0;
      try {
        fetchMainShared(c, W, notPushed);
        const base = rebaseOnMain(c, W);
        await mergeTests(c, W, test, { phase: "pre", base, timeoutSec, toStderr }, `before the merge lock, on ${base.slice(0, 10)}`, t, { heavy });
        tested = { base, head: gitOk(W, "rev-parse", "HEAD").trim() };
      } finally {
        t.pre = phaseMs(t0, w0);
      }
    }
    // The locked run this merge expects: what its pre run declared, else as long as the pre phase took; without a pre phase
    // the recent median; without tests, a few seconds.
    const expectMs = !test.length ? SHORT_HOLD_MS : tested ? (declaredEstimateMs(W) ?? t.pre!) : expectedLockedMs(c);
    const t1 = Date.now();
    let release: () => void;
    try {
      release = await takeMergeLock(c, W, {
        note: `merge ${native(W)}`,
        expectMs,
        base: tested?.base ?? (git(W, "rev-parse", "-q", "--verify", `${mainRef(c)}^{commit}`).out.trim() || null),
        tested: tested?.base ?? null,
        info,
        rebase: () => rebaseOnMain(c, W),
      });
    } finally {
      t.waitLock = Date.now() - t1; // also when it left the line on a conflict
    }
    const held = Date.now(), L = locksOf(c);
    let testsRan = false;
    try {
      L.setStatus(MERGE_LOCK, "fetching main");
      fetchMainShared(c, W, notPushed);
      const main = gitOk(W, "rev-parse", mainRef(c)).trim(), head = gitOk(W, "rev-parse", "HEAD").trim();
      if (tested && main === tested.base && head === tested.head) {
        t.lockedSkipped = true;
        console.log(`${c.branch} is still ${main.slice(0, 10)}, the commit the tests ran on — pushing without a second run.`);
        hooks.afterRebase?.();
      } else {
        const t2 = Date.now(), w2 = t.waitSlot ?? 0;
        try {
          L.setStatus(MERGE_LOCK, `rebasing on ${c.branch}`);
          const base = rebaseOnMain(c, W);
          hooks.afterRebase?.();
          if (test.length) {
            const why = tested
              ? `${tested.base === base ? "the branch" : c.branch} moved since the pre run, on ${base.slice(0, 10)}`
              : `under the merge lock, on ${base.slice(0, 10)}`;
            L.setStatus(MERGE_LOCK, `tests under the lock (${why})`);
            testsRan = true;
            await mergeTests(c, W, test, { phase: "locked", base, tested: tested?.head, timeoutSec, toStderr }, why, t, { heavy, lockHeld: true });
          }
        } finally {
          if (test.length) t.locked = phaseMs(t2, w2);
        }
      }
      L.setStatus(MERGE_LOCK, "pushing");
      const t3 = Date.now();
      gitRemoteOk(W, ["push", "-q", c.remote, `HEAD:${c.branch}`], `NOT pushed to ${c.branch} (or not confirmed): run the command again.`);
      t.push = Date.now() - t3;
      console.log(`Pushed to ${c.branch}: ${gitOk(W, "log", "-1", "--format=%h %s").trim().slice(0, 90)}`);
      t.total = Date.now() - t.start;
      await hooks.afterPush?.();
    } finally {
      recordLockedRun(c, { at: new Date(held).toISOString(), holdMs: Date.now() - held, lockedMs: testsRan ? t.locked : null, pushOnly: t.lockedSkipped });
      release();
    }
  } finally {
    t.total ??= Date.now() - t.start;
  }
}

/** Reads files on main at `base` and returns the new contents of the files it changes (path → text, null deletes), or null. */
export type MainEdit = (read: (path: string) => string | null, base: string) => Record<string, string | null> | null;

/**
 * Commit file edits directly on top of main (remote) and push, under the "merge-main" lock (in line with the merges). `edit` receives a reader for
 * files on main (and main's commit) and returns the new contents of the files it changes (path → text, or null to delete it),
 * or null to do nothing. It runs again when the push is rejected (someone pushed without the lock).
 */
export async function commitOnMain(c: Config, message: string, edit: MainEdit): Promise<string | null> {
  const release = await locksOf(c).take(MERGE_LOCK, Infinity, message.slice(0, 80), { queue: true, expect: BOARD_EDIT });
  try {
    return commitOnMainHeld(c, message, edit);
  } finally {
    release();
  }
}

/** commitOnMain for a caller that already holds the "merge-main" lock. */
export function commitOnMainHeld(c: Config, message: string, edit: MainEdit): string | null {
  const tmp = mkdtempSync(join(tmpdir(), "vixtab-index-"));
  try {
    for (let attempt = 1; ; attempt++) {
      fetchMainOk(c, c.repo, `NOT committed on ${c.branch}: ${message}`);
      const base = gitOk(c.repo, "rev-parse", mainRef(c)).trim();
      const read = (p: string) => {
        const r = git(c.repo, "show", `${base}:${p}`);
        return r.code === 0 ? r.out : null;
      };
      const files = edit(read, base);
      if (!files || !Object.keys(files).length) return null;
      const env = { ...process.env, GIT_INDEX_FILE: join(tmp, `index-${attempt}`) };
      const g = (...a: string[]) => {
        const r = run(["git", ...a], c.repo, env);
        if (r.code !== 0) throw new VixError(`git ${a.join(" ")} failed:\n${(r.err || r.out).trim()}`);
        return r.out.trim();
      };
      g("read-tree", base);
      for (const [path, text] of Object.entries(files)) {
        if (text === null) {
          g("update-index", "--force-remove", "--", path);
          continue;
        }
        const blob = Bun.spawnSync(["git", "hash-object", "-w", "--stdin", "--path", path], { cwd: c.repo, stdin: Buffer.from(text) });
        if (blob.exitCode !== 0) fail(`git hash-object failed for ${path}`);
        g("update-index", "--add", "--cacheinfo", `100644,${blob.stdout.toString().trim()},${path}`);
      }
      const tree = g("write-tree");
      if (tree === g("rev-parse", `${base}^{tree}`)) return null;
      const commit = g("commit-tree", tree, "-p", base, "-m", message);
      const args = ["push", "-q", c.remote, `${commit}:refs/heads/${c.branch}`];
      const push = gitRemote(c.repo, ...args);
      if (push.code === 0) {
        git(c.repo, "fetch", "-q", c.remote, c.branch);
        return commit;
      }
      if (unreachable(push)) throw remoteFailure(c.repo, args, push, `NOT committed on ${c.branch}: ${message}`);
      if (attempt >= 3) fail(`push to ${c.branch} rejected 3 times:\n${push.err.trim()}`);
      // Someone pushed without the lock (a human, CI): rebuild on the new main.
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
