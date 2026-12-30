// Headless runs: a session as `claude -p --output-format stream-json` in the background, without VS Code (a server, a WSL
// distro, a container). `session open --headless` writes the run's folder and starts its supervisor, a detached
// `vixtab session _run <dir>`: it starts claude, watches it (the session id, --max-minutes, a stop request) and records how
// it ended. A session goes on in a later run (claude --resume): after an answer (ticket answer), on request (session resume,
// claim --takeover), or once by itself after the usage limit has reset. Each run of a name has a number and its own folder,
// <home>/headless/<name>/<run>/ (1, 2, …; the last 10 are kept):
//   run.json         what was asked: label, model, folder, limits, the claude command (written by session open)
//   prompt.txt       the prompt, given to claude on stdin
//   supervisor.json  the supervisor's pid, then claude's pid and the group it runs in (written by the supervisor)
//   pid              claude's pid
//   session_id       from the stream's system/init line
//   stream.jsonl     claude's stdout (stream-json); stderr.log its stderr; supervisor.log the supervisor's own errors
//   stop             written by session close: the run is stopped on purpose
//   waiting          while the supervisor waits for the usage limit to reset (claude stopped at the limit)
//   asked            {"id":"T-004","question":1,"at":…}: the session asked (ticket ask, in the run): ticket answer resumes it
//   exit             {"code":0,"reason":"exited",…}, written last, once nothing of the run runs any more (and the `exit` event
//                    of vixtab events right after it)
// Only processes recorded here are ever stopped: claude by its pid (checked against its start time, so a reused pid is never
// touched) and what it started through its group — the process group it leads on Linux, a job object on Windows.
// (headless.ts holds the checks of doctor/status --headless.)
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";
import { platform } from "../platform/index.ts";
import { cleanEnv } from "./claude.ts";
import type { Config } from "./config.ts";
import { type EventsHome, emitEvent } from "./events.ts";
import { gone } from "./locks.ts";
import { alive } from "./proc.ts";
import { overCap } from "./resources.ts";
import { spawnOwn } from "./program.ts";
import { endOf, run as runCmd } from "./run.ts";
import { selfArgv } from "./self.ts";
import { IS_WIN, fileKey, native, sleep, tidy, writeAtomic } from "./util.ts";

/** Why a run started: session open --headless, or a resume (ticket answer, session resume, claim --takeover, the usage limit, a ticket
 *  that came back from the merge worker). */
export type RunWhy = "open" | "answer" | "resume" | "takeover" | "usage" | "returned";
export type RunMeta = {
  name: string; label: string; cwd: string; model: string | null; at: number; host: string;
  maxMinutes: number | null; maxTurns: number | null;
  /** Passed to claude with --session-id (a resume: the session it continues); the stream's init line has the final word. */
  sessionId: string;
  /** The claude command, already wrapped in the Linux memory cap (headless.mem) when there is one. */
  argv: string[];
  /** headless.mem: on Windows the supervisor gives the run's job object this memory limit. */
  memMB?: number | null;
  /** The name of that cap for Platform.capHit, where argv carries it (Linux). */
  cap?: string | null;
  /** Where the supervisor appends the run's `exit` event (it reads no config). */
  events?: EventsHome;
  /** Its number among the runs of its name (its folder <home>/headless/<name>/<run>/); set by startRun. */
  run?: number;
  why?: RunWhy;
  /** A resume: the session id it continues (claude --resume). */
  resumes?: string | null;
  /** Resumes after the usage limit in this chain so far: a run that stops at the limit again is not resumed (failed usage). */
  usageResumes?: number;
  permissionMode?: string | null;
  /** false: opened with --no-gate; its resumes skip the gate too. */
  gate?: boolean;
  /** The project's config when the run started: the supervisor resumes the run with it after the usage limit. */
  config?: Config;
};
export type Supervisor = { pid: number; key: number; claude?: number; claudeKey?: number; job?: string; contained?: boolean; startedAt?: number };
/**
 * exited: claude ended by itself · out-of-memory: so it did, red and without a result line, after the run came up against headless.mem · max-minutes, closed: stopped by VixTab · failed: claude could not start, or stopped at the
 * usage limit once more (with `usage`: "failed usage") · usage: stopped at the usage limit, resumed as run `resumedAs` after
 * it reset · lost: the supervisor died.
 */
