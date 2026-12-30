// vixtab heavy — run a heavy step (full test suite, E2E, bundler, browser) so that many parallel sessions, of every project on
// the machine, do not drown it. The slots are MACHINE-WIDE and ELASTIC (src/core/heavy.ts): the "heavy-gate" and "heavy-<n>"
// locks live in ~/.vixtab/locks, shared by all projects; a run takes a slot only when fewer than its project's heavy.slots
// (default max(2, logical CPUs / 4)) runs hold one on the machine and, measured atomically inside "heavy-gate":
//   the machine's CPUs − the CPUs the holders hold  ≥  its minimum (heavy.minCpus / --min-cpus; binds only once a run
//   declares CPUs: heavy.cpus / --cpus),
//   CPU busy (+ CPUs of declared runs that started in the last 90 s) ≤ 85 %, and
//   its memory fits: what the same run took before (never measured: its cap) beside what the runs that go on and the other
//   programs are expected to take meanwhile.
// A declared run's command reads the CPUs it was granted in VIXTAB_HEAVY_CPUS. Each run is capped: Linux = systemd user scope MemoryMax (only that run is killed, exit 137), else a child cgroup with
// memory.max in a delegated cgroup v2 subtree (a system service with Delegate=yes), else prlimit --as (weaker: per process),
// as heavy.cap allows (platform/memcap.ts); Windows = Job Object memory limit (allocations fail beyond the cap). Low CPU
// priority on both. Windows with several processor groups: the run is placed in the one with the most room (src/core/cpugroups.ts).
// It reports its progress (src/core/progress.ts): wait-slot with the reason, then run (expected only from the step history of
// the command's ::vixtab-step lines, which pass through unchanged); a vixtab heavy inside a run that holds a slot reports
// nothing of its own (the run that started it does).
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { loadConfig } from "../core/config.ts";
import { GROUP_ENV, planGroup, runCpus } from "../core/cpugroups.ts";
import { type CpuClaim, configClaim, heavySlotLines, inheritedSlot, setCpusEnv, takeHeavySlot } from "../core/heavy.ts";
import { CPUS_ENV, SLOT_ENV, slotMarker } from "../core/heavyenv.ts";
import { errorLine, labelOf, progress } from "../core/progress.ts";
import { capText } from "../core/resources.ts";
import { checkoutOf, commandAfterDashes, git } from "../core/run.ts";
import { fail, fmtMB, parseSizeMB } from "../core/util.ts";
import { platform } from "../platform/index.ts";

export const HELP = `vixtab heavy [--mem 6G] [--slots N] [--cpus N] [--min-cpus M] [--now] -- <command…>
vixtab heavy --show                  the machine's heavy slots: project, pid, cap, CPUs and command of each run that holds one

  --mem 6G       memory cap of this run (default: heavy.mem in vixtab.config.json, 6G)
  --slots N      start only while fewer than N heavy runs hold a slot on this machine (default: heavy.slots, max(2, CPUs/4))
  --cpus N       the CPUs this run wants (default: heavy.cpus); it starts once --min-cpus of them are free, gets what is free
                 up to N, and its command reads the number in VIXTAB_HEAVY_CPUS
  --min-cpus M   the fewest CPUs it starts with (default: heavy.minCpus with heavy.cpus, else the --cpus value); needs --cpus or
                 heavy.cpus
  --now          no waiting, no slot: only apply the cap and low priority (nightly jobs)
The slots are machine-wide: heavy runs of every project on this machine share them (locks in ~/.vixtab/locks), and so are
the machine's CPUs: a run that declares none holds CPUs / its project's heavy.slots of them (no VIXTAB_HEAVY_CPUS).
Waits (re-measuring every 10 s) until the resource gate admits the run. Exit code = the command's.
A run that ends red after it came up against its cap is said to be out of memory, with the cap, its peak (on Windows with the
allocation that was refused) and what raises the cap.
Memory: a run is expected to take what the same command took at most in its last runs (the first time: its cap), and starts when
that fits beside what the runs that go on and the other programs are expected to take meanwhile. --show says what is short.
ticket merge takes a slot for its tests itself: do not wrap it in vixtab heavy. A vixtab heavy started inside a run that
holds a slot (a merge's tests, another vixtab heavy; VIXTAB_HEAVY_SLOT names it) takes no second slot, only the cap, and
passes VIXTAB_HEAVY_CPUS through.
Windows with more than 64 logical CPUs (several processor groups): the run and what it starts begin in the group with the
most room, unless it was granted more CPUs than a group has. A preference, not a limit: a program that asks for CPUs of
another group itself gets them. VIXTAB_CPU_GROUP=off turns the placement off.
The cap (vixtab doctor names it): Linux = a systemd user scope, else a child cgroup in a delegated cgroup v2 subtree, else
prlimit --as at 2× the cap (per process, weaker); heavy.cap in vixtab.config.json forces one or "none". Windows = a job object.
The command is an argv (-- bun test test/) or one quoted line (-- "bun run typecheck && bun test test/"), run by bash with pipefail.`;

