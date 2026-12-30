// Resource gates. Instead of a fixed session cap, a new session (or heavy run) starts only when the machine has room:
// free RAM, swap, commit charge (Windows) and CPU — minus what recently started work will soon use but has not taken yet. For a heavy run whose need is
// known the memory is weighed against what is measured (Room, heavy.ts), not against a share of the machine.
import { cpus, totalmem } from "node:os";
import { type CpuGroup, platform } from "../platform/index.ts";
import { fmtMB, sleep } from "./util.ts";

/** What is said of a run that ended red and came up against its memory cap, at its end or before; what ran goes before it. setting: what raises the cap. */
export const capText = (capMB: number, peakMB: number | null, setting: string) =>
  `came up against its memory cap of ${fmtMB(capMB)}${peakMB === null ? "" : ` (peak ${fmtMB(Math.ceil(peakMB))})`}: ${setting} raises it`;
/** That of the run under `cap` (Platform.capHit), which has ended; null: it did not come up against it, or nobody can tell. */
export async function overCap(cap: string | null | undefined, capMB: number, setting: string): Promise<string | null> {
  const hit = cap ? await platform.capHit(cap) : null;
  return hit && capText(capMB, hit.peakMB, setting);
}

/** How long a gate samples the CPU: 1.5 s; VIXTAB_CPU_SAMPLE_MS (a whole number above 0) for tests. */
export function cpuSampleMs(): number {
  const n = Number(process.env.VIXTAB_CPU_SAMPLE_MS);
  return Number.isInteger(n) && n > 0 ? n : 1500;
}

/** Reads the processor groups (platform.cpuGroups; tests give their own). null: one group, or they cannot be read. */
export type GroupReader = () => CpuGroup[] | null;
/** The machine's CPU times at one moment: what os.cpus() shows and, on a machine with several processor groups, each group's. */
export type CpuClock = { one: { busy: number; all: number }; groups: CpuGroup[] | null };
/** Busy shares (0…1) between two clocks: the whole machine's and, with several processor groups, each group's (else null). */
export type CpuLoad = { cpu: number; groups: number[] | null };

export function readCpuClock(read: GroupReader = platform.cpuGroups): CpuClock {
  const one = cpus().reduce(
    (s, c) => {
      const busy = c.times.user + c.times.nice + c.times.sys + c.times.irq;
      return { busy: s.busy + busy, all: s.all + busy + c.times.idle };
    },
    { busy: 0, all: 0 },
  );
  const groups = read();
  return { one, groups: groups && groups.length > 1 ? groups : null };
}

/**
 * The load from clock `a` to clock `b`, over every processor group when both have them, else over os.cpus() (one group's CPUs:
 * exact on a machine with one group). null: no time passed.
 */
export function loadBetween(a: CpuClock, b: CpuClock): CpuLoad | null {
  const share = (x: { busy: number; all: number }, y: { busy: number; all: number }) => (y.all > x.all ? Math.max(0, Math.min(1, (y.busy - x.busy) / (y.all - x.all))) : null);
  const A = a.groups, B = b.groups;
  if (A && B && A.length === B.length) {
    const each = A.map((g, i) => share(g, B[i])), sum = (l: CpuGroup[]) => l.reduce((s, g) => ({ busy: s.busy + g.busy, all: s.all + g.all }), { busy: 0, all: 0 });
    const cpu = share(sum(A), sum(B));
    if (cpu !== null && each.every((x): x is number => x !== null)) return { cpu, groups: each };
  }
  const cpu = share(a.one, b.one);
  return cpu === null ? null : { cpu, groups: null };
}

/** The last sample with several groups (and its reader): the placement of a run reuses the one its gate just took. */
let last: { at: number; groups: number[]; read: GroupReader } | null = null;
function keep(l: CpuLoad | null, read: GroupReader): CpuLoad | null {
  if (l?.groups) last = { at: Date.now(), groups: l.groups, read };
  return l;
}

/** The machine's load, sampled for `ms`. */
export async function cpuLoad(ms = cpuSampleMs(), read: GroupReader = platform.cpuGroups): Promise<CpuLoad> {
  const a = readCpuClock(read);
  await sleep(ms);
  return keep(loadBetween(a, readCpuClock(read)), read) ?? { cpu: 0, groups: null };
}
/** Busy CPU share (0…1) over all CPUs of the machine, every processor group included, sampled for `ms`. */
export const cpuBusy = async (ms = cpuSampleMs(), read?: GroupReader): Promise<number> => (await cpuLoad(ms, read)).cpu;

/**
 * Each processor group's CPUs and busy share now: the last sample when it is younger than 5 s (a run that just passed its
 * gate), else a new one of at most 250 ms, which blocks. null: one group, or they cannot be read.
 */