export type ExitReason = "exited" | "out-of-memory" | "max-minutes" | "closed" | "failed" | "usage" | "lost";
export type RunResult = { subtype?: string; isError?: boolean; turns?: number; durationMs?: number; costUsd?: number };
export type RunExit = {
  /** memory: a red run came up against headless.mem at some time, which need not be why it ended: the cap, the peak, what raises it. */
  code: number; reason: ExitReason; signal?: string | null; at: number; error?: string; memory?: string; result?: RunResult | null;
  /** What claude said when it stopped at the usage limit. */
  usage?: string;
  resumedAs?: number;
};
export type Run = {
  name: string; dir: string; meta: RunMeta; sup: Supervisor | null; pid: number | null; sessionId: string | null;
  /** Its number (1 for a folder written before runs had numbers). */
  run: number;
  /** How it ended; for a run whose supervisor died without saying, a "lost" exit made up here. Null while it runs. */
  exit: RunExit | null;
  alive: boolean;
  /** Alive, but claude has stopped at the usage limit and the supervisor waits for it to reset. */
  waiting: boolean;
  /** The question the session asked during this run (vixtab ticket ask), if it did. */
  asked: Asked | null;
  /** starting · running · waiting (usage limit) · exited <code> · out-of-memory · stopped (max-minutes) · closed · failed · failed usage · lost */
  state: string;
};

export type Asked = { id: string; question: number; at: number };

export const headlessRoot = (c: Config) => join(c.home, "headless");
/** The folder of a name's runs, <home>/headless/<name>/: one numbered folder per run. */
export const runDir = (c: Config, name: string) => join(headlessRoot(c), fileKey(name));
/** A run that has not written supervisor.json yet counts as starting this long. */
const STARTING_MS = 30_000;
const POLL_MS = 250;
/** From SIGTERM to SIGKILL (Linux; Windows stops at once). */
const TERM_MS = 5000;
/** Runs kept per name: older folders are removed when a new run starts. */
const KEEP_RUNS = 10;

const readJson = (p: string): any => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
const readText = (p: string): string | null => {
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return null;
  }
};
const mtime = (p: string) => {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
};
/** The process recorded as (pid, start key) still runs: not exited, and its pid not taken by a later process. */
const runs = (host: string, pid: number | undefined, key: number | undefined) => !!pid && !gone({ pid, host, at: "", note: "", started: key ?? 0 });

/** The word of `vixtab wait`'s exit line after the code: "" for a run that ended by itself. */
export const exitWord = (e: RunExit) => (e.reason === "exited" ? "" : e.reason === "failed" && e.usage ? "failed usage" : e.reason);
const stateOf = (e: RunExit) =>
  e.reason === "exited" ? `exited ${e.code}` : e.reason === "max-minutes" ? "stopped (max-minutes)" : e.reason === "usage" ? `usage limit (resumed as run ${e.resumedAs ?? "?"})` : exitWord(e);

/** The run numbers in a name's folder, lowest first. */
export function runNumbers(nameDir: string): number[] {
  try {
    return readdirSync(nameDir).filter((d) => /^[1-9]\d*$/.test(d)).map(Number).sort((a, b) => a - b);
  } catch {
    return [];
  }
}
/** The folder of a name's last run; a folder written before runs had numbers is that run itself. */
function lastRunDir(nameDir: string): string | null {
  const last = runNumbers(nameDir).at(-1);
  if (last) return join(nameDir, String(last));
  return existsSync(join(nameDir, "run.json")) ? nameDir : null;
}

