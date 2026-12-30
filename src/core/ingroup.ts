// The process a placed run is born from (Windows with several processor groups; why: cpugroups.ts). It is vixtab once more: it
// sets its own affinity to the run's group, starts the command there with its own standard handles, and ends with its exit code
// (about 0.1 s). Not vixtab setting its own: a process whose affinity was set hands it to everything it starts from then on, and
// Windows has no way back, so a long-living vixtab (the merge worker) would hold all its later children in one group.
//   Windows starts it in either group, and a full one holds it up (measured: 6–7 s before it could leave). Sending it to the
// other one so early does not last (platform/windows.ts, intoGroup), so it is stopped and started again until Windows chooses
// the run's group (mostly 1 or 2 starts, 11 ms). Until then it waits at a gate before it does anything. After MAX_STARTS it goes
// on where it is: right too, only slower. And it keeps a normal priority until it starts the command, not that of heavy runs.
//   Bun reads .env and bunfig.toml of the folder it starts in, and BUN_* and NODE_* variables (a tracer's preload is one). They
// are the command's, not this process's: it starts in the folder of its own program and gets the command's in HELD_ENV.
import { getPriority, setPriority } from "node:os";
import { dirname } from "node:path";
import { platform } from "../platform/index.ts";
import { type RunBox, type Start, runInherit } from "./run.ts";
import { IN_GROUP, selfArgv } from "./self.ts";

/** The processor group a run is placed in, for its command and what that starts; "off": place nothing. */
export const GROUP_ENV = "VIXTAB_CPU_GROUP";
const HELD_ENV = "VIXTAB_IN_GROUP";
const HELD = /^(BUN|NODE)_/i;
/** BELOW_NORMAL, the priority of heavy runs; what the command starts inherits it. */
const LOW = 10;
const MAX_STARTS = 8;
type Held = { cwd: string; env: Record<string, string>; priority: number; gate?: string };

/** The start that brings `s` to life in processor group `group`. gate: the name of the one it waits at first. */
export function startInGroup(s: Start, group: number, gate?: string): Start {
  const all = Object.entries(s.env).filter((e): e is [string, string] => e[1] !== undefined);
  const held: Held = { cwd: s.cwd, env: Object.fromEntries(all.filter(([k]) => HELD.test(k))), priority: Math.max(LOW, getPriority()), gate };
  return {
    argv: [...selfArgv(), IN_GROUP, String(group), ...s.argv],
    cwd: dirname(process.execPath),
    env: { ...Object.fromEntries(all.filter(([k]) => !HELD.test(k))), [HELD_ENV]: JSON.stringify(held) },
  };
}

let gates = 0;
/** `box` for a run that starts that way. */
export function boxInGroup(box: RunBox, group: number): RunBox {
  let gate: ReturnType<typeof platform.startGate> = null, starts = 0;
  return {
    ...box,
    group,
    env: { ...box.env, [GROUP_ENV]: String(group) },
    via(s) {
      const name = `Local\\vixtab-start-${process.pid}-${++gates}`;
      [gate, starts] = [platform.startGate(name), 0];
      return startInGroup(box.via?.(s) ?? s, group, gate ? name : undefined);
    },
    // Without a gate it may have started the command already.
    again: (pid) => !!gate && ++starts < MAX_STARTS && platform.cpuGroupOf(pid) !== group,
    started(pid) {
      const ended = box.started?.(pid), mine = gate;
      try {
        setPriority(pid, 0);
      } catch {} // ended already
      mine?.open();
      return () => {
        mine?.close();
        if (ended) ended();
      };
    },
  };
}

/** That process (src/cli.ts): resolves to the command's exit code, 127 when it cannot be started. */
export async function inGroup([group, ...cmd]: string[]): Promise<number> {
  const { cwd, env, priority = LOW, gate } = JSON.parse(process.env[HELD_ENV] ?? "{}") as Partial<Held>;
  delete process.env[HELD_ENV];
  if (gate && !platform.passStartGate(gate)) return 1; // the vixtab that started us is gone: so is the run
  process.on("SIGINT", () => {}); // Ctrl+C reaches the command too: its exit code tells
  if (cwd) process.chdir(cwd);
  try {
    setPriority(priority);
  } catch {} // as it is
  // Last, and the command is the only thing this process starts.
  const at = platform.enterCpuGroup(Number(group));
  if (at !== null) process.env[GROUP_ENV] = String(at);
  else {
    delete process.env[GROUP_ENV];
    console.error(`  vixtab: ${notPlaced(group)}`);
  }
  try {
    return await runInherit(cmd, cwd, { ...process.env, ...env });
  } catch (e) {
    console.error(`vixtab: cannot start ${cmd[0]}: ${(e as Error).message}`);
    return 127;
  }
}

export const notPlaced = (group: number | string) => `Windows refused to place this run in CPU group ${group}: it chooses a group for each process, whatever the load`;