export function groupLoadNow(read: GroupReader = platform.cpuGroups): { cpus: number; busy: number }[] | null {
  const a = readCpuClock(read);
  if (!a.groups) return null;
  let busy = last && last.read === read && Date.now() - last.at < 5000 && last.groups.length === a.groups.length ? last.groups : null;
  if (!busy) {
    Bun.sleepSync(Math.min(250, cpuSampleMs()));
    busy = keep(loadBetween(a, readCpuClock(read)), read)?.groups ?? null;
  }
  return busy && a.groups.map((g, i) => ({ cpus: g.cpus, busy: busy[i] }));
}

/** " (groups 100% / 44%)" when the processor groups differ by 20 points or more, else "". */
export function groupsText(groups: number[] | null | undefined): string {
  if (!groups || groups.length < 2 || Math.round(100 * (Math.max(...groups) - Math.min(...groups))) < 20) return "";
  return ` (groups ${groups.map((g) => `${Math.round(g * 100)}%`).join(" / ")})`;
}

/**
 * The machine's logical CPUs, of every processor group: what the heavy pool's CPU accounting shares out, and the base of the heavy.slots default.
 * VIXTAB_MACHINE_CPUS (a whole number above 0) stands in for it in tests.
 */
export function machineCpus(): number {
  const n = Number(process.env.VIXTAB_MACHINE_CPUS);
  return Number.isInteger(n) && n > 0 ? n : Math.max(1, platform.cpuCount());
}

/** missing: what keeps the gate closed. memory: the kind that is short, when nothing but memory is (null: open, or something else is in the way too). */
export type Gate = { line: string; missing: string[]; memory: MemoryKind | null; freeMB: number; cpu: number };
export type MemoryKind = "commit" | "ram";

/** Share of RAM in use (0…100) when `freeMB` is free. */
export const ramInUse = (freeMB: number) => Math.round(100 * (1 - freeMB / (totalmem() / 1048576)));

/**
 * The CPU check of a gate: the reason it fails, or null. `cpu` = the busy share sampled now (0…1); `reservedCpu` = the share
 * promised to work that started moments ago and may not be busy yet (the heavy pool: CPUs of declared runs younger than 90 s
 * over the machine's CPUs), added to the sample before it is compared with `maxCpu`. `groups` (each processor group's share)
 * only words the reason: the whole machine's share decides.
 */
export function cpuOver(cpu: number, reservedCpu: number, maxCpu: number, groups?: number[] | null): string | null {
  if (cpu + reservedCpu <= maxCpu) return null;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  return `CPU ${pct(cpu)}${groupsText(groups)}${reservedCpu ? ` + ${pct(reservedCpu)} reserved` : ""} > maxCpu ${pct(maxCpu)}`;
}

/** The machine at one moment (at: when it was looked at): free RAM, swap (0: not asked for), commit charge (platform.commitMB), CPU load. */
export type Sample = { at: number; freeMB: number; swapMB: number; commit: { used: number; limit: number; growMB?: number } | null; load: CpuLoad };
/** Its memory alone. */
export const memoryNow = (): Pick<Sample, "at" | "freeMB" | "commit"> => ({ at: Date.now(), freeMB: platform.freeRamMB(), commit: platform.commitMB() });
/** Sample the machine: takes as long as the CPU sample (cpuSampleMs). */
export async function sampleMachine(swap = false): Promise<Sample> {
  const s = { ...memoryNow(), swapMB: swap ? platform.swapUsedMB() : 0 };
  return { ...s, load: await cpuLoad() };
}

/** Who holds most of the memory: " — claude.exe holds most: 62G in 54 processes" (commit: what was promised to it), or "". */
export function mostHeld(kind: MemoryKind | null): string {
  if (!kind) return "";
  let all: ReturnType<typeof platform.memoryUse> = [];
  try {
    all = platform.memoryUse();
  } catch {} // it only words a reason
  const by = Map.groupBy(all, (p) => p.name), mb = (p: { commitMB: number; ramMB: number }) => (kind === "commit" ? p.commitMB : p.ramMB);
  const [first] = [...by].map(([name, ps]) => ({ name, n: ps.length, mb: Math.round(ps.reduce((t, p) => t + mb(p), 0)) })).sort((a, b) => b.mb - a.mb);
  return first ? ` — ${first.name} holds most: ${fmtMB(first.mb)} in ${first.n} process${first.n === 1 ? "" : "es"}` : "";
}
/** "252G of 298G commit promised, 120G of RAM free": commit is what the system has promised to programs, however little of it they use. */
export const memoryText = (s: Pick<Sample, "freeMB" | "commit">) => `${s.commit ? `${fmtMB(s.commit.used)} of ${fmtMB(mostCommit(s.commit))} commit promised, ` : ""}${fmtMB(s.freeMB)} of RAM free`;
/** The commit limit once the page files are as large as they may get. */
const mostCommit = (c: { limit: number; growMB?: number }) => c.limit + (c.growMB ?? 0);

