// Heavy-run slots, one pool per machine. The "heavy-gate" lock and the "heavy-<n>" slot locks live in the machine's lock folder
// (<prefsDir()>/locks, i.e. ~/.vixtab/locks; VIXTAB_MACHINE_LOCKS for tests), not in a project's locks folder, so the heavy
// runs of every project on the machine share them. The pool is ELASTIC: a run takes a slot only when, decided inside
// "heavy-gate" on a sample of the machine taken just before (the gate is held for milliseconds),
//   fewer than ITS project's heavy.slots runs hold a slot (counted over the whole machine),
//   the machine's CPUs − the CPUs the holders hold  ≥  its minimum CPUs (cpuAdmission, below),
//   CPU busy (all processor groups) + CPUs of declared runs that started in the last 90 s (not busy yet) ≤ heavy.maxCpu, and
//   its memory fits: the limits let it start, or what is measured says that it fits.
// The limits: free RAM − caps of runs that started in the last 90 s (not grown yet) ≥ own cap + heavy.headroomMB, and (Windows) commit charge + own
// cap ≤ heavy.maxCommit of the commit limit. A cap says what a run must not exceed, not what it takes, so on a large machine they keep out what would
// fit. That is what is measured for (roomFor): into the free RAM and (Windows) into what is left of the commit limit with the page files at their
// maximum must go
//   this run        its highest use in EARLIER green runs of at least its share of the files, all its commands together (platform.memoryMeter, noted in the
//                   machine's heavy timeline when the slot is given back),
//   the runs going  what they may still take together until each is at its peak (together),
//   the reserve     the most that everything else has risen within the time such a run takes (memory.ts), plus, beside other runs, the most by which
//                   a run went beyond what was expected of it.
// It says that a run fits only when all of that is known; so nobody waits longer than by the limits alone. A limit that a person has set holds in both.
// CPUs: each holder holds some of the machine's CPUs — what its project declares (heavy.cpus, heavy.minCpus; vixtab heavy
// --cpus) or, declaring nothing, machine CPUs / its project's heavy.slots. A declared run gets what is free up to what it
// wants (the grant), told to its command in VIXTAB_HEAVY_CPUS. A test run that declares nothing holds the CPUs its steps
// really used in their recent runs (testcache.ts stepCpus) when that is more than the default weight (usedClaim), counted like
// a declaration. While no run declares CPUs or is known to use more, the accounting does not bind: the count of slots decides,
// as before.
// Each slot's owner note says the cap, the project (its repository), the CPUs and the command:
// `cap=6144 in <repo>: cpus=20 bun test test/` (`cpus=~4`: the default weight; without the ~ the CPUs are counted, also by an
// older vixtab). The test runs of the merge worker take slots of the same pool (batch.ts). A run that holds a slot tells its
// command so (VIXTAB_HEAVY_SLOT): a vixtab heavy or a merge started inside it takes no second one, and passes
// VIXTAB_HEAVY_CPUS through.
// An older vixtab gives the tests of a merge that holds its project's merge lock a slot of their own (heavy-locked-<n>, outside
// the shared ones). Nobody takes one here any more; those held count in the RAM and the CPUs.
// A run that waits for a shared slot stands in the pool's line (a ticket in <machine locks>/heavy.queue, heavyWaiters), which
// says what it needs. The line is first come, first served across all projects, with one exception: a run may start before
// one that waits longer when that one is not put off by it (putsOff). Two things must hold:
//   the bound      the other one still fits beside this run and all those that hold a slot and came after it, everything that came before it
//                  taken as ended. So whatever is expected, a run starts at the latest when those have ended that held a slot or stood before it
//                  when it came: nobody waits forever, at whatever place in the line;
//   the forecast   it does not start later by what is expected: there is room for both, or this run has ended by the time the other can start.
//                  Expected: the run's own estimate (test steps), else the median of the earlier holds of the same command, of its project, of the
//                  machine (heavy.timeline.jsonl); not known: it does not pass. A run that is past its time is none of the short ones: the median of
//                  those that lasted longer than it has by now (Holds.of).
// Memory or CPU that programs outside the pool hold is not the doing of later runs: while a run would not fit with the pool empty, the others
// pass; the bound counts from when it would. Such memory comes and goes: a run does not pass one that would have fitted at some time within as long
// as it is expected to take itself, so it waits for that at most as long as it takes. An older vixtab says no needs: it takes what it finds free, and nobody waits for it. One that
// holds a slot does not say since when it had waited: it counts as come when it started. So does one that gives way (YieldingSlot): it takes its slot
// while nobody waits, so whoever waits came after it and takes it as ended, which it is as soon as it sees that.
// A run that somebody waits for from inside a slot has the place of that one (`place`; vixtab verify): behind a run that came between them it would
// wait for the slot whose holder waits for it. A merge inside a slot needs none: the worker makes its tests without a slot (goesFirst in batch.ts).
// A run that gives way (YieldingSlot: the background verification of main, src/core/verify.ts) takes a shared slot only while nobody
// stands there and fewer than its project's heavy.slots runs hold a slot of any kind, and gives it back as soon as that changes:
// it counts like any other run, so no limit is passed because of it.
// Each hold appends one line to <machine locks>/heavy.timeline.jsonl when it is released (slot, project, CPUs, start, end):
// the timeline's machine band (vixtab timeline, the extension's Timeline view).
// An older CLI (before the pool was machine-wide) still takes slots in the project's folder; during an upgrade both run. A
// 0.12 CLI reads the cap and the project of the new notes, not their CPUs: it does not count them.
import { readdirSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import type { Config } from "./config.ts";
import { type Held, type LineTicket, Locks, type Owner, type Waiter } from "./locks.ts";
import { type RunSize, type SlotLine, appendLine, heavyTimelineFile, readSlotLines } from "./phaselog.ts";
import { type Mem, EARLIER, less, noteOthers, readOthers, risen } from "./memory.ts";
import { type MemoryKind, type Room, type Sample, judge, machineCpus, memoryNow, memoryText, mostHeld, sampleMachine } from "./resources.ts";
import { fmtDuration } from "./format.ts";
import { drivesOf } from "./room.ts";
import { CPUS_ENV, SLOT_ENV, counted, defaultCpus, machineLocksDir, slotMarker } from "./heavyenv.ts";
import { platform } from "../platform/index.ts";
import { fmtMB, native, nowIso, sleep } from "./util.ts";

export const machineLocks = () => new Locks(machineLocksDir());
/** The lock names of the heavy pool: they live in the machine's lock folder. */
export const isHeavyLock = (name: string) => /^heavy-(gate|\d+|locked-\d+)$/.test(name);
/** The prefix of an older vixtab's slots for runs that hold their project's merge lock. */
const LOCKED = "heavy-locked-";
/** The line of the runs that wait for a shared slot, of every project. */
const LINE = "heavy";
/** The runs that wait for a shared slot of this machine now, the longest wait first (an older vixtab leaves no ticket). */
export const heavyWaiters = (L = machineLocks()): Waiter[] => L.waiters(LINE);
/** How often a waiting run measures again (10 s; VIXTAB_HEAVY_POLL_MS for tests). */
export const heavyPollMs = () => Number(process.env.VIXTAB_HEAVY_POLL_MS) || 10_000;

/** A run that just started has not grown yet: the gate keeps its cap free for this long. */
const RESERVE_MS = 90_000;
const DEFAULT_CAP_MB = 6144;

/**
 * The CPUs a slot holds; declared: asked for by its project (heavy.cpus) or its vixtab heavy --cpus; used: what its test run
 * is known to use (usedClaim); neither: the default weight. want: what it asked for (more than cpus: it was granted less).
 */
export type SlotCpus = { cpus: number; declared: boolean; used?: boolean; want?: number };
/** cpus: null when the note has none (an older vixtab). declared: its CPUs are counted (declared, or known to be used). */
export type HeavySlot = { name: string; owner: Owner; capMB: number; project: string; command: string; cpus: number | null; declared: boolean };

// The cap and project prefix stays as 0.12 wrote it (a 0.12 CLI next to this one still reads both); the CPUs follow it.
const slotNote = (capMB: number, repo: string, cpu: SlotCpus, note: string) =>
  `cap=${capMB} in ${native(repo)}: cpus=${cpu.declared || cpu.used ? "" : "~"}${cpu.cpus} ${note}`.slice(0, 400);
/**
 * The parts of a slot owner's note. An older CLI wrote `cap=<MB> <command>`, without the project; 0.12 wrote no CPUs (cpus:
 * null). `cpus=~4`: the default weight of a run that declared none and is not known to use more.
 */
export function parseSlotNote(note: string): { capMB: number; project: string; command: string; cpus: number | null; declared: boolean } {
  const m = /^cap=(\d+) (?:in (.+?): )?([\s\S]*)$/.exec(note);
  const rest = m ? m[3] : note, c = m?.[2] !== undefined ? /^cpus=(~?)(\d+) ([\s\S]*)$/.exec(rest) : null;
  return { capMB: Number(m?.[1]) || DEFAULT_CAP_MB, project: m?.[2] ?? "", command: c ? c[3] : rest, cpus: c ? Number(c[2]) : null, declared: !!c && !c[1] };
}

/**
 * What a run asks of the pool's CPUs: the CPUs it wants and the fewest it starts with (default: cpus). null: nothing declared.
 * used: not declared by the project but what its test run is known to use (usedClaim): counted the same, but never told to its
 * commands (VIXTAB_HEAVY_CPUS): one that sizes itself by it would use less each time it is measured.
 */
export type CpuClaim = { cpus: number; minCpus?: number | null; used?: boolean } | null;
/** The project's declaration (heavy.cpus, heavy.minCpus), or null. */
export const configClaim = (c: Config): CpuClaim => (c.heavy.cpus ? { cpus: c.heavy.cpus, minCpus: c.heavy.minCpus } : null);
/**
 * What a test run known to use `cpus` CPUs asks for (null: not known): the project's declaration when it has one; else that
 * many, rounded up, at most the machine's. `min`: the fewest it can start with (split "auto": 1 part's). null: not known, or
 * no more than the default weight (the run weighs that, and the count of slots decides, as for any run: a smaller weight
 * would admit nothing more, as the slots are used up first).
 */
export function usedClaim(c: Config, cpus: number | null, min = cpus): CpuClaim {
  if (c.heavy.cpus || cpus === null || min === null) return configClaim(c);
  const M = machineCpus(), dflt = defaultCpus(M, c.heavy.slots), of = (x: number) => Math.min(M, Math.max(dflt, Math.ceil(x)));
  return of(cpus) > dflt ? { cpus: of(cpus), minCpus: of(min), used: true } : null;
}
/** cpuAdmission's answer: the grant (cpus, declared, used) and how it was reached. */
export type CpuDecision = SlotCpus & { admit: boolean; want: number; min: number; held: number; reason: string };

/**
 * The pool's CPU accounting, one decision (pure). `holders`: the live slots; one whose note has no CPUs
 * (an older vixtab) counts at `defaultCpus`, the admitting project's default weight. held = their sum, free = machine − held.
 * The run wants w (the claim's cpus clamped to 1…machine; no claim: defaultCpus) and needs m (minCpus clamped to 1…w; w
 * without a claim). Admitted when free ≥ m, when nothing is held at all, or when neither the run nor any holder has a claim
 * (then every run weighs machine / slots and the slot count decides, exactly as before CPUs were counted). grant: declared ⇒
 * free clamped to m…w, otherwise w. reason: why it was not admitted.
 */
export function cpuAdmission(o: {
  machine: number;
  holders: { cpus: number | null; declared: boolean }[];
  defaultCpus: number;
  claim: CpuClaim;
}): CpuDecision {
  const M = Math.max(1, o.machine), claim = o.claim, declared = !!claim && !claim.used;
  const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
  const want = claim ? clamp(Math.round(claim.cpus), 1, M) : clamp(o.defaultCpus, 1, M);
  const min = claim ? clamp(Math.round(claim.minCpus ?? want), 1, want) : want;
  const held = o.holders.reduce((t, h) => t + (h.cpus ?? o.defaultCpus), 0), free = M - held;
  const binds = !!claim || o.holders.some((h) => h.declared);
  const admit = !o.holders.length || !binds || free >= min;
  const reason = admit ? "" : `CPUs: ${held}/${M} held, this run needs ${min}${want > min ? ` (wants ${want})` : ""}`;
  return { admit, cpus: claim ? clamp(free, min, want) : want, declared, ...(claim?.used ? { used: true } : {}), want, min, held, reason };
}

/** A run that started in the last 90 s has not grown yet (RAM) and may not be busy yet (CPU). */
const isYoung = (h: { owner: Owner }, now: number) => now - Date.parse(h.owner.at) < RESERVE_MS;
/**
 * The CPUs of the holders with counted CPUs (declared, or known to be used) younger than 90 s: promised, maybe not busy yet.
 * The gate adds them (over the machine's CPUs) to the CPU sample before it compares it with heavy.maxCpu. Runs that weigh the
 * default add nothing.
 */
export function youngDeclaredCpus(holders: { owner: Owner; cpus: number | null; declared: boolean }[], now = Date.now()): number {
  return holders.filter((h) => h.declared && isYoung(h, now)).reduce((t, h) => t + (h.cpus ?? 0), 0);
}

/** The shared slots held now on this machine (live owners only), by slot number. */
export function heavySlots(L = machineLocks()): HeavySlot[] {
  return L.held("heavy-")
    .filter((h) => /^heavy-\d+$/.test(h.name))
    .map((h) => ({ ...h, ...parseSlotNote(h.owner.note) }))
    .sort((a, b) => Number(a.name.slice(6)) - Number(b.name.slice(6)));
}
/** The drives on which somebody else has a heavy run now: that of its project, and that of the temporary files. */
export const othersOn = (): string[] => heavySlots().filter((s) => s.owner.pid !== process.pid).flatMap((s) => drivesOf([s.project, tmpdir()]).map((d) => d.name));
/** The slots an older vixtab holds for merges that have their project's merge lock (heavy-locked-<n>), by number. */
export function lockedSlots(L = machineLocks()): HeavySlot[] {
  return L.held(LOCKED)
    .filter((h) => /^heavy-locked-\d+$/.test(h.name))
    .map((h) => ({ ...h, ...parseSlotNote(h.owner.note) }))
    .sort((a, b) => Number(a.name.slice(LOCKED.length)) - Number(b.name.slice(LOCKED.length)));
}

/** Set or remove CPUS_ENV in `env` for a run that took slot `r` (its own, not an inherited one). */
export function setCpusEnv(env: Record<string, string | undefined>, r: SlotCpus): void {
  if (r.declared) env[CPUS_ENV] = String(r.cpus);
  else delete env[CPUS_ENV];
}
/** The slot named by VIXTAB_HEAVY_SLOT when it is still held, by that pid, in this machine's pool; null otherwise. */
export const inheritedSlot = (env?: Record<string, string | undefined>): string | null => slotAround(env)?.name ?? null;
/** Since when its holder had waited for that slot; undefined: this process runs in none. */
export const slotSince = (): number | undefined => {
  const h = slotAround();
  return h ? cameAt(h.owner) : undefined;
};
function slotAround(env: Record<string, string | undefined> = process.env): HeavySlot | null {
  const m = /^(heavy-(?:locked-)?\d+) (\d+) (.+)$/.exec(env[SLOT_ENV] ?? "");
  if (!m || m[3] !== machineLocksDir()) return null;
  const held = m[1].startsWith(LOCKED) ? lockedSlots() : heavySlots();
  return held.find((h) => h.name === m[1] && h.owner.pid === Number(m[2])) ?? null;
}

// ── Memory ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Measuring never ends a run, nor keeps one from starting. */
function measured<T>(f: () => T, otherwise: T): T {
  try {
    return f();
  } catch {
    return otherwise;
  }
}
/** What a slot's run holds of the memory now, MB; null: not known (an older vixtab). */
const useOf = (runs: { owner: Owner }[]): (number | null)[] => {
  const mine = runs.filter((r) => r.owner.meter), mb = measured(() => platform.metered(mine.map((r) => ({ name: r.owner.meter!, pid: r.owner.pid }))), []);
  return runs.map((r) => (r.owner.meter ? (mb[mine.indexOf(r)] ?? null) : null));
};
/** Whoever looks at the machine writes down what everything but the heavy runs holds (memory.ts). */
export function noteMemory(L = machineLocks()): void {
  const others = () => {
    const s = memoryNow(), slots = [...heavySlots(L), ...lockedSlots(L)], use = useOf(slots), runs = use.reduce<number>((a, mb) => a + (mb ?? 0), 0);
    if (slots.some((r, i) => r.owner.meter && use[i] === null)) return null; // what it holds would look like a rise of the others
    return { commit: s.commit ? s.commit.used - runs : 0, ram: totalmem() / 1048576 - s.freeMB - runs };
  };
  measured(() => noteOthers(L.dir, others), undefined);
}

/**
 * A taken slot: call it to release the slot; `slot` is its name (heavy-<n>), `cpus` the CPUs it holds (the grant), `declared`
 * whether they were asked for (then the command gets them in VIXTAB_HEAVY_CPUS), `want` what the run asked for. `count`: a process
 * that was just started, or this one, belongs to the run (the commands that runBounded starts with the slot's marker do anyway).
 * ok: it did all that it was started for and was green, so its memory says what the next one takes (Holds.counting).
 * `next`: it is kept for this work from now on; ok: of what ran in it so far, which has a line and a measure of its own.
 */
export type HeavyRelease = ((ok?: boolean) => void) & { slot: string; count: (pid: number) => void; next: (work: SlotWork, ok?: boolean) => void } & SlotCpus;

/**
 * What a run of a slot is a run of, the same each time (`what`), and how much of it (`size`; missing: all), so that its memory tells of the next one;
 * `boundMB`: what the system does not let it exceed, all its commands together (missing: nothing is enforced).
 */
export type SlotWork = { what: string; size?: RunSize; boundMB?: number | null };

// ── The line ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** What a run needs to take a shared slot: its project's limits and its claim. In its ticket, so that the others can reckon with it. */
export type SlotNeeds = {
  slots: number; claim: CpuClaim; defaultCpus: number; capMB: number; headroomMB: number; maxCommit: number; maxCpu: number;
  /** What each of the last runs like it took of the memory, MB, and how long it may take (ms); missing: not known, the limits decide. */
  peaksMB?: number[];
  lastsMs?: number;
  /** Config heavy.set. */
  set?: Room["set"];
};
/** A run that holds a slot, and when it is expected to end (epoch ms; 0: not known, it may end any moment). useMB: useOf. */
export type PoolRun = HeavySlot & { endsAt: number; useMB?: number | null };
/**
 * A sample with what is known of the memory: how much the others' use rises within a time, how much less than now it was within the last one, how far `n`
 * runs may go beyond what is expected.
 */
export type Seen = Sample & { risen?: (ms: number) => Mem | null; less?: (ms: number) => Mem; beyond?: (n: number) => number };

/**
 * What a run with these needs and the runs that go on may take together, MB. All at their highest at once hardly ever happens, and the sum of their
 * highest would keep a slot from many for nothing. So EARLIER turns are played: in each, every run takes what one of its last runs took (another one for
 * each, so that two runs of the same thing are not at their highest together). The turn that takes most counts: 1 in 20 goes past it.
 */
function together(peaksMB: number[], runs: PoolRun[]): { needMB: number; goingMB: number } {
  const turn = (peaks: number[], j: number) => peaks[j % peaks.length];
  let most = { needMB: 0, goingMB: -1 };
  for (let j = 0; j < EARLIER; j++) {
    const needMB = turn(peaksMB, j), goingMB = runs.reduce((t, r, i) => t + Math.max(0, turn(r.owner.peaksMB!, i + 1 + j) - r.useMB!), 0);
    if (needMB + goingMB > most.needMB + most.goingMB) most = { needMB, goingMB };
  }
  return most;
}
/** Whether it is known what a run holds, and what it may take. */
const isKnown = (r: PoolRun) => !!r.owner.peaksMB?.length && typeof r.useMB === "number";
/** What is measured of the memory for a run with these needs beside `runs`; null: something is not known. */
function roomFor(n: SlotNeeds, runs: PoolRun[], s: Seen): Room | null {
  const others = n.peaksMB?.length && n.lastsMs && runs.every(isKnown) ? (s.risen?.(n.lastsMs) ?? null) : null;
  return others && { ...together(n.peaksMB!, runs), beyondMB: runs.length ? (s.beyond?.(runs.length + 1) ?? 0) : 0, others, set: n.set ?? { commit: false, ram: false } };
}

/** reason: what keeps a run with these needs from starting beside `runs` ("": nothing). memory: see Gate. */
type Obstacle = { reason: string; cpu: CpuDecision; memory?: MemoryKind | null };
/** The first thing that a run lacks, for the line of another one. */
const lacks = (o: Obstacle) => o.reason.split(/ \(|; /)[0].replace("this run", "it");
/** Without a sample: by the slots and the CPUs held alone. */
function obstacle(n: SlotNeeds, runs: PoolRun[], s: Seen | null): Obstacle {
  const M = machineCpus(), cpu = cpuAdmission({ machine: M, holders: runs, defaultCpus: n.defaultCpus, claim: n.claim });
  const shared = runs.filter((r) => !r.name.startsWith(LOCKED));
  if (shared.length >= n.slots) return { cpu, reason: `all ${n.slots} slot(s) of this machine busy (${shared.map((h) => (h.project ? `${h.name} ${h.project}` : h.name)).join(", ")})` };
  if (!cpu.admit || !s) return { cpu, reason: cpu.reason };
  const reserved = runs.filter((h) => isYoung(h, s.at)).reduce((t, h) => t + h.capMB, 0);
  const room = roomFor(n, runs, s), limits = { minFreeMB: n.capMB + n.headroomMB, maxCommit: n.maxCommit, maxCpu: n.maxCpu, needCommitMB: n.capMB };
  const by = (r: Room | null) => judge(s, limits, reserved, youngDeclaredCpus(runs, s.at) / M, r), g = by(room);
  // Either is enough: what is measured lets in more than the limits, and never keeps out what they let in.
  if (room && g.missing.length && !by(null).missing.length) return { cpu, reason: "" };
  return { cpu, reason: g.missing.join("; "), memory: g.memory };
}

/** The sample as it would be without runs that have ended: each gives back what it holds; not known: a grown one its cap (a young one took none yet). And its CPUs. */
function without(s: Seen, ended: PoolRun[]): Seen {
  const grown = ended.filter((r) => !isYoung(r, s.at)), mb = ended.reduce((t, r) => t + (r.useMB ?? (grown.includes(r) ? r.capMB : 0)), 0), cpus = grown.reduce((t, r) => t + (r.cpus ?? 0), 0);
  return {
    ...s, freeMB: s.freeMB + mb, commit: s.commit && { ...s.commit, used: Math.max(0, s.commit.used - mb) },
    load: { ...s.load, cpu: Math.max(0, s.load.cpu - cpus / machineCpus()) },
  };
}

/**
 * When a run with these needs can start, by what the runs that hold a slot are expected to take (epoch ms; `now` at the
 * earliest). When it does not even fit once all have ended, by what is known of them, something else is in its way or they use
 * more than they say: that shows when the last one has ended, so until then that is the time; with no run left, Infinity. So it is
 * when only the memory is short and what each run holds is measured: others hold it, and nobody can put it off.
 */
export function startsAt(n: SlotNeeds, runs: PoolRun[], s: Seen, now: number): number {
  const end = (r: PoolRun) => Math.max(now, r.endsAt);
  const ends = [...new Set([now, ...runs.map(end)])].sort((a, b) => a - b);
  for (const t of ends) {
    const left = runs.filter((r) => end(r) > t);
    if (!obstacle(n, left, without(s, runs.filter((r) => end(r) <= t))).reason) return t;
  }
  const others = runs.every((r) => typeof r.useMB === "number") && obstacle(n, [], without(s, runs)).memory;
  return runs.length && !others ? ends.at(-1)! : Infinity;
}

/** What a waiting run says it needs; null: an older vixtab said nothing (or a newer one something else). */
export function needsOf(w: Pick<Waiter, "needs">): SlotNeeds | null {
  const n = w.needs as SlotNeeds | undefined;
  return n && [n.slots, n.defaultCpus, n.capMB, n.headroomMB, n.maxCommit, n.maxCpu].every(Number.isFinite) ? n : null;
}

/** When a run came: since when it has waited, or had when it took its slot (an older vixtab: when it took it). */
const cameAt = (o: Pick<Owner, "since" | "at">) => o.since ?? Date.parse(o.at);
/**
 * Whether a run with these needs fits, by what lets it start (obstacle), once all of `runs` but `stay` have ended and these take the most that is
 * expected of them (not known: their cap): what a run takes at this moment is less, and it would grow into the room that was kept.
 */
function fitsBeside(n: SlotNeeds, stay: PoolRun[], runs: PoolRun[], s: Seen): boolean {
  const left = without(s, runs.filter((r) => !stay.includes(r)));
  let mb = 0, cpus = 0;
  const grown = stay.map((r): PoolRun => {
    const young = isYoung(r, s.at), has = r.useMB ?? (young ? 0 : r.capMB), most = Math.max(has, ...(r.owner.peaksMB?.length ? r.owner.peaksMB : [r.capMB]));
    mb += most - has;
    if (young && r.declared) cpus += r.cpus ?? 0;
    return { ...r, useMB: typeof r.useMB === "number" ? most : null, owner: { ...r.owner, at: new Date(0).toISOString() } }; // counted here: nothing is kept free for it besides
  });
  return !obstacle(n, grown, {
    ...left, freeMB: left.freeMB - mb, commit: left.commit && { ...left.commit, used: left.commit.used + mb },
    load: { ...left.load, cpu: left.load.cpu + cpus / machineCpus() },
  }).reason;
}

/**
 * The first of `older` (the runs that wait longer, the longest first) that a run would put off by starting now with `cpus` CPUs
 * until `endsAt`; null: none, it may start. One without needs (an older vixtab) cannot be reckoned with. takes: what it is expected to hold of the memory.
 * The bound comes first: a forecast is wrong now and then, and each run that passes is asked about by itself. It is asked with the memory as it is, and
 * as it was when the others held the least within the time that this run is expected to take.
 */
export function putsOff<W extends Pick<Waiter, "needs" | "since" | "at">>(run: Pick<PoolRun, "capMB" | "cpus" | "declared" | "endsAt">, older: W[], runs: PoolRun[], s: Seen, now: number, takes: Takes = {}): W | null {
  const me: PoolRun = { ...run, name: "heavy-0", project: "", command: "", useMB: 0, owner: { pid: process.pid, host: "", at: new Date(now).toISOString(), note: "", ...takes } };
  // An empty pool: a run that has ended gives back what it is known to hold; its cap would make room that others may have.
  const known = runs.map((r) => ({ ...r, useMB: r.useMB ?? 0 })), was = Number.isFinite(run.endsAt) ? s.less?.(run.endsAt - now) : undefined;
  const seen = was?.ram || was?.commit ? [s, { ...s, freeMB: s.freeMB + was.ram, commit: s.commit && { ...s.commit, used: s.commit.used - was.commit } }] : [s];
  return older.find((w) => {
    const n = needsOf(w);
    if (!n) return false;
    const passed = runs.filter((r) => cameAt(r.owner) > cameAt(w));
    if (seen.some((x) => fitsBeside(n, [], known, x) && !fitsBeside(n, [...passed, me], runs, x))) return true;
    return startsAt(n, [...runs, me], s, now) > startsAt(n, runs, s, now);
  }) ?? null;
}

/** What a run that has started may take of the memory. */
type Takes = Pick<Owner, "peaksMB">;

/** The same command, its numbers and commit ids aside. */
const commandKey = (note: string) => note.slice(0, 160).replace(/\b[0-9a-f]{7,40}\b|\d+/g, "0");
const heldMs = (l: SlotLine) => Date.parse(l.end) - Date.parse(l.start);
/** The share of the thing's files that a run has; one that does not say: all. Not their number: that grows with every new test, and no run would have had as many. */
const shareOf = (r: Partial<RunSize> = {}) => (r.files !== undefined && r.of ? r.files / r.of : 1);

/** How long runs held their slot before, and how much memory, from the machine's heavy timeline (read when first asked, again when it is older than a minute). */
export class Holds {
  private lines: SlotLine[] | null = null;
  private at = 0;
  /** By how much each measured run went beyond what was expected of it, MB. */
  private past: number[] = [];
  /** How long the holds lasted, the shortest first: of a project's command, of a project, of all ("\0"). */
  private lasted = new Map<string, number[]>();
  constructor(private machineLocks: string) {}
  load = (): SlotLine[] => this.lines ?? this.fresh();
  /** Before the gate: it may be a large file. */
  fresh(): SlotLine[] {
    if (this.lines && Date.now() - this.at < 60_000) return this.lines;
    [this.lines, this.at] = [readSlotLines(this.machineLocks), Date.now()];
    this.past = this.lines.flatMap((l) => (l.peakMB === undefined || l.needMB === undefined ? [] : l.peakMB - l.needMB));
    this.lasted = new Map();
    for (const l of this.lines) {
      const ms = heldMs(l);
      for (const k of Holds.keys(l.project, l.note)) this.lasted.get(k)?.push(ms) ?? this.lasted.set(k, [ms]);
    }
    for (const ms of this.lasted.values()) ms.sort((a, b) => a - b);
    return this.lines;
  }
  /**
   * The runs of the same thing that say what one of this size takes, as many as there are turns (together): 1 in 20 goes past them all. They were green
   * and had at least that share of its files: those nearest to it in share, of these the last. None: nothing is known. One with a smaller share, or one
   * that was red, was stopped or gave way, may have ended before it took what this one takes: it counts only where it took more than they did.
   */
  counting(project: string, what: string, size?: RunSize): SlotLine[] {
    const all = this.load().filter((l) => l.project === project && l.what === what && l.peakMB !== undefined);
    const enough = (l: SlotLine) => !!l.ok && shareOf(l) >= shareOf(size), near = all.filter(enough).reverse().sort((a, b) => shareOf(a) - shareOf(b)).slice(0, EARLIER);
    const from = all.findIndex((l) => near.includes(l)), largest = Math.max(...near.map(shareOf)), most = Math.max(...near.map((l) => l.peakMB!));
    return all.filter((l, i) => near.includes(l) || (i > from && !enough(l) && shareOf(l) <= largest && l.peakMB! > most)).slice(-EARLIER);
  }
  /**
   * The most by which a run took more than was expected of it, MB, over as many of the machine's last runs that 1 in 20 times one of `n` runs goes past
   * all of them.
   */
  beyondMB(n: number): number {
    this.load();
    return Math.max(0, ...this.past.slice(-EARLIER * n));
  }
  private static keys = (project: string, note: string) => [`${project}\0${commandKey(note)}`, project, "\0"];
  /**
   * How long a run that has held its slot for `age` ms will have held it in the end: the median of the same command's holds (its numbers and commit ids
   * aside) that lasted at least as long; none: of its project's, else of the machine's; null: none did.
   */
  of(project: string, note: string, age = 0): number | null {
    this.load();
    for (const k of Holds.keys(project, note)) {
      const ms = this.lasted.get(k) ?? [], from = ms.findIndex((x) => x >= age);
      if (from >= 0) return ms[from + ((ms.length - from) >> 1)];
    }
    return null;
  }
  /** When a run that holds a slot is expected to end: by what it said of it (0: when somebody waits), once that has passed by `of`; 0: not known. */
  endOf(h: HeavySlot, now: number): number {
    const from = Date.parse(h.owner.at), said = h.owner.expectMs;
    if (said === 0 || (said && from + said > now)) return from + said;
    const ms = this.of(h.project, h.command, Math.max(0, now - from));
    return ms === null ? 0 : from + ms;
  }
}
/** What is known of the memory (Seen), each rise reckoned once. */
function memorySeen(L: Locks, times: Holds): Pick<Seen, "risen" | "less" | "beyond"> {
  const looks = readOthers(L.dir), rises = new Map<number, Mem | null>();
  return {
    beyond: (n) => times.beyondMB(n), less: (ms) => less(looks, ms),
    risen: (ms) => (rises.has(ms) ? rises.get(ms)! : (rises.set(ms, risen(looks, ms)), rises.get(ms)!)),
  };
}
/** The runs that hold a slot now. times: null: nobody asks when they end; memory: with what each holds of it. */
function poolRuns(L: Locks, times: Holds | null, memory: boolean): PoolRun[] {
  const now = Date.now(), all = [...heavySlots(L), ...lockedSlots(L)], use = memory ? useOf(all) : [];
  return all.map((h, i) => ({ ...h, endsAt: times?.endOf(h, now) ?? 0, useMB: use[i] }));
}

/** Until a slot is taken or given back or the line changed, at the latest after `ms`; `was`: poolState when it was last decided on. */
async function poolChange(L: Locks, was: string, ms: number): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    await sleep(Math.min(ms / 10, end - Date.now()));
    if (poolState(L) !== was) return;
  }
}
/** The held slots and the line, by name alone (cheap: 2 folder listings). */
function poolState(L: Locks): string {
  const list = (d: string, of: RegExp) => {
    try {
      return readdirSync(d).filter((n) => of.test(n)).join(" ");
    } catch {
      return "";
    }
  };
  return `${list(L.dir, /^heavy-(locked-)?\d+\.lock$/)} | ${list(L.queueDir(LINE), /\.json$/)}`;
}

