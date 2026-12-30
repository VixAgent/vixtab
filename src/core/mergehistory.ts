// What the recent merges of a project took, for the estimates of the next one, and its last vixtab gate --full.
//  - <locks>/merge-main.history.json: one entry per turn with the merge lock that pushed (LockedRun).
//  - <locks>/merge-main.full-run.json: the last green vixtab gate --full; its length is the estimate of the next one.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { MERGE_LOCK } from "./maingit.ts";
import type { FullRun } from "./select.ts";
import { writeAtomic } from "./util.ts";

const HISTORY_MAX = 30;

/**
 * One turn with the lock: when it was taken, how long it was held, how long the tests ran under it (null: none did), how long
 * they ran before it, without the wait for a slot (null: none did), and how long merge.final ran (null: it did not).
 */
export type LockedRun = { at: string; holdMs: number; lockedMs: number | null; preMs?: number | null; finalMs?: number | null; pushOnly?: boolean };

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
    writeAtomic(historyFile(c), JSON.stringify([...lockedHistory(c), r].slice(-HISTORY_MAX)));
  } catch {} // a missing record only makes the median older
}

const fullRunFile = (c: Config) => join(c.locks, `${MERGE_LOCK}.full-run.json`);
export function lastFullRun(c: Config): FullRun | null {
  try {
    const r = JSON.parse(readFileSync(fullRunFile(c), "utf8"));
    return r && typeof r.at === "string" && typeof r.sha === "string" ? { at: r.at, sha: r.sha, ...(typeof r.ms === "number" ? { ms: r.ms } : {}) } : null;
  } catch {
    return null;
  }
}
export function recordFullRun(c: Config, r: FullRun): void {
  try {
    mkdirSync(c.locks, { recursive: true });
    writeAtomic(fullRunFile(c), JSON.stringify(r));
  } catch {} // not recorded: the next one has no estimate
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
/** The median time of the recent test runs before the lock; null: none recorded. */
export const medianPreMs = (c: Config) => median(lockedHistory(c).flatMap((r) => (typeof r.preMs === "number" ? [r.preMs] : [])));
/** The median time of the recent merge.final runs; null: none recorded. */
export const medianFinalMs = (c: Config) => median(lockedHistory(c).flatMap((r) => (typeof r.finalMs === "number" ? [r.finalMs] : [])));
