// vixtab wait — sleep until something needs the orchestrator, then print the events and exit. Run it in the background: the
// orchestrator spends no tokens while nothing happens (no polling loop in the conversation).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { type Row, readyRows } from "../core/board.ts";
import { codeOnly, readBoard, syncBoard } from "../core/boardstore.ts";
import { census, reusedPid } from "../core/bridge.ts";
import { changedFilesOfActive, countQuestionsOnBoard, isDone, settled } from "../core/claims.ts";
import { type Config, isId, loadConfig, sessionLabel } from "../core/config.ts";
import { configNow, waitsForConfig } from "../core/confignow.ts";
import { conversationsFor, lastOpened } from "../core/conversations.ts";
import { ensureWorker, lackHere, readHandOver, returnedOf } from "../core/handover.ts";
import { exitEvents, runsOf } from "../core/headless-runs.ts";
import { fetchMain, mainSeen } from "../core/maingit.ts";
import { alive } from "../core/proc.ts";
import { git } from "../core/run.ts";
import { type TabEvent, readTabLog } from "../core/tabs.ts";
import { lackEvent, lackLine } from "../core/room.ts";
import { fail, native, sameLabel, sleep } from "../core/util.ts";
import { readVerify } from "../core/verifystate.ts";

export const HELP = `vixtab wait [--as <name>] [--every <seconds>] [--no-rebase] <id>[:<pid>] …

Exits as soon as there is at least one NEW event for the listed tickets, printing one per line:
  done <id>                      the ticket is ✅ DONE (worktree removed) — close its tab
  returned <id> <reason> <log>   the merge worker gave the ticket back (tests-failed, conflict, timeout, out-of-memory, no-room, error), nothing of it is
                                 on main: its session fixes it and hands it over again (a headless one is resumed by itself)
  ask <id> #<n>                  the session asked question n (vixtab ticket show <id> --questions)
  gone <id> [<what helps>]       the session (pid given as <id>:<pid>) exited before finishing. While its tab or its conversation is still
                                 there, as after a restart of VS Code or the machine, the line names vixtab session restore <id>
  rebase <id> <files…>           main just received changes to files this active ticket also changes
  ready <id>                     a waiting ticket can start now: the last ticket in its After list (one you wait for) is done
  exit <id> <code> [<how>]       the ticket's last headless run (session open --headless, or a resume) ended with that exit
                                 code; everything it started has stopped. <how>: out-of-memory, max-minutes, closed, failed, failed usage
                                 (stopped at the usage limit again after one resume), lost; none when claude ended by itself.
                                 A run that stops at the usage limit the first time is not reported: it resumes by itself.
                                 Its files are in <home>/headless/<id>/<run>/
  main-red <commit> <id> <test>  the verification of main (vixtab verify) found a test that fails on main, broken by that
                                 commit of ticket <id> ("-": none is named; vixtab status says why). Fix it, or revert the
                                 commit. For orchestrators: not reported to --as <ticket id>
  no-room <drive> <free>, goes on with <need>
                                 the merge worker met a full drive. No ticket is at fault and none comes back: each keeps its place, and the
                                 worker goes on by itself once so much is free, or "tries again by itself" after a write that was
                                 refused. A person frees it (vixtab worktree prune --build shows with --dry-run what can go). For
                                 orchestrators too; to --as <ticket id> it is only said while it waits
Each event is reported once per --as name (default "orchestrator"), so several orchestrators do not swallow each other's events.
Any session can use it: a ticket session that needs another ticket's result runs \`vixtab wait --as <its id> <other id>\`.
`;

type State = { seen: string[]; main?: string };

/**
 * The waiting tickets that one of ours (`mine`) just unblocked: TODO, and every After ticket ✅ DONE on `rows` and finished
 * here. Ours count only when they are in `done`, the markers seen BEFORE `rows` were read: `ticket done` writes ✅ DONE first
 * and its marker last, so "ready" comes in the same pass as their "done" or later, never before it (a marker written while
 * the board is being read waits for the next pass). Any other After ticket must be settled (see ticket.ts).
 */
