// Machine-readable events: every change of a ticket or session appends one JSON line to <home>/events.jsonl,
//   { seq, at, type, id, … }
// for programs that report progress to another system (reading the board's markdown for that is fragile).
//  - Appends hold the "events" lock: the next seq is read from the end of the file and the line written with one O_APPEND
//    write, so several processes never share a seq, and seq grows by 1.
//  - At 10 MB the file is renamed to events.1.jsonl (the one before is dropped) and a new one starts; readers read across both.
//  - An event that cannot be written is a warning, never a failure of the command that reports it.
import { closeSync, fstatSync, mkdirSync, openSync, readSync, renameSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { Locks } from "./locks.ts";
import { nowIso } from "./util.ts";

export const EVENT_TYPES = ["claimed", "session_started", "ask", "answered", "handed-over", "merged", "pushed", "done", "failed", "exit", "released", "usage_wait", "conflict-ahead", "main-red", "main-green", "no-room"] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type VixEvent = { seq: number; at: string; type: EventType; id: string; [field: string]: unknown };
/** What the events need of the config (tests pass bare folders). */
export type EventsHome = { home: string; locks: string };

/** The file rotates once it would grow past this. */
export const EVENTS_MAX_BYTES = 10 * 1024 * 1024;
/** Longest line: longer string fields are cut, and a line that still does not fit keeps only seq, at, type, id. */
export const EVENT_LINE_MAX = 16 * 1024;
const LOCK_WAIT_MS = 30_000;

export const eventsFile = (home: string) => join(home, "events.jsonl");
export const oldEventsFile = (home: string) => join(home, "events.1.jsonl");

const seqOf = (line: string): number | null => {
  try {
    const e = JSON.parse(line);
    return Number.isInteger(e?.seq) ? e.seq : null;
  } catch {
    return null;
  }
};

/** The seq of the last whole line of a file; null when it has none (missing, empty, unreadable). */
function lastSeq(file: string): number | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    for (let chunk = 64 * 1024; size > 0; chunk *= 4) {
      const len = Math.min(size, chunk), buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString("utf8").split("\n");
      if (len < size) lines.shift(); // starts mid-line
      for (let i = lines.length - 1; i >= 0; i--) {
        const s = lines[i].trim() ? seqOf(lines[i]) : null;
        if (s !== null) return s;
      }
      if (len === size) break;
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The seq of the first line of a file (null: no such file, empty, or not an event yet). */
function firstSeq(file: string): number | null {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(EVENT_LINE_MAX + 2);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const nl = buf.subarray(0, n).indexOf(0x0a);
    return nl < 0 ? null : seqOf(buf.subarray(0, nl).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

/** One JSON line of at most EVENT_LINE_MAX bytes. */
export function eventLine(e: VixEvent): string {
  const fits = (s: string) => Buffer.byteLength(s) <= EVENT_LINE_MAX;
  let s = JSON.stringify(e);
  if (fits(s)) return s;
  const cut: VixEvent = { ...e, truncated: true };
  for (const [k, v] of Object.entries(cut)) if (typeof v === "string" && v.length > 1000) cut[k] = `${v.slice(0, 1000)}…`;
  s = JSON.stringify(cut);
  return fits(s) ? s : JSON.stringify({ seq: e.seq, at: e.at, type: e.type, id: e.id, truncated: true });
}

/** Hold the events lock: short, so retry fast (Locks.take polls every 250 ms). Null when it stays busy. */
function holdLock(h: EventsHome, note: string): (() => void) | null {
  const L = new Locks(h.locks), until = Date.now() + LOCK_WAIT_MS;
  for (let i = 0; ; i++) {
    const release = L.tryTake("events", note);
    if (release || Date.now() > until) return release;
    Bun.sleepSync(Math.min(100, 2 + i * 3) + Math.random() * 5);
  }
}

/**
 * Append one event; returns it with its seq, or null when it could not be written (a warning on stderr: the command that
 * reports the event goes on). Fields named seq, at, type or id, and undefined ones, are left out.
 */
export function emitEvent(h: EventsHome, type: EventType, id: string, fields: Record<string, unknown> = {}): VixEvent | null {
  try {
    mkdirSync(h.home, { recursive: true });
    const release = holdLock(h, `event ${type} ${id}`);
    if (!release) throw new Error(`the events lock stayed busy for ${LOCK_WAIT_MS / 1000} s`);
    try {
      const file = eventsFile(h.home);
      const seq = (lastSeq(file) ?? lastSeq(oldEventsFile(h.home)) ?? 0) + 1;
      const e: VixEvent = { seq, at: nowIso(), type, id };
      for (const [k, v] of Object.entries(fields)) if (!(k in e) && v !== undefined) e[k] = v;
      let line = Buffer.from(`${eventLine(e)}\n`);
      let size = 0;
      try {
        size = statSync(file).size;
      } catch {}
      if (size > 0 && size + line.length > EVENTS_MAX_BYTES) rotate(h.home);
      // A writer killed mid-line left no newline: end that line first, or this event would be joined to it and lost too.
      else if (size > 0 && !endsWithNewline(file, size)) line = Buffer.concat([Buffer.from("\n"), line]);
      const fd = openSync(file, "a");
      try {
        writeSync(fd, line);
      } finally {
        closeSync(fd);
      }
      return e;
    } finally {
      release();
    }
  } catch (err) {
    console.error(`Warning: event ${type} ${id} not recorded in ${eventsFile(h.home)}: ${(err as Error).message ?? err}`);
    return null;
  }
}

function endsWithNewline(file: string, size: number): boolean {
  const fd = openSync(file, "r");
  try {
    const b = Buffer.alloc(1);
    readSync(fd, b, 0, 1, size - 1);
    return b[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** events.jsonl → events.1.jsonl. A reader holding the old file (Windows) can make it fail a moment: then the file grows a bit. */
function rotate(home: string): void {
  for (let i = 0; i < 5; i++) {
    try {
      return renameSync(eventsFile(home), oldEventsFile(home));
    } catch {
      Bun.sleepSync(50);
    }
  }
}

const parseLines = (text: string): VixEvent[] =>
  text.split("\n").flatMap((l) => {
    if (!l.trim()) return [];
    try {
      const e = JSON.parse(l);
      return Number.isInteger(e?.seq) && typeof e.type === "string" ? [e as VixEvent] : [];
    } catch {
      return []; // a torn line (a writer killed mid-write) is skipped
    }
  });

function readFrom(file: string, offset: number): { text: string; bytes: number } {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return { text: "", bytes: 0 };
  }
  try {
    const len = Math.max(0, fstatSync(fd).size - offset), buf = Buffer.alloc(len);
    const n = len ? readSync(fd, buf, 0, len, offset) : 0;
    const end = buf.subarray(0, n).lastIndexOf(0x0a) + 1; // whole lines only: the last one may still be written
    return { text: buf.subarray(0, end).toString("utf8"), bytes: end };
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads the events after a seq, then each new one as it is appended (poll). Follows the file across a rotation: the part of
 * the old file it had not read yet is read from events.1.jsonl, then the new file from its start.
 */
export class EventTail {
  private off = 0;
  private first: number | null | undefined = undefined; // first seq of the file read so far; undefined: not started
  constructor(private home: string, public last = 0) {}

  poll(): VixEvent[] {
    const cur = eventsFile(this.home);
    let size = 0;
    try {
      size = statSync(cur).size;
    } catch {}
    const first = size ? firstSeq(cur) : null;
    const found: VixEvent[] = [];
    if (this.first === undefined || first !== this.first || size < this.off) {
      // Start: the old file only when the current one does not begin right after `last`. Rotated since the last poll: the rest
      // of the file being read is now the old file.
      if (this.first !== undefined || first === null || first > this.last + 1) found.push(...parseLines(readFrom(oldEventsFile(this.home), 0).text));
      [this.off, this.first] = [0, first];
    }
    if (size > this.off) {
      const r = readFrom(cur, this.off);
      this.off += r.bytes;
      found.push(...parseLines(r.text));
    }
    const out: VixEvent[] = [];
    for (const e of found)
      if (e.seq > this.last) {
        out.push(e);
        this.last = e.seq;
      }
    return out;
  }
}

/** The events after `since` (both files). */
export const readEvents = (home: string, since = 0) => new EventTail(home, since).poll();

/** The seq of the last event written (0: none yet); reads only the end of the file. */
export const lastEventSeq = (home: string) => lastSeq(eventsFile(home)) ?? lastSeq(oldEventsFile(home)) ?? 0;
