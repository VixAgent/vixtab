// Everything that differs between Linux and Windows lives behind this interface.
import type { Subprocess } from "bun";
import type { CapMode } from "./memcap.ts";

export type Proc = {
  pid: number;
  ppid: number;
  name: string;
  cmdline: string;
  /** Current working directory, or null when it cannot be read (other user, 32-bit process…). */
  cwd: string | null;
  /** Start time, ms since epoch (0 = unknown). */
  started: number;
};

/** What one process holds of the memory, MB. commitMB: promised to it alone (0 where nothing limits that); ramMB: its own pages that are in RAM. */
export type ProcMem = { pid: number; ppid: number; name: string; /** 0 = unknown */ started: number; commitMB: number; ramMB: number };

/** How startBackground starts a process: its current folder, its whole environment, and the files its output goes to. */
export type Background = {
  cwd: string;
  env: Record<string, string | undefined>;
  /** Files that take its stdout and stderr, emptied first (the same file: in the order written); absent: thrown away. */
  stdout?: string;
  stderr?: string;
};

/**
 * A run came up against its memory cap: an allocation was refused, or the kernel killed something of it for that. peakMB: the most that all its
 * commands held at one time, on Windows with the allocation that was refused (so it is above the cap); null: not known.
 */
export type CapHit = { peakMB: number | null };

/** One processor group: its logical CPUs and their times since boot, summed (any unit; `all` = busy + idle). */
export type CpuGroup = { cpus: number; busy: number; all: number };

/**
 * An entry of a folder. at: when it last changed, ms since epoch: its content, its name, its links or its attributes. No program sets this time back, and
 * reading does not move it. A folder's: 0, as its own listing says it. A link is not followed.
 */
export type FolderEntry = { name: string; kind: "file" | "folder" | "link"; at: number };

