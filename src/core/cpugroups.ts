// Heavy runs on a machine with several processor groups (Windows with more than 64 logical CPUs). Each run — a vixtab heavy,
// a merge's test command, each part of a split or grouped step — starts in the group with the most room at that moment, and
// what it starts begins there too. The placement is a preference, never a prohibition: a program that places its own threads
// (a renderer with one worker per CPU of group 0) must get the CPUs it asks for. Measured on Windows 10 19045 with 2 groups of
// 44 CPUs, trees of 15 processes; Windows 11 not measured:
//   nothing                                   each new process in a group of Windows' choice (7 : 7), whatever the load
//   job object with a group list (≤ 1.0.2)    all stay, but a thread for another group is refused (error 31): a hidden
//                                             Chromium that draws with SwiftShader waits for its 16 threads for ever
//   that job object, widened afterwards       every later process runs in group 0; an empty list is refused (error 24)
//   that job object, its limit lifted at once threads for every group are granted; the loader's go to the old group, and later
//                                             children to group 0 (98 of 180 in place)
//   SetProcessDefaultCpuSets                  not inherited: 7 of 14 descendants in the group
//   process affinity with a group             what is born after it stays, all of it, and threads for every group are granted;
//                                             set from outside right after the start it comes too early (0 of 32), and it
//                                             cannot be taken back
// So a run is born from a process of its own that sets its own affinity first (ingroup.ts); vixtab itself never moves, except
// vixtab heavy right before it starts its command: it lives for that alone. The call with a group (NtSetInformationProcess) is
// not documented: when Windows refuses it, runs are not placed, and we say so.
//   load of a group = its busy share now + the CPUs of the runs placed in it in the last 90 s (not busy yet) / its CPUs
//                     + 1 when it is full (95 % and more)
// A full group shows 100 % whatever waits in it, and heavy runs have a low priority: measured, a test part that takes 1–2 s in
// a group with room took 19–36 s in a full one. So promises to the other group alone do not send a run to a full one.
// A run that was granted more CPUs than a group has is not placed in one: Windows spreads its processes over all of them.
// The placements of every project are lines of <machine locks>/heavy.groups.jsonl. A placed run tells its command so
// (VIXTAB_CPU_GROUP): what it starts through vixtab stays there and is not placed again. VIXTAB_CPU_GROUP=off turns the
// placement off. One group, Linux: nothing here does anything.
import { join } from "node:path";
import { platform } from "../platform/index.ts";
import type { Config } from "./config.ts";
import type { Check } from "./headless.ts";
import { CPUS_ENV, defaultCpus, machineLocksDir } from "./heavyenv.ts";
import { appendLine, readLines } from "./phaselog.ts";
import { alive } from "./proc.ts";
import { GROUP_ENV, boxInGroup, notPlaced } from "./ingroup.ts";
import { type GroupReader, groupLoadNow, groupsText, machineCpus } from "./resources.ts";
import type { RunBox } from "./run.ts";

export { GROUP_ENV };
/** A run that just started is not busy yet: its CPUs count in its group's load for this long (as the heavy gate's RESERVE_MS). */
const YOUNG_MS = 90_000;
/** A group this busy is full: how much more waits for it is not known, and counts as its CPUs once more. */
const FULL = 0.95;
const FILE_MAX_BYTES = 32_768;

/** One run placed in a group: its CPUs (granted, or its share), when (ms) and by which vixtab process. */
export type Placement = { group: number; cpus: number; at: number; pid: number };
export const groupsFile = () => join(machineLocksDir(), "heavy.groups.jsonl");

/**
 * The group for a run of `cpus` CPUs (pure): the lowest busy share + CPUs of `young` placements / the group's CPUs (+ 1 when it
 * is full), among the groups that have that many CPUs. null: fewer than 2 groups, or the run is larger than each of them.
 */
export function chooseGroup(groups: { cpus: number; busy: number }[], young: Pick<Placement, "group" | "cpus">[], cpus: number): number | null {
  if (groups.length < 2) return null;
  let best: number | null = null, low = Infinity;
  for (const [i, g] of groups.entries()) {
    if (g.cpus < cpus) continue;
    const load = g.busy + (g.busy >= FULL ? 1 : 0) + young.filter((p) => p.group === i).reduce((s, p) => s + p.cpus, 0) / g.cpus;
    if (load < low) [best, low] = [i, load];
  }
  return best;
}