let meters = 0;
/** A new measure of a run's memory, by a name known in every logon session: VixTab may run over SSH and on the desktop. null: nothing measures here. */
const newMeter = () => {
  const name = `Global\\vixtab-run-${process.pid}-${++meters}`, m = measured(() => platform.memoryMeter(name), null);
  return m && Object.assign(m, { name });
};
type Meter = ReturnType<typeof newMeter>;
/** What a slot's owner says of how long it holds it; nothing when that is not known (then its earlier holds are asked). */
const expectation = (ms: number | null | undefined): Partial<Owner> => (typeof ms === "number" && Number.isFinite(ms) ? { expectMs: Math.round(ms) } : {});

/** A taken slot whose release (the first call) also logs the hold on the machine's heavy timeline. expects: what is known by now of the memory of some work. */
function logged(held: Held, slot: string, cpu: SlotCpus, repo: string, note: string, work: SlotWork, meter: Meter, expects: (w: SlotWork) => { needMB?: number; takes: Takes }): HeavyRelease {
  let start = nowIso(), { needMB } = expects(work), ran = false, done = false;
  const marker = slotMarker(slot), count = (pid: number) => ((ran = true), measured(() => meter?.add(pid), undefined));
  counted.set(marker, count);
  const log = (ok: boolean) => {
    const most = measured(() => meter?.end(), null), peakMB = (ran && most) || undefined; // nothing ran in it: it says nothing
    const line: SlotLine = {
      v: 1, slot, project: native(repo), cpus: cpu.cpus, declared: cpu.declared || !!cpu.used, note: note.slice(0, 160), pid: process.pid, start, end: nowIso(),
      what: work.what, ...work.size, needMB, peakMB, ok,
    };
    appendLine(heavyTimelineFile(machineLocksDir()), line);
  };
  const out = (ok = false) => {
    if (!done) {
      done = true;
      if (counted.get(marker) === count) counted.delete(marker);
      log(ok);
    }
    held();
  };
  const next = (w: SlotWork, ok = false) => {
    if (done) return;
    if (ran) {
      log(ok);
      [meter, start, ran] = [newMeter(), nowIso(), false];
    }
    const now = expects(w);
    [work, needMB] = [w, now.needMB];
    measured(() => held.tell({ ...now.takes, meter: meter?.name }), undefined);
  };
  return Object.assign(out, { slot, count, next, cpus: cpu.cpus, declared: cpu.declared, used: cpu.used, want: cpu.want });
}

