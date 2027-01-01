// Running external programs (git, the Claude CLI, test commands).
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, parse, relative, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import { type Started, endRun, exitReader, holdRun, started, statusText } from "../platform/winjob.ts";
import { projectEnv } from "./dotenv.ts";
import { bashStart, gitStart, know } from "./gitstart.ts";
import { SLOT_ENV, counted } from "./heavyenv.ts";
import { spawnOwn, spawnOwnSync, spawnTheirs, which } from "./program.ts";
import { type NoRoom, type RoomRun, RoomWatch } from "./room.ts";
import { IS_WIN, VixError, norm } from "./util.ts";

/** How long the end of a run may take once it is over or is to stop: for what is left of its output, for finding all that belongs to it. */
const END_MS = 2000;

export type RunResult = { code: number; out: string; err: string };

/**
 * The environment git starts with. On Windows, when nothing sets its locale, git's message library searches for the system's
 * one at every start, which takes several times as long as the rest of it: it gets the value that Git for Windows itself gives
 * the hooks it starts in that case, so a hook sees the same environment as before. A value that is set stays.
 */
export function gitEnv(env: Record<string, string | undefined> = process.env, win = IS_WIN): Record<string, string | undefined> {
  if (!win || Object.keys(env).some((k) => /^(LC_ALL|LC_CTYPE|LANG)$/i.test(k) && env[k] !== undefined)) return env;
  return { ...env, LC_CTYPE: "C.UTF-8" };
}

/** Run and wait, capturing output (nothing is printed). git gets its environment from gitEnv; it and Git Bash are started directly (gitstart.ts). */
export function run(cmd: string[], cwd?: string, env?: Record<string, string | undefined>): RunResult {
  try {
    const s = cmd[0] === "git" ? gitStart(cmd.slice(1), gitEnv(env)) : bashStart(cmd, env ?? process.env);
    const r = spawnOwnSync(s.argv, { cwd, env: s.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() };
  } catch (e) {
    return { code: 127, out: "", err: String((e as Error).message ?? e) };
  }
}

const SHELL = /^(.*[\\/])?(bash|sh)(\.exe)?$/i;
/**
 * An exit code of Windows (32 bits) as the 0-255 that bash and Linux hand on, and this process too: 0 stays for a full 0 alone.
 *  a crash : Windows ended it (NTSTATUS, 0xC…): 139 as after a segmentation fault, 130 after Ctrl+C
 *  shell   : it was a shell of Git Bash. One that a signal ends, or that a program took the place of (exec), ends with 256 * the
 *            signal: 128 + the signal
 *  others  : their low 8 bits, as ever, or 1 when those are 0
 */
export function shellExit(code: number, shell = false): number {
  if (code <= 0xff) return code;
  if (code >= 0xc0000000 && code < 0xd0000000) return code === 0xc000013a ? 130 : 139;
  if (shell && code <= 0xffff && !(code & 0xff)) return 128 + ((code >> 8) & 0x7f);
  return code & 0xff || 1;
}

/** How a child ended: its exit code (0-255), and what is to be said about it when that does not tell it all. */
export type Ended = { code: number; said: string | null };
let unconfirmed = false;
/**
 * How the child `p` ends, for every judgement of green or red. Call it right after the start, when bun still holds the process: bun
 * keeps 8 of the 32 bits of an exit code on Windows, which makes 0 of 0x100, and of a shell that a signal ended. So Windows is
 * asked (shellExit). When it does not answer, what bun has counts; the first 0 of that kind is said.
 */
export function endOf(p: Bun.Subprocess, argv: string[]): Promise<Ended> {
  if (!IS_WIN) return p.exited.then((code) => ({ code, said: null }));
  let read: ReturnType<typeof exitReader> = null;
  try {
    read = exitReader(p.pid);
  } catch {} // Windows' own functions cannot be called here
  return p.exited.then((cut) => {
    const whole = read?.() ?? null, name = basename(argv[0]);
    if (p.signalCode) return { code: cut, said: null }; // we ended it
    if (whole === null) {
      const first = !cut && !unconfirmed;
      if (first) unconfirmed = true;
      return { code: cut, said: first ? `vixtab: Windows did not say how ${name} ended: exit 0 as bun has it, which keeps 8 of the 32 bits` : null };
    }
    const shell = SHELL.test(argv[0]), code = shellExit(whole, shell);
    if (code === whole || (shell && whole <= 0xffff)) return { code, said: null };
    let text = "";
    try {
      if (whole >= 0xc0000000) text = statusText(whole);
    } catch {}
    return { code, said: `vixtab: ${name} ended with 0x${whole.toString(16).toUpperCase().padStart(8, "0")}${text && ` (${text})`}: exit ${code}` };
  });
}

/**
 * Run with this process's stdio; `toStderr`: the command's stdout goes to our stderr (our stdout stays for JSON). `onLine`:
 * its stdout is read through a pipe, passed on unchanged, and each line is given to onLine (progress: ::vixtab-step lines). `onStart`: called right after
 * its start, with its pid. `env`: for a command of the project, projectEnv's (dotenv.ts).
 */
export async function runInherit(cmd: string[], cwd: string | undefined, env: Record<string, string | undefined>, toStderr = false, onLine?: (line: string) => void, onStart?: (pid: number) => void): Promise<number> {
  const s = bashStart(cmd, env, false); // it may have to be the only thing this process starts (ingroup.ts)
  const p = spawnTheirs(s.argv, { cwd, env: s.env, stdio: ["inherit", onLine ? "pipe" : toStderr ? 2 : "inherit", "inherit"] });
  onStart?.(p.pid);
  const end = endOf(p, cmd);
  const tee = onLine ? teeLines(p.stdout as ReadableStream<Uint8Array>, toStderr, onLine) : null;
  const { code, said } = await end;
  await tee?.();
  if (said) console.error(said);
  return code;
}

/**
 * Pass a command's piped stdout on to ours (or our stderr) chunk by chunk, as it comes, and hand each complete line to
 * `onLine` (without its line end). Returns the wait for the end of the output: after the command exited, at most `graceMs`
 * more — a process it left behind may hold the pipe open — then the reading stops.
 */
export function teeLines(stream: ReadableStream<Uint8Array>, toStderr: boolean, onLine: (line: string) => void): (graceMs?: number) => Promise<void> {
  const out = toStderr ? process.stderr : process.stdout, reader = stream.getReader(), dec = new TextDecoder();
  let buf = "";
  const give = (line: string) => {
    try {
      onLine(line.replace(/\r$/, ""));
    } catch {} // a reader's error never stops the output
  };
  const done = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        out.write(value);
        buf += dec.decode(value, { stream: true });
        for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
          give(buf.slice(0, i));
          buf = buf.slice(i + 1);
        }
        if (buf.length > 65_536) buf = buf.slice(-65_536); // a very long line without an end: keep its tail
      }
    } catch {} // cancelled, or the pipe broke
    if (buf) give(buf);
  })();
  return async (graceMs = END_MS) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([done, new Promise<void>((r) => (timer = setTimeout(r, graceMs)))]);
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  };
}

