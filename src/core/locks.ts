// Named locks that work the same on NTFS and ext4: a lock is a directory created with mkdir (atomic), holding owner.json.
// A lock whose owner died (same host, pid gone, or the pid now belongs to a process that started later) is abandoned and the
// next caller takes it over. Taking over goes through a second lock (<name>.lock.fix) and re-reads the owner inside it, so two
// callers that both see an abandoned lock cannot delete each other's fresh lock.
//
// Waiting can be first come, first served (take with `queue`): each waiter writes a ticket into <name>.queue/, named by the
// time it started waiting, and only the first live ticket may take the lock. Tickets are refreshed while their waiter polls,
// so a waiter that was killed falls out of line. The holder can publish what it is doing (status) for the waiters to show.
// A waiter may also say how long it expects to hold the lock (expectMs) and when it stops letting others pass (agedAt): the
// line is then shortest first (among equals, the one whose turn now saves the most: skipMs), except that waiters past their
// agedAt (and those that said nothing) keep their arrival order ahead of everyone else, so no waiter is overtaken forever
// (queueOrder). An older vixtab waits in plain arrival order, so everything up to the last waiter that said nothing stays in
// arrival order too: no 0.12 waiter and older waiter can wait on each other with the lock free. A caller may rank the line
// itself (take's `rank`, e.g. by what each waiter would need given the state of the thing the lock guards); it is asked
// again, fresh, right before the lock is taken.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { platform } from "../platform/index.ts";
import { alive } from "./proc.ts";
import { sleep, writeAtomic } from "./util.ts";

/**
 * started: the owner process's platform.startKey, to tell its pid from a reused one; 0 or absent = unknown. since: when it
 * started waiting for the lock (epoch ms); expectMs: how long it expects to hold the lock; agedAt: from then on nobody may
 * pass it in line. testedOn: the state its expectation was measured on (a merge: the main commit its tests passed on), for
 * a caller's `rank`. skipMs: set by such a ranking, not stored — what a turn right now saves (a merge whose tests passed on
 * the current main pushes without its re-test of that length); breaks ties of expectMs, largest first. Absent: unknown (an
 * older CLI, a lock without such a queue).
 */
export type Owner = {
  pid: number;
  host: string;
  at: string;
  note: string;
  started?: number;
  since?: number;
  expectMs?: number;
  agedAt?: number;
  testedOn?: string;
  skipMs?: number;
};
export type Waiter = Owner & { ticket: string };
/** One round of waiting: the place in the ordered line (1 = next), the line itself, the holder and its status. */
export type WaitState = { position: number; waiting: number; owner: Owner | null; status: string; waitedMs: number; line: Waiter[] };
/** What a queued waiter says about itself (take's `expect`): see Owner. since: keep a place it had before (default: now). */
export type QueueClaim = { expectMs?: number; agingMs?: number; since?: number; testedOn?: string };

/**
 * The order of a lock's line (waiters in arrival order, as `waiters` returns them): the prefix up to and including the last
 * waiter that said nothing about itself (an older vixtab, which waits in arrival order) stays in arrival order; after it,
 * first every waiter that may no longer be passed (its agedAt is past) in arrival order, then the others, shortest expectMs
 * first (between equals the largest skipMs first, then arrival order). With no waiter saying anything this is plain arrival order.
 */
export function queueOrder<W extends Owner>(line: W[], now = Date.now()): W[] {
  let cut = 0;
  line.forEach((w, i) => { if (w.expectMs === undefined) cut = i + 1; });
  const rest = line.slice(cut), fixed = (w: W) => w.agedAt === undefined || w.agedAt <= now;
  return [...line.slice(0, cut), ...rest.filter(fixed), ...rest.filter((w) => !fixed(w)).sort((a, b) => a.expectMs! - b.expectMs! || (b.skipMs ?? 0) - (a.skipMs ?? 0))];
}

/**
 * How long until `line[upTo]` may take the lock, by what the holder and those ahead of it expect (ms). Each that said nothing
 * (an older vixtab: `older` counts them) is taken at `medianMs`, the holder at what is left of that since it took the lock.
 * The holder counts with what it has left of its own expectation.
 */
export function expectedWait(owner: Owner | null, line: Owner[], upTo: number, medianMs: number, now = Date.now()): { ms: number; older: number } {
  let ms = 0, older = 0;
  if (owner) {
    if (owner.expectMs === undefined) older++;
    ms += Math.max(0, (owner.expectMs ?? medianMs) - (now - Date.parse(owner.at)));
  }
  for (const w of line.slice(0, Math.max(0, upTo))) {
    if (w.expectMs === undefined) older++;
    ms += w.expectMs ?? medianMs;
  }
  return { ms, older };
}