/**
 * Wait until this run may take a slot of the machine's pool, take it, and return its release function. It looks again when the
 * pool changed and every `pollMs` (10 s; VIXTAB_HEAVY_POLL_MS for tests); `onWait` hears the reason of each wait round, without
 * it the reason is printed on stderr once. `slots` overrides the project's heavy.slots (heavy --slots); `claim` the project's CPUs
 * (heavy --cpus, usedClaim; null: none declared); `expectMs`: how long it expects to hold the slot (null: by earlier holds).
 * While it waits it stands in the pool's line. `givesWay` (YieldingSlot), asked each round: true ⇒ it takes a slot only when
 * nobody needs it (neededBy) and does not stand in the line. `since`: it has waited since then, in a wait that was given up for this one.
 * `place`, asked each round: the place in the line of one that waits for this run and holds a slot (since when it had waited; Infinity: none does).
 * `what`, by default: its command without numbers.
 */
export async function takeHeavySlot(
  c: Config,
  o: { capMB: number; note: string; slots?: number; claim?: CpuClaim; expectMs?: number | null; onWait?: (reason: string) => void; pollMs?: number; givesWay?: () => boolean; since?: number; place?: () => number } & Partial<SlotWork>,
): Promise<HeavyRelease> {
  const L = machineLocks(), times = new Holds(L.dir), project = native(c.repo), work: SlotWork = { what: o.what ?? commandKey(o.note), size: o.size, boundMB: o.boundMB };
  const slots = Math.max(1, o.slots ?? c.heavy.slots);
  const needs: SlotNeeds = {
    slots, claim: o.claim === undefined ? configClaim(c) : o.claim, defaultCpus: defaultCpus(machineCpus(), c.heavy.slots),
    capMB: o.capMB, headroomMB: c.heavy.headroomMB, maxCommit: c.heavy.maxCommit, maxCpu: c.heavy.maxCpu, set: c.heavy.set,
  };
  /** What is known by now of the memory that work takes: what each of the runs like it took (last), at most what is enforced; takes: that, else what is enforced. */
  const expects = ({ what, size, boundMB }: SlotWork) => {
    times.fresh();
    const last = times.counting(project, what, size), peaksMB = last.length ? last.map((l) => Math.min(l.peakMB!, boundMB ?? Infinity)) : undefined;
    return { last, peaksMB, needMB: peaksMB && Math.max(...peaksMB), takes: { peaksMB: peaksMB ?? (boundMB ? [boundMB] : undefined) } };
  };
  let takes: Takes = {};
  /** Others may have run the same thing while it waits. */
  const learn = () => {
    const known = expects(work);
    [needs.peaksMB, needs.lastsMs, takes] = [known.peaksMB, known.peaksMB && Math.max(o.expectMs ?? 0, ...known.last.map(heldMs)), known.takes];
    claim.expectMs = expectation(o.expectMs ?? times.of(project, o.note)).expectMs;
  };
  const pollMs = o.pollMs ?? heavyPollMs();
  let told = false, line: LineTicket | null = null, since = 0;
  /** What its ticket says. */
  const claim: Partial<Owner> = { needs };
  /** What keeps it from starting now. Those who wait longer are asked about only when it could start itself, or when memory is all it lacks: the first in line says what is short. */
  const why = (sample: Seen | null): Obstacle => {
    const runs = poolRuns(L, times, !!sample);
    // The free memory now, after what the runs hold: what they took since the sample must not count as free, too.
    const s = sample && { ...sample, ...memoryNow() };
    const mine = obstacle(needs, runs, s);
    if (!s || (mine.reason && !mine.memory)) return mine;
    const all = heavyWaiters(L), at = line ? all.findIndex((w) => line!.file.endsWith(w.ticket)) : -1;
    const older = at < 0 ? all : all.slice(0, at);
    if (!older.length) return mine;
    if (mine.reason) {
      const n = needsOf(older[0]);
      return n && obstacle(n, runs, s).memory ? { ...mine, memory: null, reason: `memory is short, for ${older[0].note.slice(0, 120)} too: it is first in line and says how much` } : mine;
    }
    const now = Date.now(), me = { capMB: o.capMB, cpus: mine.cpu.cpus, declared: !!needs.claim, endsAt: now + (claim.expectMs ?? Infinity) };
    const w = putsOff(me, older, runs, s, now, takes);
    if (!w) return mine;
    const short = lacks(obstacle(needsOf(w)!, runs, s));
    return { ...mine, reason: `its turn comes after ${w.note.slice(0, 120)} (waiting for ${fmtDuration(now - cameAt(w))}${short && `, ${short}`})` };
  };
  try {
    while (true) {
      const was = poolState(L), givesWay = !!o.givesWay?.();
      since = givesWay ? 0 : Math.min(since || o.since || Date.now(), o.place?.() ?? Infinity);
      if (line && claim.since !== since) {
        line.remove(); // it stands in line at its new place below
        line = null;
      }
      learn(); // before the gate: the log may be a large file
      let held: Held | null = null, slot = "", cpu: CpuDecision | null = null, meter: Meter = null;
      let reason = (givesWay ? neededBy(L, slots) : null) ?? why(null).reason, short: MemoryKind | null = null;
      if (!reason) {
        noteMemory(L);
        const known = memorySeen(L, times), s: Seen = { ...(await sampleMachine()), ...known };
        const gate = await L.take("heavy-gate", Infinity, `take a slot for ${project}`);
        try {
          const now = why(s);
          reason = (givesWay ? neededBy(L, slots) : null) ?? now.reason;
          short = (reason && now.memory) || null;
          if (!reason) {
            cpu = now.cpu;
            meter = newMeter();
            // Fewer than `slots` holders ⇒ one of heavy-1…heavy-<slots> is free (unless an older CLI's run took it: wait then).
            // One that gives way ends as soon as somebody waits: those who reckon with its end see it as due.
            const note = slotNote(o.capMB, c.repo, cpu, o.note), more = { ...expectation(givesWay ? 0 : o.expectMs), ...takes, meter: meter?.name, since: since || Date.now() };
            for (let i = 1; i <= slots && !held; i++) held = L.tryTake((slot = `heavy-${i}`), note, more);
            if (!held) reason = `heavy-1…heavy-${slots} taken`;
          }
        } catch (e) {
          measured(() => meter?.end(), null);
          throw e;
        } finally {
          gate();
        }
        reason += mostHeld(short);
      }
      if (held) return logged(held, slot, cpu!, c.repo, o.note, work, meter, expects);
      measured(() => meter?.end(), null);
      if (givesWay) {
        line?.remove();
        line = null;
      } else line ? line.beat() : (line = L.standInLine(LINE, `${project}: ${o.note}`.slice(0, 200), Object.assign(claim, { since }), since));
      if (o.onWait) o.onWait(reason);
      else if (!told) {
        console.error(`  … heavy run waiting: ${reason}`);
        told = true;
      }
      await poolChange(L, was, pollMs);
    }
  } finally {
    line?.remove();
  }
}