/** Lines of the test step protocol (progress.ts): they pass through prefixLines unprefixed. */
const PROTOCOL = "::vixtab-step";

/**
 * What a bounded run passes on of its output (runBounded's `more.filter`), line by line: `line` gets each line (without its
 * end) of stdout (err false) or stderr (err true) and returns whether to pass it on; through `write` it first passes on lines
 * it held back earlier, to either stream. `end`: the output ended; `write` what is still to be shown. The capture still gets
 * every line.
 */
export type OutputFilter = {
  line(text: string, err: boolean, write: (text: string, err: boolean) => void): boolean;
  end(write: (text: string, err: boolean) => void): void;
};

/**
 * Pass a command's piped output on to `out` line by line, each line prefixed (`[unit] `), so the output of commands that
 * run at the same time stays readable; protocol lines (`::vixtab-step…`) pass unprefixed. A line is written whole once its end
 * came (the last one at the end of the output; a very long line without an end in 64 KB pieces). `onLine` gets each line
 * without its prefix or line end. `keep`: whether a line (without its line end) is written (an OutputFilter's; onLine still
 * gets it). Returns the wait for the end of the output, as teeLines.
 */
export function prefixLines(
  stream: ReadableStream<Uint8Array>, out: { write(s: string): unknown }, prefix: string, onLine?: (line: string) => void, keep?: (line: string) => boolean,
): (graceMs?: number) => Promise<void> {
  const reader = stream.getReader(), dec = new TextDecoder();
  let buf = "";
  const give = (line: string, end: string) => {
    const bare = line.replace(/\r$/, "");
    if (!keep || keep(bare)) out.write(`${bare.startsWith(PROTOCOL) ? "" : prefix}${line}${end}`);
    try {
      onLine?.(bare);
    } catch {} // a reader's error never stops the output
  };
  const done = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
          give(buf.slice(0, i), "\n");
          buf = buf.slice(i + 1);
        }
        if (buf.length > 65_536) give(buf, "\n"), (buf = "");
      }
    } catch {} // cancelled, or the pipe broke
    buf += dec.decode();
    if (buf) give(buf, "\n");
  })();
  return async (graceMs = END_MS) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([done, new Promise<void>((r) => (timer = setTimeout(r, graceMs)))]);
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  };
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