export const unblocked = (rows: Row[], mine: Set<string>, done: Set<string>, isSettled: (id: string) => boolean) =>
  readyRows(rows)
    .filter((r) => r.after.some((x) => mine.has(x)) && r.after.every((x) => (mine.has(x) ? done.has(x) : isSettled(x))))
    .map((r) => r.id);

export type WaitTarget = { id: string; pid: number };
/** The file that keeps which events `--as <name>` has seen. */
export const waitStateFile = (c: Config, name: string) => join(c.locks, `wait-${name.replace(/[^\w.-]/g, "_")}.json`);

/** Has the session of this pid ended? After a restart of the machine its number can be that of a program that started long after the tab was opened. */
function ended(c: Config, t: WaitTarget, log: () => TabEvent[]): boolean {
  if (!alive(t.pid)) return true;
  const tab = lastOpened(c, sessionLabel(c, t.id), log());
  return tab?.pid === t.pid && reusedPid({ pid: t.pid, at: new Date(tab.at).toISOString() });
}
/** What brings the session of a ticket back: session restore, while its tab or a conversation of it is there; "" for a headless run (its exit is told). */
function whatHelps(c: Config, id: string, events: TabEvent[]): string {
  try {
    const { label, all } = conversationsFor(c, id, events), ran = new Set(runsOf(c, id).map((r) => r.sessionId ?? r.meta.sessionId));
    const there = all.some((x) => x.talks && !ran.has(x.id)) ? "conversation" : [...census().values()].some((w) => w.labels.some((l) => sameLabel(l, label))) ? "tab" : "";
    return there && ` its ${there} is still there: vixtab session restore ${id}`;
  } catch {
    return ""; // the event counts as told already: it must not be lost over its hint
  }
}

/**
 * One look of vixtab wait: the NEW events of `targets` for `--as <name>` (each reported once per name, and recorded as seen
 * before it is returned), as the lines vixtab wait prints. `rebase: false` = --no-rebase (no fetch of main, no rebase events).
 * The headless orchestrator (orchestrator run --headless --wait) calls it in its own loop.
 */