const readOwner = (d: string): Owner | null => {
  try {
    return JSON.parse(readFileSync(join(d, "owner.json"), "utf8"));
  } catch {
    return null;
  }
};
let selfStarted: number | undefined;
const myStart = () => (selfStarted ??= platform.startKey(process.pid));
const me = (note: string, more: Partial<Owner> = {}): Owner => ({ pid: process.pid, host: hostname(), at: new Date().toISOString(), note, started: myStart(), ...more });
/** The process that wrote `o` is gone: dead, or its pid was given to a process that started later. Other hosts: unknown, so no. */
export function gone(o: Owner): boolean {
  if (o.host !== hostname()) return false;
  if (!alive(o.pid)) return true;
  const s = o.started ? platform.startKey(o.pid) : 0;
  return s > 0 && Math.abs(s - o.started!) > 2000;
}
function abandoned(d: string, o: Owner | null): boolean {
  if (o) return gone(o);
  try {
    return Date.now() - statSync(d).mtimeMs > 10_000; // just created, owner.json not written yet
  } catch {
    return false;
  }
}
function removeAbandoned(d: string, seenPid: number | undefined): void {
  const fix = `${d}.fix`;
  try {
    mkdirSync(fix);
  } catch {
    try {
      if (Date.now() - statSync(fix).mtimeMs > 5_000) rmSync(fix, { recursive: true, force: true });
    } catch {}
    return;
  }
  try {
    const o = readOwner(d);
    if (existsSync(d) && abandoned(d, o) && o?.pid === seenPid) rmSync(d, { recursive: true, force: true });
  } finally {
    rmSync(fix, { recursive: true, force: true });
  }
}

/** A queue ticket not refreshed for this long belongs to a waiter that stopped polling (killed, or on another host). */
const TICKET_STALE_MS = 60_000;

export class Locks {
  constructor(public dir: string) {}

  path = (name: string) => join(this.dir, `${name}.lock`);
  owner = (name: string) => readOwner(this.path(name));

