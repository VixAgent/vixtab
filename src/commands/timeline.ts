// vixtab timeline — the project's ticket tabs over time (core/timeline.ts): one line per row in a terminal, or the model as JSON
// (the VS Code extension's Timeline view draws it).
import { basename } from "node:path";
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { readBoard } from "../core/boardstore.ts";
import { type Config, loadConfig } from "../core/config.ts";
import { readEvents } from "../core/events.ts";
import { heavySlots, lockedSlots } from "../core/heavy.ts";
import { machineLocksDir } from "../core/heavyenv.ts";
import { readPhaseLines, readSlotLines } from "../core/phaselog.ts";
import { projectProgress, ticketIdOf } from "../core/progress.ts";
import { readTabLog } from "../core/tabs.ts";
import { type LiveSlot, type TabEnd, type Timeline, buildTimeline, timelineText } from "../core/timeline.ts";
import { fail, parseDurationSec } from "../core/util.ts";

export const HELP = `vixtab timeline [--since 6h|24h|all|<duration>] [--json] [--width <n>]

The project's ticket tabs over time, one row per ticket: working, asking, handed over (wait-batch), the phases of its batch
(wait-slot, tests-pre, push; the same bars on every ticket of the batch), vixtab heavy runs, gate waits, then merged, returned,
done or released; a row for the merge-main lock (who held it, when) and a band for the machine's heavy slots (every project's). Running phases grow to now with their % and
eta. The VS Code extension's Timeline view draws the same model.

  --since <d>   only what ended in the last <d> (6h, 24h, 90m, 2d) or all of it; default 6h
  --json        the model (rows with bars and markers, lock, machine lanes, the operations running now with their
                fraction done, counts, eta, place in line and parts) as one JSON line
  --width <n>   columns of the text bars (default 48)

Sources: events.jsonl (lifecycle; merges from before the phase log get approximate bars from merged.timings), timeline.jsonl
(every phase that ended, with its result, and the steps of test commands that print ::vixtab-step lines), the progress
records (what runs now), the tab log (tabs closed or gone), and heavy.timeline.jsonl in the machine's lock folder.
Both logs rotate at 10 MB like events.jsonl.`;

/** --since: "all" → null, else a duration (6h, 90m, 2d, seconds) before now. */
export function sinceOf(s: string | undefined, now = Date.now()): number | null {
  const v = (s ?? "6h").trim().toLowerCase();
  if (v === "all") return null;
  const d = /^(\d+(?:\.\d+)?)d$/.exec(v);
  const sec = d ? Number(d[1]) * 86400 : parseDurationSec(v);
  if (sec === null || sec <= 0) fail(`--since ${s}: a duration (1h, 6h, 24h, 90m, 2d) or all`, 2);
  return now - sec * 1000;
}

/** The timeline of project `c` at `now` from its files (and the machine's). */
export function projectTimeline(c: Config, since: number | null, now = Date.now()): Timeline {
  let tickets: { id: string; title: string; status: string }[] = [];
  try {
    tickets = readBoard(c).rows.map((r) => ({ id: r.id, title: r.title, status: r.status }));
  } catch {} // no board yet: no titles
  const progress = projectProgress(c).map((r) => ({ ...r, id: r.id !== undefined ? r.id : ticketIdOf(c, r.worktree, r.label) }));
  const live: LiveSlot[] = [...heavySlots(), ...lockedSlots()].map((h) => ({
    slot: h.name, project: h.project, cpus: h.cpus, declared: h.declared, note: h.command, pid: h.owner.pid, start: h.owner.at,
  }));
  const tabs = readTabLog().filter((e) => e.ev === "close" || e.ev === "gone") as TabEnd[];
  return buildTimeline({
    now, since, events: readEvents(c.home), phases: readPhaseLines(c.home), progress, slots: readSlotLines(machineLocksDir()), liveSlots: live,
    tickets, tabs, project: c.repo,
  });
}

export const OPTIONS: Options = {
  "": "--since <duration> --json --width <n>",
};

export async function timeline(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  const c = loadConfig();
  const t = projectTimeline(c, sinceOf(str(a, "since")));
  if (has(a, "json")) return void console.log(JSON.stringify(t));
  const width = Number(str(a, "width") ?? 48);
  if (!Number.isInteger(width) || width < 10 || width > 400) fail(`--width ${str(a, "width")}: a whole number of columns, 10…400`, 2);
  console.log(timelineText(t, { width, project: basename(c.repo) }));
}
