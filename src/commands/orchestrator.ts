// vixtab orchestrator run --headless | stop | status — one long-lived orchestrator session without VS Code. The first turn is
// `claude -p` with the orchestrator prompt; every later event (a line on stdin, a vixtab wait event, a vixtab events line) is
// one `claude -p --resume <session id>` turn with that event as its prompt. No event, no turn: nothing runs, no tokens. Each
// turn's final text goes to stdout as one JSON line. When the session's context grows past a set size, it writes a hand-over
// note and a new session continues from it. Its files: <home>/orchestrator/<name>/
//   state.json        the session id, the turn count, the queue of events not answered yet, where the sources stand
//   turns.jsonl       every line printed on stdout
//   turns/<seq>.*     each turn's stream-json output and stderr (the last 50 turns)
//   handover-<n>.md   the hand-over notes
//   stop              written by orchestrator stop: the run stops cleanly
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Options, has, parseArgs, specOf, str } from "../core/args.ts";
import { isDoneStatus, isModelName, modelArg, modelOrDefault } from "../core/board.ts";
import { boardWhere, readBoard, syncBoard } from "../core/boardstore.ts";
import { cleanEnv, findClaudeBinary, transcriptPath } from "../core/claude.ts";
import { type Config, isId, loadConfig, sessionLabel } from "../core/config.ts";
import { EVENT_TYPES, EventTail, type EventType, lastEventSeq } from "../core/events.ts";
import { initSessionId, usageStop } from "../core/headless-runs.ts";
import { Locks } from "../core/locks.ts";
import { alive } from "../core/proc.ts";
import { overCap } from "../core/resources.ts";
import { spawnOwn } from "../core/program.ts";
import { endOf } from "../core/run.ts";
import { SKILLS } from "../core/skills.ts";
import { clock } from "../core/format.ts";
import { type WaitOptions, usageLimit, waitBelowLimit } from "../core/usage.ts";
import { IS_WIN, fail, fileKey, native, sleep, tidy, writeAtomic } from "../core/util.ts";
import { platform } from "../platform/index.ts";
import { humanLine } from "./events.ts";
import { gate, joinOptional } from "./session.ts";
import { type WaitTarget, waitPass } from "./wait.ts";

export const HELP = `vixtab orchestrator — one long-lived orchestrator session without VS Code

  orchestrator run --headless [--name N] [--model M] [--prompt TEXT] [--prompt-file F]
                   [--wait[=<id>,…] [--every S] [--no-rebase]] [--events[=<types>] [--since <seq>]] [--no-stdin]
                   [--handover-at <tokens>] [--permission-mode M] [--no-gate] [--wait-gate S] [--new]
        The first turn runs claude -p with the orchestrator prompt: the vixtab-orchestrate skill (with its "Headless
        orchestrator" section) and --prompt as the goal, or the text of --prompt-file (then --prompt is added at its end).
        Each event after that is one turn, claude -p --resume <session id>, with the event as the prompt
        ("[stdin] <line>", "[wait] done T-001", "[events] 12 <time> ask T-003 …"), one at a time, in order. No event, no
        turn: nothing runs while all is quiet.
        Events come from:
          stdin            each non-empty line (default; --no-stdin ignores stdin)
          --wait           vixtab wait's events (done, ready, ask, rebase, exit) of every ticket of the board that is not
                           done, checked every --every S seconds (default 30; --no-rebase: no fetch, no rebase events);
                           --wait=T-001,T-002: those tickets only
          --events         new lines of vixtab events of these types: ask, done, failed, exit, released, main-red, no-room (default),
                           --events=<type>,… or --events=all; from the end of the log (--since <seq>: after that seq)
        Each turn prints one JSON line on stdout:
          {"seq":3,"event":"split job 42","answer":"<the final text>","kind":"event","source":"stdin",
           "session_id":"…","context_tokens":31250}
        kind: start (a session's first turn; event null), event, handover (the note; event null). "error" is set when the
        turn failed (its answer is what claude said). Progress goes to stderr.
        Hand-over: after a turn whose context (the last model call's tokens, from the session's transcript) is at or above
        --handover-at (default 120000; 0 = never), the session is asked for a hand-over note (kind handover), saved as
        handover-<n>.md, and a new session starts with the orchestrator prompt and the note (kind start, "handover_from").
        Gate: before each turn, the usage limit (vixtab usage limit): at or above it, no turn starts until it resets (as
        vixtab usage wait); a turn that stops at the limit waits for the reset and goes on once. The resource gate (RAM,
        swap, commit, CPU) delays a turn up to --wait-gate S (default 900), then the turn runs anyway: the orchestrator is
        what closes sessions. sessions.max and headless.max do not count it. --no-gate skips both.
        Stops cleanly on SIGTERM, SIGINT or orchestrator stop: a turn in progress is stopped (its process group / job
        object) and its event stays queued. Run it again to go on with the same session (--new starts a new one); the
        events queued meanwhile come first. stdin ends and no --wait or --events: the run ends once its queue is empty.
        --model (else the model of its last run, else the default) and --permission-mode are passed to every turn.
        Exit codes: 0 stopped or done · 2 bad arguments · 3 no Claude CLI, or a turn did not start a session · 5 an
        orchestrator of that name runs already
  orchestrator stop [--name N]      ask the run to stop (the stop file) and wait until it has (up to 60 s; exit 2 if not)
  orchestrator status [--name N] [--json]   running or not, the session, turns, hand-overs, context, the queue

--name: default "orchestrator"; the label of its sessions is <prefix>-<name> (VE-orchestrator).`;

