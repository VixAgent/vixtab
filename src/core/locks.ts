// Named locks that work the same on NTFS and ext4: a lock is a directory created with mkdir, holding owner.json. Who holds it is
// decided by owner.json alone: it goes in whole and only when there is none (written next to the folder, then hard-linked), so
// of two takers that meet in one folder, whatever stalls came before, one gets it and the other backs off. When it cannot be
// written (no room on the drive), the lock is not taken: what was made of it goes, and the taker's error says why (its cause is
// the system's error).
//  - The owner died (same host, pid gone, or the pid now belongs to a process that started later): the next caller removes the
//    lock. One remover at a time, held by a lock of the operating system (oneRemover) that ends with its process and never by
//    age: a remover that stalls keeps the others out, so what it judged is still what it removes.
//  - No owner.json for 10 s (a taker died or stalls after its mkdir, or a release was cut short): the next caller puts its own
//    in. No removal, so nothing can be removed from under a late taker. The 10 s (TAKING_MS) are for a vixtab up to 1.0.1, which
//    writes its owner without looking whether there is one, and which itself gives such a folder up after that time.
//  - owner.json is there and names no owner (its writer met a full drive up to 1.1.0, or ended in the middle): left to its writer
//    for the same 10 s, then held as long as a process has it open for writing, which the operating system is asked
//    (platform.nobodyWrites). Every version writes it through the handle that it made it with, and has not got the lock when that
//    fails: so what no process writes any more is nobody's, and the next caller removes it. The answer alone is not enough: Linux
//    shows a new file a moment before it counts the process that is making it as a writer. Where the system cannot say, it is held
//    until the machine has started since.
//  - owner.json is there but cannot be read: held.
// An older vixtab next to this one keeps to its own rules (removal by age, 5 s): between the two the old small risk stays.
//
// Waiting can be first come, first served (take with `queue`): each waiter writes a ticket into <name>.queue/, named by the
// time it started waiting, and only the first live ticket may take the lock. Tickets are refreshed while their waiter polls,
// so a waiter that was killed falls out of line. The holder can publish what it is doing (status) for the waiters to show.
// (An older vixtab may order the line of "merge-main" by how long its waiters expect to hold it: whoever says nothing of that
// keeps its arrival order there, and everybody before it, so the two never wait for each other with the lock free.)
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { dirname, join } from "node:path";
import { platform } from "../platform/index.ts";
import { alive } from "./proc.ts";
import { insist, native, orSay, sleep, tidy, writeAtomic } from "./util.ts";

/**
 * started: the owner process's platform.startKey, to tell its pid from a reused one; 0 or absent = unknown. since: when it
 * started waiting (epoch ms). expectMs: how long it expects to hold a heavy slot; needs: what a run that waits for one needs
 * of the machine (src/core/heavy.ts), opaque here. peaksMB: what it may take of the memory: what each of the last runs like it took, or else its cap
 * where that is enforced; meter: what it is counted under (platform.memoryMeter). slotSince: it waits from inside a heavy slot, whose holder came then.
 */
export type Owner = {
  pid: number;
  host: string;
  at: string;
  note: string;
  started?: number;
  since?: number;
  expectMs?: number;
  peaksMB?: number[];
  meter?: string;
  needs?: Record<string, unknown>;
  slotSince?: number;
};
export type Waiter = Owner & { ticket: string };
/**
 * A held lock: call it to release it. `tell`: these fields of its owner have changed. `give`: process `pid` has it from here on, and it is
 * free at no moment in between; true once that process has taken it up (takeFrom), false when it ended first. Not the caller's any more either way.
 */