  /** One attempt. Returns a release function, or null when someone else holds the lock. `more`: extra owner fields. */
  tryTake(name: string, note = "", more: Partial<Owner> = {}): (() => void) | null {
    mkdirSync(this.dir, { recursive: true });
    const d = this.path(name);
    for (let i = 0; i < 3; i++) {
      try {
        mkdirSync(d);
      } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
        const o = readOwner(d);
        if (!abandoned(d, o)) return null;
        removeAbandoned(d, o?.pid);
        continue;
      }
      writeFileSync(join(d, "owner.json"), JSON.stringify(me(note, more)));
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        process.off("exit", release);
        if (readOwner(d)?.pid === process.pid) rmSync(d, { recursive: true, force: true });
      };
      process.once("exit", release);
      return release;
    }
    return null;
  }

  /**
   * What the holder is doing now, for the waiters and `vixtab session queue` (a separate file: owner.json is never rewritten,
   * so a reader never sees it half written). Only the holder calls this.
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
    const out: Waiter[] = [];
    for (const f of readdirSync(d).filter((x) => x.endsWith(".json")).sort()) {
      const p = join(d, f);
      try {
        const w = JSON.parse(readFileSync(p, "utf8")) as Owner;
        if (!gone(w) && Date.now() - statSync(p).mtimeMs < TICKET_STALE_MS) {
          out.push({ ...w, ticket: f });
          continue;
        }
      } catch {}
      try {
        if (Date.now() - statSync(p).mtimeMs > TICKET_STALE_MS) rmSync(p, { force: true }); // unreadable for a minute: junk
      } catch {}
    }
    return out;
  }

  /**
   * Wait until the lock is ours (waitMs = Infinity: forever; 0: one attempt). With `queue`, in line among the callers that
   * queue (queueOrder: arrival order, or shortest first with `expect`; `rank` orders the line instead, asked with fresh =
   * true right before a waiter that is next takes the free lock — not next any more by that fresh ranking, it waits on); a
   * caller that only polls (tryTake, an older CLI) is still kept out by the lock directory itself. `expect` also goes into
   * owner.json once the lock is taken. Without `onWait`, a line on stderr says the wait (and the place in line) after 3 s,
   * again when the place changes (at most once a minute); `onWait` is awaited, and may throw to give up (the waiter leaves
   * the line). `beforeTake`: awaited when a waiter that has waited at least one round is next and finds the lock free, right
   * before it takes it; may throw to give up, too.
   */
  async take(
    name: string,
    waitMs = Infinity,
    note = "",
    o: {
      queue?: boolean;
      onWait?: (s: WaitState) => unknown;
      beforeTake?: () => unknown;
      expect?: QueueClaim;
      rank?: (line: Waiter[], fresh: boolean) => Waiter[];
    } = {},
  ): Promise<() => void> {
    const e = o.expect, start = Date.now(), since = e?.since ?? start;
    const claim: Partial<Owner> = e
      ? { since, expectMs: e.expectMs, agedAt: e.agingMs === undefined ? undefined : since + e.agingMs, ...(e.testedOn ? { testedOn: e.testedOn } : {}) }
      : {};
    const rank = o.rank ?? ((l: Waiter[]) => queueOrder(l));
    let toldAt = 0, toldPlace = "", rounds = 0;
    let ticket: { file: string; write: () => void; beat: () => void; remove: () => void } | null = null;
    if (o.queue) {
      const d = this.queueDir(name);
      mkdirSync(d, { recursive: true });
      // Named by the time it started waiting: `since` keeps an earlier place in the arrival order.
      const file = join(d, `${String(since).padStart(15, "0")}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
      const write = () => writeAtomic(file, JSON.stringify(me(note, claim)));
      let last = Date.now();
      ticket = {
        file,
        write,
        beat: () => {
          if (Date.now() - last < 5_000) return;
          last = Date.now();
          try {
            utimesSync(file, new Date(), new Date());
          } catch {
            try {
              write(); // removed as stale (this process was frozen): back in line at the same place
            } catch {} // next beat
          }
        },
        remove: () => {
          try {
            rmSync(file, { force: true });
          } catch {} // left behind: it goes stale in a minute
        },
      };
      write();
      process.once("exit", ticket.remove);
    }
    try {
      while (true) {
        const placeIn = (l: Waiter[]) => (ticket ? l.findIndex((w) => join(this.queueDir(name), w.ticket) === ticket!.file) : 0);
        const line = ticket ? rank(this.waiters(name), false) : [];
        const mine = placeIn(line);
        if (mine <= 0) {
          const free = rounds > 0 && !existsSync(this.path(name));
          if (free && o.beforeTake) await o.beforeTake();
          // Still next when ranked on the state of right now (the holder that just left may have changed it)?
          if (!(free && ticket && o.rank && placeIn(rank(this.waiters(name), true)) > 0)) {
            const release = this.tryTake(name, note, claim);
            if (release) return release;
          }
        }
        const owner = this.owner(name);
        const waited = Date.now() - start;
        if (waited >= waitMs) throw new Error(`lock ${name} busy for ${Math.round(waited / 1000)} s (owner: pid ${owner?.pid ?? "?"} ${owner?.note ?? ""}${this.status(name) ? `: ${this.status(name)}` : ""})`);
        const position = Math.max(1, mine + 1), waiting = Math.max(1, line.length);
        if (o.onWait) await o.onWait({ position, waiting, owner, status: this.status(name), waitedMs: waited, line }); // may throw: the waiter gives up
        else if (waited > 3000) {
          const place = ticket ? `${position} of ${waiting} in line, ` : "";
          if (!toldAt || (place !== toldPlace && Date.now() - toldAt >= 60_000)) {
            console.error(`  … waiting for lock ${name} (${place}owner: pid ${owner?.pid ?? "?"} ${owner?.note ?? ""}, since ${owner?.at ?? "?"})`);
            toldAt = Date.now();
            toldPlace = place;
          }
        }
        ticket?.beat();
        rounds++;
        // The first in line looks often, to take the lock as soon as it is free; the others only watch their place (a long
        // line of waiters reading every ticket ten times a second would cost real CPU).
        await sleep(ticket ? (position <= 1 ? 100 : 1000) : 250);
      }
    } finally {
      if (ticket) {
        ticket.remove();
        process.off("exit", ticket.remove);
      }
    }
  }

  /** Locks currently held by a live owner whose name starts with `prefix`. */
  held(prefix: string): { name: string; owner: Owner }[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".lock") && f.startsWith(prefix))
      .map((f) => ({ name: f.slice(0, -5), owner: readOwner(join(this.dir, f)) }))
      .filter((x): x is { name: string; owner: Owner } => !!x.owner && !abandoned(join(this.dir, `${x.name}.lock`), x.owner));
  }
}