/** The run in `dir` (one run's folder), or null when there is none. */
export function readRun(dir: string, now = Date.now()): Run | null {
  const meta = readJson(join(dir, "run.json")) as RunMeta | null;
  if (!meta?.label) return null;
  const sup = readJson(join(dir, "supervisor.json")) as Supervisor | null;
  let exit = readJson(join(dir, "exit")) as RunExit | null;
  const pid = Number(readText(join(dir, "pid"))) || sup?.claude || null;
  let up = false;
  if (!exit) {
    up = sup ? runs(meta.host, sup.pid, sup.key) || runs(meta.host, sup.claude, sup.claudeKey) : now - meta.at < STARTING_MS;
    if (!up) exit = { code: -1, reason: "lost", at: mtime(join(dir, "supervisor.json")) || meta.at, error: "the supervisor stopped without recording how the run ended" };
  }
  const waiting = up && existsSync(join(dir, "waiting"));
  return {
    name: meta.name, dir, meta, sup, pid, sessionId: readText(join(dir, "session_id")) || null, run: meta.run ?? 1, exit, alive: up, waiting,
    asked: readJson(join(dir, "asked")) as Asked | null,
    state: waiting ? "waiting (usage limit)" : up ? (pid ? "running" : "starting") : stateOf(exit!),
  };
}

/** The last run of every name of the project, newest first. */
export function allRuns(c: Config): Run[] {
  const root = headlessRoot(c);
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .flatMap((d) => {
      const last = lastRunDir(join(root, d));
      const r = last ? readRun(last) : null;
      return r ? [r] : [];
    })
    .sort((a, b) => b.meta.at - a.meta.at);
}
export const liveRuns = (c: Config) => allRuns(c).filter((r) => r.alive);
/** The last run of `name`, or null when it never ran headless. */
export const runOf = (c: Config, name: string) => {
  const last = lastRunDir(runDir(c, name));
  return last ? readRun(last) : null;
};
/** Every run of `name` that is kept, oldest first (a resumed session has one per resume). */
export function runsOf(c: Config, name: string): Run[] {
  const home = runDir(c, name), ns = runNumbers(home);
  const dirs = ns.length ? ns.map((k) => join(home, String(k))) : existsSync(join(home, "run.json")) ? [home] : [];
  return dirs.flatMap((d) => {
    const r = readRun(d);
    return r ? [r] : [];
  });
}
/** What lists show: the runs alive, then the `ended` most recent that ended (the last run of each name). */
export const shownRuns = (c: Config, ended = 10) => {
  const all = allRuns(c);
  return [...all.filter((r) => r.alive), ...all.filter((r) => !r.alive).slice(0, ended)];
};

/** The session id of the stream's system/init line. */
export function initSessionId(text: string): string | null {
  for (const l of text.split("\n")) {
    if (!l.includes('"init"')) continue;
    try {
      const o = JSON.parse(l);
      if (o?.type === "system" && o.subtype === "init" && typeof o.session_id === "string") return o.session_id;
    } catch {} // the line is still being written
  }
  return null;
}
/** The last result line of the stream: how the conversation ended. */
export function lastResult(text: string): RunResult | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"result"')) continue;
    try {
      const o = JSON.parse(lines[i]);
      if (o?.type === "result") return { subtype: o.subtype, isError: o.is_error, turns: o.num_turns, durationMs: o.duration_ms, costUsd: o.total_cost_usd };
    } catch {}
  }
  return null;
}

// What Claude Code says when the account is at its usage limit: "Claude AI usage limit reached|<reset, epoch s>" (older),
// "5-hour limit reached ∙ resets 3pm", "You've hit your limit · resets …", "Weekly limit reached …" (newer).
const USAGE_TEXT = /usage limit|\blimit reached\b|hit your (usage )?limit|out of extra usage/i;
const textOf = (o: any): string =>
  typeof o?.result === "string" ? o.result
  : Array.isArray(o?.message?.content) ? o.message.content.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join(" ")
  : Array.isArray(o?.errors) ? o.errors.join(" ") : "";