export function waitPass(c: Config, targets: WaitTarget[], name: string, o: { rebase: boolean }): string[] {
  mkdirSync(c.locks, { recursive: true });
  const file = waitStateFile(c, name);
  const st: State = (() => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return { seen: [] };
    }
  })();
  const seen = new Set(st.seen);
  const events: string[] = [];
  let read: TabEvent[] | null = null;
  const log = () => (read ??= readTabLog());
  // "done" = the local marker, which `ticket done` writes LAST (after writing ✅ DONE and removing the worktree): the session
  // has nothing left to clean up, so the orchestrator may close its tab. ✅ DONE on the board can appear a moment earlier.
  // The markers are read ONCE per pass, before the board: "ready" below uses this same reading.
  const done = new Set(targets.filter((t) => isDone(c, t.id)).map((t) => t.id));
  for (const t of targets) {
    if (done.has(t.id)) {
      if (!seen.has(`done ${t.id}`)) events.push(`done ${t.id}`);
      continue;
    }
    const back = returnedOf(c, t.id), key = back && `returned ${t.id} ${back.reason}${back.log ? ` ${native(back.log)}` : ""} @${Date.parse(back.at)}`;
    if (key && !seen.has(key)) events.push(key);
    // A ticket handed over needs no session any more: the merge worker finishes it.
    if (t.pid && !seen.has(`gone ${t.id}:${t.pid}`) && !readHandOver(c, t.id) && ended(c, t, log)) events.push(`gone ${t.id}:${t.pid}`);
  }
  // Headless runs: the end of each run once (a new run of the same ticket ends at another time).
  for (const e of exitEvents(c, targets.map((t) => t.id))) if (!seen.has(e.key)) events.push(e.key);
  // A test red on main: the orchestrator's to have fixed, not a waiting ticket session's.
  if (!isId(c, name)) for (const r of readVerify(c).red) {
    const key = `main-red ${r.sha?.slice(0, 10) ?? "-"} ${r.ticket ?? "-"} ${r.unit || r.step} @${Date.parse(r.at)}`;
    if (!seen.has(key)) events.push(key);
  }
  // So is room on a drive.
  const lack = isId(c, name) ? null : lackHere(c), full = lack && !lack.brief && `no-room ${lackEvent(lack)} @${Date.parse(lack.since)}`;
  if (full && !seen.has(full)) events.push(full);
  // The private board is read as it is: main is fetched for the rebase events (and for a legacy board) only.
  if (!o.rebase) syncBoard(c);
  else fetchMain(c);
  const rows = readBoard(c).rows;
  // A dependency chain moves on: report the waiting tickets that one of OUR tickets just unblocked.
  const mine = new Set(targets.map((t) => t.id));
  for (const id of unblocked(rows, mine, done, (x) => settled(c, x))) if (!seen.has(`ready ${id}`)) events.push(`ready ${id}`);
  for (const t of targets) {
    const row = rows.find((r) => r.id === t.id);
    if (row?.status.startsWith("❓")) {
      const key = `ask ${t.id} #${countQuestionsOnBoard(c, t.id)}`;
      if (!seen.has(key)) events.push(key);
    }
  }
  const head = mainSeen(c);
  if (o.rebase && st.main && head && st.main !== head) {
    const touched = new Set(git(c.repo, "log", "--format=", "--name-only", `${st.main}..${head}`).out.split("\n").map((f) => f.trim()).filter(codeOnly(c)));
    if (touched.size) {
      for (const [id, files] of changedFilesOfActive(c)) {
        if (!mine.has(id)) continue;
        const wt = `${c.home}/wt-${id}`;
        if (git(wt, "merge-base", "--is-ancestor", head, "HEAD").code === 0) continue; // already rebased
        const both = files.filter((f) => touched.has(f));
        const key = `rebase ${id} ${head.slice(0, 12)}`;
        if (both.length && !seen.has(key)) {
          events.push(`rebase ${id} ${both.join(" ")}`);
          seen.add(key);
          st.seen.push(key);
        }
      }
    }
  }
  if (head) st.main = head;
  for (const e of events) if (!e.startsWith("rebase ")) st.seen.push(e);
  writeFileSync(file, JSON.stringify({ seen: [...new Set(st.seen)].slice(-2000), main: st.main }));
  if (!existsSync(file)) fail(`cannot write ${file}`);
  return events.map((e) => e.replace(/^gone (\S+):\d+$/, (_, id) => `gone ${id}${whatHelps(c, id, log())}`).replace(/^((?:exit|main-red|returned|no-room) .+) @\d+$/, "$1"));
}

export const OPTIONS: Options = {
  "": "--as <name> --every <s> --no-rebase",
};

export async function wait(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  const c = loadConfig();
  const targets = a._.map((t) => {
    const [id, pid] = t.split(":");
    if (!isId(c, id)) fail(`not a ticket id: ${t}`, 2);
    return { id, pid: pid ? Number(pid) : 0 };
  });
  if (!targets.length) return void console.log(HELP);
  const name = str(a, "as") ?? "orchestrator";
  const every = Math.max(5, Number(str(a, "every") ?? 30)) * 1000;
  for (let told = "", since = ""; ; ) {
    const { not } = configNow(c);
    if (not !== told) console.error(not ? `  … ${waitsForConfig(not)}` : "  … the config can be used again");
    told = not;
    ensureWorker(c);
    const events = waitPass(c, targets, name, { rebase: !has(a, "no-rebase") });
    if (events.length) return void console.log(events.join("\n"));
    const lack = lackHere(c);
    if (lack && lack.since !== since) console.error(`  … ${lackLine(lack)}`);
    since = lack?.since ?? "";
    await sleep(every);
  }
}
