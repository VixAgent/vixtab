// The line of a project's "merge-main" lock, as `ticket merge` waits in it (mainline.ts pushFromWorktree). The lock is the
// project's critical path: while one merge holds it (its locked phase), every other finished ticket waits. So:
//  - Order (merge.shortFirst): shortest expected locked run first. While main is still the commit its pre tests passed on, a
//    merge only pushes under the lock: it expects no test run, and among such merges the one whose re-test that saves is the
//    longest goes first (only the first of them gets that turn: its push moves main). Once main moves it must test again, and
//    expects as long as
//    its pre phase took, or what its test command declared during the pre run (VIXTAB_LOCKED_ESTIMATE); a merge without a pre
//    phase expects the recent median. Without a test command, or for a board edit: a few seconds. Each waiter looks at main
//    every few seconds and rewrites its expectation in its queue ticket.
//  - Aging (merge.aging): a merge that has waited longer than aging × the recent median locked run is no longer overtaken —
//    from then on it keeps its arrival order ahead of every merge that is not that old (locks.ts queueOrder).
//  - Conflict watch (merge.watchConflicts): while waiting, the branch is checked against main each time main moves (pushes of
//    this repository update the remote-tracking ref; a fetch every 60 s sees the others) with `git merge-tree`. On a conflict
//    the merge leaves the line at once, without the lock; its caller rebases (exit 4, the worktree mid-rebase, as before).
//    Coming back within 30 minutes (the conflict resolved), it keeps the place it had: it never used the lock.
//  - History: each locked phase records how long it held the lock and how long its tests ran (<locks>/merge-main.history.json),
//    for the median.
// What happened in the line (place at entry, expected run, overtakes and why, leaving early) goes into the merged / failed
// event as `queue`.
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Config, mainRef } from "./config.ts";
import { Locks, type Owner, type WaitState, type Waiter, expectedWait, queueOrder } from "./locks.ts";
import { git } from "./run.ts";
import { fmtDuration } from "./tabs.ts";
import { escapeRe, fileKey, fmtSec, pathKey, writeAtomic } from "./util.ts";

export const MERGE_LOCK = "merge-main";
/** What a merge without tests, or a board edit, expects to hold the lock (fetch, rebase, push). */
export const SHORT_HOLD_MS = 10_000;
/** A board edit in the merge line: a few seconds, never passed (it keeps its arrival order ahead of merges that may be). */
export const BOARD_EDIT = { expectMs: SHORT_HOLD_MS, agingMs: 0 };
/** The median locked run while there is no history yet. */
const DEFAULT_MEDIAN_MS = 5 * 60_000;
/** Aging never comes sooner than this. */
const MIN_AGING_MS = 60_000;
const HISTORY_MAX = 30;
/** A merge that left the line on a conflict keeps its place when it comes back within this. */
export const KEEP_PLACE_MS = 30 * 60_000;
/** How often a waiter looks at main (a local ref), and fetches it (only when it is not next in line). */
const LOOK_MS = 3_000;
const FETCH_MS = 60_000;

/**
 * One turn with the lock: when it was taken, how long it was held, how long its tests ran (null: no tests ran under the lock),
 * and what its holder said in line (note, since, expectMs, agedAt: owner.json), to tell the waiters who passed them and why.
 */
export type LockedRun = { at: string; holdMs: number; lockedMs: number | null; pushOnly?: boolean } & Partial<Pick<Owner, "note" | "since" | "expectMs" | "agedAt" | "testedOn">>;

