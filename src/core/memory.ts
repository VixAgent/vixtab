// What everything but the heavy runs holds of the machine's memory, over time: <machine locks>/memory.jsonl, one line at most every STEP_MS by whoever
// looks at the machine anyway (a gate, vixtab watch ram). The gate of the heavy pool (heavy.ts) learns from it what to leave to the other programs:
// the most that they took more within the time such a run takes.
import { statSync } from "node:fs";
import { join } from "node:path";
import { appendLine, readLines } from "./phaselog.ts";

/** MB. commit: promised by the system (0 where it limits nothing); ram: in use. */
export type Mem = { commit: number; ram: number };
export type Look = Mem & { at: number };

const STEP_MS = 10_000;
/** About a day of lines in each of the 2 files. */
const MAX_BYTES = 512 * 1024;
const memoryFile = (machineLocks: string) => join(machineLocks, "memory.jsonl");

/** Write down what the others hold (`of`; null: it cannot be told), unless somebody has just done so. */
export function noteOthers(machineLocks: string, of: () => Mem | null): void {
  const age = Date.now() - (statSync(memoryFile(machineLocks), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  if (Math.abs(age) < STEP_MS) return;
  const m = of();
  if (m) appendLine(memoryFile(machineLocks), { at: Date.now(), commit: Math.round(m.commit), ram: Math.round(m.ram) }, MAX_BYTES);
}
export const readOthers = (machineLocks: string): Look[] => readLines<Look>(memoryFile(machineLocks), (x) => [x.at, x.commit, x.ram].every(Number.isFinite));

/**
 * The one risk that is chosen, for the runs (heavy.ts together) as for the reserve (risen): 1 in 20 goes past what is expected. So 19 earlier ones are
 * looked at and the greatest counts: the next is as likely as each of them to be the greatest of the 20.
 */
export const EARLIER = 19;
/** The looks are up to 30 s apart (vixtab watch ram): in a shorter span they would show nothing. */
const SHORTEST_MS = 60_000;

/** How much less than now (the last look) the others held at the least within the last `ms`. */
export function less(looks: Look[], ms: number, now = Date.now()): Mem {
  const last = looks.at(-1), of = looks.filter((l) => l.at >= now - ms), by = (v: (l: Look) => number) => (last ? v(last) - of.reduce((a, l) => Math.min(a, v(l)), v(last)) : 0);
  return { commit: by((l) => l.commit), ram: by((l) => l.ram) };
}

/**
 * The most that what the others hold rose within `ms`, over the last looks that cover EARLIER times as long; null: there are not that many. Time without a
 * look for longer than a span is not covered, and a rise across it is not counted: nobody knows how fast it came.
 */
export function risen(looks: Look[], ms: number): Mem | null {
  const span = Math.max(ms, SHORTEST_MS);
  let from = looks.length - 1, covered = 0;
  for (; from > 0 && covered < EARLIER * span; from--) {
    const gap = looks[from].at - looks[from - 1].at;
    if (gap <= span) covered += Math.max(0, gap);
  }
  if (covered < EARLIER * span) return null;
  const most = (v: (l: Look) => number): number => {
    // low: the looks of the span that ends at j, without those that a later one is below; the first is the lowest. The span starts at the last look that
    // is at least `span` before j, so it is never shorter than asked.
    let best = 0, start = from, low: number[] = [];
    for (let j = from; j < looks.length; j++) {
      if (j > from && looks[j].at - looks[j - 1].at > span) [start, low] = [j, []];
      while (start < j && looks[start + 1].at <= looks[j].at - span) start++;
      while (low.length && low[0] < start) low.shift();
      while (low.length && v(looks[low.at(-1)!]) >= v(looks[j])) low.pop();
      low.push(j);
      best = Math.max(best, v(looks[j]) - v(looks[low[0]]));
    }
    return best;
  };
  return { commit: most((l) => l.commit), ram: most((l) => l.ram) };
}
