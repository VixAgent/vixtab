// Running external programs (git, the Claude CLI, test commands).
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { IS_WIN, VixError } from "./util.ts";

export type RunResult = { code: number; out: string; err: string };

/** Run and wait, capturing output (nothing is printed). */
export function run(cmd: string[], cwd?: string, env?: Record<string, string | undefined>): RunResult {
  try {
    const r = Bun.spawnSync(cmd, { cwd, env: env ?? process.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() };
  } catch (e) {
    return { code: 127, out: "", err: String((e as Error).message ?? e) };
  }
}

/** Run with the terminal attached; returns the exit code. */
/** Run with this process's stdio; `toStderr`: the command's stdout goes to our stderr (our stdout stays for JSON). */
export async function runInherit(cmd: string[], cwd?: string, env?: Record<string, string | undefined>, toStderr = false): Promise<number> {
  const p = Bun.spawn(cmd, { cwd, env: env ?? process.env, stdio: ["inherit", toStderr ? 2 : "inherit", "inherit"] });
  return await p.exited;
}

/** How long a stopped process group gets between SIGTERM and SIGKILL (not Windows). */
const KILL_GRACE_MS = 5000;
const groupAlive = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};
const signalGroup = (pgid: number, sig: NodeJS.Signals) => {
  try {
    process.kill(-pgid, sig);
  } catch {} // no such group (ESRCH): every process of it has exited
};

/**
 * What else holds a bounded run (a merge's tests: low CPU priority, a memory cap). Built by the caller from the platform.
 *  argv    : the command line started instead of cmd (Linux: nice / the cap's wrappers, each execs the next, so the PID and
 *            the process group stay the run's)
 *  started : called right after the start, with the PID (Windows: lower the priority, put it in a job object with the cap)
 *  stop    : on timeout, before the tree kill (Windows: terminate that job object, which also holds orphaned children)
 */
export type RunBox = { argv?: string[]; started?: (pid: number) => void; stop?: (pid: number) => void };

/**
 * runInherit with a time limit. After `timeoutMs` (0 = none) the command and everything it started are stopped: on Windows by
 * taskkill /T /F on its pid; elsewhere it runs as the leader of a process group of its own, which gets SIGTERM, then SIGKILL
 * after a few seconds when something in it is still there. Resolves once they are gone. There, a signal that stops this
 * process (Ctrl+C, SIGTERM, SIGHUP) stops that group too: it no longer shares the terminal's process group.
 */
export async function runBounded(
  cmd: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  toStderr: boolean,
  timeoutMs: number,
  box: RunBox = {},
): Promise<{ code: number; timedOut: boolean }> {
  const group = !IS_WIN;
  const p = Bun.spawn(box.argv ?? cmd, { cwd, env, stdio: ["inherit", toStderr ? 2 : "inherit", "inherit"], detached: group });
  box.started?.(p.pid);
  let timedOut = false, stopping: Promise<void> | null = null;
  const stop = async () => {
    box.stop?.(p.pid);
    if (!group) {
      run(["taskkill", "/PID", String(p.pid), "/T", "/F"]);
      return;
    }
    signalGroup(p.pid, "SIGTERM");
    for (const end = Date.now() + KILL_GRACE_MS; Date.now() < end; await Bun.sleep(100)) if (!groupAlive(p.pid)) return;
    signalGroup(p.pid, "SIGKILL");
  };
  const timer = timeoutMs > 0 ? setTimeout(() => ((timedOut = true), (stopping = stop())), timeoutMs) : null;
  const signals: NodeJS.Signals[] = group ? ["SIGINT", "SIGTERM", "SIGHUP"] : [];
  const onSignal = (sig: NodeJS.Signals) => {
    signalGroup(p.pid, "SIGTERM");
    for (let i = 0; i < 20 && groupAlive(p.pid); i++) Bun.sleepSync(100);
    signalGroup(p.pid, "SIGKILL");
    process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as Record<string, number>)[sig]);
  };
  for (const s of signals) process.on(s, onSignal);
  try {
    const code = await p.exited;
    if (stopping) await stopping;
    return { code, timedOut };
  } finally {
    if (timer) clearTimeout(timer);
    for (const s of signals) process.off(s, onSignal);
  }
}

/**
 * Git Bash on Windows (next to git.exe). NOT whatever "bash" is on PATH: C:\Windows\System32\bash.exe is the WSL launcher and
 * would run the command inside Linux, where Windows paths do not exist.
 */
export function gitBash(): string | null {
  const git = Bun.which("git");
  const roots = [git ? dirname(dirname(git)) : "", process.env.ProgramFiles ? join(process.env.ProgramFiles, "Git") : "", "C:/Program Files/Git"];
  for (const r of roots) if (r && existsSync(join(r, "bin", "bash.exe"))) return join(r, "bin", "bash.exe");
  return null;
}

const posixBash = () => (existsSync("/bin/bash") ? "/bin/bash" : Bun.which("bash"));

/**
 * A shell command line from the config ("bun test", "npm run check && npm test"), always with pipefail: without it
 * `bun test | tail -3` exits with tail's code and red tests would be pushed. (Ubuntu's sh is dash, which has no pipefail.)
 */
export function shellCommand(line: string): string[] {
  const bash = IS_WIN ? gitBash() : posixBash();
  if (bash) return [bash, "-o", "pipefail", "-c", line];
  return IS_WIN ? ["cmd.exe", "/d", "/s", "/c", line] : ["sh", "-c", line];
}