/** What starts a process: its command line, folder and environment. */
export type Start = { argv: string[]; cwd: string; env: Record<string, string | undefined> };

/**
 * What else holds a bounded run (a merge's tests: low CPU priority, a memory cap). Built by the caller from the platform.
 *  argv    : the command line started instead of cmd (Linux: nice / the cap's wrappers, each execs the next, so the PID and
 *            the process group stay the run's)
 *  via     : gives the start (command line, folder, environment) that is made instead, of a process that starts the command
 *            itself (Windows: in the run's processor group, ingroup.ts)
 *  again   : asked right after a start, with the PID: true stops that process, which has done nothing yet, and starts it once more
 *  started : called right after the start, with the PID (Windows: lower the priority, put it in a job object with the cap);
 *            what it returns is called when the run has ended
 *  outOfMemory : asked once when the run has ended red by itself: that it came up against its memory cap (capText); null: it did not, or nobody can tell
 *  env     : added to the run's environment
 *  group   : the processor group it runs in, null or absent: any (cpugroups.ts); only told, for the load of a red run
 *  stop    : on timeout, before the tree kill (Windows: terminate that job object, which also holds orphaned children)
 */
export type RunBox = { argv?: string[]; via?: (s: Start) => Start; again?: (pid: number) => boolean; started?: (pid: number) => void | (() => void); stop?: (pid: number) => void; outOfMemory?: () => Promise<string | null>; env?: Record<string, string>; group?: number | null };

let outputTee: ((text: string) => void) | null = null;
/** Give every line the bounded runs write (stdout and stderr) to `fn` as well, until called with null: the merge worker's log of a batch. */
export function teeOutput(fn: ((text: string) => void) | null): void {
  outputTee = fn;
}
/** A line of our own that belongs to that output (the command that runs). */
export function printTee(line: string): void {
  console.log(line);
  outputTee?.(`${line}\n`);
}

/**
 * runInherit with a time limit (and its `onLine`). After `timeoutMs` (0 = none) the command and everything it started are stopped: on Windows all
 * that descends from its pid (endRun in winjob.ts); elsewhere it runs as the leader of a process group of its own, which gets
 * SIGTERM, then SIGKILL after a few seconds when something in it is still there. Resolves once they are gone. There, a signal that stops this process (Ctrl+C, SIGTERM, SIGHUP) stops that group too: it no longer shares the terminal's process group.
 * `more.signal`: aborting it stops the run the same way (stopped: true; a sibling of a parallel group went red).
 * `more.prefix`: its stdout and stderr are piped and passed on line by line with that prefix (prefixLines).
 * `more.capture`: gets every line of both (they are piped and passed on as they are, or with the prefix): a retry's output watch,
 * the file count of a test step.
 * `more.filter`: both are piped and passed on through it (OutputFilter: bun test's output as under CLAUDECODE=1).
 * `more.meter`: counts the CPU time of the command and what it starts (platform.cpuMeter): cpuMs (null: not known).
 * `more.room`: noRoom, the drive that a run which ended red by itself met full (room.ts). The words of the system are heard in what is piped anyway: elsewhere the command writes as it
 * would without VixTab, and what is measured alone counts. A run on main is piped for them, and each one of a batch or a verification (RoomWatch.inBatch), whatever it is made for.
 * outOfMemory: what the box says of a run that ended red by itself. It may have gone on after that: a run that wrote its report did finish.
 * While teeOutput has a receiver (a batch's runs), both are piped and passed on the same way, and given to it too.
 */
