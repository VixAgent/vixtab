// vixtab events — the machine-readable log of ticket and session changes (<home>/events.jsonl, see core/events.ts).
import { has, parseArgs, str } from "../core/args.ts";
import { loadConfig } from "../core/config.ts";
import { EventTail, type VixEvent } from "../core/events.ts";
import type { QueueInfo } from "../core/mergequeue.ts";
import { fail, sleep } from "../core/util.ts";

export const HELP = `vixtab events [--since <seq>] [--follow] [--json]

Every change of a ticket or session, one per line, from <home>/events.jsonl: { seq, at, type, id, … }. seq grows by 1.
  claimed          ticket claim: session, branch, worktree, takeover
  session_started  a session runs for <id>: session_id, model, mode (tab or headless), label, pid
  ask              ticket ask: question (its number), session, text
  answered         ticket answer: question (the number answered), text
  merged           ticket merge put the branch on main: branch, commits ([{ sha, title }], SHAs after the rebase), pushed_to,
                   timings ({ waitSlot, pre, waitLock, locked, push, total } in seconds, null for a step that did not
                   run; waitSlot: waiting for a heavy slot of the machine, both test phases together), queue (the line
                   for the merge lock: position and waiting at entry, expectSec, agingSec, order, keptPlace, overtaken
                   [{ by, reason }], left: "conflict" or null)
  pushed           ticket finish pushed the ticket's branch, not main (--push-branch, or red tests): branch, pushed_to
  done             ticket done: the worktree is gone, the tab can close (session; leftover: { files, bytes } when its
                   folder could not be deleted completely)
  failed           a merge (or the push of done, or ticket finish) failed: step, reason (conflict, tests-failed, timeout,
                   network, error), code, message; timings for a merge, queue once it got into the line, files on a
                   conflict
  exit             a headless session ended: code
  released         ticket release: session, reason, worktree_kept

  --since <seq>   only the events after seq (the last one you have read); default: all
  --follow        keep printing new events as they are appended (checked every 0.3 s), until stopped
  --json          the JSON lines as they are in the file, one per line; without it: "<seq> <at> <type> <id> key=value…"

The file rotates at 10 MB (events.1.jsonl keeps the one before); --since reads across both.`;

const POLL_MS = 300;

// A merge's line for the lock: place:2/4, then overtaken:<n>, kept (its place from before a conflict), left:conflict.
const queueValue = (q: QueueInfo) =>
  [`place:${q.position}/${q.waiting}`, q.overtaken?.length ? `overtaken:${q.overtaken.length}` : "", q.keptPlace ? "kept" : "", q.left ? `left:${q.left}` : ""]
    .filter(Boolean)
    .join(",");

const value = (v: unknown, k = ""): string => {
  if (k === "queue" && v && typeof v === "object" && "position" in v) return queueValue(v as QueueInfo);
  if (Array.isArray(v) && v.every((x) => typeof x?.sha === "string")) return v.map((x) => x.sha.slice(0, 10)).join(",") || "none";
  if (typeof v === "string") return /^[^\s"=]+$/.test(v) ? v : JSON.stringify(v);
  // Numbers by name (a merge's timings): pre:12,waitLock:3,push:0,total:16 — the steps that did not run (null) left out.
  if (v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => x === null || typeof x === "number"))
    return Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => `${k}:${x}`).join(",") || "none";
  return JSON.stringify(v);
};
export const humanLine = (e: VixEvent) => {
  const { seq, at, type, id, ...rest } = e;
  return [seq, at, type, id, ...Object.entries(rest).map(([k, v]) => `${k}=${value(v, k)}`)].join(" ");
};

export async function events(argv: string[]): Promise<void> {
  const a = parseArgs(argv, ["since"]);
  const since = str(a, "since") ?? "0";
  if (!/^\d+$/.test(since)) fail(`--since: the seq of the last event read (a whole number), not "${since}"`, 2);
  const c = loadConfig();
  const tail = new EventTail(c.home, Number(since));
  const print = (es: VixEvent[]) => {
    if (es.length) console.log(es.map((e) => (has(a, "json") ? JSON.stringify(e) : humanLine(e))).join("\n"));
  };
  print(tail.poll());
  if (!has(a, "follow")) return;
  for (;;) {
    await sleep(POLL_MS);
    print(tail.poll());
  }
}