/** The types of vixtab events that are turns by default (--events). */
export const DEFAULT_EVENT_TYPES: EventType[] = ["ask", "done", "failed", "exit", "released", "main-red", "no-room"];
export const DEFAULT_HANDOVER_TOKENS = 120_000;
const KEEP_TURNS = 50;
const POLL_MS = 250;
/** From SIGTERM to SIGKILL of a turn being stopped (Linux; Windows stops at once). */
const TERM_MS = 5000;
const GATE_POLL_MS = 10_000;

export const orchestratorDir = (c: Config, name: string) => join(c.home, "orchestrator", fileKey(name));
const lockName = (name: string) => `orchestrator-${fileKey(name)}`;

export type Source = "stdin" | "wait" | "events";
export type Item = { source: Source; event: string; at: number; interrupted?: boolean };
export type OrchState = {
  name: string; label: string; model: string | null;
  /** The session the next event resumes; null before the first turn (or between a hand-over note and its new session). */
  sessionId: string | null;
  sessions: string[];
  /** Turns printed so far (the seq of the last line). */
  seq: number;
  /** The last vixtab events seq read (--events). */
  eventsSeq: number | null;
  /** --wait: tickets watched, kept until their done event (a ticket done between two looks is still reported). */
  watched: string[];
  handovers: number;
  /** A hand-over note whose new session has not started yet (a stop in between). */
  handoverNote: string | null;
  /** The context of the last turn, in tokens. */
  context: number | null;
  /** Events not answered yet, oldest first; the first may be the one a stopped turn was handling. */
  pending: Item[];
  startedAt: number; lastTurnAt: number | null;
};
export type TurnLine = {
  seq: number; event: string | null; answer: string; kind: "start" | "event" | "handover"; source?: Source; session_id: string;
  context_tokens: number | null; error?: string; handover_from?: string;
};

export const readState = (dir: string): OrchState | null => {
  try {
    return JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  } catch {
    return null;
  }
};

/** Up to `head` bytes from the start and `tail` bytes from the end of a file ("" when it cannot be read). */
function ends(file: string, head: number, tail: number): { head: string; tail: string } {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const read = (n: number, at: number) => {
      const b = Buffer.alloc(Math.min(n, size));
      readSync(fd!, b, 0, b.length, at);
      return b.toString("utf8");
    };
    return { head: read(head, 0), tail: read(tail, Math.max(0, size - tail)) };
  } catch {
    return { head: "", tail: "" };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * The context of a session's last model call, in tokens: input + cache creation + cache read + output of the last assistant
 * message of a transcript (or of a stream-json output). Claude Code's own error messages (model <synthetic>) and sub-agent
 * lines do not count. Null when there is none.
 */
export function contextTokens(text: string): number | null {
  const lines = text.split("\n");
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"assistant"') || !lines[i].includes('"usage"')) continue;
    try {
      const o = JSON.parse(lines[i]), u = o?.message?.usage;
      if (o?.type !== "assistant" || !u || o.message.model === "<synthetic>" || o.isSidechain) continue;
      return n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens) + n(u.output_tokens);
    } catch {} // the first line of the tail, cut in the middle
  }
  return null;
}

