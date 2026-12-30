// What a heavy run (heavy.ts) and the code it starts agree on: the machine's lock folder, the variables a command gets, the
// default weight. A leaf module: the progress records and the processor groups need these, not the pool of slots.
import { join } from "node:path";
import { prefsDir } from "./prefs.ts";

/** The machine's lock folder, shared by every project: the heavy slots live there. */
export const machineLocksDir = () => process.env.VIXTAB_MACHINE_LOCKS || join(prefsDir(), "locks");
/** What a run that declares no CPUs weighs: the slot size, the machine's CPUs / its project's heavy.slots (at least 1). */
export const defaultCpus = (machine: number, slots: number) => Math.max(1, Math.floor(machine / Math.max(1, slots)));

/**
 * The variable that tells a command it runs inside a heavy slot that the run which started it holds (vixtab heavy, a merge's
 * tests): "<slot> <pid of the holder> <machine lock folder>". A `vixtab heavy` or a merge started inside it takes no second
 * slot: with every slot held by runs waiting for another, none would ever start.
 */
export const SLOT_ENV = "VIXTAB_HEAVY_SLOT";
export const slotMarker = (slot: string) => `${slot} ${process.pid} ${machineLocksDir()}`;
/**
 * The runs whose memory this process counts (takeHeavySlot), by the marker of their slot: runBounded gives each command that it
 * starts with that marker to the one it belongs to.
 */
export const counted = new Map<string, (pid: number) => void>();
/**
 * The variable that tells a command the CPUs its run was granted (a positive whole number), so it can size its workers. Set
 * only when the run declared CPUs (heavy.cpus, vixtab heavy --cpus); a run that takes a slot without a declaration removes an
 * inherited one; a run inside an inherited slot passes it through unchanged. Never read as a declaration.
 */
export const CPUS_ENV = "VIXTAB_HEAVY_CPUS";
