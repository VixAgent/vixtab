// vixtab events — the machine-readable log of ticket and session changes (<home>/events.jsonl, see core/events.ts).
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { loadConfig } from "../core/config.ts";
import { EventTail, type VixEvent } from "../core/events.ts";
import { retriedValue } from "../core/retry.ts";
import { fail, sleep } from "../core/util.ts";

export const HELP = `vixtab events [--since <seq>] [--follow] [--json]

Every change of a ticket or session, one per line, from <home>/events.jsonl: { seq, at, type, id, … }. seq grows by 1.
  claimed          ticket claim: session, branch, worktree, takeover
  session_started  a session runs for <id>: session_id, model, mode (tab or headless), label, pid
  ask              ticket ask: question (its number), session, text
  answered         ticket answer: question (the number answered), text
  handed-over      ticket hand-over gave the ticket to the merge worker: branch, head (the commit)
  merged           the merge worker put the ticket on main: branch, commits ([{ sha, title }], SHAs as on main), pushed_to,
                   handed_over (the commit that was given), batch (the tickets pushed together), timings ({ waitLock, waitSlot,
                   pre, locked, push, total } in seconds, null for a step that did not run; waitLock: from the hand-over
                   until its batch began; waitSlot: waiting for a heavy slot of the machine; pre: the batch's tests, locked:
                   those under the merge lock); through the test cache, cache ({ pre, locked }: { ran,
                   cached } units, null for a phase without one; in the short line pre:<ran>/<ran + cached>); retried
                   ([{ phase, step, file, test, limitMs, tookMs, cpuAvg, slowdown, signal, result }]: the test cases run
                   again because they timed out under load, merge.retry; only when there were any; in the short line
                   retried=<n>(passed|failed)); red_on_main
                   (tests that failed as they already did on main, which did not stop the merge; only when there were any)
  pushed           ticket finish pushed the ticket's branch, not main (--push-branch, or red tests): branch, pushed_to
  done             ticket done: the worktree is gone, the tab can close (session; leftover: { files, bytes } when its
                   folder could not be deleted completely)
  failed           a merge (or the push of done, or ticket finish) failed: step, reason (conflict, tests-failed, timeout,
                   out-of-memory, no-room (the ticket alone fills a drive; or ticket finish --push-branch met a full one), network, error), code, message; from the merge worker also returned: true (the ticket came back: fix it and
                   hand it over again), files (in conflict, or the red test files), with (the commits and tickets it conflicts
                   with, or was tested on), log (the red run's output), timings, cache and retried as for merged
  main-red         a test fails on main (vixtab verify): id (the ticket whose commit broke it, else the main branch), step,
                   test, tests (its failed tests, null: not named), why (commit, no-commit, no-base, unsteady), commit and
                   title (why commit), good (the last commit it passed on), seen (the commit it was seen red on), learned
                   (the files that are now dependencies of the test), below (a step that it builds on was red there: what it says
                   itself is not known), over (how many commits right before commit say nothing of it: it may be one of them),
                   passes (it is red in the verification's worktree on this very commit of main, which a merge has passed it on:
                   red there only), together (the test files that are red only beside the others of their run)
  main-green       a test that was red on main passes there again: step, test, commit
  no-room          the merge worker met a full drive and waits: id (the first ticket of the batch), tickets (all of it), drive, free (bytes left),
                   need (it goes on by itself once so much is free), what (the command), message. No ticket comes back
  exit             a headless session ended: code
  released         ticket release: session, reason, worktree_kept

  --since <seq>   only the events after seq (the last one you have read); default: all
  --follow        keep printing new events as they are appended (checked every 0.3 s), until stopped
  --json          the JSON lines as they are in the file, one per line; without it: "<seq> <at> <type> <id> key=value…"

The file rotates at 10 MB (events.1.jsonl keeps the one before); --since reads across both.`;

const POLL_MS = 300;

// What the test cache saved per phase: pre:3/29,locked:2/29 (units run of the units); a phase without it left out.
const cacheValue = (c: Record<string, { ran: number; cached: number } | null>) =>
  Object.entries(c).filter(([, x]) => x).map(([k, x]) => `${k}:${x!.ran}/${x!.ran + x!.cached}`).join(",") || "none";

const value = (v: unknown, k = ""): string => {
  if (k === "retried" && Array.isArray(v)) return retriedValue(v);
  if (k === "batch" && Array.isArray(v)) return v.join(",");
  if (k === "cache" && v && typeof v === "object" && "pre" in v) return cacheValue(v as Record<string, { ran: number; cached: number } | null>);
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

export const OPTIONS: Options = {
  "": "--since <seq> --follow --json",
};

export async function events(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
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