const historyFile = (c: Config) => join(c.locks, `${MERGE_LOCK}.history.json`);
export function lockedHistory(c: Config): LockedRun[] {
  try {
    const h = JSON.parse(readFileSync(historyFile(c), "utf8"));
    return Array.isArray(h) ? h.filter((x) => x && typeof x.holdMs === "number") : [];
  } catch {
    return [];
  }
}
/** Only the holder of "merge-main" calls this (before it releases the lock), so writes never race. */
export function recordLockedRun(c: Config, r: LockedRun): void {
  try {
    mkdirSync(c.locks, { recursive: true });
    const o = new Locks(c.locks).owner(MERGE_LOCK);
    const said = o?.pid === process.pid ? { note: o.note, since: o.since, expectMs: o.expectMs, agedAt: o.agedAt, testedOn: o.testedOn } : {};
    writeAtomic(historyFile(c), JSON.stringify([...lockedHistory(c), { ...r, ...said }].slice(-HISTORY_MAX)));
  } catch {} // a missing record only makes the median older
}
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
/** The median time of the recent locked phases that ran the tests again (the long ones); null: none recorded. */
export const medianLockedMs = (c: Config) => median(lockedHistory(c).flatMap((r) => (r.lockedMs === null ? [] : [r.lockedMs])));
/** The locked run a merge without a pre phase expects: the recent median, else 5 minutes. */
export const expectedLockedMs = (c: Config) => medianLockedMs(c) ?? DEFAULT_MEDIAN_MS;
/** After how long in line a merge is no longer overtaken: merge.aging × the recent median locked run, at least a minute. */
export const agingMsOf = (c: Config, med = medianLockedMs(c)) => Math.max(MIN_AGING_MS, Math.round(c.merge.aging * (med ?? DEFAULT_MEDIAN_MS)));

/** What a merge went through in the line, for its merged / failed event (seconds). */
export type QueueInfo = {
  /** Place and length of the line when it started waiting (1 of 1: nobody ahead). */
  position: number;
  waiting: number;
  /** The locked run it expected, and after how long in line it stopped letting others pass. */
  expectSec: number | null;
  agingSec: number;
  /** "short-first" or "arrival" (merge.shortFirst: false). */
  order: string;
  /** It came back after leaving on a conflict, at the place it had. */
  keptPlace: boolean;
  /** Merges that took the lock before it although they started waiting later, and why. */
  overtaken: { by: string; reason: string }[];
  /** Why it left the line before getting the lock ("conflict"); null: it did not. */
  left: string | null;
};
export const newQueueInfo = (): QueueInfo => ({ position: 1, waiting: 1, expectSec: null, agingSec: 0, order: "short-first", keptPlace: false, overtaken: [], left: null });

/** Thrown out of the wait when main moved and the branch now conflicts with it: the merge leaves the line. */
export class ConflictWhileWaiting extends Error {
  constructor(public main: string, public files: string[]) {
    super(`conflict with ${main.slice(0, 10)} in ${files.join(", ")}`);
  }
}

/**
 * The files where worktree W's HEAD conflicts with commit `main` (git merge-tree, nothing written to the worktree); [] when
 * it merges cleanly; null when this git cannot tell (older than 2.38, or another failure).
 */
export function conflictFiles(W: string, main: string): string[] | null {
  const r = git(W, "merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", main);
  if (r.code === 0) return [];
  if (r.code !== 1) return null;
  return [...new Set(r.out.split("\n").slice(1).map((l) => l.trim()).filter(Boolean))];
}