/**
 * Why a run that gives way must not hold a slot now (null: nobody needs it): a run stands in the pool's line, the runs that
 * hold one, an older vixtab's heavy-locked-<n> included, fill the project's heavy.slots without it, or with `mine` (the slot it holds) more CPUs
 * are held than the machine has (such a slot does not wait for room).
 */
function neededBy(L: Locks, slots: number, mine = ""): string | null {
  const waiting = heavyWaiters(L);
  if (waiting.length) return `gives way to ${waiting.length} waiting run${waiting.length > 1 ? "s" : ""}: ${waiting[0].note.slice(0, 120)}`;
  const all = [...heavySlots(L), ...lockedSlots(L)], others = all.filter((h) => h.name !== mine);
  if (others.length >= slots) return `gives way: ${others.length} other run${others.length > 1 ? "s hold" : " holds"} the ${slots} slot${slots > 1 ? "s" : ""}`;
  const M = machineCpus(), cpus = all.reduce((t, h) => t + (h.cpus ?? defaultCpus(M, slots)), 0);
  return others.length < all.length && cpus > M && all.some((h) => h.declared) ? `gives way: ${cpus} CPUs held of the machine's ${M}` : null;
}

/**
 * The shared slot of a long run that gives way (the verification of main): taken only while nobody needs it, given back between
 * two pieces of its work when somebody does (`needed`). It cannot be put off forever: once it has gone without a slot — and has
 * thrown work away — for as long as what is left of it is expected to take (`rest`), it stands in line like any run and keeps
 * its slot to the end. `waited`: a person or a release script waits for this run, so it takes part like any other from the
 * start, at the place of the first of them that waits inside a slot (`place`). Inside a run that holds a slot (VIXTAB_HEAVY_SLOT) it needs none. The slot holds the CPUs of the work it is taken for
 * (take's claim): work that uses another number of them takes another slot.
 */