/** --cpus / --min-cpus: a whole number above 0, or null when not given. */
function cpuArg(a: ReturnType<typeof parseArgs>, key: string): number | null {
  if (!has(a, key)) return null;
  const n = Number(str(a, key));
  if (!Number.isInteger(n) || n < 1) fail(`--${key} must be a whole number of CPUs above 0, got '${str(a, key)}'`, 2);
  return n;
}

/** What this run asks of the machine's CPUs: --cpus (with --min-cpus, else itself as the minimum), else the project's. */
export function heavyClaim(config: CpuClaim, cpus: number | null, minCpus: number | null): CpuClaim {
  if (cpus !== null) return { cpus, minCpus };
  if (minCpus !== null && !config) fail("--min-cpus needs --cpus or heavy.cpus in vixtab.config.json", 2);
  return config && { cpus: config.cpus, minCpus: minCpus ?? config.minCpus };
}

/**
 * Several processor groups: choose the one with the most room for `cpus` CPUs for the command; runCapped moves this process there
 * right before it starts it (it lives for that command alone, so it needs no process in between, ingroup.ts).
 * said: ", CPU group 1" for the start line; "" when there is one group, or this run already is inside a placed one.
 */
function chooseCpuGroup(cpus: number): { pin: number | null; said: string } {
  const { pin } = planGroup(cpus);
  if (pin !== null) process.env[GROUP_ENV] = String(pin);
  return { pin, said: pin === null ? "" : `, CPU group ${pin}` };
}

export const OPTIONS: Options = {
  "": "--mem <size> --slots <n> --cpus <n> --min-cpus <n> --now --show",
};

export async function heavy(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  if (has(a, "show")) return void console.log(heavySlotLines().join("\n"));
  if (!a.rest.length) return void console.log(HELP);
  const c = loadConfig();
  const capMB = parseSizeMB(str(a, "mem"), c.heavy.memMB);
  const claim = heavyClaim(configClaim(c), cpuArg(a, "cpus"), cpuArg(a, "min-cpus"));
  const cmd = commandAfterDashes(a.rest);
  /** Its exit code; what it ended with is not enough when it had no memory left. */
  const capped = async (group: number | null, onLine?: (line: string) => void): Promise<number> => {
    const { code, hit } = await platform.runCapped(cmd, capMB, c.heavy.cap, onLine, group);
    if (hit) console.error(`  did not finish: out of memory — ${a.rest.join(" ").slice(0, 200)} ${capText(capMB, hit.peakMB, "--mem or heavy.mem in vixtab.config.json")}`);
    return code;
  };
  if (has(a, "now")) {
    const { pin } = chooseCpuGroup(runCpus(c, claim?.cpus));
    return void (process.exitCode = await capped(pin));
  }
  // Started by a run that holds a slot (a merge's tests, another vixtab heavy): its slot covers this one too, and its
  // VIXTAB_HEAVY_CPUS passes through unchanged.
  const inside = inheritedSlot();
  if (inside) {
    const cpus = process.env[CPUS_ENV] ? `, ${CPUS_ENV}=${process.env[CPUS_ENV]} of the run that started it` : "";
    const { pin, said } = chooseCpuGroup(runCpus(c));
    console.error(`  heavy run inside ${inside}, held by the run that started it: no second slot (cap ${fmtMB(capMB)}${cpus}${said})`);
    return void (process.exitCode = await capped(pin));
  }
  const slots = Number(str(a, "slots")); // NaN when not given: the project's heavy.slots
  const top = checkoutOf(process.cwd())?.top || git(process.cwd(), "rev-parse", "--show-toplevel").out.trim() || process.cwd();
  const p = progress(c, { kind: "heavy", label: labelOf(c, top), worktree: top, note: a.rest.join(" ").slice(0, 200) });
  let told = false;
  const onWait = (reason: string) => (told ? p.detail(reason) : ((told = true), p.phase("wait-slot", { detail: reason })));
  let code = -1;
  try {
    const release = await takeHeavySlot(c, { capMB, slots: Number.isFinite(slots) ? slots : undefined, claim, note: a.rest.join(" ").slice(0, 120), onWait, boundMB: platform.capsWhole(c.heavy.cap) ? capMB : null });
    try {
      release.count(process.pid); // the command is counted with it, from its start
      process.env[SLOT_ENV] = slotMarker(release.slot); // for the command: a vixtab heavy or merge inside it takes no slot
      setCpusEnv(process.env, release); // the grant when declared; a stale inherited value removed when not
      const cpus = release.declared ? `, ${release.cpus} CPUs: ${CPUS_ENV}=${release.cpus}` : "", { pin, said } = chooseCpuGroup(release.cpus);
      console.error(`  heavy run started (cap ${fmtMB(capMB)}, ${platform.memoryCapKind(c.heavy.cap)}${cpus}${said})`);
      p.phase("run", { quiet: true });
      code = await capped(pin, (l) => p.line(l));
    } finally {
      release(code === 0);
    }
    p.end(code === 0 ? "ok" : "fail", code === 0 ? undefined : `exit ${code}`);
  } catch (e) {
    p.end("fail", errorLine(e));
    throw e;
  } finally {
    p.end();
  }
  process.exitCode = code;
}