/** maxCommit above 1 (more than all there is) turns the check of the commit charge off. */
export type Limits = { minFreeMB: number; maxRam?: number | null; maxSwapMB?: number; maxCommit: number; maxCpu: number; needCommitMB?: number };
/**
 * What is measured of the memory that will be taken while a run goes on, MB: by this run (needMB) and by the runs that go on (goingMB), each at its
 * expected peak; by them all beyond what is expected (beyondMB); by the other programs. It decides in place of the default limits; those that a person
 * has set (set) hold as well.
 */
export type Room = { needMB: number; goingMB: number; beyondMB: number; others: { commit: number; ram: number }; set: { commit: boolean; ram: boolean } };
/** Measure the machine against limits now (judge). */
export const measure = async (limits: Limits, reservedMB = 0, reservedCpu = 0): Promise<Gate> =>
  judge(await sampleMachine(limits.maxSwapMB !== undefined), limits, reservedMB, reservedCpu);

/**
 * A sample of the machine against limits. `reservedMB` = RAM promised to work that started moments ago; `reservedCpu` = the
 * same for CPU, as a share of all CPUs (cpuOver). `maxRam` (0…1) only words the RAM reason as a share of RAM in use;
 * minFreeMB is what is checked. `room`: what is measured of the memory, null when too little is known (then the limits decide).
 */
export function judge(s: Sample, limits: Limits, reservedMB = 0, reservedCpu = 0, room: Room | null = null): Gate {
  const { freeMB: free, swapMB: swap, commit, load: { cpu, groups } } = s, effective = free - reservedMB, need = limits.needCommitMB ?? 0;
  const memory: { kind: MemoryKind; why: string }[] = [], other: string[] = [], pct = (x: number) => `${Math.round(x * 100)}%`;
  const lacks = (kind: MemoryKind, mb: number, why: string) => void (mb > 0 && memory.push({ kind, why: `${kind === "ram" ? "RAM" : "commit"} ${fmtMB(Math.ceil(mb))} short: ${why}` }));
  if (room) {
    const ours = room.needMB + room.goingMB + room.beyondMB;
    const more = (others: number) => `expected: this run ${fmtMB(room.needMB)}, the runs that go on ${fmtMB(room.goingMB)} more, other programs ${fmtMB(others)}${room.beyondMB ? `, runs that go past it ${fmtMB(room.beyondMB)}` : ""}`;
    if (limits.minFreeMB >= 0) lacks("ram", ours + room.others.ram - free, `${memoryText({ freeMB: free, commit: null })}; ${more(room.others.ram)}`);
    if (commit && limits.maxCommit <= 1) lacks("commit", ours + room.others.commit + commit.used - mostCommit(commit), `${memoryText(s)}; ${more(room.others.commit)}`);
  }
  if ((!room || room.set.ram) && !memory.some((m) => m.kind === "ram")) {
    const kept = reservedMB ? `, ${fmtMB(reservedMB)} of it for what has just started` : "";
    lacks("ram", limits.minFreeMB - effective, `${fmtMB(free)} free${kept}, ${fmtMB(limits.minFreeMB)} must be${limits.maxRam ? ` (at most maxRam ${pct(limits.maxRam)} in use)` : ""}`);
  }
  if (commit && (!room || room.set.commit) && !memory.some((m) => m.kind === "commit"))
    lacks("commit", commit.used + need - commit.limit * limits.maxCommit, `${fmtMB(commit.used)} of ${fmtMB(commit.limit)} promised to programs${need ? ` and ${fmtMB(need)} for this run` : ""}, at most maxCommit ${pct(limits.maxCommit)} (${fmtMB(free)} of RAM free)`);
  if (limits.maxSwapMB !== undefined && swap > limits.maxSwapMB) other.push(`swap ${swap}MB > ${limits.maxSwapMB}MB`);
  const cpuReason = cpuOver(cpu, reservedCpu, limits.maxCpu, groups);
  if (cpuReason) other.push(cpuReason);
  const line = `free_ram=${free}MB ram=${ramInUse(free)}%${reservedMB ? ` reserved=${reservedMB}MB` : ""}${limits.maxSwapMB !== undefined ? ` swap=${swap}MB` : ""}${commit ? ` commit=${commit.used}/${commit.limit}MB` : ""} cpu=${Math.round(cpu * 100)}%${reservedCpu ? `+${Math.round(reservedCpu * 100)}%` : ""}${groupsText(groups)}`;
  return { line, missing: [...memory.map((m) => m.why), ...other], memory: other.length ? null : (memory.at(-1)?.kind ?? null), freeMB: free, cpu };
}