export class YieldingSlot {
  private held: HeavyRelease | null = null;
  private claim: CpuClaim = null;
  private work?: SlotWork;
  private wasRed = false;
  private since: number | null = null;
  /** gone: how long it has been without a slot already (ms), in a process before this one. */
  constructor(
    private c: Config,
    private o: { capMB: number; note: string; waited: () => boolean; place?: () => number; onWait?: (reason: string) => void },
    public gone = 0,
  ) {}
  /** What is left of the run is expected to take this long (ms); Infinity: not known. */
  rest = Infinity;
  /** Something of the work that it was taken for is left to do. */
  open = false;
  /** Work thrown away to give way counts as time gone without a slot. */
  lost(ms: number): void {
    this.gone += ms;
  }
  /** Still giving way (else it takes part like any other run). */
  givesWay = (): boolean => !this.o.waited() && this.gone + (this.since === null ? 0 : Date.now() - this.since) < this.rest;
  /** Why the slot it holds should go back now; null: keep it. */
  needed(): string | null {
    return this.held && this.givesWay() ? neededBy(machineLocks(), Math.max(1, this.c.heavy.slots), this.held.slot) : null;
  }
  /** claim: what the work that comes next asks of the machine's CPUs (default: the project's declaration); work: what it is. The slot is kept for more of the same. */
  async take(claim: CpuClaim = configClaim(this.c), work?: SlotWork): Promise<HeavyRelease | null> {
    const same = this.claim?.cpus === claim?.cpus && this.claim?.minCpus === claim?.minCpus && this.work?.what === work?.what;
    if ((this.held && same) || inheritedSlot()) return this.held;
    this.release(true); // that work is over
    this.work = work;
    this.claim = claim;
    this.since = Date.now();
    try {
      this.held = await takeHeavySlot(this.c, { ...this.o, ...work, claim, expectMs: Number.isFinite(this.rest) ? this.rest : null, givesWay: this.givesWay });
    } finally {
      this.gone += Date.now() - this.since;
      this.since = null;
    }
    return this.held;
  }
  /** Something of its work was red: it may have ended early. */
  red(): void {
    this.wasRed = true;
  }
  /** done: its work is over, and done unless something of it is open; else it was cut short. */
  release(done = false): void {
    this.held?.(done && !this.wasRed && !this.open);
    this.held = null;
    this.wasRed = this.open = false;
  }
}