/** The final text of a turn: the stream's last result line, else the text of its last assistant message. */
export function turnAnswer(stream: string): { text: string; isError: boolean } | null {
  const lines = stream.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"result"')) continue;
    try {
      const o = JSON.parse(lines[i]);
      if (o?.type !== "result") continue;
      const text = typeof o.result === "string" ? o.result : Array.isArray(o.errors) ? o.errors.join("\n") : "";
      return { text, isError: !!o.is_error || (typeof o.subtype === "string" && o.subtype !== "success") };
    } catch {}
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"assistant"')) continue;
    try {
      const o = JSON.parse(lines[i]);
      if (o?.type !== "assistant" || !Array.isArray(o.message?.content)) continue;
      const text = o.message.content.map((b: any) => (typeof b?.text === "string" ? b.text : "")).join("");
      if (text) return { text, isError: false };
    } catch {}
  }
  return null;
}

/** The vixtab-orchestrate skill as a prompt: without its front matter and marker line, $ARGUMENTS replaced by the goal. */
export function skillText(goal: string | undefined): string {
  const body = SKILLS["vixtab-orchestrate"].replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").replace(/^<!-- vixtab-managed[^\n]*-->\r?\n/m, "");
  return body.split("$ARGUMENTS").join(goal?.trim() || "none given: check once (step 0), say in one line what you found, and end the turn").trim();
}

/** The first prompt of an orchestrator session: --prompt-file's text, else the headless intro and the skill; then a hand-over note. */
export function orchestratorPrompt(c: Config, name: string, o: { prompt?: string; promptFile?: string }, handover?: { from: string; note: string }): string {
  const parts: string[] = [];
  if (o.promptFile) {
    parts.push(readFileSync(o.promptFile, "utf8").trim());
    if (o.prompt?.trim()) parts.push(o.prompt.trim());
  } else {
    parts.push(
      `You are the VixTab orchestrator of this repository (board: ${boardWhere(c)}), running headless: \`vixtab orchestrator run --headless\` (name ${name}) started you with claude -p, and a program reads your answers. Follow the vixtab-orchestrate skill below; its section "Headless orchestrator" replaces the steps that need VS Code, SendMessage or background tasks.`,
      skillText(o.prompt),
    );
  }
  if (handover)
    parts.push(`## Hand-over note\n\nThe previous orchestrator session (${handover.from}) handed over to you. Continue from this note; do not dispatch again what it lists as dispatched or running.\n\n${handover.note.trim()}`);
  return parts.join("\n\n") + "\n";
}

export const handoverPrompt = (tokens: number, at: number) =>
  `VixTab: this session's context has reached ${tokens} tokens (hand-over at ${at}). Write the hand-over note for the session that continues orchestrating: each ticket in flight (id, state, how its session runs), the queue, what you are waiting for, the decisions pending and the rules you learned. Reply with the note only, in Markdown: VixTab starts a new session with it as the first prompt. Run no command.\n`;

export const eventPrompt = (item: Item) =>
  `${item.interrupted ? "VixTab was stopped during this event's turn and sends it again: check what was already done before you act again.\n" : ""}[${item.source}] ${item.event}\n`;

const usageContinue = (item: Item | null) =>
  `You stopped at the Claude usage limit; it has reset now. Continue where you stopped${item ? `: finish handling [${item.source}] ${item.event}` : ""}.\n`;

/** "120000", "120k", "1m" → tokens. */
export function parseTokens(v: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(v.trim());
  if (!m) fail(`--handover-at: a number of tokens (120000, 120k), not "${v}"`, 2);
  return Math.round(Number(m[1]) * (m[2].toLowerCase() === "k" ? 1000 : m[2].toLowerCase() === "m" ? 1_000_000 : 1));
}

export type RunOptions = {
  name: string; model?: string; prompt?: string; promptFile?: string;
  stdin: boolean;
  /** --wait: "board" = every ticket not done; ids = those; null = off. */
  wait: "board" | string[] | null;
  everyMs: number; rebase: boolean;
  /** --events: the types; null = off. */
  events: EventType[] | null;
  since?: number;
  handoverAt: number; permissionMode?: string; gate: boolean; gateWaitMs: number; gatePollMs?: number;
  /** --new: a new session even when the last run left one. */
  fresh: boolean;
  /** Stop on SIGTERM / SIGINT / SIGHUP (the CLI; not in tests). */
  signals: boolean;
  out: (line: string) => void;
  say: (line: string) => void;
};

/** What a run talks to: claude, the gate, the usage. Fakes in the tests. */
export type OrchDeps = {
  gate: (c: Config) => Promise<{ line: string; missing: string[] }>;
  waitUsage: (o: WaitOptions) => Promise<string | null>;
};
export const realOrchDeps: OrchDeps = { gate, waitUsage: waitBelowLimit };

