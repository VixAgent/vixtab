// vixtab progress — the long operations running now (merges, vixtab heavy, gate --full, gate and usage waits), from their
// progress records (src/core/progress.ts): this project's, or with --all every project's on this machine. The lines carry a
// text bar where the fraction is known, and a split step one line per part; --watch on a terminal redraws them in place.
import { basename } from "node:path";
import { type Options, has, parseArgs } from "../core/args.ts";
import { loadConfig } from "../core/config.ts";
import { type ProgressRecord, barsOn, machineProgress, progressLine, progressText, projectProgress } from "../core/progress.ts";
import { clock } from "../core/format.ts";
import { sleep } from "../core/util.ts";

export const HELP = `vixtab progress [--all] [--watch] [--json]

One line per long operation running now in this project: the merge worker (its batch's tickets; wait-slot, tests-pre, tests-find: which
ticket made a test red, tests-locked: main moved meanwhile, push; tests-retry for a retry of timeouts under load), vixtab heavy, vixtab gate --full, session open --wait-gate, vixtab usage wait — the same line they print on stderr:
  [merge T-035] tests-pre ████████──────────── 42% 2m30s of ~6m, eta 3m30s · step 7/19 unit · 12/29 files
    unit#1 ██████████████▌───── 72% 7/9 files, eta 40s
    unit#2 ████████████████████ 9/9 files, ok
  [heavy T-036] wait-slot 40s (all 11 slots busy)
The bar and percent when an estimate exists (recent runs of the same phase, of the test command's steps, of the files that
run) or else the counts (files done of those to run); never 100 % before the phase ends. A wait has no bar; a ticket that waits for the merge worker (wait-batch) shows its place in line and the time left. A step with split: one line per part under it. VIXTAB_PROGRESS_BAR=ascii:
[####----] bars; 0: the words only (no bars, no part lines).

  --all     every project on this machine
  --watch   on a terminal redrawn in place every 2 s until Ctrl-C; otherwise (or with --json) a new block every 5 s
  --json    the records (with their line, in words) as JSON; with --watch one JSON line per refresh

Long operations print such a line every progress.intervalSec seconds (vixtab.config.json, default 30; VIXTAB_PROGRESS_SEC;
0 = only a line when each phase starts). vixtab gate status shows the gate runs and the tickets that wait for the merge worker.`;

const withLine = (r: ProgressRecord, now: number) => ({ ...r, line: progressLine(r, now) });

/** What vixtab progress prints for these records: each one's text (with --all its project first), or that nothing runs. */
export function progressScreen(runs: ProgressRecord[], now: number, o: { all: boolean; bar: boolean }): string {
  if (!runs.length) return `nothing running${o.all ? " on this machine" : " in this project"}`;
  return runs.map((r) => (o.all ? `${r.project ? basename(r.project) : "(no project)"}: ` : "") + progressText(r, now, o.bar)).join("\n");
}

/** Text as the terminal shows it: without ANSI sequences. */
const visible = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/**
 * Draws a block of lines in place on a terminal: each draw after the first moves the cursor back up over the rows the last
 * one took (a line longer than the terminal is wide takes several) and clears from there down. A block taller than the
 * terminal cannot be reached by the cursor: then the screen is cleared instead. `size`: the terminal's columns and rows
 * (0: unknown).
 */
export function inPlace(write: (s: string) => void, size: () => { columns: number; rows: number } = () => ({ columns: 0, rows: 0 })) {
  let taken = 0;
  return (text: string): void => {
    const { columns, rows } = size();
    const lines = text.replace(/\n+$/, "").split("\n");
    const back = !taken ? "" : rows > 0 && taken >= rows ? "\x1b[H\x1b[2J" : `\x1b[${taken}A\r\x1b[J`;
    write(`${back}${lines.join("\n")}\n`);
    taken = lines.reduce((n, l) => n + (columns > 0 ? Math.max(1, Math.ceil(visible(l).length / columns)) : 1), 0);
  };
}

export const OPTIONS: Options = {
  "": "--all --watch --json",
};

export async function progressCmd(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  const all = has(a, "all"), json = has(a, "json"), bar = barsOn();
  const c = all ? null : loadConfig();
  const read = () => (c ? projectProgress(c) : machineProgress());
  const show = () => {
    const now = Date.now(), runs = read();
    if (json) return JSON.stringify({ at: new Date(now).toISOString(), running: runs.map((r) => withLine(r, now)) });
    return progressScreen(runs, now, { all, bar });
  };
  if (!has(a, "watch")) return void console.log(json ? JSON.stringify(JSON.parse(show()), null, 1) : show());
  const tty = !!process.stdout.isTTY && !json;
  const draw = tty ? inPlace((s) => process.stdout.write(s), () => ({ columns: process.stdout.columns ?? 0, rows: process.stdout.rows ?? 0 })) : null;
  for (;;) {
    const text = show();
    if (draw) draw(`${text}\n\n${clock(Date.now())} · every 2 s — Ctrl-C to stop`);
    else console.log(json ? text : `${text}\n`);
    await sleep(draw ? 2000 : 5000);
  }
}
