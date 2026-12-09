// Heavy-run slots, one pool per machine. The "heavy-gate" lock and the "heavy-<n>" slot locks live in the machine's lock folder
// (<prefsDir()>/locks, i.e. ~/.vixtab/locks; VIXTAB_MACHINE_LOCKS for tests), not in a project's locks folder, so the heavy
// runs of every project on the machine share them. The pool is ELASTIC: a run takes a slot only when, measured atomically
// inside "heavy-gate",
//   fewer than ITS project's heavy.slots runs hold a slot (counted over the whole machine),
//   free RAM − caps of runs that started in the last 90 s (not grown yet)  ≥  own cap + heavy.headroomMB,
//   CPU busy ≤ heavy.maxCpu, and (Windows) commit charge + own cap ≤ heavy.maxCommit of the commit limit.
// Each slot's owner note says the cap, the project (its repository) and the command: `cap=6144 in <repo>: bun test test/`.
// The test runs of `ticket merge` take slots of the same pool (mainline.ts gateTests). A run that holds a slot tells its
// command so (VIXTAB_HEAVY_SLOT): a vixtab heavy or a merge started inside it takes no second one.
// An older CLI (before the pool was machine-wide) still takes slots in the project's folder; during an upgrade both run.
import { join } from "node:path";
import type { Config } from "./config.ts";
import { Locks, type Owner } from "./locks.ts";
import { prefsDir } from "./prefs.ts";
import { measure } from "./resources.ts";
import { fmtDuration } from "./tabs.ts";
import { fmtMB, native, sleep } from "./util.ts";

/** The machine's lock folder, shared by every project: the heavy slots live there. */
export const machineLocksDir = () => process.env.VIXTAB_MACHINE_LOCKS || join(prefsDir(), "locks");
export const machineLocks = () => new Locks(machineLocksDir());
/** The lock names of the heavy pool: they live in the machine's lock folder. */
export const isHeavyLock = (name: string) => /^heavy-(gate|\d+)$/.test(name);

/** A run that just started has not grown yet: the gate keeps its cap free for this long. */
const RESERVE_MS = 90_000;
const DEFAULT_CAP_MB = 6144;

export type HeavySlot = { name: string; owner: Owner; capMB: number; project: string; command: string };

const slotNote = (capMB: number, repo: string, note: string) => `cap=${capMB} in ${native(repo)}: ${note}`.slice(0, 400);
/** The parts of a slot owner's note. An older CLI wrote `cap=<MB> <command>`, without the project. */
export function parseSlotNote(note: string): { capMB: number; project: string; command: string } {
  const m = /^cap=(\d+) (?:in (.+?): )?([\s\S]*)$/.exec(note);
  return { capMB: Number(m?.[1]) || DEFAULT_CAP_MB, project: m?.[2] ?? "", command: m ? m[3] : note };
}

/** The slots held now on this machine (live owners only), by slot number. */
export function heavySlots(L = machineLocks()): HeavySlot[] {
  return L.held("heavy-")
    .filter((h) => /^heavy-\d+$/.test(h.name))
    .map((h) => ({ ...h, ...parseSlotNote(h.owner.note) }))
    .sort((a, b) => Number(a.name.slice(6)) - Number(b.name.slice(6)));
}

/**
 * The variable that tells a command it runs inside a heavy slot that the run which started it holds (vixtab heavy, a merge's
 * tests): "<slot> <pid of the holder> <machine lock folder>". A `vixtab heavy` or a merge started inside it takes no second
 * slot: with every slot held by runs waiting for another, none would ever start.
 */
export const SLOT_ENV = "VIXTAB_HEAVY_SLOT";
export const slotMarker = (slot: string) => `${slot} ${process.pid} ${machineLocksDir()}`;
/** The slot named by VIXTAB_HEAVY_SLOT when it is still held, by that pid, in this machine's pool; null otherwise. */
export function inheritedSlot(env: Record<string, string | undefined> = process.env): string | null {
  const m = /^(heavy-\d+) (\d+) (.+)$/.exec(env[SLOT_ENV] ?? "");
  if (!m || m[3] !== machineLocksDir()) return null;
  return heavySlots().some((h) => h.name === m[1] && h.owner.pid === Number(m[2])) ? m[1] : null;
}

/** A taken slot: call it to release the slot; `slot` is its name (heavy-<n>). */
export type HeavyRelease = (() => void) & { slot: string };

/**
 * Wait until this run may take a slot of the machine's pool, take it, and return its release function. Re-measures every
 * `pollMs` (10 s; VIXTAB_HEAVY_POLL_MS for tests); `onWait` hears the reason of each wait round, without it the reason is
 * printed on stderr once. `slots` overrides the project's heavy.slots (heavy --slots).
 */
export async function takeHeavySlot(
  c: Config,
  o: { capMB: number; note: string; slots?: number; onWait?: (reason: string) => void; pollMs?: number },
): Promise<HeavyRelease> {
  const L = machineLocks();
  const slots = Math.max(1, o.slots ?? c.heavy.slots);
  const note = slotNote(o.capMB, c.repo, o.note);
  const pollMs = o.pollMs ?? (Number(process.env.VIXTAB_HEAVY_POLL_MS) || 10_000);
  let told = false;
  while (true) {
    let release: (() => void) | null = null, slot = "", reason = "";
    const gate = await L.take("heavy-gate", Infinity, `measure + take a slot for ${native(c.repo)}`);
    try {
      const running = heavySlots(L);
      if (running.length < slots) {
        const reserved = running.filter((h) => Date.now() - Date.parse(h.owner.at) < RESERVE_MS).reduce((t, h) => t + h.capMB, 0);
        const g = await measure({ minFreeMB: o.capMB + c.heavy.headroomMB, maxCommit: c.heavy.maxCommit, maxCpu: c.heavy.maxCpu, needCommitMB: o.capMB }, reserved);
        if (g.missing.length) reason = g.missing.join("; ");
        // Fewer than `slots` holders ⇒ one of heavy-1…heavy-<slots> is free (unless an older CLI's run took it: wait then).
        else for (let i = 1; i <= slots && !release; i++) release = L.tryTake((slot = `heavy-${i}`), note);
        if (!g.missing.length && !release) reason = `heavy-1…heavy-${slots} taken`;
      } else reason = `all ${slots} slot(s) of this machine busy (${running.map((h) => h.project ? `${h.name} ${h.project}` : h.name).join(", ")})`;
    } finally {
      gate();
    }
    if (release) return Object.assign(release, { slot });
    if (o.onWait) o.onWait(reason);
    else if (!told) {
      console.error(`  … heavy run waiting: ${reason}`);
      told = true;
    }
    await sleep(pollMs);
  }
}

/** The machine's heavy slots for people: one line per held slot (project, pid, for how long, cap, command), then the gate. */
export function heavySlotLines(now = Date.now()): string[] {
  const L = machineLocks(), held = heavySlots(L);
  const out = [`heavy slots of this machine (${native(machineLocksDir())}): ${held.length ? `${held.length} busy` : "none busy"}`];
  for (const h of held)
    out.push(`  ${h.name}: ${h.project || "(project unknown: an older vixtab)"} · pid ${h.owner.pid} for ${fmtDuration(now - Date.parse(h.owner.at))} · cap ${fmtMB(h.capMB)} · ${h.command}`);
  const g = L.held("heavy-gate").find((x) => x.name === "heavy-gate");
  if (g) out.push(`  heavy-gate: pid ${g.owner.pid} ${g.owner.note}`);
  return out;
}