/** The placements younger than 90 s whose vixtab still runs. */
export const youngPlacements = (file = groupsFile(), now = Date.now()): Placement[] =>
  readLines<Placement>(file, (p) => Number.isInteger(p.group) && p.cpus > 0 && now - p.at < YOUNG_MS && alive(p.pid));

/** The CPUs a run counts with in its group: `granted` (its slot's, its share), else what it inherited, else the default weight. */
export const runCpus = (c: Config, granted?: number | null, env: Record<string, string | undefined> = process.env): number =>
  granted || Number(env[CPUS_ENV]) || defaultCpus(machineCpus(), c.heavy.slots);

/** Where a run goes. group: the one it runs in (null: any); pin: start it there (null: it already is, or there is nothing to do). */
export type GroupPlan = { group: number | null; pin: number | null };
type PlanOptions = { env?: Record<string, string | undefined>; read?: GroupReader; file?: string; reach?: (group: number) => number | null; say?: (line: string) => void };
/** Said once per vixtab process (vixtab doctor says it too). */
let refused = false;

/** Choose the group of a run of `cpus` CPUs that starts now, and note it for the runs placed after it. */
export function planGroup(cpus: number, o: PlanOptions = {}): GroupPlan {
  const set = (o.env ?? process.env)[GROUP_ENV], none = { group: null, pin: null };
  if (set === "off") return none;
  if (set && /^\d+$/.test(set)) return { group: Number(set), pin: null };
  const groups = groupLoadNow(o.read);
  if (!groups) return none;
  const file = o.file ?? groupsFile(), chosen = chooseGroup(groups, youngPlacements(file), cpus);
  if (chosen === null) return none;
  // A job object or an affinity of somebody else may hold this process in one group: the run is there, whatever was chosen.
  const group = (o.reach ?? platform.reachableCpuGroup)(chosen);
  if (group === null) {
    if (!refused) (o.say ?? console.error)(`  vixtab: ${notPlaced(chosen)}`);
    refused = true;
    return none;
  }
  appendLine(file, { group, cpus, at: Date.now(), pid: process.pid } satisfies Placement, FILE_MAX_BYTES);
  return { group, pin: group };
}

/** `box` for a run of `cpus` CPUs that starts now, placed in the processor group with the most room; `box` itself when there is one group. */
export function inCpuGroup(box: RunBox, cpus: number, o: PlanOptions = {}): RunBox {
  return bornInGroup(box, planGroup(cpus, o));
}

/**
 * The placer of the runs of one part of a step (a batch each, or 1 per test file when its files run alone): 1 placement while
 * it is young, so the part's CPUs count once in its group's load however many runs it starts, each run placed there; from 90 s
 * on, its next run is placed again by the load then (a long part may move to a group with more room).
 */
export function partPlacer(o: Omit<PlanOptions, "env"> & { now?: () => number } = {}) {
  let plan: GroupPlan | null = null, at = 0;
  const now = o.now ?? Date.now;
  return (box: RunBox, cpus: number, env: Record<string, string | undefined> = process.env): RunBox => {
    if (!plan || now() - at >= YOUNG_MS) (plan = planGroup(cpus, { ...o, env })), (at = now());
    return bornInGroup(box, plan);
  };
}

/** `box` for a run that starts in the group of `plan`; `box` itself when there is none. */
function bornInGroup(box: RunBox, { group, pin }: GroupPlan): RunBox {
  if (group === null) return box;
  if (pin === null) return { ...box, group };
  return boxInGroup(box, pin);
}

/** vixtab doctor: one line on a machine with several processor groups, also with --brief. */
export function cpuGroupsCheck(read?: GroupReader, reach: (group: number) => number | null = platform.reachableCpuGroup): Check | null {
  const g = groupLoadNow(read);
  if (!g) return null;
  const all = g.reduce((s, x) => s + x.cpus, 0), busy = g.reduce((s, x) => s + x.busy * x.cpus, 0) / all;
  const placed = reach(0) !== null;
  return {
    status: placed ? "INFO" : "WARN",
    name: "cpu groups",
    detail: `${all} CPUs in ${g.length} processor groups (${g.map((x) => x.cpus).join(" + ")}), ${Math.round(busy * 100)}% busy${groupsText(g.map((x) => x.busy))}: ${placed ? "each heavy run starts in the group with the most room" : "Windows refuses to place heavy runs in one of them and chooses a group for each process, whatever the load"}`,
  };
}