export type Held = (() => void) & { tell: (more: Partial<Owner>) => void; give: (pid: number) => Promise<boolean> };
/** A waiter's own ticket (standInLine): `beat` refreshes it (call it each round), `remove` leaves the line. */
export type LineTicket = { file: string; beat: () => void; remove: () => void };
/** One round of waiting: the place in line (1 = next), the holder and its status. */
export type WaitState = { position: number; waiting: number; owner: Owner | null; status: string; waitedMs: number };
/** What a lock folder's owner.json says: its text (null: none, or it cannot be read now) and the owner it names. there: it exists. */
type Seen = { text: string | null; owner: Owner | null; there: boolean };
function readSeen(d: string): Seen {
  let text: string;
  try {
    text = readFileSync(join(d, "owner.json"), "utf8");
  } catch (e: any) {
    return { text: null, owner: null, there: !/^(ENOENT|ENOTDIR)$/.test(e?.code ?? "") };
  }
  try {
    const o = JSON.parse(text);
    if (typeof o?.pid === "number") return { text, owner: o, there: true };
  } catch {}
  return { text, owner: null, there: true };
}
const readOwner = (d: string): Owner | null => readSeen(d).owner;
const tag = () => `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
let selfStarted: number | undefined;
const myStart = () => (selfStarted ??= platform.startKey(process.pid));
export const me = (note: string, more: Partial<Owner> = {}): Owner => ({ pid: process.pid, host: hostname(), at: new Date().toISOString(), note, started: myStart(), ...more });
/** The process that wrote `o` is gone: dead, or its pid was given to a process that started later. Other hosts: unknown, so no. */
export function gone(o: Owner): boolean {
  if (o.host !== hostname()) return false;
  if (!alive(o.pid)) return true;
  const s = o.started ? platform.startKey(o.pid) : 0;
  return s > 0 && Math.abs(s - o.started!) > 2000;
}
/** How long a lock that names nobody, without an owner.json or with an empty one, is left to whoever may be taking it. */
const TAKING_MS = 10_000;
/** `at`, the file's time of such a lock, is that short ago. A time to come is of a clock that was set back since: it says no more than an old one. */
const justNow = (at: number) => Math.abs(Date.now() - at) <= TAKING_MS;
/** The lock's owner is gone for good (never for a missing owner.json: that folder is not removed but filled, see tryTake). */
function abandoned(d: string, s: Seen): boolean {
  if (s.owner) return gone(s.owner);
  if (s.text === null) return false;
  const file = join(d, "owner.json");
  try {
    const at = statSync(file).mtimeMs;
    if (at < Date.now() - uptime() * 1000) return true; // whoever wrote that ended with the machine
    if (justNow(at)) return false;
  } catch {
    return false;
  }
  return platform.nobodyWrites(file) && readSeen(d).text === s.text; // read after that was asked: these are its last words
}

/**
 * Seams for tests: called after the lock folder is made (before its owner goes in), and right before an abandoned lock is removed;
 * write: when a file for the owner is there and its words are not (it may be slow, or throw as a full drive does); link: before the
 * hard link (it throws as a drive without them does).
 */
export const lockHooks: { created?: (d: string) => void; beforeRemove?: (d: string) => void; write?: (file: string) => void; link?: () => void } = {};

/** Windows refuses what another program has open: `act` is tried again for about 2 s (`tries` 20). false: refused to the end. */
function patiently(act: () => void, tries = 20): boolean {
  for (let i = 0; ; i++) {
    try {
      act();
      return true;
    } catch (e: any) {
      if (e?.code === "ENOENT") return true;
      if (i >= tries) return false;
      Bun.sleepSync(10 + 10 * i);
    }
  }
}

/**
 * Remove the lock in folder d (the caller's own, or one judged abandoned under oneRemover). The lock is free once its
 * owner.json is gone; the folder goes only when empty, so an owner that moved in meanwhile keeps it. false: still held.
 */
function dropLock(d: string, tries?: number): boolean {
  try {
    for (const n of readdirSync(d)) if (n !== "owner.json") tidy(join(d, n), { recursive: true });
  } catch {}
  if (!patiently(() => unlinkSync(join(d, "owner.json")), tries)) return false;
  patiently(() => {
    try {
      rmdirSync(d);
    } catch (e) {
      if (!readSeen(d).there) throw e;
    }
  }, tries);
  return true;
}

/**
 * Run `job` as the only process that removes abandoned locks in lock folder `dir`; false: another one is at it. An exclusive
 * SQLite transaction on an empty file: the operating system holds it for the process and lets go when the process ends, so it
 * needs no age and no owner of its own to be judged.
 */
function oneRemover(dir: string, job: () => void): boolean {
  let db: import("bun:sqlite").Database | null = null;
  try {
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    db = new Database(join(dir, "removal.sqlite"));
    db.exec("BEGIN EXCLUSIVE");
  } catch {
    db?.close();
    return false;
  }
  try {
    job();
    return true;
  } finally {
    db.close();
  }
}

/** Remove the lock that was judged abandoned with owner.json `judged`, if it still is that one. */
function removeAbandoned(d: string, judged: Seen): void {
  oneRemover(dirname(d), () => {
    // <name>.lock.fix is how removers of an older vixtab keep each other out, by age: held here too, for them.
    const fix = `${d}.fix`;
    try {
      mkdirSync(fix);
    } catch {
      try {
        if (Date.now() - statSync(fix).mtimeMs > 5_000) tidy(fix, { recursive: true });
      } catch {}
      return;
    }
    try {
      if (readSeen(d).text !== judged.text || !abandoned(d, judged)) return;
      lockHooks.beforeRemove?.(d);
      dropLock(d, 5); // not for long: the caller looks again
    } finally {
      tidy(fix, { recursive: true });
    }
  });
}

/** Make `file`, which must not be there, with `text`; throws, and leaves none, when that cannot be written. */
function create(file: string, text: string): void {
  const fd = openSync(file, "wx");
  let open = true;
  try {
    lockHooks.write?.(file);
    writeFileSync(fd, text);
    open = false; // whatever the close says: some drives say only then that there was no room
    closeSync(fd);
  } catch (e) {
    tidy(file); // before the close: nobody has taken it for left and put another one there
    if (open) closeSync(fd);
    throw e;
  }
}

/**
 * Put `text` into lock folder d as its owner.json, whole and only when it has none. false: it has one, or the folder is gone.
 * Throws when it cannot be written.
 */
function placeOwner(d: string, text: string): boolean {
  const own = `${d}.${tag()}.tmp`, target = join(d, "owner.json");
  insist(() => create(own, text));
  try {
    lockHooks.link?.();
    linkSync(own, target);
    return true;
  } catch (e: any) {
    if (/^(EEXIST|ENOENT)$/.test(e?.code ?? "")) return false;
  } finally {
    tidy(own);
  }
  // No hard links here (FAT, some network shares): an exclusive create. A reader may find it empty for a moment: held.
  try {
    create(target, text);
    return true;
  } catch (e: any) {
    if (/^(EEXIST|ENOENT|EPERM|EBUSY|EACCES)$/.test(e?.code ?? "")) return false; // the last 3: Windows, one that is just being deleted
    throw e;
  }
}

/** How often a waiter without a place in a line looks at the lock, and how often one whose turn it is. */
const POLL_MS = 250, FIRST_MS = 100;
/** A queue ticket not refreshed for this long belongs to a waiter that stopped polling (killed, or on another host). */
const TICKET_STALE_MS = 60_000;

/** The temporary files of writeAtomic (<file>.<pid>.tmp) and placeOwner (<lock>.<pid>-<x>.tmp). */
const TEMP_RE = /\.(\d+)(?:-[a-z0-9]+)?\.tmp$/;
/**
 * Remove the temporary files in `dir` (`names`: its listing, when the caller has it) whose writer is gone: no process with its
 * pid, or one that started after the file was written. Not in their first minute, like a ticket: the folder may be shared with
 * another host, whose pids mean nothing here.
 */
export function sweepTemps(dir: string, names?: string[]): void {
  try {
    for (const n of names ?? readdirSync(dir)) {
      const pid = Number(TEMP_RE.exec(n)?.[1]);
      if (!pid) continue;
      try {
        const at = statSync(join(dir, n)).mtimeMs;
        if (Date.now() - at > TICKET_STALE_MS && (!alive(pid) || platform.startedAt(pid) > at + 2000)) tidy(join(dir, n));
      } catch {} // gone meanwhile
    }
  } catch {} // no such folder
}

export class Locks {
  constructor(public dir: string) {}

  path = (name: string) => join(this.dir, `${name}.lock`);
  owner = (name: string) => readOwner(this.path(name));

  /** The lock's owner.json is there but names nobody now (vixtab lock --show says so): "held", or "left" by a writer that is gone; null: it names one, or there is none. */
  unreadable = (name: string): "held" | "left" | null => {
    const d = this.path(name), s = readSeen(d);
    return !s.there || s.owner ? null : abandoned(d, s) ? "left" : "held";
  };

  /**
   * One attempt. Returns a release function, or null when someone else holds the lock; throws when nobody can take it, as it
   * cannot be written (no room on its drive). `more`: extra owner fields.
   */
  tryTake(name: string, note = "", more: Partial<Owner> = {}): Held | null {
    return this.about(name, () => this.attempt(name, note, more));
  }
  /** `f`, which reads or writes a part of lock `name`: its error says which lock, and where. */
  private about = <T>(name: string, f: () => T): T => orSay(`the lock ${name} cannot be taken in ${native(this.dir)}`, f);
  private attempt(name: string, note: string, more: Partial<Owner>): Held | null {
    mkdirSync(this.dir, { recursive: true });
    const d = this.path(name), owner = me(note, more), text = JSON.stringify(owner);
    for (let i = 0; i < 3; i++) {
      let made = false;
      try {
        mkdirSync(d);
        made = true;
        lockHooks.created?.(d);
      } catch (e: any) {
        if (e?.code !== "EEXIST") {
          // Windows refuses a name whose folder is just being deleted: the lock was held a moment ago. In a folder that cannot be
          // written at all it is an error: that one refuses any other name, too.
          if (!/^(EPERM|EBUSY|EACCES)$/.test(e?.code ?? "")) throw e;
          const probe = `${d}.${tag()}.tmp`;
          writeFileSync(probe, "");
          tidy(probe);
          Bun.sleepSync(10);
          continue;
        }
        const seen = readSeen(d);
        if (abandoned(d, seen)) {
          removeAbandoned(d, seen);
          continue;
        }
        if (seen.there) return null;
        try {
          if (justNow(statSync(d).mtimeMs)) return null; // its taker is about to put its owner in
        } catch {
          continue; // released just now
        }
      }
      try {
        if (placeOwner(d, text)) return this.holding(name, owner, text); // else somebody else's by now: look again
      } catch (e) {
        try {
          if (made) rmdirSync(d);
        } catch {} // another one's by now
        throw e;
      }
    }
    return null;
  }

  /** This process holds lock `name`, whose owner.json says `text` (`owner`). */
  private holding(name: string, owner: Owner, text: string): Held {
    const d = this.path(name);
    /** Free it, unless it is another one's by now. false: owner.json could not be removed. */
    const free = (tries?: number): boolean => {
      const now = readSeen(d);
      if ((now.text === null ? now.there : now.text === text) && !dropLock(d, tries)) return false;
      process.off("exit", atExit);
      return true;
    };
    const atExit = () => void free();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (free()) return;
      // A program keeps owner.json open and lets nobody delete it (Windows; a reader of ours does not): as often as the
      // waiters look, until it is gone, at the latest when this process ends.
      const again = setInterval(() => free(0) && clearInterval(again), POLL_MS);
      again.unref();
    };
    const tell = (changed: Partial<Owner>) => {
      const now = { ...owner, ...changed }, said = JSON.stringify(now), there = readSeen(d).text;
      if (released || said === text || (there !== null && there !== text)) return; // let go, no news, or another one's by now
      this.about(name, () => writeAtomic(join(d, "owner.json"), said));
      [owner, text] = [now, said];
    };
    const give = async (pid: number): Promise<boolean> => {
      tell({ pid, started: platform.startKey(pid) });
      process.off("exit", atExit); // the lock is that one's, also when this process ends here
      for (let taken = false; ; await sleep(FIRST_MS)) {
        const now = readSeen(d);
        // Other words: that process's own. None: it has let it go again since, or it ended and whoever removed its lock takes it.
        if (now.text !== null ? now.text !== text : !now.there) taken = true;
        else if (!gone(owner)) continue;
        released = true;
        return taken;
      }
    };
    process.once("exit", atExit);
    return Object.assign(release, { tell, give });
  }

  /** Take the lock that process `from` gives to this one (Held.give), once it does. Another one has it, or that process ended before: as tryTake. */
  async takeFrom(name: string, from: number, note = ""): Promise<Held | null> {
    for (const d = this.path(name); ; await sleep(FIRST_MS)) {
      const s = readSeen(d), o = s.owner;
      if (s.there && !o && alive(from)) continue; // it cannot be read for a moment
      if (o && !gone(o)) {
        if (o.pid === from) continue;
        if (o.pid === process.pid && o.host === hostname()) {
          const owner = me(note), text = JSON.stringify(owner);
          this.about(name, () => writeAtomic(join(d, "owner.json"), text));
          return this.holding(name, owner, text);
        }
      }
      return this.tryTake(name, note);
    }
  }

  /**
   * What the holder is doing now, for the waiters and `vixtab session queue` (a separate file, written often; owner.json says who
   * holds the lock and is only ever replaced whole). Only the holder calls this.
   */
  setStatus(name: string, text: string): void {
    try {
      writeFileSync(join(this.path(name), "status.txt"), text);
    } catch {}
  }
  status(name: string): string {
    try {
      return readFileSync(join(this.path(name), "status.txt"), "utf8");
    } catch {
      return "";
    }
  }

  queueDir = (name: string) => join(this.dir, `${name}.queue`);

  /** The live waiters of a lock, first in line first. Tickets of dead or silent waiters are removed. */
  waiters(name: string): Waiter[] {
    const d = this.queueDir(name);
    if (!existsSync(d)) return [];
    const out: Waiter[] = [], names = this.about(name, () => readdirSync(d));
    sweepTemps(d, names);
    for (const f of names.filter((x) => x.endsWith(".json")).sort()) {
      const p = join(d, f);
      try {
        const w = JSON.parse(readFileSync(p, "utf8")) as Owner;
        if (!gone(w) && Date.now() - statSync(p).mtimeMs < TICKET_STALE_MS) {
          out.push({ ...w, ticket: f });
          continue;
        }
      } catch {}
      try {
        if (Date.now() - statSync(p).mtimeMs > TICKET_STALE_MS) tidy(p); // unreadable for a minute: junk
      } catch {}
    }
    return out;
  }

  /**
   * Stand in the line of `name`: a ticket named by the time the wait started (`since` keeps an earlier place in the arrival
   * order), kept by `beat`, gone with `remove` or the process's exit; a waiter that was killed goes stale in a minute.
   * The others reckon with what `claim` says: where it has changed, `beat` writes it again.
   */
  standInLine(name: string, note = "", claim: Partial<Owner> = {}, since = Date.now()): LineTicket {
    const d = this.queueDir(name);
    const file = join(d, `${String(since).padStart(15, "0")}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
    let said = "";
    const write = () => {
      const now = JSON.stringify(claim);
      writeAtomic(file, JSON.stringify(me(note, claim)));
      said = now;
    };
    const erase = () => void tidy(file); // left behind: it goes stale in a minute
    let last = Date.now();
    this.about(name, () => {
      mkdirSync(d, { recursive: true });
      write();
    });
    process.once("exit", erase);
    return {
      file,
      beat: () => {
        const changed = JSON.stringify(claim) !== said;
        if (!changed && Date.now() - last < 5_000) return;
        last = Date.now();
        try {
          changed ? write() : utimesSync(file, new Date(), new Date());
        } catch {
          try {
            write(); // removed as stale (this process was frozen): back in line at the same place
          } catch {} // next beat
        }
      },
      remove: () => {
        erase();
        process.off("exit", erase);
      },
    };
  }

  /**
   * Wait until the lock is ours (waitMs = Infinity: forever; 0: one attempt). With `queue`, in line among the callers that
   * queue (arrival order; `claim`: what their ticket says besides); a caller that only polls (tryTake, an older CLI) is still kept out by the lock directory itself.
   * Without `onWait`, a line on stderr says the wait (and the place in line) after 3 s, again when the place changes (at most
   * once a minute); `onWait` is awaited, and may throw to give up (the waiter leaves the line).
   */
  async take(
    name: string,
    waitMs = Infinity,
    note = "",
    o: { queue?: boolean; claim?: Partial<Owner>; onWait?: (s: WaitState) => unknown } = {},
  ): Promise<() => void> {
    const start = Date.now();
    let toldAt = 0, toldPlace = "";
    const ticket = o.queue ? this.standInLine(name, note, o.claim) : null;
    try {
      while (true) {
        const line = ticket ? this.waiters(name) : [];
        const mine = ticket ? line.findIndex((w) => join(this.queueDir(name), w.ticket) === ticket.file) : 0;
        if (mine <= 0) {
          const release = this.tryTake(name, note);
          if (release) return release;
        }
        const owner = this.owner(name);
        const waited = Date.now() - start;
        if (waited >= waitMs) throw new Error(`lock ${name} busy for ${Math.round(waited / 1000)} s (owner: pid ${owner?.pid ?? "?"} ${owner?.note ?? ""}${this.status(name) ? `: ${this.status(name)}` : ""})`);
        const position = Math.max(1, mine + 1), waiting = Math.max(1, line.length);
        if (o.onWait) await o.onWait({ position, waiting, owner, status: this.status(name), waitedMs: waited }); // may throw: the waiter gives up
        else if (waited > 3000) {
          const place = ticket ? `${position} of ${waiting} in line, ` : "";
          if (!toldAt || (place !== toldPlace && Date.now() - toldAt >= 60_000)) {
            console.error(`  … waiting for lock ${name} (${place}owner: pid ${owner?.pid ?? "?"} ${owner?.note ?? ""}, since ${owner?.at ?? "?"})`);
            toldAt = Date.now();
            toldPlace = place;
          }
        }
        ticket?.beat();
        // The first in line looks often, to take the lock as soon as it is free; the others only watch their place (a long
        // line of waiters reading every ticket ten times a second would cost real CPU).
        await sleep(ticket ? (position <= 1 ? FIRST_MS : 1000) : POLL_MS);
      }
    } finally {
      ticket?.remove();
    }
  }

  /** Locks currently held by a live owner whose name starts with `prefix`. */
  held(prefix: string): { name: string; owner: Owner }[] {
    if (!existsSync(this.dir)) return [];
    const names = readdirSync(this.dir);
    sweepTemps(this.dir, names);
    return names
      .filter((f) => f.endsWith(".lock") && f.startsWith(prefix))
      .map((f) => ({ name: f.slice(0, -5), owner: readOwner(join(this.dir, f)) }))
      .filter((x): x is { name: string; owner: Owner } => !!x.owner && !gone(x.owner));
  }
}