export async function runBounded(
  cmd: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  toStderr: boolean,
  timeoutMs: number,
  box: RunBox = {},
  onLine?: (line: string) => void,
  more: { signal?: AbortSignal; prefix?: string; capture?: (line: string) => void; filter?: OutputFilter; meter?: (child: Bun.Subprocess) => () => number | null; room?: RoomRun } = {},
): Promise<{ code: number; timedOut: boolean; stopped: boolean; cpuMs: number | null; outOfMemory: string | null; noRoom: NoRoom | null }> {
  const tee = outputTee, group = !IS_WIN, flt = more.filter, pre = more.prefix !== undefined || !!more.capture || !!tee || !!flt || (!!more.room && (!!more.room.main || RoomWatch.inBatch())), prefix = more.prefix ?? "";
  const stdout = pre || onLine ? "pipe" : toStderr ? 2 : "inherit";
  const own: Start = { argv: box.argv ?? cmd, cwd, env: projectEnv(box.env ? { ...env, ...box.env } : env, cwd) };
  know(own.argv); // before the clock runs, and for the process that `via` starts
  const born = box.via?.(own) ?? own, made: Start = { ...born, ...bashStart(born.argv, born.env) };
  const begin = () => spawnTheirs(made.argv, { cwd: made.cwd, env: made.env, stdio: ["inherit", stdout, pre ? "pipe" : "inherit"], detached: group });
  const room = more.room ? new RoomWatch(more.room.paths, more.room) : null, cap = room || more.capture ? (l: string) => (room?.line(l), more.capture?.(l)) : undefined;
  let p: ReturnType<typeof begin>;
  try {
    p = begin();
    while (box.again?.(p.pid)) p.kill(), (p = begin());
  } catch (e) {
    room?.end(); // it did not start
    throw e;
  }
  const outLine = cap ? (l: string) => (cap(l), onLine?.(l)) : onLine;
  const via = (out: NodeJS.WriteStream) => (tee ? { write: (x: string) => (tee(x), out.write(x)) } : out);
  const outW = via(toStderr ? process.stderr : process.stdout), errW = via(process.stderr);
  const write = (l: string, err: boolean) => (err ? errW : outW).write(`${l.startsWith(PROTOCOL) ? "" : prefix}${l}\n`);
  const keep = (err: boolean) =>
    flt
      ? (l: string) => {
          try {
            return flt.line(l, err, write);
          } catch {
            return true; // a filter's error never hides output
          }
        }
      : undefined;
  const pipes = pre
    ? [prefixLines(p.stdout as ReadableStream<Uint8Array>, outW, prefix, outLine, keep(false)), prefixLines(p.stderr as ReadableStream<Uint8Array>, errW, prefix, cap, keep(true))]
    : onLine
      ? [teeLines(p.stdout as ReadableStream<Uint8Array>, toStderr, outLine!)]
      : [];
  const count = counted.get(env[SLOT_ENV] ?? "");
  count?.(p.pid); // first: see memoryMeter
  const end = endOf(p, made.argv);
  let me: Started | null = null; // told apart from a later process with its pid
  try {
    me = IS_WIN ? started(p.pid) : null;
  } catch {} // Windows' own functions cannot be called here
  // A run that is measured is in a job object anyway: one more finds, at a stop, also what no parent leads to any more.
  const job = IS_WIN && (count || more.meter) ? holdRun(me) : null;
  const ended = box.started?.(p.pid);
  const cpu = more.meter?.(p);
  let timedOut = false, stopped = false, stopping: Promise<void> | null = null;
  const stop = async () => {
    box.stop?.(p.pid);
    if (!group) {
      let done = false;
      try {
        if (me) await endRun(me, shellProcesses, END_MS), (done = true);
      } catch {} // a call of Windows failed
      if (!done && p.exitCode === null) run(["taskkill", "/PID", String(p.pid), "/T", "/F"]);
      job?.stop();
      return;
    }
    signalGroup(p.pid, "SIGTERM");
    for (const end = Date.now() + KILL_GRACE_MS; Date.now() < end; await Bun.sleep(100)) if (!groupAlive(p.pid)) return;
    signalGroup(p.pid, "SIGKILL");
  };
  // The first of the time limit and the abort stops the run, and says why (timedOut or stopped, never both).
  const timer = timeoutMs > 0 ? setTimeout(() => stopping || ((timedOut = true), (stopping = stop())), timeoutMs) : null;
  const onAbort = () => {
    if (stopping) return;
    stopped = true;
    stopping = stop();
  };
  if (more.signal?.aborted) onAbort();
  else more.signal?.addEventListener("abort", onAbort, { once: true });
  const signals: NodeJS.Signals[] = group ? ["SIGINT", "SIGTERM", "SIGHUP"] : [];
  const onSignal = (sig: NodeJS.Signals) => {
    signalGroup(p.pid, "SIGTERM");
    for (let i = 0; i < 20 && groupAlive(p.pid); i++) Bun.sleepSync(100);
    signalGroup(p.pid, "SIGKILL");
    process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as Record<string, number>)[sig]);
  };
  for (const s of signals) process.on(s, onSignal);
  try {
    const { code, said } = await end;
    if (stopping) await stopping;
    const cpuMs = cpu?.() ?? null;
    await Promise.all(pipes.map((wait) => wait()));
    try {
      flt?.end(write);
    } catch {}
    if (said) write(said, true);
    return { code, timedOut, stopped, cpuMs, outOfMemory: code && !stopping ? ((await box.outOfMemory?.()) ?? null) : null, noRoom: code && !stopping ? (room?.met() ?? null) : null };
  } finally {
    room?.end();
    job?.end();
    if (ended) ended();
    if (timer) clearTimeout(timer);
    more.signal?.removeEventListener("abort", onAbort);
    for (const s of signals) process.off(s, onSignal);
  }
}

