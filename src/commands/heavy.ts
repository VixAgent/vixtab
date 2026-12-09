// vixtab heavy — run a heavy step (full test suite, E2E, bundler, browser) so that many parallel sessions, of every project on
// the machine, do not drown it. The slots are MACHINE-WIDE and ELASTIC (src/core/heavy.ts): the "heavy-gate" and "heavy-<n>"
// locks live in ~/.vixtab/locks, shared by all projects; a run takes a slot only when fewer than its project's heavy.slots
// (default max(2, logical CPUs / 4)) runs hold one on the machine and, measured atomically inside "heavy-gate":
//   free RAM − caps of runs that started in the last 90 s (not grown yet)  ≥  own cap + headroom (4 GB),
//   CPU busy ≤ 85 %, and (Windows) commit charge + own cap ≤ 85 % of the commit limit.
// Each run is capped: Linux = systemd user scope MemoryMax (only that run is killed, exit 137), else a child cgroup with
// memory.max in a delegated cgroup v2 subtree (a system service with Delegate=yes), else prlimit --as (weaker: per process),
// as heavy.cap allows (platform/memcap.ts); Windows = Job Object memory limit (allocations fail beyond the cap). Low CPU
// priority on both.
import { has, parseArgs, str } from "../core/args.ts";
import { loadConfig } from "../core/config.ts";
import { SLOT_ENV, heavySlotLines, inheritedSlot, slotMarker, takeHeavySlot } from "../core/heavy.ts";
import { commandAfterDashes } from "../core/run.ts";
import { fmtMB, parseSizeMB } from "../core/util.ts";
import { platform } from "../platform/index.ts";

export const HELP = `vixtab heavy [--mem 6G] [--slots N] [--now] -- <command…>
vixtab heavy --show                  the machine's heavy slots: project, pid, cap and command of each run that holds one

  --mem 6G     memory cap of this run (default: heavy.mem in vixtab.config.json, 6G)
  --slots N    start only while fewer than N heavy runs hold a slot on this machine (default: heavy.slots, max(2, CPUs/4))
  --now        no waiting, no slot: only apply the cap and low priority (nightly jobs)
The slots are machine-wide: heavy runs of every project on this machine share them (locks in ~/.vixtab/locks).
Waits (re-measuring every 10 s) until the resource gate admits the run. Exit code = the command's.
ticket merge takes a slot for its tests itself: do not wrap it in vixtab heavy. A vixtab heavy started inside a run that
holds a slot (a merge's tests, another vixtab heavy; VIXTAB_HEAVY_SLOT names it) takes no second slot, only the cap.
The cap (vixtab doctor names it): Linux = a systemd user scope, else a child cgroup in a delegated cgroup v2 subtree, else
prlimit --as at 2× the cap (per process, weaker); heavy.cap in vixtab.config.json forces one or "none". Windows = a job object.
The command is an argv (-- bun test test/) or one quoted line (-- "bun run typecheck && bun test test/"), run by bash with pipefail.`;

export async function heavy(argv: string[]): Promise<void> {
  const a = parseArgs(argv, ["mem", "slots"]);
  if (has(a, "show")) return void console.log(heavySlotLines().join("\n"));
  if (!a.rest.length) return void console.log(HELP);
  const c = loadConfig();
  const capMB = parseSizeMB(str(a, "mem"), c.heavy.memMB);
  const cmd = commandAfterDashes(a.rest);
  if (has(a, "now")) return void (process.exitCode = await platform.runCapped(cmd, capMB, c.heavy.cap));
  // Started by a run that holds a slot (a merge's tests, another vixtab heavy): its slot covers this one too.
  const inside = inheritedSlot();
  if (inside) {
    console.error(`  heavy run inside ${inside}, held by the run that started it: no second slot (cap ${fmtMB(capMB)})`);
    return void (process.exitCode = await platform.runCapped(cmd, capMB, c.heavy.cap));
  }
  const slots = Number(str(a, "slots")); // NaN when not given: the project's heavy.slots
  const release = await takeHeavySlot(c, { capMB, slots: Number.isFinite(slots) ? slots : undefined, note: a.rest.join(" ").slice(0, 120) });
  let code: number;
  try {
    process.env[SLOT_ENV] = slotMarker(release.slot); // for the command: a vixtab heavy or merge inside it takes no slot
    console.error(`  heavy run started (cap ${fmtMB(capMB)}, ${platform.memoryCapKind(c.heavy.cap)})`);
    code = await platform.runCapped(cmd, capMB, c.heavy.cap);
  } finally {
    release();
  }
  process.exitCode = code;
}