/** Run claude with the prompt on stdin, its output in files; stop it (its group / job object) when `stopped()` says so. */
async function runClaude(c: Config, argv: string[], prompt: string, files: { stream: string; stderr: string }, name: string, stopped: () => boolean): Promise<{ code: number; stopped: boolean; memory?: string | null; said?: string | null }> {
  const memMB = c.headless?.memMB ?? null;
  const capped = memMB && !IS_WIN ? platform.cappedArgv(argv, memMB, c.heavy?.cap) : null;
  let p: Bun.Subprocess<"pipe", "ignore", "ignore">;
  try {
    p = spawnOwn(capped?.argv ?? argv, {
      cwd: native(c.repo),
      // Not the caller's Claude session variables (cleanEnv). Not VIXTAB_HEADLESS either: that marks a ticket session.
      env: { ...cleanEnv(), VIXTAB_ORCHESTRATOR: name },
      stdin: "pipe",
      stdout: Bun.file(files.stream),
      stderr: Bun.file(files.stderr),
      detached: !IS_WIN,
      windowsHide: true,
    }) as unknown as Bun.Subprocess<"pipe", "ignore", "ignore">;
  } catch (e) {
    writeFileSync(files.stderr, `cannot start ${argv[0]}: ${(e as Error).message}\n`);
    return { code: 127, stopped: false };
  }
  const end = endOf(p, argv);
  const job = `Local\\vixtab-orchestrator-${process.pid}-${p.pid}`;
  platform.contain(p.pid, job, memMB);
  void (async () => {
    try {
      p.stdin.write(prompt);
      await p.stdin.end();
    } catch {} // claude ended before reading it
  })();
  const stopTree = (force: boolean) => {
    if (platform.stopGroup(p.pid, job, force)) return;
    try {
      p.kill(force ? "SIGKILL" : "SIGTERM");
    } catch {}
  };
  let ended = false, stopAt = 0, forced = false;
  void p.exited.then(() => (ended = true));
  while (!ended) {
    if (!stopAt && stopped()) {
      stopTree(false);
      stopAt = Date.now();
    } else if (stopAt && !forced && Date.now() - stopAt > TERM_MS) {
      stopTree(true);
      forced = true;
    }
    await Promise.race([p.exited, sleep(POLL_MS)]);
  }
  platform.stopGroup(p.pid, job, true); // whatever the turn left behind
  const { code: own, said } = await end, code = p.exitCode === null ? 128 : own;
  return { code, said, stopped: stopAt > 0, memory: code && !stopAt && memMB ? await overCap(capped?.cap ?? job, memMB, "headless.mem in vixtab.config.json") : null };
}

/** A channel of lines from stdin (or a test). */
async function readLines(input: AsyncIterable<string | Uint8Array>, line: (l: string) => void): Promise<void> {
  const dec = new TextDecoder();
  let buf = "";
  const flush = (last: boolean) => {
    for (let i; (i = buf.indexOf("\n")) >= 0; ) {
      const l = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (l) line(l);
    }
    if (last && buf.trim()) line(buf.trim());
  };
  for await (const chunk of input) {
    buf += typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });
    flush(false);
  }
  flush(true);
}

/**
 * Run the orchestrator until it is stopped, or until stdin has ended with no other source and its queue is empty. Returns the
 * exit code. Throws a VixError for a bad start (exit 3 when no Claude CLI, 5 when a run of that name is alive).
 */