/** A fetch of main that gives up after 30 s and never fails the merge: the watch only looks again later. */
async function fetchQuietly(c: Config, W: string): Promise<void> {
  const p = Bun.spawn(["git", "fetch", "-q", c.remote, c.branch], { cwd: W, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const timer = setTimeout(() => p.kill(), 30_000);
  try {
    await p.exited;
  } finally {
    clearTimeout(timer);
  }
}

// The place a merge had when it left on a conflict, by worktree: <locks>/merge-main.places/<worktree>.json = { since, at }.
const placeFile = (c: Config, W: string) => join(c.locks, `${MERGE_LOCK}.places`, `${fileKey(pathKey(W))}.json`);
function keptPlace(c: Config, W: string): number | null {
  const f = placeFile(c, W);
  try {
    const p = JSON.parse(readFileSync(f, "utf8"));
    rmSync(f, { force: true });
    return typeof p.since === "number" && Date.now() - Date.parse(p.at) < KEEP_PLACE_MS ? p.since : null;
  } catch {
    return null;
  }
}
function keepPlace(c: Config, W: string, since: number): void {
  try {
    mkdirSync(join(c.locks, `${MERGE_LOCK}.places`), { recursive: true });
    writeAtomic(placeFile(c, W), JSON.stringify({ since, at: new Date().toISOString() }));
  } catch {}
}

const fmtMs = (ms: number) => fmtSec(ms / 1000);
const fmtWait = (w: { ms: number; older: number }) => `~${fmtMs(w.ms)}${w.older ? ` (${w.older} from an older vixtab counted at the median)` : ""}`;
const shortNote = (note: string) => note.replace(/^merge (.*[\\/])?/, "merge ");
/** ", expects 5m00s" / ", expects a push only" for a holder or waiter as of main now (asOf); "" when it said nothing. */
const expects = (w: Owner) => (w.expectMs === undefined ? "" : `, expects ${w.skipMs && !w.expectMs ? "a push only" : fmtMs(w.expectMs)}`);

/**
 * A reader of the commit main's remote-tracking ref points at, from the ref file (or packed-refs; git rev-parse as the last
 * resort): cheap enough for every round of every waiter.
 */
export function mainShaReader(c: Config, cwd: string): () => string {
  const common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir").out.trim();
  const ref = `refs/remotes/${c.remote}/${c.branch}`;
  return () => {
    try {
      const s = readFileSync(join(common, ref), "utf8").trim();
      if (/^[0-9a-f]{40,64}$/.test(s)) return s;
    } catch {}
    try {
      const m = new RegExp(`^([0-9a-f]{40,64}) ${escapeRe(ref)}$`, "m").exec(readFileSync(join(common, "packed-refs"), "utf8"));
      if (m) return m[1];
    } catch {}
    return git(cwd, "rev-parse", "-q", "--verify", `${mainRef(c)}^{commit}`).out.trim();
  };
}

/**
 * A waiter (or the holder) as it stands with main at `main`: a merge whose tests passed on that very commit only pushes
 * under the lock — it expects 0, and its turn now saves its re-test (skipMs, the tie-break: largest first).
 */
export const asOf = <W extends Owner>(w: W, main: string): W =>
  w.testedOn && w.testedOn === main && w.expectMs !== undefined ? { ...w, expectMs: 0, skipMs: w.expectMs } : w;
/** The merge line in order, as of main at `main`. */
export const mergeOrder = <W extends Owner>(line: W[], main: string, now = Date.now()): W[] => queueOrder(line.map((w) => asOf(w, main)), now);

/** Why the holder of turn `r`, which started waiting after this merge, took the lock first. */
function overtakeReason(owner: LockedRun, mine: number | undefined): string {
  if (owner.agedAt !== undefined && owner.agedAt === owner.since) return "it is never passed (a board edit, or arrival order)";
  if (owner.agedAt !== undefined && owner.agedAt <= Date.parse(owner.at)) return "it had waited past its aging limit";
  if (owner.pushOnly && owner.testedOn)
    return `it only had to push: main was still what its tests passed on${owner.expectMs ? ` (saving a ${fmtMs(owner.expectMs)} re-test)` : ""}`;
  if (owner.expectMs !== undefined && (mine === undefined || owner.expectMs < mine))
    return `shorter: it expected ${fmtMs(owner.expectMs)}${mine === undefined ? "" : `, this merge ${fmtMs(mine)}`}`;
  return "it did not wait in this order (a board edit, or an older vixtab)";
}

export type WaitOptions = {
  /** The lock owner's note ("merge <worktree>"). */
  note: string;
  /** The locked run this merge expects when it has to test again (ms). */
  expectMs: number;
  /** The main commit the branch is on now (the watch looks for moves from there); null: no watch. */
  base: string | null;
  /**
   * The main commit the pre phase's tests passed on (testedOn in its queue ticket). While main is still that commit, the
   * locked phase only pushes: the merge expects no test run. null: it tests under the lock anyway.
   */
  tested: string | null;
  info: QueueInfo;
  /** Main moved and the branch conflicts with it: rebase now (a real conflict throws, exit 4). Returns main's new sha. */
  rebase: () => string;
};

/**
 * Wait in line for "merge-main" and take it (see the top of this file). Prints where it stands: once after a second of
 * waiting, then when its place changes (at most every 30 s); once it has the lock (or leaves), the later merges that passed
 * it and why (from the history of turns). Returns the release.
 */
export async function takeMergeLock(c: Config, W: string, o: WaitOptions): Promise<() => void> {
  const L = new Locks(c.locks), info = o.info;
  const kept = keptPlace(c, W);
  let since = kept ?? Date.now();
  info.keptPlace = kept !== null;
  if (kept !== null) console.log(`== Back in the merge line at the place it left ${fmtDuration(Date.now() - kept)} ago (it left on a conflict and never held the lock)`);
  const agingMs = agingMsOf(c);
  info.order = c.merge.shortFirst ? "short-first" : "arrival";
  info.agingSec = Math.round(agingMs / 1000);
  info.expectSec = Math.round(o.expectMs / 1000);
  let base = o.base, tested = o.tested;
  const readMain = mainShaReader(c, W);
  let main = readMain(), mainAt = Date.now();
  /** Main as this repository knows it: read again at most once a second, or now when `fresh`. */
  const mainNow = (fresh = false) => {
    if (fresh || Date.now() - mainAt >= 1000) [main, mainAt] = [readMain() || main, Date.now()];
    return main;
  };
  // Every waiter ranks the line the same way, as of main now: a push moves the merges it made stale back to their re-test.
  const rank = (line: Waiter[], fresh: boolean) => mergeOrder(line, mainNow(fresh));
  while (true) {
    let first = true, toldAt = 0, toldPlace = "", lastLook = Date.now(), lastFetch = Date.now(), watch = c.merge.watchConflicts && !!base;
    /** When main moved since the last look and the watch is on: does the branch conflict with it? Throws when it does. */
    const look = () => {
      const m = mainNow(true);
      if (!watch || !m || m === base) return;
      base = m;
      const files = conflictFiles(W, m);
      if (files === null) {
        watch = false;
        console.log(`   (conflict watch off: git merge-tree --write-tree failed here — git 2.38 or later is needed)`);
      } else if (files.length) throw new ConflictWhileWaiting(m, files);
    };
    const onWait = async (s: WaitState) => {
      const now = Date.now();
      if (first) {
        first = false;
        info.position = s.position;
        info.waiting = s.waiting;
      }
      const o2 = s.owner ? asOf(s.owner, main) : null;
      const place = `${s.position} of ${s.waiting}`;
      if ((!toldAt && s.waitedMs >= 1000) || (toldAt && place !== toldPlace && now - toldAt >= 30_000)) {
        const holder = o2 ? `; holder: ${shortNote(o2.note)} for ${fmtDuration(now - Date.parse(o2.at))}${expects(o2)}${s.status ? ` — ${s.status}` : ""}` : "";
        const mine = tested && main === tested ? "a push only (main is still what its tests passed on)" : fmtMs(o.expectMs);
        console.log(`== Waiting for the merge lock "${MERGE_LOCK}": ${place} in line, expected wait ${fmtWait(expectedWait(o2, s.line, s.position - 1, expectedLockedMs(c), now))}; this merge expects ${mine}${holder}`);
        toldAt = now;
        toldPlace = place;
      }
      if (!watch || now - lastLook < LOOK_MS) return;
      lastLook = now;
      // Next in line: no fetch (the lock comes soon, and the locked phase fetches anyway).
      if (s.position > 1 && now - lastFetch >= FETCH_MS) {
        lastFetch = now;
        await fetchQuietly(c, W);
      }
      look();
    };
    const entered = Date.now();
    /** The turns with the lock since this merge entered the line, of merges that came after it: who passed it, and why. */
    const passed = () => {
      for (const r of lockedHistory(c).filter((r) => Date.parse(r.at) >= entered && r.since !== undefined && r.since > since)) {
        if (info.overtaken.length >= 50) break;
        const reason = overtakeReason(r, o.expectMs);
        info.overtaken.push({ by: shortNote(r.note ?? "?"), reason });
        console.log(`   passed in line by ${shortNote(r.note ?? "?")}: ${reason}`);
      }
    };
    // Arrival order: everyone is past aging at once.
    const expect = { since, expectMs: o.expectMs, testedOn: tested ?? undefined, agingMs: c.merge.shortFirst ? agingMs : 0 };
    try {
      // Right before taking a lock it waited for: the holder that just left has usually moved main (its push updated the
      // remote-tracking ref here), and a conflict found now costs no turn with the lock.
      const release = await L.take(MERGE_LOCK, Infinity, o.note, { queue: true, onWait, beforeTake: look, expect, rank });
      passed();
      return release;
    } catch (e) {
      if (!(e instanceof ConflictWhileWaiting)) throw e;
      passed();
      info.left = "conflict";
      keepPlace(c, W, since);
      const shown = e.files.slice(0, 10).join(", ") + (e.files.length > 10 ? ` and ${e.files.length - 10} more` : "");
      console.log(`== ${c.branch} moved to ${e.main.slice(0, 10)} and this branch now conflicts with it (${shown}): leaving the merge line without taking the lock`);
      base = o.rebase(); // a real conflict ends the merge here (exit 4)
      // The rebase went through after all (merge-tree and a rebase may judge differently): back in line, same place, and
      // the tests run again under the lock.
      console.log("   the rebase went through after all — back in the merge line at the same place; the tests run again under the lock");
      info.left = null;
      tested = null;
      since = keptPlace(c, W) ?? since;
    }
  }
}

/** The merge line for people (vixtab session queue): the holder, then each waiter in order with its expected wait. */
export function mergeQueueLines(c: Config, now = Date.now()): string[] {
  const L = new Locks(c.locks), out: string[] = [];
  const main = mainShaReader(c, c.repo)();
  const raw = L.owner(MERGE_LOCK), held = !!raw && L.held(MERGE_LOCK).some((h) => h.name === MERGE_LOCK);
  const o = held ? asOf(raw!, main) : null;
  const st = L.status(MERGE_LOCK);
  out.push(`${MERGE_LOCK} lock: ${o ? `pid ${o.pid} ${o.note}, for ${fmtDuration(now - Date.parse(o.at))}${expects(o)}${st ? ` — ${st}` : ""}` : "free"}`);
  const ordered = mergeOrder(L.waiters(MERGE_LOCK), main, now);
  const med = medianLockedMs(c);
  const how = c.merge.shortFirst ? `shortest first, no passing after ${fmtMs(agingMsOf(c, med))} in line` : "arrival order";
  out.push(
    `merge line (${how}): ${
      ordered.length
        ? ordered
            .map((w, i) => {
              const aged = w.agedAt !== undefined && w.agedAt <= now && w.expectMs !== undefined && c.merge.shortFirst ? ", no longer passed" : "";
              const waited = fmtDuration(now - (w.since ?? Date.parse(w.at)));
              return `${i + 1}. pid ${w.pid} ${w.note} (${expects(w).slice(2) || "expects ? (older vixtab)"}, in line ${waited}${aged}, expected wait ${fmtWait(expectedWait(o, ordered, i, expectedLockedMs(c), now))})`;
            })
            .join(" · ")
        : "nobody"
    }`,
  );
  const runs = lockedHistory(c);
  if (runs.length) out.push(`recent locked runs: ${runs.length} recorded, tests re-ran in ${runs.filter((r) => r.lockedMs !== null).length}, median ${med === null ? "-" : fmtMs(med)}`);
  return out;
}
