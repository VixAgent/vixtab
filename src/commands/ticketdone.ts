// The steps of `vixtab ticket done`, which `ticket finish` runs after its merge. Only a legacy board's done pushes to main:
// it loads the merge code (mainline.ts) then.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER, STATUS } from "../core/board.ts";
import { commitOnBoard, isLegacy, ticketFile, writeStatusIn } from "../core/boardstore.ts";
import { holderOf, statusEdit, unmergedCommits } from "../core/claims.ts";
import { type Config, branchOf, claimDir, mainRef } from "../core/config.ts";
import { emitEvent } from "../core/events.ts";
import { forgetAll, readOutcome, readRuns } from "../core/handover.ts";
import { ConflictError } from "../core/maingit.ts";
import { ownLack } from "../core/room.ts";
import { NETWORK_EXIT, git, gitOk, gitRemote, refAt, remoteFailure, unreachable } from "../core/run.ts";
import { type Leftover, isWorktree, removeWorktree } from "../core/ticketwt.ts";
import { VixError, fail, native, nowIso, today, writeAtomic } from "../core/util.ts";

export function requireAnswer(c: Config, id: string, W: string): void {
  const tf = ticketFile(c, id, W);
  if (tf && readFileSync(tf, "utf8").includes(ANSWER_PLACEHOLDER))
    fail(`## Answer in the ticket is still empty — write commits, tests and notes in ${native(tf)}${isLegacy(c) ? ", commit" : ""}, then run done`, 2);
}

/** A failed merge (or push of done) as a failed event (with `more`'s fields), then the error goes on. again: the caller does it once more after such an error, so nothing has failed yet. */
export async function reportingFailure<T>(c: Config, id: string, step: string, run: () => Promise<T>, more: () => Record<string, unknown> = () => ({}), again: (e: unknown) => boolean = () => false): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (again(e)) throw e;
    const message = e instanceof Error ? e.message : String(e);
    const code = e instanceof VixError ? e.code : 1;
    const reason = /^Rebase conflict/.test(message)
      ? "conflict"
      : /^Tests failed/.test(message)
        ? "tests-failed"
        : /^Tests timed out/.test(message)
          ? "timeout"
          : /^Tests did not finish: out of memory/.test(message)
            ? "out-of-memory"
            : code === NETWORK_EXIT
              ? "network"
              : "error";
    const files = e instanceof ConflictError ? { files: e.files } : {};
    emitEvent(c, "failed", id, { step, reason, code, message: message.split("\n")[0], ...files, ...more() });
    throw e;
  }
}

/**
 * The steps of `ticket done` (its checks of the worktree and the Answer are the caller's): ✅ DONE on the board, the worktree
 * and its branch removed, the done marker and event. `pushedBranch`: the work went to that branch on the remote, not to main
 * (ticket finish --push-branch) — the status is written without a push to main and without the merged check.
 * Otherwise main is fetched and the branch's head must be on it (every commit merged); a fetch that fails or a commit that
 * is not on main stops done (`leaveBusy`: removeWorktree), unless `force`: then the ticket is marked done without a push and its branch is kept.
 */
export async function doneTicket(c: Config, id: string, W: string, pushedBranch?: string, force = false, leaveBusy = false): Promise<void> {
  const legacy = isLegacy(c);
  const who = holderOf(c, id), branch = branchOf(c, id);
  let notMerged = pushedBranch ? `, branch \`${pushedBranch}\` pushed, not merged` : "";
  if (!pushedBranch) {
    // Done a second time after the first was killed half way: the worktree, and maybe its branch, are gone already.
    const own = isWorktree(c, W), left = own || !!refAt(c.repo, `refs/heads/${branch}`);
    const lacking = () => (!left ? [] : own ? unmergedCommits(c, W) : unmergedCommits(c, c.repo, `refs/heads/${branch}`));
    // The merge worker has pushed it a moment ago: main as it is known here has it. Only when it has not, the remote is asked.
    const pushed = leaveBusy && !lacking().length;
    const fetch = ["fetch", "-q", c.remote, c.branch], f = pushed ? { code: 0, out: "", err: "" } : gitRemote(c.repo, ...fetch);
    if (f.code !== 0 && !force) {
      const after = `${id} is NOT done: whether branch ${branch} is on ${mainRef(c)} cannot be checked. Run done again${unreachable(f) ? ` when ${c.remote} can be reached` : ""} (--force marks it done without the check, and keeps the branch).`;
      await reportingFailure(c, id, "done", () => Promise.reject(remoteFailure(c.repo, fetch, f, after)));
    }
    const missing = f.code !== 0 ? null : pushed ? [] : lacking();
    if (missing?.length && !force) {
      const list = missing.slice(0, 5).join("; ") + (missing.length > 5 ? "; …" : "");
      fail(`${id} is not merged: branch ${branch} has ${missing.length} commit(s) that are not on ${mainRef(c)} (${list}). Run vixtab ticket merge ${id} first — done never pushes untested code (--force marks it done anyway, without a push, and keeps the branch).`, 2);
    }
    if (missing === null || missing.length) {
      notMerged = `, done --force: branch \`${branch}\` ${missing ? `not on ${mainRef(c)}` : "not checked"}, kept`;
      console.log(`--force: ${id} is marked done without a push; branch ${branch} is kept${missing ? ` (${missing.length} commit(s) not on ${mainRef(c)})` : ` (${mainRef(c)} could not be fetched)`}.`);
    }
  }
  /** The merge worker waits for room and does it all once more. */
  const waits = (e: unknown) => leaveBusy && !!ownLack(e, c.home);
  const line = `${STATUS.done(who)} — session **${who}**${notMerged} (${today()})`;
  // Private board (or nothing to push): ✅ DONE, and the session's Answer still uncommitted there, under the "board" lock only.
  // The code is already on main (checked above), so done never waits in line behind the merges for a push that does nothing.
  if (notMerged || !legacy) await reportingFailure(c, id, "done", () => commitOnBoard(c, `tickets: ${id} done`, statusEdit(c, id, STATUS.done(who), line)), undefined, waits);
  else {
    // Legacy board: the status cells ride on the worktree branch, written after its rebase, pushed under the merge lock.
    const { pushStatus } = await import("../core/mainline.ts");
    await reportingFailure(c, id, "done", () =>
      pushStatus(c, W, () => {
        const files = writeStatusIn(c, W, id, STATUS.done(who), line);
        if (!files.length) return;
        gitOk(W, "add", "--", ...files);
        git(W, "commit", "-q", "-m", `tickets: ${id} done`);
      }), undefined, waits);
  }
  // The done marker is written LAST, once the worktree is gone (or its removal failed): `vixtab wait` reports "done" from it
  // and the orchestrator then closes this session's tab, so nothing may still be running here at that point. The done
  // event follows the marker, for the same reason.
  // A folder that could not be deleted completely does not stop done (the ticket IS done): the event says what stayed.
  let leftover: Leftover | null = null;
  try {
    leftover = await removeWorktree(c, W, id, !pushedBranch && !!notMerged, undefined, leaveBusy);
    if (readOutcome(c, id) || readRuns(c).some((r) => [...r.tickets, ...(r.hid ?? [])].includes(id))) await forgetAll(c, id);
  } finally {
    writeAtomic(join(claimDir(c, id), "done"), nowIso() + "\n"); // whole or not there: it is what says that all this was done
    emitEvent(c, "done", id, { session: who, ...(leftover ? { leftover } : {}) });
  }
}