/**
 * Did claude stop at the usage limit? From the stream's last result line (an error whose text is the limit's), an assistant
 * line of that conversation marked `"error":"rate_limit"`, or else stderr (claude ended without a result line). A conversation
 * that ended well is never a stop, whatever its text says. `resetsAt`: from "…|<epoch>" when claude gave it.
 */
export function usageStop(stream: string, stderr = ""): { text: string; resetsAt: number | null } | null {
  const lines = stream.split("\n");
  let text: string | null = null, result = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.includes('"result"') && !l.includes("rate_limit")) continue;
    let o: any;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (o?.type === "result") {
      if (result) break; // the conversation before the last one
      if (!o.is_error) return null;
      result = true;
      if (USAGE_TEXT.test(textOf(o))) text = textOf(o);
    } else if (o?.type === "assistant" && o.error === "rate_limit") text ??= textOf(o) || "rate_limit";
    if (text) break;
  }
  if (!text && !result) text = stderr.split("\n").find((l) => USAGE_TEXT.test(l)) ?? null;
  if (!text) return null;
  const epoch = /\|(\d{10,13})\b/.exec(text)?.[1];
  return { text: text.trim().slice(0, 300), resetsAt: epoch ? (epoch.length > 10 ? Number(epoch) : Number(epoch) * 1000) : null };
}

/** ticket ask inside a headless run (VIXTAB_HEADLESS_RUN): record the question in the run's folder, for ticket answer. */
export function markAsked(id: string, question: number, env = process.env): void {
  const dir = env.VIXTAB_HEADLESS === "1" ? env.VIXTAB_HEADLESS_RUN : undefined;
  if (!dir || !existsSync(join(dir, "run.json"))) return;
  try {
    writeAtomic(join(dir, "asked"), JSON.stringify({ id, question, at: Date.now() } satisfies Asked));
  } catch {} // the question is on the board all the same; ticket answer then does not resume the run
}