export async function runOrchestrator(c: Config, o: RunOptions, input: AsyncIterable<string | Uint8Array> | null, d: OrchDeps = realOrchDeps): Promise<number> {
  const bin = findClaudeBinary() ?? fail("Claude Code CLI not found: install Claude Code (claude on PATH, or the VS Code extension), or set VIXTAB_CLAUDE_BIN", 3);
  const label = sessionLabel(c, o.name);
  if ([...label].length > 25 || !/^[\p{L}\p{N} ._#-]+$/u.test(label)) fail(`label ${label}: at most 25 letters, digits, spaces or . _ # - (the project prefix included)`, 2);
  if (o.model && !isModelName(o.model)) fail(`--model: not a model name: ${o.model}`, 2);
  const dir = orchestratorDir(c, o.name), turnsDir = join(dir, "turns"), stopFile = join(dir, "stop");
  mkdirSync(turnsDir, { recursive: true });
  const L = new Locks(c.locks);
  const release = L.tryTake(lockName(o.name), `orchestrator run ${o.name}`);
  if (!release) {
    const w = L.owner(lockName(o.name));
    fail(`an orchestrator named ${o.name} runs already (pid ${w?.pid ?? "?"}, since ${w?.at ?? "?"}): vixtab orchestrator stop${o.name === "orchestrator" ? "" : ` --name ${o.name}`} stops it`, 5);
  }
  rmSync(stopFile, { force: true });

  const was = o.fresh ? null : readState(dir);
  const st: OrchState = was
    ? { ...was, label, pending: was.pending ?? [], watched: was.watched ?? [], handoverNote: was.handoverNote ?? null }
    : {
        name: o.name, label, model: null, sessionId: null, sessions: [], seq: readState(dir)?.seq ?? 0, eventsSeq: null, watched: [], handovers: 0,
        handoverNote: null, context: null, pending: [], startedAt: Date.now(), lastTurnAt: null,
      };
  if (o.model !== undefined) st.model = modelOrDefault(o.model) ?? null;
  const save = () => writeAtomic(join(dir, "state.json"), JSON.stringify(st, null, 2));

  let stopping = false, wakeUp: (() => void) | null = null;
  const wake = () => {
    const w = wakeUp;
    wakeUp = null;
    w?.();
  };
  const isStopping = () => stopping || (existsSync(stopFile) && (stopping = true));
  const nap = (ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(() => {
        wakeUp = null;
        r();
      }, ms);
      wakeUp = () => {
        clearTimeout(t);
        r();
      };
    });
  const onSignal = () => {
    o.say("stop requested: stopping");
    stopping = true;
    wake();
  };
  const signals: NodeJS.Signals[] = o.signals ? (IS_WIN ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM", "SIGHUP"]) : [];
  for (const s of signals) {
    try {
      process.on(s, onSignal);
    } catch {} // a signal this platform does not have
  }

  const push = (item: Omit<Item, "at">) => {
    st.pending.push({ ...item, at: Date.now() });
    save();
    wake();
  };

  // ── The sources ──
  let stdinOpen = o.stdin && !!input;
  if (stdinOpen)
    void readLines(input!, (l) => push({ source: "stdin", event: l }))
      .catch((e) => o.say(`stdin: ${(e as Error).message}`))
      .finally(() => {
        stdinOpen = false;
        wake();
      });
  const tail = o.events ? new EventTail(c.home, o.since ?? st.eventsSeq ?? lastEventSeq(c.home)) : null;
  if (tail) st.eventsSeq = tail.last;
  const pollEvents = () => {
    if (!tail || !o.events) return;
    for (const e of tail.poll()) if (o.events.includes(e.type)) push({ source: "events", event: humanLine(e) });
    if (st.eventsSeq !== tail.last) {
      st.eventsSeq = tail.last;
      save();
    }
  };
  let nextWait = 0;
  const pollWait = () => {
    if (!o.wait || Date.now() < nextWait) return;
    nextWait = Date.now() + o.everyMs;
    let ids: string[];
    if (o.wait === "board") {
      syncBoard(c);
      const open = readBoard(c).rows.filter((r) => !isDoneStatus(r.status)).map((r) => r.id);
      ids = [...new Set([...st.watched, ...open])];
      st.watched = ids;
    } else ids = o.wait;
    const targets: WaitTarget[] = ids.map((id) => ({ id, pid: 0 }));
    let lines: string[] = [];
    try {
      lines = targets.length ? waitPass(c, targets, `headless-${o.name}`, { rebase: o.rebase }) : [];
    } catch (e) {
      o.say(`wait: ${(e as Error).message.split("\n")[0]}`);
    }
    for (const l of lines) push({ source: "wait", event: l });
    if (o.wait === "board") {
      const done = new Set(lines.flatMap((l) => (/^done \S+$/.test(l) ? [l.slice(5)] : [])));
      st.watched = st.watched.filter((id) => !done.has(id));
    }
    save();
  };

  // ── Turns ──
  /** Before a turn: the usage limit (wait until it resets) and the resource gate (wait up to --wait-gate, then go). */
  const beforeTurn = async () => {
    if (!o.gate) return;
    const until = Date.now() + o.gateWaitMs;
    let said = "";
    while (!isStopping()) {
      const g = await d.gate(c);
      const missing = g.missing.filter((m) => !m.startsWith("sessions ") && !m.startsWith("headless runs "));
      if (!missing.length) return;
      if (missing.some((m) => m.startsWith("usage:"))) {
        o.say(`${missing.filter((m) => m.startsWith("usage:")).join("; ")} — no turn until the usage limit resets`);
        const below = await d.waitUsage({ limit: usageLimit(), everyMs: 300_000, stopped: isStopping, say: o.say });
        if (below) o.say(below);
        continue;
      }
      if (Date.now() >= until) return void o.say(`resource gate still closed (${missing.join("; ")}): the turn runs anyway (the orchestrator closes sessions too)`);
      if (missing.join("; ") !== said) o.say(`resource gate closed (${(said = missing.join("; "))}) — the turn waits up to ${Math.round((until - Date.now()) / 1000)} s`);
      await nap(Math.max(0, Math.min(o.gatePollMs ?? GATE_POLL_MS, until - Date.now())));
    }
  };
  const prune = () => {
    const seqs = [...new Set(readdirSync(turnsDir).map((f) => Number(f.split(".")[0])).filter((n) => n > 0))].sort((a, b) => a - b);
    for (const s of seqs.slice(0, Math.max(0, seqs.length - KEEP_TURNS)))
      for (const f of readdirSync(turnsDir).filter((x) => x.startsWith(`${s}.`))) tidy(join(turnsDir, f));
  };
  const argvOf = (resume: boolean, sid: string) => [
    bin, "-p", ...(resume ? ["--resume", sid] : ["--session-id", sid]), "--output-format", "stream-json", "--verbose", "-n", label,
    ...(st.model ? ["--model", st.model] : []), ...(o.permissionMode ? ["--permission-mode", o.permissionMode] : []),
  ];
  class NoSession extends Error {}
  /** The last turn got past the gate (claude ran): a stop then leaves its event marked as interrupted. */
  let began = false;
  /** One turn: claude -p (a new session, or --resume), its answer printed. Null when it was stopped (the event stays queued). */
  const turn = async (kind: TurnLine["kind"], prompt: string, item: Item | null, extra: Partial<TurnLine> = {}): Promise<TurnLine | null> => {
    began = false;
    await beforeTurn();
    if (isStopping()) return null;
    began = true;
    const seq = st.seq + 1, resume = kind !== "start";
    let sid = resume ? st.sessionId! : crypto.randomUUID();
    o.say(`turn ${seq} (${kind}${item ? ` ${item.source}: ${item.event.slice(0, 80)}` : ""}) session ${sid}`);
    let part = 1, text = "", stream = "";
    const run = async (p: string, asResume: boolean) => {
      const files = { stream: join(turnsDir, `${seq}${part > 1 ? `.${part}` : ""}.stream.jsonl`), stderr: join(turnsDir, `${seq}${part > 1 ? `.${part}` : ""}.stderr.log`) };
      part++;
      const r = await runClaude(c, argvOf(asResume, sid), p, files, o.name, isStopping);
      if (r.said) o.say(`turn ${seq}: ${r.said}`);
      const e = ends(files.stream, 262_144, 1_048_576);
      return { ...r, head: e.head, tail: e.tail, stderr: ends(files.stderr, 0, 8192).tail };
    };
    let r = await run(prompt, resume);
    if (r.stopped) return null;
    const got = initSessionId(r.head);
    if (!got) {
      // claude did not start (or resume) the session: nothing to answer with. The event stays queued for the next run.
      throw new NoSession(`turn ${seq}: claude did not start a session (${r.memory ? `out of memory: it ${r.memory}` : `exit ${r.code}`})${r.stderr.trim() ? `:\n${r.stderr.trim().slice(-1500)}` : ""}`);
    }
    sid = got;
    if (!resume) {
      st.sessionId = sid;
      st.sessions.push(sid);
    }
    // Stopped at the usage limit: wait until it resets, then go on once in the same session.
    const u = usageStop(r.tail, r.stderr);
    if (u) {
      o.say(`turn ${seq} stopped at the usage limit: ${u.text}`);
      const below = await d.waitUsage({ limit: usageLimit(), everyMs: 300_000, seed: u.resetsAt ? [u.resetsAt] : [], stopped: isStopping, say: o.say });
      if (below === null) return null;
      o.say(below);
      r = await run(usageContinue(item), true);
      if (r.stopped) return null;
    }
    stream = r.tail;
    const a = turnAnswer(stream);
    text = a?.text ?? "";
    const again = u ? usageStop(r.tail, r.stderr) : null;
    const error = again ? `stopped at the usage limit again: ${again.text}` : r.memory && !a ? `the turn did not finish: out of memory — claude ${r.memory}` : !a ? `no answer (exit ${r.code})${r.stderr.trim() ? `: ${r.stderr.trim().slice(-300)}` : ""}` : a.isError || r.code !== 0 ? `the turn failed (exit ${r.code}${r.memory ? `; during it claude ${r.memory}` : ""})` : undefined;
    const context = contextTokens(ends(transcriptPath(c.repo, sid), 0, 2_097_152).tail) ?? contextTokens(stream);
    const line: TurnLine = { seq, event: item?.event ?? null, answer: text, kind, ...(item ? { source: item.source } : {}), session_id: sid, context_tokens: context, ...(error ? { error } : {}), ...extra };
    st.seq = seq;
    st.context = context;
    st.lastTurnAt = Date.now();
    save();
    const json = JSON.stringify(line);
    o.out(json);
    appendFileSync(join(dir, "turns.jsonl"), `${json}\n`);
    prune();
    return line;
  };
  /** A new session: its first turn, with the orchestrator prompt (and the hand-over note). */
  const start = async (handover?: { from: string; note: string }) =>
    turn("start", orchestratorPrompt(c, o.name, o, handover), null, handover ? { handover_from: handover.from } : {});
  /** The context is large: the note, then a new session from it. */
  const handOver = async (tokens: number) => {
    o.say(`context ${tokens} tokens ≥ ${o.handoverAt}: asking for a hand-over note`);
    const from = st.sessionId!;
    const note = await turn("handover", handoverPrompt(tokens, o.handoverAt), null);
    if (!note) return;
    if (note.error || !note.answer.trim()) return void o.say(`no hand-over note (${note.error ?? "empty answer"}): the session goes on`);
    const file = join(dir, `handover-${st.handovers + 1}.md`);
    writeFileSync(file, `${note.answer.trim()}\n`);
    Object.assign(st, { handovers: st.handovers + 1, handoverNote: file, sessionId: null });
    save();
    o.say(`hand-over note: ${native(file)}; a new session starts from it`);
    if (await start({ from, note: note.answer })) {
      st.handoverNote = null;
      save();
    }
  };
  const after = async (line: TurnLine | null, fromHandover = false) => {
    if (line && !fromHandover && o.handoverAt > 0 && (line.context_tokens ?? 0) >= o.handoverAt) await handOver(line.context_tokens!);
  };

  let code = 0;
  try {
    save();
    if (!st.sessionId) {
      const note = st.handoverNote && existsSync(st.handoverNote) ? readFileSync(st.handoverNote, "utf8") : null;
      const from = st.sessions.at(-1);
      const first = await start(note && from ? { from, note } : undefined);
      if (first && note) {
        st.handoverNote = null;
        save();
      }
      await after(first, !!note);
    } else o.say(`continuing session ${st.sessionId} after turn ${st.seq} (--new starts a new one)${st.pending.length ? `; ${st.pending.length} queued event(s) first` : ""}`);
    while (!isStopping()) {
      if (st.sessionId && st.pending.length) {
        const item = st.pending[0];
        const line = await turn("event", eventPrompt(item), item);
        if (!line) {
          if (began) item.interrupted = true; // stopped during its turn: sent again, with a note, by the next run
          save();
          break;
        }
        st.pending.shift();
        save();
        await after(line);
        continue;
      }
      if (!st.sessionId) break; // a hand-over whose new session did not start (stopped)
      pollEvents();
      pollWait();
      if (st.pending.length) continue;
      if (!stdinOpen && !o.wait && !o.events) break; // nothing more can come
      await nap(1000); // woken at once by a line on stdin or a signal; the stop file and the sources are looked at each second
    }
  } catch (e) {
    if (!(e instanceof NoSession)) throw e;
    o.say(e.message);
    code = 3;
  } finally {
    save();
    for (const s of signals) process.off(s, onSignal);
    rmSync(stopFile, { force: true });
    release();
  }
  o.say(isStopping() ? `stopped after turn ${st.seq}${st.pending.length ? ` (${st.pending.length} event(s) queued for the next run)` : ""}` : `done after turn ${st.seq}`);
  return code;
}

/** status: the saved state and whether a run holds the lock. */
export function orchestratorStatus(c: Config, name: string) {
  const dir = orchestratorDir(c, name), st = readState(dir), w = new Locks(c.locks).owner(lockName(name));
  const running = !!w && alive(w.pid);
  return { name, dir: native(dir), running, pid: running ? w!.pid : null, state: st };
}

export const OPTIONS: Options = {
  run: "--headless --name <n> --model <m> --prompt <text> --prompt-file <file> --wait[=<id>,…] [--every <s> --no-rebase] --events[=<types>] [--since <seq>] --no-stdin --handover-at <tokens> --permission-mode <m> --no-gate --wait-gate <s> --new",
  stop: "--name <n>",
  status: "--name <n> --json",
};

export async function orchestrator(argv: string[]): Promise<void> {
  const [action, ...rest] = argv;
  const a = parseArgs(joinOptional(rest), specOf(argv, OPTIONS));
  const name = str(a, "name") ?? "orchestrator";
  if (!/^[\p{L}\p{N}._#-]+$/u.test(name)) fail(`--name: letters, digits or . _ # -, not "${name}"`, 2);
  switch (action) {
    case "run": {
      if (!has(a, "headless")) fail("orchestrator run needs --headless (in VS Code, the orchestrator is a tab: the Start orchestrator button, or the vixtab-orchestrate skill)", 2);
      if (a._.length) fail(`orchestrator run takes no names: --wait=${a._.join(",")} watches those tickets`, 2);
      const c = loadConfig();
      const w = a.flags.wait;
      const wait = w === undefined ? null : w === true ? "board" : String(w).split(",").map((x) => x.trim()).filter(Boolean);
      if (Array.isArray(wait)) for (const id of wait) if (!isId(c, id)) fail(`--wait: not a ticket id: ${id}`, 2);
      const ev = a.flags.events;
      const events = ev === undefined ? null : ev === true ? DEFAULT_EVENT_TYPES : String(ev) === "all" ? [...EVENT_TYPES] : String(ev).split(",").map((x) => x.trim()) as EventType[];
      for (const t of events ?? []) if (!(EVENT_TYPES as readonly string[]).includes(t)) fail(`--events: not an event type: ${t} (${EVENT_TYPES.join(", ")}, all)`, 2);
      const since = str(a, "since");
      if (since !== undefined && !/^\d+$/.test(since)) fail(`--since: the seq of the last event read (a whole number), not "${since}"`, 2);
      const every = Number(str(a, "every") ?? 30);
      if (!(every > 0)) fail("--every: a number of seconds > 0", 2);
      const pf = str(a, "prompt-file");
      if (pf !== undefined && !existsSync(pf)) fail(`--prompt-file: no such file: ${pf}`, 2);
      const wg = str(a, "wait-gate");
      if (wg !== undefined && !/^\d+(\.\d+)?$/.test(wg)) fail(`--wait-gate: a number of seconds, not "${wg}"`, 2);
      process.exitCode = await runOrchestrator(c, {
        name, model: modelArg(a), prompt: str(a, "prompt"), promptFile: pf, stdin: !has(a, "no-stdin"), wait, everyMs: Math.max(5, every) * 1000,
        rebase: !has(a, "no-rebase"), events, since: since === undefined ? undefined : Number(since),
        handoverAt: parseTokens(str(a, "handover-at") ?? String(DEFAULT_HANDOVER_TOKENS)), permissionMode: str(a, "permission-mode"),
        gate: !has(a, "no-gate"), gateWaitMs: wg === undefined ? 900_000 : Number(wg) * 1000, fresh: has(a, "new"), signals: true,
        out: (l) => console.log(l), say: (l) => console.error(l),
      }, has(a, "no-stdin") ? null : (Bun.stdin.stream() as unknown as AsyncIterable<Uint8Array>));
      return;
    }
    case "stop": {
      const c = loadConfig();
      const s = orchestratorStatus(c, name);
      if (!s.running) return void console.log(`no orchestrator named ${name} runs`);
      writeFileSync(join(orchestratorDir(c, name), "stop"), `${new Date().toISOString()} pid ${process.pid}\n`);
      for (let i = 0; i < 240; i++, await sleep(250)) if (!orchestratorStatus(c, name).running) return void console.log(`Stopped the orchestrator ${name} (pid ${s.pid}).`);
      fail(`NOT STOPPED: the orchestrator ${name} (pid ${s.pid}) still runs after 60 s`, 2);
    }
    case "status": {
      const c = loadConfig();
      const s = orchestratorStatus(c, name), st = s.state;
      if (has(a, "json")) return void console.log(JSON.stringify(s));
      console.log(`orchestrator ${name}: ${s.running ? `running (pid ${s.pid})` : "not running"}`);
      if (!st) return void console.log("no run yet");
      console.log(`session ${st.sessionId ?? "none"} · turns ${st.seq} · hand-overs ${st.handovers} · context ${st.context ?? "?"} tokens · queued ${st.pending.length} · last turn ${st.lastTurnAt ? clock(st.lastTurnAt) : "never"} · model ${st.model ?? "default"}`);
      console.log(`folder ${s.dir}`);
      return;
    }
    default:
      console.log(HELP);
      if (action && action !== "help") process.exitCode = 2;
  }
}