export interface Platform {
  readonly id: "linux" | "windows";
  /** The machine's logical CPUs, those of every processor group (os.cpus() has only one group's). */
  cpuCount(): number;
  /**
   * The processor groups with their CPU times now. Windows splits a machine with more than 64 logical CPUs into groups, and
   * os.cpus() shows only the one this process is in. null: a single group (os.cpus() has every CPU), or they cannot be read.
   */
  cpuGroups(): CpuGroup[] | null;
  /**
   * Move this process to one processor group for good, and with it what it starts right after this call and all that starts
   * (Windows, where a child is not in its parent's group by itself). A preference: a program that asks for CPUs of another
   * group for a thread or a child gets them. Returns the group it is in then: another one when a job object holds it there or
   * somebody gave it an affinity to some CPUs. null: refused, or there are no groups.
   */
  enterCpuGroup(group: number): number | null;
  /** Where a process started now would be after enterCpuGroup(group), without moving this one. null: as there. */
  reachableCpuGroup(group: number): number | null;
  /** The processor group of a running process; null: several, none, or not known. */
  cpuGroupOf(pid: number): number | null;
  /** A gate named `name` that a process started next waits at (passStartGate) until `open`; `close` it when that has ended. */
  startGate(name: string): { open(): void; close(): void } | null;
  /** Wait at the gate our parent made. False: there is none, or the parent is gone. */
  passStartGate(name: string): boolean;
  freeRamMB(): number;
  swapUsedMB(): number;
  /**
   * Commit charge vs commit limit: what Windows has promised to programs, not what they use. It fails allocations when the limit is
   * reached, even with RAM free. growMB: how much it may still raise the limit, enlarging its page files up to their maximum as
   * far as their disks have room. null: no such limit (Linux).
   */
  commitMB(): { used: number; limit: number; growMB?: number } | null;
  /** What every process holds of the memory, cheaply (no command lines). Empty when it cannot be read. */
  memoryUse(): ProcMem[];
  /**
   * Count the memory of a run, all its commands together, under a name that every process knows it by. add: a process that was just
   * started, before it is put in any other job object (one that has another first cannot be counted); end: the most they held at
   * one time, MB (null: not known). Windows: what was promised to them (commit), from a job object without limits. Linux: their
   * anonymous memory, looked at every second (a cgroup's memory.peak counts the files they read, too).
   */
  memoryMeter(name: string): { add(pid: number): void; end(): number | null } | null;
  /** What such runs hold now, MB, each by its name and the process that counts it; null: not known. */
  metered(runs: { name: string; pid: number }[]): (number | null)[];
  /**
   * Give each entry of folder `dir` to `each` (which may throw to stop, and must not list another folder itself); returns when the folder itself last
   * changed: an entry of it was added, deleted or renamed. Throws when it cannot be read.
   */
  folder(dir: string, each: (e: FolderEntry) => void): number;
  /** No process has this file open for writing. false: one has, or the system does not say (a file that is not this user's, some network drives). */
  nobodyWrites(file: string): boolean;
  /**
   * Every process (Linux: this user's), with its command line and working directory; throws when they cannot be listed. For a
   * process's ancestors alone, ancestorPids is cheaper.
   */
  processes(): Proc[];
  /** When a process started, ms since epoch (0 = unknown or gone): a pid that started after it was recorded is a reused pid. */
  startedAt(pid: number): number;
  /**
   * The same start time as a value that never moves with the wall clock (Linux: ms since boot from the kernel's tick count;
   * Windows: the creation time, fixed when the process starts), to tell a process from a later one with the same pid. 0 = gone.
   */
  startKey(pid: number): number;
  /**
   * Ancestor chain of pid, nearest first, without reading every process's command line. A "parent" that started after its
   * child is a reused pid and ends the chain.
   */
  ancestorPids(pid: number, parents?: Map<number, number>): number[];
  /** pid → parent pid of every process, cheaply (no command lines), for many ancestorPids calls at once. */
  parents(): Map<number, number>;
  /** The n processes using the most memory, one per line, for alerts. */
  topProcesses(n: number): string;
  /**
   * How `runCapped` enforces the memory cap on this machine, kind first: "systemd user scope", "systemd system scope",
   * "cgroup v2", "prlimit" (weaker), "none: …" (Linux, see memcap.ts; `mode` = heavy.cap), "job object" (Windows).
   */
  memoryCapKind(mode?: CapMode): string;
  /** The cap holds the command and everything it starts together (prlimit: each process alone; none: nothing). */
  capsWhole(mode?: CapMode): boolean;
  /**
   * Run a command with a memory cap and low CPU priority; resolves to its exit code and, when that is not 0, what capHit says. `onLine`: its stdout goes through a pipe,
   * passed on unchanged, each line given to onLine (runInherit's). `group` (Windows): the processor group to start it in, as
   * reachableCpuGroup gave it.
   */
  runCapped(cmd: string[], capMB: number, mode?: CapMode, onLine?: (line: string) => void, group?: number | null): Promise<{ code: number; hit: CapHit | null }>;
  /**
   * The command line that starts `cmd` capped and at low priority as a process of its own (a headless run in the background);
   * its PID is the run's. `low` = false: at the priority of this process instead. Windows: null (the cap is a job object,
   * which a command line cannot carry). cap: the name of the cap for capHit (null: it cannot be asked).
   */
  cappedArgv(cmd: string[], capMB: number, mode?: CapMode, low?: boolean): { argv: string[]; cap: string | null } | null;
  /**
   * Whether a run that has ended came up against its memory cap, asked once, of what enforced it. `cap`: its name, from cappedArgv or
   * (Windows) as given to contain, by this process. null: it did not, or the platform does not say (prlimit, an older systemd): no guess.
   */
  capHit(cap: string): Promise<CapHit | null>;
  /**
   * Start a process that outlives this one, with nothing on its stdin; returns its own pid. `cmd[0]` is the path of a program.
   * On Windows it has a console without a window, which everything it starts shares. Never use Bun's `detached: true` there:
   * it gives the process no console at all (windowsHide changes nothing then), so every console program below it that is not
   * itself started hidden (git, bash, a project's tests) opens a console of its own, a black window on the user's screen.
   */
  startBackground(cmd: string[], o: Background): number;
  /**
   * Make a child that was just started detached, and everything it starts, stoppable as one by `stopGroup`. Windows: a job
   * object named `name` that this process keeps open (when it exits, whatever is left in the job is stopped); Linux: nothing
   * to do, a detached child leads its own process group. False when that failed. `capMB` (Windows): the job's memory limit
   * (Linux caps through cappedArgv instead).
   */
  contain(pid: number, name: string, capMB?: number | null): boolean;
  /**
   * Stop that group: Linux the process group led by pid (SIGTERM, SIGKILL with `force`), Windows the job object `name` (from
   * any process while the one that made it runs). False when there is no such group.
   */
  stopGroup(pid: number, name: string, force: boolean): boolean;
  /**
   * Count the CPU time of a child that was just started and of everything it starts. Returns how to read it, once, when the
   * child has ended: ms, or null when it is not known. Windows: a job object of its own without limits, next to contain's;
   * Linux: what the kernel counted for the child and the descendants that were waited for.
   */
  cpuMeter(child: Pick<Subprocess, "pid" | "resourceUsage">): () => number | null;
  /** Folders where VS Code keeps extensions (the Claude Code extension ships the `claude` binary). */
  vscodeExtensionRoots(): string[];
  readonly claudeBinary: string;
  readonly exeSuffix: string;
  /**
   * Busiest thread of each local VS Code renderer process (% of one core over ~2 s). All Claude tabs of a window run in that
   * window's renderer; ~90 % and more means its tabs lag. Empty when the renderers are not on this machine (VS Code Remote).
   */
  rendererLoad(): { pid: number; pct: number }[];
  /** Make `dir` part of the user's PATH for new shells; returns a human-readable note. */
  addToUserPath(dir: string): string;
}