/** Up to `max` bytes of a file, from its start or from its end. */
function slice(file: string, max: number, fromEnd = false): string {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size, n = Math.min(size, max), b = Buffer.alloc(n);
    readSync(fd, b, 0, n, fromEnd ? size - n : 0);
    return b.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
/** The last lines of the run's stderr and of its supervisor's log, for an error message. */
export function errorTail(dir: string, chars = 1500): string {
  return ["stderr.log", "supervisor.log"].map((f) => slice(join(dir, f), chars, true).trim()).filter(Boolean).join("\n").slice(-chars);
}

/**
 * Write the folder of the name's next run (the next number; the runs older than the last 10 are removed) and start its
 * supervisor. Sets meta.run.
 */
export function startRun(c: Config, meta: RunMeta, prompt: string): { dir: string; supervisor: number; run: number } {
  const home = runDir(c, meta.name);
  mkdirSync(home, { recursive: true });
  let n = (runNumbers(home).at(-1) ?? 0) + 1, dir: string;
  for (;; n++) {
    dir = join(home, String(n));
    try {
      mkdirSync(dir);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  meta.run = n;
  for (const k of runNumbers(home)) {
    if (k > n - KEEP_RUNS || readRun(join(home, String(k)))?.alive) continue;
    tidy(join(home, String(k)), { recursive: true }); // Windows: a file still open; removed with a later run
  }
  writeFileSync(join(dir, "prompt.txt"), prompt);
  writeAtomic(join(dir, "run.json"), JSON.stringify(meta, null, 2));
  // In the run's folder, never the worktree: Windows cannot delete a folder that is a process's current folder (ticket done
  // removes it). With this process's environment as it is now (VIXTAB_CLAUDE_BIN for a resume…).
  const supervisor = platform.startBackground([...selfArgv(), "session", "_run", dir], { cwd: dir, env: process.env, stderr: join(dir, "supervisor.log") });
  return { dir, supervisor, run: n };
}

/** Wait until the run has its session id, has ended, or `ms` passed. `supervisor`: its pid, known before it writes anything. */
export async function waitStarted(dir: string, supervisor: number, ms: number): Promise<Run | null> {
  const until = Date.now() + ms;
  for (;;) {
    const r = readRun(dir);
    if (!r || r.sessionId || !r.alive || Date.now() >= until) return r;
    if (!r.sup && !alive(supervisor)) return readRun(dir, Infinity); // died before writing anything: lost
    await sleep(100);
  }
}

/** Stop claude and what it started: its group; a claude outside any group by its pid alone (still checked to be ours). */
function stopTree(s: Supervisor, host: string, force: boolean): void {
  if (!s.claude) return;
  if (platform.stopGroup(s.claude, s.job ?? "", force)) return;
  if (!runs(host, s.claude, s.claudeKey)) return;
  if (IS_WIN) runCmd(["taskkill", "/PID", String(s.claude), "/T", "/F"]);
  else {
    try {
      process.kill(s.claude, force ? "SIGKILL" : "SIGTERM");
    } catch {}
  }
}

/** Write the run's `exit` file, then its `exit` event (vixtab events; not for a run that goes on as a resumed run). */
function recordExit(dir: string, meta: RunMeta, e: RunExit): RunExit {
  writeAtomic(join(dir, "exit"), JSON.stringify(e));
  if (meta.events && e.reason !== "usage") {
    const sid = readText(join(dir, "session_id")) || meta.sessionId;
    emitEvent(meta.events, "exit", meta.name, {
      code: e.code, reason: e.reason, label: meta.label, session_id: sid, pid: Number(readText(join(dir, "pid"))) || undefined, run: meta.run,
      ...(e.usage ? { usage: e.usage } : {}), ...(e.memory ? { memory: e.memory } : {}),
    });
  }
  return e;
}

/** A run stopped at the usage limit, for the supervisor's hook. `stopped`: session close asked to stop meanwhile. */
export type UsageStop = { text: string; resetsAt: number | null; meta: RunMeta; dir: string; stopped: () => boolean };
/** How the wait for the usage limit ended: the run resumed as run `resumedAs`, stopped by session close, or an error. */
export type UsageOutcome = { resumedAs: number } | { stopped: true } | { error: string };
export type SuperviseHooks = { onUsage?: (u: UsageStop) => Promise<UsageOutcome> };

/**
 * The supervisor (`vixtab session _run <dir>`): start claude in the run's folder with the prompt on stdin, record its pid and
 * session id, stop it on --max-minutes or a stop request, and write `exit` once it and everything it started are gone. A
 * claude that stopped at the usage limit: `hooks.onUsage` waits for the limit to reset and resumes it, once per chain.
 */
export async function supervise(dir: string, hooks: SuperviseHooks = {}): Promise<number> {
  const meta = readJson(join(dir, "run.json")) as RunMeta | null;
  if (!meta) {
    console.error(`no run.json in ${dir}`);
    return 2;
  }
  const me: Supervisor = { pid: process.pid, key: platform.startKey(process.pid) };
  const save = () => writeAtomic(join(dir, "supervisor.json"), JSON.stringify(me));
  const finish = (e: Omit<RunExit, "at">) => recordExit(dir, meta, { ...e, at: Date.now() });
  save();
  let p: Bun.Subprocess<"pipe", "ignore", "ignore">;
  try {
    p = spawnOwn(meta.argv, {
      cwd: native(meta.cwd),
      // Not the caller's Claude session variables: inherited, they make the CLI act as its child. VIXTAB_HEADLESS=1 tells the
      // session (the vixtab-ticket skill) that nobody watches it: a question ends the run, and the answer resumes it.
      // VIXTAB_HEADLESS_RUN: where ticket ask, run by the session, records that it asked.
      env: { ...cleanEnv(), VIXTAB_HEADLESS: "1", VIXTAB_HEADLESS_RUN: native(dir) },
      // The prompt through a pipe, not the file: through a .cmd wrapper (cmd.exe) a file as stdin never reaches claude.
      stdin: "pipe",
      stdout: Bun.file(join(dir, "stream.jsonl")),
      stderr: Bun.file(join(dir, "stderr.log")),
      // Linux: the leader of its own process group. Windows: a job object instead (contain below); a detached .cmd
      // wrapper hangs there.
      detached: !IS_WIN,
      windowsHide: true,
    }) as unknown as Bun.Subprocess<"pipe", "ignore", "ignore">;
  } catch (e) {
    finish({ code: 127, reason: "failed", error: (e as Error).message });
    return 1;
  }
  const end = endOf(p, meta.argv);
  const job = `Local\\vixtab-headless-${process.pid}-${p.pid}`;
  Object.assign(me, { claude: p.pid, claudeKey: platform.startKey(p.pid), job, contained: platform.contain(p.pid, job, meta.memMB), startedAt: Date.now() });
  save();
  // Not awaited: a claude that does not read its stdin must not keep the supervisor from --max-minutes and stop requests.
  void (async () => {
    try {
      p.stdin.write(readFileSync(join(dir, "prompt.txt")));
      await p.stdin.end();
    } catch {} // claude ended before reading it: its exit says why
  })();
  writeFileSync(join(dir, "pid"), `${p.pid}\n`);
  if (meta.events)
    emitEvent(meta.events, "session_started", meta.name, {
      session_id: meta.sessionId, model: meta.model ?? "default", mode: "headless", label: meta.label, pid: p.pid, run: meta.run, ...(meta.resumes ? { resumed: meta.why } : {}),
    });
  const stream = join(dir, "stream.jsonl");
  let sid = false;
  const recordSid = () => {
    const id = initSessionId(slice(stream, 262_144));
    if (id) writeAtomic(join(dir, "session_id"), `${id}\n`);
    return !!id;
  };
  let ended = false;
  void p.exited.then(() => (ended = true));
  const deadline = meta.maxMinutes ? Date.now() + meta.maxMinutes * 60_000 : Infinity;
  let reason: ExitReason | null = null, killAt = Infinity;
  const stop = (why: ExitReason) => {
    reason = why;
    stopTree(me, meta.host, false);
    killAt = Date.now() + TERM_MS;
  };
  while (!ended) {
    if (!sid) sid = recordSid();
    if (!reason && existsSync(join(dir, "stop"))) stop("closed");
    else if (!reason && Date.now() >= deadline) stop("max-minutes");
    else if (Date.now() >= killAt) {
      stopTree(me, meta.host, true);
      killAt = Infinity;
    }
    await Promise.race([p.exited, sleep(POLL_MS)]);
  }
  if (!sid) recordSid();
  if (!reason && existsSync(join(dir, "stop"))) reason = "closed"; // session close stopped it between two looks
  // Whatever the run left behind (a dev server, a watcher) stops with it.
  platform.stopGroup(p.pid, job, true);
  const signal = p.signalCode ? String(p.signalCode) : null;
  const { code: own, said } = await end, code = p.exitCode === null ? 128 + ((signal && (constants.signals as Record<string, number>)[signal]) || 0) : own;
  if (said) console.error(said); // supervisor.log
  const tail = slice(stream, 65_536, true), result = lastResult(tail);
  // Stopped at the usage limit (only a claude that ended by itself): wait for the reset and resume, once per chain.
  const usage = reason ? null : usageStop(tail, slice(join(dir, "stderr.log"), 8192, true));
  if (usage && (meta.usageResumes ?? 0) >= 1) {
    finish({ code, reason: "failed", signal, usage: usage.text, error: `stopped at the usage limit again after resuming once: ${usage.text}`, result });
    return 0;
  }
  if (usage && hooks.onUsage) {
    writeAtomic(join(dir, "waiting"), JSON.stringify({ since: Date.now(), usage: usage.text, resetsAt: usage.resetsAt }));
    if (meta.events)
      emitEvent(meta.events, "usage_wait", meta.name, {
        label: meta.label, session_id: readText(join(dir, "session_id")) || meta.sessionId, run: meta.run, text: usage.text,
        resets_at: usage.resetsAt ? new Date(usage.resetsAt).toISOString() : null,
      });
    let out: UsageOutcome;
    try {
      out = await hooks.onUsage({ ...usage, meta, dir, stopped: () => existsSync(join(dir, "stop")) });
    } catch (e) {
      out = { error: (e as Error).message };
    }
    tidy(join(dir, "waiting"));
    if ("resumedAs" in out) finish({ code, reason: "usage", signal, usage: usage.text, resumedAs: out.resumedAs, result });
    else if ("stopped" in out) finish({ code, reason: "closed", signal, usage: usage.text, result });
    else finish({ code, reason: "failed", signal, usage: usage.text, error: `stopped at the usage limit, and the resume did not start: ${out.error}`, result });
    return 0;
  }
  const memory = code && !reason && meta.memMB ? await overCap(meta.cap ?? job, meta.memMB, "headless.mem in vixtab.config.json") : null;
  if (memory) console.error(`during the run it ${memory}`); // supervisor.log
  finish({ code, reason: reason ?? (memory && !result ? "out-of-memory" : "exited"), signal, result, ...(memory ? { memory: `during the run it ${memory}` } : {}) });
  return 0;
}

/**
 * Stop a run (session close): ask its supervisor (the stop file), stop claude's group here as well, SIGKILL after 5 s, and wait
 * up to `waitMs` until the run has ended. Returns how it ended, or null when it still runs.
 */
export async function stopRun(r: Run, waitMs = 30_000): Promise<RunExit | null> {
  writeFileSync(join(r.dir, "stop"), `${new Date().toISOString()} pid ${process.pid}\n`);
  const s = r.sup ?? (readJson(join(r.dir, "supervisor.json")) as Supervisor | null);
  const claudeRuns = () => !!s && runs(r.meta.host, s.claude, s.claudeKey);
  if (claudeRuns()) stopTree(s!, r.meta.host, false);
  const t0 = Date.now();
  let forced = false;
  for (;;) {
    const now = readRun(r.dir);
    if (!now) return null;
    if (!now.alive) {
      if (now.exit?.reason !== "lost") return now.exit;
      // No supervisor to say how it ended: it was closed.
      return recordExit(r.dir, r.meta, { code: -1, reason: "closed", at: Date.now(), error: "stopped by session close; its supervisor was gone" });
    }
    if (!forced && Date.now() - t0 > TERM_MS && claudeRuns()) {
      stopTree(s!, r.meta.host, true);
      forced = true;
    }
    if (Date.now() - t0 > waitMs) return null;
    await sleep(200);
  }
}

/**
 * "exit <name> <code>[ <how>]" of the listed names whose last run has ended (<how>: out-of-memory, max-minutes, closed, failed,
 * failed usage, lost; nothing for a run that ended by itself); `key` = the same with when it ended (once per run).
 */
export function exitEvents(c: Config, names: string[]): { key: string; line: string }[] {
  return names.flatMap((n) => {
    const r = runOf(c, n);
    if (!r?.exit || r.alive) return [];
    const how = exitWord(r.exit), line = `exit ${n} ${r.exit.code}${how ? ` ${how}` : ""}`;
    return [{ key: `${line} @${r.exit.at}`, line }];
  });
}
