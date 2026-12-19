// Everything that differs between Linux and Windows lives behind this interface.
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

export interface Platform {
  readonly id: "linux" | "windows";
  freeRamMB(): number;
  swapUsedMB(): number;
  /** Commit charge vs commit limit. Windows fails allocations when the commit limit is reached even with RAM free. */
  commitMB(): { used: number; limit: number } | null;
  processes(): Proc[];
  /** When a process started, ms since epoch (0 = unknown or gone): a pid that started after it was recorded is a reused pid. */
  startedAt(pid: number): number;
  /**
   * The same start time as a value that never moves with the wall clock (Linux: ms since boot from the kernel's tick count;
   * Windows: the creation time, fixed when the process starts), to tell a process from a later one with the same pid. 0 = gone.
   */
  startKey(pid: number): number;
  /**
   * Ancestor chain of pid, nearest first, without listing every process's command line (that takes seconds on Windows). A
   * "parent" that started after its child is a reused pid and ends the chain.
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
  /** Run a command with a memory cap and low CPU priority; resolves to its exit code. */
  runCapped(cmd: string[], capMB: number, mode?: CapMode): Promise<number>;
  /**
   * The command line that starts `cmd` capped and at low priority as a process of its own (a headless run in the background);
   * its PID is the run's. `low` = false: at the priority of this process instead. Windows: null (the cap is a job object,
   * which a command line cannot carry).
   */
  cappedArgv(cmd: string[], capMB: number, mode?: CapMode, low?: boolean): string[] | null;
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
