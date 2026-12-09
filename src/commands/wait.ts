// vixtab wait — sleep until something needs the orchestrator, then print the events and exit. Run it in the background: the
// orchestrator spends no tokens while nothing happens (no polling loop in the conversation).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { has, parseArgs, str } from "../core/args.ts";
import { type Row, readyRows } from "../core/board.ts";
import { codeOnly, readBoard, syncBoard } from "../core/boardstore.ts";
import { type Config, isId, loadConfig, mainRef } from "../core/config.ts";
import { exitEvents } from "../core/headless-runs.ts";
import { fetchMain } from "../core/mainline.ts";
import { alive } from "../core/proc.ts";
import { git } from "../core/run.ts";
import { fail, sleep } from "../core/util.ts";
import { changedFilesOfActive, countQuestionsOnBoard, isDone, settled } from "./ticket.ts";

export const HELP = `vixtab wait [--as <name>] [--every <seconds>] [--no-rebase] <id>[:<pid>] …

Exits as soon as there is at least one NEW event for the listed tickets, printing one per line:
  done <id>                      the ticket is ✅ DONE (worktree removed) — close its tab
  ask <id> #<n>                  the session asked question n (vixtab ticket show <id> --questions)
  gone <id>                      the session (pid given as <id>:<pid>) exited before finishing
  rebase <id> <files…>           main just received changes to files this active ticket also changes
  ready <id>                     a waiting ticket can start now: the last ticket in its After list (one you wait for) is done
  exit <id> <code> [<how>]       the ticket's last headless run (session open --headless, or a resume) ended with that exit
                                 code; everything it started has stopped. <how>: max-minutes, closed, failed, failed usage
                                 (stopped at the usage limit again after one resume), lost; none when claude ended by itself.
                                 A run that stops at the usage limit the first time is not reported: it resumes by itself.
                                 Its files are in <home>/headless/<id>/<run>/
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
  // "done" = the local marker, which `ticket done` writes LAST (after writing ✅ DONE and removing the worktree): the session
  // has nothing left to clean up, so the orchestrator may close its tab. ✅ DONE on the board can appear a moment earlier.
  // The markers are read ONCE per pass, before the board: "ready" below uses this same reading.
  const done = new Set(targets.filter((t) => isDone(c, t.id)).map((t) => t.id));
  for (const t of targets) {
    if (done.has(t.id)) {
      if (!seen.has(`done ${t.id}`)) events.push(`done ${t.id}`);
      continue;
    }
    if (t.pid && !alive(t.pid) && !seen.has(`gone ${t.id}:${t.pid}`)) events.push(`gone ${t.id}:${t.pid}`);
  }
  // Headless runs: the end of each run once (a new run of the same ticket ends at another time).
  for (const e of exitEvents(c, targets.map((t) => t.id))) if (!seen.has(e.key)) events.push(e.key);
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
  const head = git(c.repo, "rev-parse", mainRef(c)).out.trim();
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
  return events.map((e) => e.replace(/^(gone \S+):\d+$/, "$1").replace(/^(exit .+) @\d+$/, "$1"));
}

export async function wait(argv: string[]): Promise<void> {
  const a = parseArgs(argv, ["as", "every"]);
  const c = loadConfig();
  const targets = a._.map((t) => {
    const [id, pid] = t.split(":");
    if (!isId(c, id)) fail(`not a ticket id: ${t}`, 2);
    return { id, pid: pid ? Number(pid) : 0 };
  });
  if (!targets.length) return void console.log(HELP);
  const name = str(a, "as") ?? "orchestrator";
  const every = Math.max(5, Number(str(a, "every") ?? 30)) * 1000;
  for (;;) {
    const events = waitPass(c, targets, name, { rebase: !has(a, "no-rebase") });
    if (events.length) return void console.log(events.join("\n"));
    await sleep(every);
  }
}
