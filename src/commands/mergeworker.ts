// vixtab ticket merge --background: the project's merge worker (src/core/batch.ts), with what it does to a ticket nobody waits
// for: the steps of ticket done, or its board status and its headless session when it comes back.
import { mergeWork } from "../core/batch.ts";
import { dropLog } from "../core/bglog.ts";
import { STATUS } from "../core/board.ts";
import { commitOnBoard } from "../core/boardstore.ts";
import { holderOf, statusEdit } from "../core/claims.ts";
import type { Config } from "../core/config.ts";
import { type HandOver, type Returned, WORKER_LOCK, readOutcome, returnKey, startWorker, workWaits, workerLog } from "../core/handover.ts";
import { runOf } from "../core/headless-runs.ts";
import { LongRun } from "../core/longrun.ts";
import { native, sleep, today } from "../core/util.ts";
import { RUN_ENV } from "../core/verifystate.ts";
import { lastSessionHeadless, resumeHeadless, resumeOptions, resumePrompt } from "./session.ts";
import { doneTicket } from "./ticketdone.ts";

/** How long a headless run that handed its ticket over may take to end its turn. */
const TURN_END_MS = 60_000;

/** The ticket's headless session goes on with what came back; not again for the same reason: then the orchestrator decides. */
async function resumeReturned(c: Config, h: HandOver, o: Returned): Promise<void> {
  let r = lastSessionHeadless(c, h.id);
  if (!r?.sessionId) return;
  if (h.before === returnKey(o)) return void console.log(`${h.id} came back for the same reason as the last time: its headless session is not resumed (vixtab session resume ${h.id})`);
  for (const until = Date.now() + TURN_END_MS; r.alive && !r.waiting && Date.now() < until; ) {
    await sleep(500);
    r = runOf(c, h.id) ?? r;
  }
  try {
    if (r.alive) throw new Error(`its run ${r.run} has not ended`);
    const text = `${o.message.split("\n")[0]}${o.log ? `\nIts output: ${native(o.log)}` : ""}`;
    for (const l of await resumeHeadless(c, h.id, resumePrompt(c, h.id, "returned", { answer: text, worktree: native(h.worktree) }), "returned", resumeOptions(c))) console.log(l);
  } catch (e) {
    console.log(`The headless session of ${h.id} was not resumed: ${e instanceof Error ? e.message : e} — later: vixtab session resume ${h.id}`);
  }
}

/** Until nothing is handed over, or a new worker has taken over; nothing when another worker lives (it looks again after its last batch). */
export async function mergeWorker(c: Config): Promise<void> {
  // The session or merge it was started from is not what it works for.
  for (const k of RUN_ENV) delete process.env[k];
  const run = new LongRun(c, { lock: WORKER_LOCK, note: "vixtab ticket merge --background", log: workerLog(c), start: (env) => startWorker(c, env) }), resumes: Promise<void>[] = [];
  do {
    if (!(await run.take())) break;
    try {
      await mergeWork(c, {
        done: (id, W) => doneTicket(c, id, W, undefined, false, true),
        returned: async (h, o) => {
          // It may be told late (a full drive): whoever has taken the ticket up meanwhile, or given it back, has said something newer.
          const who = holderOf(c, h.id), cell = STATUS.returned(who), stands = () => readOutcome(c, h.id)?.at === o.at;
          await commitOnBoard(c, `tickets: ${h.id} returned`, (read) => (stands() ? statusEdit(c, h.id, cell, `${cell} — ${o.message.split("\n")[0]} (${today()})`)(read) : null));
          if (stands()) resumes.push(resumeReturned(c, h, o));
        },
      }, run);
    } finally {
      run.release();
    }
  } while (!run.over && workWaits(c)); // handed over between its last look and the release
  dropLog(); // the lock was never its own
  await Promise.all(resumes);
}