/** For people: `cpus 20`, `cpus 4 (default)` (declared none), `cpus ?` (an older vixtab's note). */
const cpusText = (h: HeavySlot) => (h.cpus === null ? "cpus ?" : `cpus ${h.cpus}${h.declared ? "" : " (default)"}`);

/**
 * The machine's heavy slots for people: the CPUs held of the machine's, one line per held slot (project, pid, for how long,
 * cap, what it holds of the memory and is expected to, CPUs, command), then the gate, the memory of the machine and the runs that
 * wait, first in line first, each with what it lacks (the first in the words of its own progress line) or whom it lets go first.
 */
export function heavySlotLines(now = Date.now()): string[] {
  const L = machineLocks(), held = heavySlots(L), locked = lockedSlots(L), all = [...held, ...locked];
  const extra = locked.length ? ` (+ ${locked.length} of merges by an older vixtab)` : "";
  const unknown = all.filter((h) => h.cpus === null).length;
  const cpus = ` · ${all.reduce((t, h) => t + (h.cpus ?? 0), 0)}/${machineCpus()} CPUs held${unknown ? ` (+ ${unknown} run(s) of an older vixtab, CPUs unknown)` : ""}`;
  const out = [`heavy slots of this machine (${native(machineLocksDir())}): ${held.length ? `${held.length} busy` : "none busy"}${extra}${cpus}`];
  const waiting = heavyWaiters(L), times = new Holds(L.dir), runs = poolRuns(L, waiting.length ? times : null, true);
  const memory = (h: PoolRun) => (typeof h.useMB === "number" ? `, holds ${fmtMB(h.useMB)}${h.owner.peaksMB?.length ? ` of ${fmtMB(Math.max(...h.owner.peaksMB))} expected` : ""}` : "");
  for (const h of runs)
    out.push(`  ${h.name}: ${h.project || "(project unknown: an older vixtab)"} · pid ${h.owner.pid} for ${fmtDuration(now - Date.parse(h.owner.at))} · cap ${fmtMB(h.capMB)}${memory(h)} · ${cpusText(h)} · ${h.command}`);
  const g = L.held("heavy-gate").find((x) => x.name === "heavy-gate");
  if (g) out.push(`  heavy-gate: pid ${g.owner.pid} ${g.owner.note}`);
  const s = { ...memoryNow(), swapMB: 0, load: { cpu: 0, groups: null } }, going = together([0], runs.filter(isKnown)).goingMB;
  out.push(`  memory: ${memoryText(s)}${going ? `; the runs that go on may take ${fmtMB(going)} more` : ""}`);
  const seen: Seen = { ...s, ...memorySeen(L, times) };
  let memoryShort = false; // for the first in line
  waiting.forEach((w, i) => {
    const n = needsOf(w), cpus = n && cpuAdmission({ machine: machineCpus(), holders: [], defaultCpus: n.defaultCpus, claim: n.claim }).min;
    out.push(`  waiting ${i + 1}: ${w.note} · pid ${w.pid} for ${fmtDuration(now - cameAt(w))}${n ? ` · needs ${cpus} CPUs, ${fmtMB(n.peaksMB?.length ? Math.max(...n.peaksMB) : n.capMB)}` : ""}`);
    if (!n) return;
    const o = obstacle(n, runs, seen), me = { capMB: n.capMB, cpus: o.cpu.cpus, declared: !!n.claim, endsAt: now + (w.expectMs ?? Infinity) };
    const first = o.reason ? null : putsOff(me, waiting.slice(0, i), runs, seen, now, { peaksMB: n.peaksMB });
    if (!i) memoryShort = !!o.memory;
    if (o.reason) out.push(`    ${!i ? `${o.reason}${mostHeld(o.memory ?? null)}` : o.memory && memoryShort ? "memory is short, for waiting 1 too" : lacks(o)}`);
    else if (first) out.push(`    lets waiting ${waiting.indexOf(first) + 1} go first`);
  });
  return out;
}