/**
 * Git Bash on Windows (next to git.exe). NOT whatever "bash" is on PATH: C:\Windows\System32\bash.exe is the WSL launcher and
 * would run the command inside Linux, where Windows paths do not exist.
 */
export function gitBash(): string | null {
  const git = which("git");
  const roots = [git ? dirname(dirname(git)) : "", process.env.ProgramFiles ? join(process.env.ProgramFiles, "Git") : "", "C:/Program Files/Git"];
  for (const r of roots) if (r && existsSync(join(r, "bin", "bash.exe"))) return join(r, "bin", "bash.exe");
  return null;
}

/** Git Bash's list of its processes (winjob.ts reads it), "" when it cannot be had within `ms`. */
async function shellProcesses(ms: number): Promise<string> {
  const bash = gitBash();
  try {
    return bash ? await new Response(spawnOwn([join(dirname(dirname(bash)), "usr", "bin", "ps.exe"), "-e"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: Math.ceil(ms) }).stdout).text() : "";
  } catch {
    return "";
  }
}

const posixBash = () => (existsSync("/bin/bash") ? "/bin/bash" : which("bash"));

/** Git Bash keeps the first 8 187 characters of an argument and drops the rest without a word. A piece of a line is about half of that. */
const PIECE = 4000;
/**
 * Runs the line whose pieces are its arguments, as `-c <line>` would: joined without a separator, with the IFS and the empty
 * $@ of a new shell, no variable left behind, and nothing but the line in what bash says of a syntax error. Not `-c <line>`
 * itself, which Git Bash changes on the way: an argument without a space, a tab or a " ends at its first line end, loses its ',
 * and its {a,b}, * and ~ are expanded. So each piece comes with a space in front, removed here. It also keeps bash the parent
 * of the last program: alone, one of Git Bash's own that a signal ends would leave exit code 0.
 */
const JOIN = "IFS=; set -- \"${*# }\"; IFS=$' \\t\\n'; eval \"set --; eval ${*@Q}\"";
/**
 * A line in pieces for JOIN, none of which ends inside a character. Git Bash reads \\ as \ in an argument, so each \ is doubled;
 * those before a " or at the end are left to the start of the process, which doubles them itself.
 */
function linePieces(line: string): string[] {
  const out: string[] = [];
  for (let i = 0, end: number; i < line.length; i = end) {
    end = Math.min(line.length, i + PIECE);
    if (end < line.length && /[\ud800-\udbff]/.test(line[end - 1])) end--;
    out.push(` ${line.slice(i, end).replace(/\\+(?!["\\]|$)/g, "$&$&")}`);
  }
  return out;
}

/**
 * A shell command line from the config ("bun test", "npm run check && npm test"), always with pipefail: without it
 * `bun test | tail -3` exits with tail's code and red tests would be pushed. (Ubuntu's sh is dash, which has no pipefail.)
 * bash gets the line as it stands, on Windows too, at any length the system can start; past that (32 767 characters on Windows)
 * the start fails. For people: commandText.
 */
export function shellCommand(line: string): string[] {
  const bash = IS_WIN ? gitBash() : posixBash();
  if (bash && IS_WIN) return [bash, "-o", "pipefail", "-c", JOIN, "/usr/bin/bash", ...linePieces(line)]; // $0 as with -c <line>
  if (bash) return [bash, "-o", "pipefail", "-c", line];
  return IS_WIN ? [which("cmd.exe") ?? "cmd.exe", "/d", "/s", "/c", line] : ["sh", "-c", line];
}

/**
 * The command as a record of a green run has it. Before every line reached Git Bash as it stands (JOIN), a green run on Windows
 * may have been one of something else than the line. A record does not say so, but its command does, and those records miss:
 *  whole : up to 1.0.2 the end of a line of more than 8 000 characters was dropped, so a run may have left files out. A list of
 *          files may have been that long, unless a {report} says which ran.
 *  exact : before 1.1.0 \\ arrived as \, except before a " or at the end; and a line without a space, a tab or a " ended at its
 *          first line end, lost its ', had its {a,b}, *, ?, [a], a ~ and an @ in front expanded, and could lose a \.
 */
