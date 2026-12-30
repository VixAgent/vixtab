// The logs behind the timeline (vixtab timeline, the extension's Timeline view):
//  - <home>/timeline.jsonl: one line per phase of a long operation when it ends (progress.ts: the merge worker's
//    wait-slot, tests-pre, push…, vixtab heavy, gate --full, session open --wait-gate, usage wait), and one per step of a
//    test command that says its steps (::vixtab-step-done). Running phases are not here: they are the progress records.
//  - <machine locks>/heavy.timeline.jsonl: one line per heavy slot hold of the machine when it is released (heavy.ts), every
//    project's. Held slots are the slot locks themselves.
// Each line is appended with one write. At 10 MB a file becomes <name>.1.jsonl (the one before is dropped) and a new one
// starts, renamed under a lock by one writer that looks at its size again; readers read both. Phase lines never go to events.jsonl: a headless orchestrator spends one turn per event line.
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Locks } from "./locks.ts";

export const PHASE_RESULTS = ["ok", "fail", "timeout", "skipped", "cached", "conflict"] as const;
export type PhaseResult = (typeof PHASE_RESULTS)[number];

/** One ended phase (or, with `step`, one step of the test command run in `phase`). Times are ISO strings. */
export type PhaseLine = {
  v: 1;
  /** The ticket the operation belongs to; null: none (gate --full, usage wait, a heavy run outside a ticket worktree). */
  id: string | null;
  /** The tickets of a batch of the merge worker (then id is null). */
  ids?: string[];
  /** The operation's label, as in its progress line (the ticket id, a session label, "full", "limit", a folder name). */
  label: string;
  /** merge, heavy, gate, session, usage. */
  kind: string;
  phase: string;
  start: string;
  end: string;
  result: PhaseResult;
  detail: string;
  pid: number;
  /** The operation (its progress record's name, <pid> or <pid>-<n>): groups the lines of one run. */
  op: string;
  step?: { i: number; n: number; name: string };
};

/** One released heavy slot hold of the machine. */
export type SlotLine = {
  v: 1;
  /** heavy-<n>, or heavy-locked-<n> (an older vixtab's tests of a merge that holds its project's merge lock). */
  slot: string;
  /** The project's main checkout. */
  project: string;
  cpus: number | null;
  declared: boolean;
  /** What ran (the slot owner's note: merge tests in wt-T-035, a vixtab heavy command). */
  note: string;
  pid: number;
  start: string;
  end: string;
  /** What it was, the same for every run of the same thing: a step or the merges of a project with how many commands run at a time, or a command. */
  what?: string;
  /** What it was expected to hold of the memory at its peak, by its earlier runs, and what it held, MB (missing: not known, or an older vixtab). */
  needMB?: number;
  peakMB?: number;
  /** It did all that it was started for and was green (missing: an older vixtab did not say). */
  ok?: boolean;
} & Partial<RunSize>;
/** How much of a thing a run was: `files` of its `of` test files (a step without files counts as 1), the others being green already. */
export type RunSize = { files: number; of: number };

/** A seam for tests: called when a writer found the log full, right before it rotates it. */
export const logHooks: { beforeRotate?: (file: string) => void } = {};

export const LOG_MAX_BYTES = 10 * 1024 * 1024;
export const timelineFile = (home: string) => join(home, "timeline.jsonl");
export const heavyTimelineFile = (machineLocks: string) => join(machineLocks, "heavy.timeline.jsonl");
/** The file a log rotated into: timeline.jsonl → timeline.1.jsonl. */
export const rotatedFile = (file: string) => file.replace(/\.jsonl$/, ".1.jsonl");

function endsWithNewline(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return true;
  }
  try {
    const size = fstatSync(fd).size, b = Buffer.alloc(1);
    return size === 0 || (readSync(fd, b, 0, 1, size - 1) === 1 && b[0] === 0x0a);
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one JSON line (one write, O_APPEND). Rotates first when the file would grow past `maxBytes`. A writer killed mid-line
 * left no newline: that line is ended first, so this one is not joined to it. Never throws: the log is a courtesy.
 */
export function appendLine(file: string, obj: object, maxBytes = LOG_MAX_BYTES): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    let line = `${JSON.stringify(obj)}\n`;
    const size = sizeOf(file), full = () => sizeOf(file) + Buffer.byteLength(line) > maxBytes;
    if (size > 0 && full()) {
      logHooks.beforeRotate?.(file);
      rotate(file, full);
    } else if (size > 0 && !endsWithNewline(file)) line = `\n${line}`;
    appendFileSync(file, line);
  } catch {}
}

const sizeOf = (file: string) => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};
/**
 * <name>.jsonl → <name>.1.jsonl, unless another writer is at it or has done it (`full`, asked again under the lock: the new
 * file would replace the history just rotated). A reader holding the file (Windows) can make it fail: the next line tries again.
 */
function rotate(file: string, full: () => boolean): void {
  const release = new Locks(dirname(file)).tryTake(`${basename(file)}.rotate`, "rotate the log");
  if (!release) return;
  try {
    if (full()) renameSync(file, rotatedFile(file));
  } catch {
  } finally {
    release();
  }
}

/** The JSON lines of a log, the rotated file's first; torn or foreign lines are skipped. */
export function readLines<T>(file: string, ok: (x: any) => boolean = () => true): T[] {
  const out: T[] = [];
  for (const f of [rotatedFile(file), file]) {
    let text = "";
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const l of text.split("\n")) {
      if (!l.trim()) continue;
      try {
        const x = JSON.parse(l);
        if (x && typeof x === "object" && ok(x)) out.push(x as T);
      } catch {} // a torn line (a writer killed mid-write)
    }
  }
  return out;
}

const isTime = (s: unknown) => typeof s === "string" && Number.isFinite(Date.parse(s));
export const readPhaseLines = (home: string) =>
  readLines<PhaseLine>(timelineFile(home), (x) => typeof x.phase === "string" && typeof x.label === "string" && isTime(x.start) && isTime(x.end));
export const readSlotLines = (machineLocks: string) =>
  readLines<SlotLine>(heavyTimelineFile(machineLocks), (x) => typeof x.slot === "string" && isTime(x.start) && isTime(x.end));