/**
 * The command given after `--`. One argument with whitespace or shell syntax (`-- "bun run typecheck && bun test test/"`) is a
 * command line and runs through `shellCommand`, with pipefail; anything else (`-- bun test`, `-- make`) is an argv, kept as it is.
 */
export function commandAfterDashes(rest: string[]): string[] {
  return rest.length === 1 && /[\s&|;<>]/.test(rest[0]) ? shellCommand(rest[0]) : rest;
}

/** A test command given after `--`: `bash -c '…'` / `sh -c '…'` get pipefail too (sh becomes bash where sh lacks it). */
export function withPipefail(cmd: string[]): string[] {
  const m = /^(.*[\\/])?(bash|sh)(\.exe)?$/i.exec(cmd[0] ?? "");
  if (!m || cmd[1] !== "-c") return cmd;
  const shell = m[2].toLowerCase() === "sh" && !IS_WIN ? posixBash() : cmd[0];
  return shell ? [shell, "-o", "pipefail", ...cmd.slice(1)] : cmd;
}

export const git = (cwd: string, ...args: string[]) => run(["git", ...args], cwd);
/** git, and throw with git's own message when it fails. */
export function gitOk(cwd: string, ...args: string[]): string {
  const r = git(cwd, ...args);
  if (r.code !== 0) throw new VixError(`git ${args.join(" ")} (in ${cwd}) failed:\n${(r.err || r.out).trim()}`);
  return r.out;
}

/** Exit code of a command that stopped because the remote could not be reached, even after the retries. Nothing was pushed. */
export const NETWORK_EXIT = 9;

/** git's messages for a remote that cannot be reached right now: name resolution, a connection refused, reset or timed out. */
const UNREACHABLE = [
  /could not resolve (host|hostname|proxy)/i,
  /temporary failure in name resolution/i,
  /name or service not known/i,
  /no such host is known/i,
  /failed to connect to/i,
  /couldn't connect to server/i,
  /connection (was )?(refused|reset|timed out|aborted)/i,
  /connection closed by (remote host|[\d.:a-f]+ port \d+)/i,
  /operation timed out/i,
  /network is unreachable/i,
  /no route to host/i,
  /the remote end hung up unexpectedly/i,
  /early eof/i,
  /rpc failed/i,
  /(recv|send) failure/i,
  /ssl_error_syscall|gnutls_handshake\(\) failed|schannel: failed to receive handshake/i,
  /the requested url returned error: (502|503|504)/i,
];
/** The failed git command's output says the remote could not be reached (worth trying again), not that it refused. */
export const unreachable = (r: RunResult) => r.code !== 0 && UNREACHABLE.some((re) => re.test(`${r.err}\n${r.out}`));

/** Waits before the retries of a git command that talks to the remote: 1 s, 2 s, 4 s (VIXTAB_NET_RETRY_MS sets the first). */
function retryDelays(): number[] {
  const base = Number(process.env.VIXTAB_NET_RETRY_MS);
  const first = Number.isFinite(base) && base >= 0 ? base : 1000;
  return [first, first * 2, first * 4];
}

/**
 * git that talks to the remote (fetch, push, ls-remote): when the remote cannot be reached (an intermittent DNS failure, a
 * connection reset), it is tried again up to 3 times with a short backoff, saying so on stderr. Returns the last result.
 */
export function gitRemote(cwd: string, ...args: string[]): RunResult & { attempts: number } {
  const delays = retryDelays();
  for (let attempt = 1; ; attempt++) {
    const r = git(cwd, ...args);
    if (r.code === 0 || !unreachable(r) || attempt > delays.length) return { ...r, attempts: attempt };
    const wait = delays[attempt - 1];
    console.error(`git ${args.join(" ")}: the remote could not be reached (${cause(r)}) — trying again in ${wait / 1000} s (${attempt + 1}/${delays.length + 1})`);
    Bun.sleepSync(wait);
  }
}

/** The line of git's output that says what went wrong: the one about the network, else the first one. */
function cause(r: RunResult): string {
  const lines = `${r.err}\n${r.out}`.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => UNREACHABLE.some((re) => re.test(l))) ?? lines[0] ?? `exit ${r.code}`;
}

/**
 * The error for a failed gitRemote: the command, where it ran and why on the first line (the failed event keeps that line),
 * then git's whole message and `after`. A remote that could not be reached exits NETWORK_EXIT; any other failure (refused,
 * rejected, no such branch) exits 1.
 */
export function remoteFailure(cwd: string, args: string[], r: RunResult & { attempts?: number }, after = ""): VixError {
  const net = unreachable(r);
  const tried = net && (r.attempts ?? 1) > 1 ? ` (tried ${r.attempts} times)` : "";
  const what = net ? `the remote could not be reached${tried}` : `exit ${r.code}`;
  const said = (r.err || r.out).trim().split("\n").map((l) => `  ${l}`).join("\n");
  return new VixError(`git ${args.join(" ")} failed — ${what}: ${cause(r)}\n  (in ${cwd}) git said:\n${said}${after ? `\n${after}` : ""}`, net ? NETWORK_EXIT : 1);
}

/** gitRemote, and throw remoteFailure when it fails. `after`: a line added to the message (what was not done). */
export function gitRemoteOk(cwd: string, args: string[], after = ""): string {
  const r = gitRemote(cwd, ...args);
  if (r.code !== 0) throw remoteFailure(cwd, args, r, after);
  return r.out;
}