export function commandKey(line: string, platform: string = process.platform): string {
  if (!platform.startsWith("win32")) return line;
  const whole = (line.includes("{files}") && !line.includes("{report}")) || line.length > 8000;
  const exact = /\\{2,}(?!["\\]|$)/.test(line) || (!/[ \t"]/.test(line) && /^[~@]|[\r\n'{*?[\\]/.test(line));
  return `${line}${whole ? "\0whole" : ""}${exact ? "\0exact" : ""}`;
}

/** The line that a command of shellCommand runs; null for any other command. */
export function commandLine(cmd: string[]): string | null {
  if (cmd[4] === JOIN) return cmd.slice(6).map((p) => p.slice(1).replace(/(\\+)\1(?!["\\]|$)/g, "$1")).join("");
  const line = cmd.at(-1) ?? "", as = shellCommand(line);
  return as.length === cmd.length && as.every((x, i) => x === cmd[i]) ? line : null;
}
/** A command as people see it: the line itself, not how a shell gets it. */
export const commandText = (cmd: string[]): string => commandLine(cmd) ?? cmd.join(" ");

const RAW_JOIN = ` "${JOIN.split('"').join('\\"')}" /usr/bin/bash`;
/** The command line of a process as Windows has it, with the line itself in place of JOIN and its pieces, for the process lists. */
export function processText(raw: string): string {
  const at = raw.indexOf(RAW_JOIN);
  if (at < 0) return raw;
  const pieces = raw.slice(at + RAW_JOIN.length).matchAll(/ " ((?:[^"\\]|\\.)*)"/gs);
  return `${raw.slice(0, at)} ${[...pieces].map((m) => m[1].replace(/\\(.)/gs, "$1")).join("")}`;
}

/**
 * The command given after `--`. One argument with whitespace or shell syntax (`-- "bun run typecheck && bun test test/"`) is a
 * command line and runs through `shellCommand`, with pipefail; anything else (`-- bun test`, `-- make`) is an argv, kept as it is.
 */
export function commandAfterDashes(rest: string[]): string[] {
  return rest.length === 1 && /[\s&|;<>]/.test(rest[0]) ? know(shellCommand(rest[0])) : rest;
}

/** A test command given after `--`: `bash -c '…'` / `sh -c '…'` get pipefail too (sh becomes bash where sh lacks it). */
export function withPipefail(cmd: string[]): string[] {
  const m = SHELL.exec(cmd[0] ?? "");
  if (!m || cmd[1] !== "-c") return cmd;
  const shell = m[2].toLowerCase() === "sh" && !IS_WIN ? posixBash() : cmd[0];
  return shell ? [shell, "-o", "pipefail", ...cmd.slice(1)] : cmd;
}

const NO_FETCH_HEAD = "--no-write-fetch-head";
/** This git does not know that option (older than 2.29). */
let writesFetchHead = false;
/**
 * `git fetch`, which leaves FETCH_HEAD alone: that file is the note of a `git pull` to itself. One in the same repository at the same moment would find what this one has fetched beside its own,
 * and end with "Cannot fast-forward to multiple branches". VixTab goes by the refs only. start: git with these arguments.
 */
export function fetching(start: (args: string[]) => RunResult, args: string[]): RunResult {
  const r = writesFetchHead ? null : start(["fetch", NO_FETCH_HEAD, ...args]);
  if (r && r.code !== 129) return r; // 129: git does not take these arguments
  writesFetchHead = true;
  return start(["fetch", ...args]);
}
export const git = (cwd: string, ...args: string[]): RunResult => {
  const start = (xs: string[]) => run(["git", ...xs], cwd);
  if (args[0] === "fetch") return fetching(start, args.slice(1));
  const r = start(args);
  // A status keeps what it has learned of the files in git's index. On a full drive it dies of that, and says nothing of the files: so it is asked again to keep nothing.
  return r.code && args[0] === "status" ? start(["--no-optional-locks", ...args]) : r;
};
/** git whose output is bytes, not text; `input` is its stdin. */
export function gitBytes(cwd: string, args: string[], input?: Uint8Array) {
  const s = gitStart(args, gitEnv());
  return spawnOwnSync(s.argv, { cwd, env: s.env, stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe" });
}
/** git, and throw with git's own message when it fails. */
export function gitOk(cwd: string, ...args: string[]): string {
  const r = git(cwd, ...args);
  if (r.code !== 0) throw new VixError(`git ${args.join(" ")} (in ${cwd}) failed:\n${(r.err || r.out).trim()}`);
  return r.out;
}

// What git says of a checkout and its refs, read from its own files: a start of git takes 100 ms and more on Windows, and these questions come again and
// again. Nothing is remembered: each call reads what is there now. Whatever is not as git writes it (another layout, a file that cannot be read at this
// moment, variables that move the repository) is git's to answer.
/** The text of one of git's files; null: it is not there (a folder of that name is no file). */
function gitFile(path: string): string | null {
  try {
    if (!statSync(path).isFile()) return null;
    return readFileSync(path, "utf8");
  } catch (e) {
    if (/^(ENOENT|ENOTDIR)$/.test((e as NodeJS.ErrnoException).code ?? "")) return null;
    throw e;
  }
}
/** The environment may put the repository or its worktree somewhere else than the folders say. */
const movedByEnv = () => ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE"].some((k) => process.env[k]);
/** gitDirs from top/.git alone; null: that is not there, or not a git folder by what git itself looks at (a crash leaves an empty HEAD, or one full of zero bytes). */
function gitDirsHere(top: string): { dir: string; common: string } | null {
  if (movedByEnv()) return null;
  try {
    let dir = join(top, ".git");
    if (statSync(dir).isFile()) dir = resolve(top, /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(dir, "utf8"))![1]);
    const link = join(dir, "commondir"), common = existsSync(link) ? resolve(dir, readFileSync(link, "utf8").replace(/\r?\n$/, "")) : dir;
    if (/^(ref: refs\/|[0-9a-f]{40})/.test(readFileSync(join(dir, "HEAD"), "utf8")) && ["objects", "refs"].every((d) => existsSync(join(common, d)))) return { dir: norm(dir), common: norm(common) };
  } catch {} // no .git here, or not one git wrote
  return null;
}
/**
 * The git folder of the checkout whose top folder is `top` (a linked worktree has its own) and the one the repository's
 * worktrees share, as git rev-parse --git-dir --git-common-dir says them. git is asked when they are not in top/.git (`top` is a folder
 * below the top, a bare repository) or the environment sets them.
 */
export function gitDirs(top: string): { dir: string; common: string } {
  const here = gitDirsHere(top);
  if (here) return here;
  const [dir = "", common = ""] = gitOk(top, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir").split("\n").map((l) => l.trim());
  return { dir, common };
}

/** `path` with its links resolved, as git does it; null when that leads to another drive or share: how git names it then is git's to say (a mapped drive). */
function realHere(path: string): string | null {
  const at = resolve(path), real = realpathSync.native(at);
  return parse(real).root.toLowerCase() === parse(at).root.toLowerCase() ? real : null;
}
/**
 * The checkout that contains folder `cwd`: its top folder and the repository's git folder (gitDirs' common), both as git prints them, with links
 * resolved; null when no folder from `cwd` up is one as git writes it: then git has to be asked.
 */
export function checkoutOf(cwd: string): { top: string; common: string } | null {
  if (movedByEnv() || process.env.GIT_CEILING_DIRECTORIES) return null;
  try {
    for (let top = realHere(cwd); top; ) {
      if (existsSync(join(top, ".git"))) {
        const here = gitDirsHere(top), common = here && !movesWorktree(here) ? realHere(here.common) : null;
        return common ? { top: norm(top), common: norm(common) } : null;
      }
      if (existsSync(join(top, "HEAD")) && existsSync(join(top, "objects"))) return null; // inside a git folder, or a bare repository
      const up = dirname(top);
      if (up === top) break;
      top = up;
    }
  } catch {} // a folder that is not there, or may not be read
  return null;
}
/** The repository's config may name another worktree folder than the one that holds .git (a submodule has it, git --separate-git-dir may), or none: bare, and not plainly false. */
const movesWorktree = ({ dir, common }: { dir: string; common: string }) =>
  [join(common, "config"), join(dir, "config.worktree")].some((f) => /(^|\])\s*(worktree\s*=|bare\b(?!\s*=\s*(false|no|off|0)\s*([#;].*)?$))/im.test(gitFile(f) ?? ""));

/** The branch the checkout at `top` is on, "" for a detached HEAD. */
export const headBranch = (top: string): string => {
  const { dir, common } = gitDirs(top), on = /^ref: refs\/heads\/(.+?)\s*$/.exec(readFileSync(join(dir, "HEAD"), "utf8"))?.[1] ?? "";
  return existsSync(join(common, "reftable")) ? git(top, "symbolic-ref", "-q", "--short", "HEAD").out.trim() : on;
};

/** The tree of the last commits asked for: a commit's never changes. */
const trees = new Map<string, string>();
/**
 * The tree of commit `sha` from the file of its own that git writes for a commit just made. The file has to be that very object: its name is the hash of what is in it.
 * "": git has to be asked, as the commit is in a pack or in another repository, the object is none, or some object is replaced (git replace).
 */
function treeHere(top: string, sha: string): string {
  try {
    const at = OBJECT_ID.test(sha) && !process.env.GIT_OBJECT_DIRECTORY && !process.env.GIT_REPLACE_REF_BASE ? gitDirsHere(top) : null;
    if (!at || existsSync(join(at.common, "reftable")) || refsBelow(top, "refs/replace").length) return "";
    const object = inflateSync(readFileSync(join(at.common, "objects", sha.slice(0, 2), sha.slice(2))));
    if (new Bun.CryptoHasher(sha.length === 64 ? "sha256" : "sha1").update(object).digest("hex") !== sha) return "";
    return /^commit \d+\0tree ([0-9a-f]+)\n/.exec(object.toString("latin1"))?.[1] ?? "";
  } catch {
    return "";
  }
}
/** The tree of commit `sha`, in the repository of the checkout at `top`. */
export function treeOf(top: string, sha: string): string {
  const tree = (trees.get(sha) ?? treeHere(top, sha)) || gitOk(top, "rev-parse", "--verify", `${sha}^{tree}`).trim();
  for (const old of [...trees.keys()].slice(0, -20)) trees.delete(old); // a worker lives long
  trees.set(sha, tree);
  return tree;
}

/** The refs that worktrees share; of the others only HEAD is read here. */
const SHARED_REF = /^refs\/(heads|remotes|tags|vixtab)\//;
export const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** The object that `ref` (HEAD, or a full name: refs/heads/…) names in the checkout at `top`, "" when there is no such ref, as git rev-parse -q --verify says it. */
export function refAt(top: string, ref: string): string {
  try {
    const at = gitDirsHere(top);
    if (at && !existsSync(join(at.common, "reftable")))
      for (let name = ref, links = 0; links < 5 && (name === "HEAD" || SHARED_REF.test(name)); links++) {
        const text = gitFile(join(name === "HEAD" ? at.dir : at.common, name))?.trim();
        if (text === undefined) return packedRef(at.common, name);
        const to = /^ref: (.+)$/.exec(text)?.[1];
        if (!to && OBJECT_ID.test(text)) return text;
        if (!to) break;
        name = to;
      }
  } catch {} // being written at this moment
  return git(top, "rev-parse", "-q", "--verify", ref).out.trim();
}
/** refAt, and throw with git's own message when there is no such ref. */
export const refOk = (top: string, ref: string): string => refAt(top, ref) || gitOk(top, "rev-parse", "--verify", ref).trim();
/** The refs that git has packed into 1 file, a line "<object> <name>" each; one that is also a file of its own is what that says. */
const packedRefs = (common: string) => gitFile(join(common, "packed-refs")) ?? "";
function packedRef(common: string, name: string): string {
  const text = packedRefs(common), at = text.indexOf(` ${name}\n`);
  return at < 0 ? "" : text.slice(text.lastIndexOf("\n", at) + 1, at);
}
/** The full names of the refs below `folder` (refs/vixtab/…, no / at the end) in the repository of the checkout at `top`. */
export function refsBelow(top: string, folder: string): string[] {
  try {
    const common = gitDirsHere(top)?.common;
    if (common && !existsSync(join(common, "reftable"))) {
      const at = join(common, folder);
      const loose = existsSync(at) ? readdirSync(at, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !e.name.endsWith(".lock")).map((e) => `${folder}/${norm(relative(at, join(e.parentPath, e.name)))}`) : [];
      return [...new Set([...loose, ...packedRefs(common).split("\n").map((l) => l.slice(l.indexOf(" ") + 1)).filter((r) => r.startsWith(`${folder}/`))])].sort();
    }
  } catch {}
  return git(top, "for-each-ref", "--format=%(refname)", `${folder}/`).out.split("\n").map((l) => l.trim()).filter(Boolean);
}

/**
 * Exit code of a command that stopped because the remote could not be reached, even after the retries. Nothing was pushed. EX_TEMPFAIL of sysexits.h
 * (try again later): no runtime ends with it by itself, as bun does with 9 when an allocation fails.
 */
export const NETWORK_EXIT = 75;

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
