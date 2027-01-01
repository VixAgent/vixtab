// Claude Code on this machine: config dir, the session registry, transcripts, the CLI binary that ships with the VS Code
// extension, and creating a labeled session (without a model turn, or with one on a chosen model).
//
// These are NOT public APIs of Claude Code. They were checked with Claude Code 2.1.280 (Linux, VS Code Remote SSH) and 2.1.308–2.1.310
// (Windows). `vixtab doctor` re-checks each of them.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { platform } from "../platform/index.ts";
import { spawnOwn, which } from "./program.ts";
import { run } from "./run.ts";
import { alive } from "./proc.ts";
import { HOME, fail, isInside, native, norm, sleep, tidy } from "./util.ts";

export const claudeDir = () => norm(process.env.CLAUDE_CONFIG_DIR ?? join(HOME, ".claude"));
export const sessionsDir = () => join(claudeDir(), "sessions");
export const projectsDir = () => join(claudeDir(), "projects");
export const skillsDir = () => join(claudeDir(), "skills");

export type SessionEntry = { pid: number; sessionId: string; cwd: string; entrypoint?: string; name?: string; startedAt?: number };

/** ~/.claude/sessions/<pid>.json, one file per running Claude Code process. */
export function registry(): SessionEntry[] {
  const d = sessionsDir();
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(join(d, f), "utf8"))];
      } catch {
        return [];
      }
    });
}
export const liveSessionsUnder = (roots: string[]) =>
  registry().filter((s) => alive(s.pid) && typeof s.cwd === "string" && roots.some((r) => isInside(s.cwd, r)));

/** The folder of a working folder's transcripts: projects/<cwd with every non-alphanumeric replaced by '-'>. */
export const projectDir = (cwd: string) => join(projectsDir(), native(cwd).replace(/[^A-Za-z0-9]/g, "-"));

/** Transcript of a session: <projectDir(cwd)>/<id>.jsonl (searched in the other project folders if moved). */
export function transcriptPath(cwd: string, sessionId: string): string {
  const direct = join(projectDir(cwd), `${sessionId}.jsonl`);
  if (existsSync(direct) || !existsSync(projectsDir())) return direct;
  for (const d of readdirSync(projectsDir())) {
    const p = join(projectsDir(), d, `${sessionId}.jsonl`);
    if (existsSync(p)) return p;
  }
  return direct;
}

/** The `claude` binary bundled with the newest installed Claude Code VS Code extension (or VIXTAB_CLAUDE_BIN / PATH). */
export function findClaudeBinary(): string | null {
  if (process.env.VIXTAB_CLAUDE_BIN) return process.env.VIXTAB_CLAUDE_BIN;
  const found: { path: string; v: number[] }[] = [];
  for (const root of platform.vscodeExtensionRoots()) {
    if (!existsSync(root)) continue;
    for (const d of readdirSync(root)) {
      const v = /^anthropic\.claude-code-(\d+)\.(\d+)\.(\d+)/.exec(d)?.slice(1).map(Number);
      const bin = join(root, d, "resources", "native-binary", platform.claudeBinary);
      if (v && existsSync(bin)) found.push({ path: bin, v });
    }
  }
  found.sort((a, b) => a.v[0] - b.v[0] || a.v[1] - b.v[1] || a.v[2] - b.v[2]);
  return found.at(-1)?.path ?? which("claude");
}

let versionCache: number[] | null | undefined;
/** Version of the Claude CLI that ships with the VS Code extension, e.g. [2, 1, 308]. */
export function claudeVersion(): number[] | null {
  if (versionCache !== undefined) return versionCache;
  const bin = findClaudeBinary();
  const m = bin ? /(\d+)\.(\d+)\.(\d+)/.exec(run([bin, "--version"]).out) : null;
  return (versionCache = m ? m.slice(1).map(Number) : null);
}

/** Has the user accepted Claude Code's "trust this folder" prompt for dir? (read-only; null = unknown) */
export function folderTrusted(dir: string): boolean | null {
  const f = [join(claudeDir(), ".claude.json"), join(HOME, ".claude.json")].find(existsSync);
  if (!f) return null;
  try {
    const projects = JSON.parse(readFileSync(f, "utf8")).projects ?? {};
    for (const [k, v] of Object.entries<any>(projects)) if (norm(k).toLowerCase() === norm(dir).toLowerCase()) return !!v?.hasTrustDialogAccepted;
    return false;
  } catch {
    return null;
  }
}

/**
 * Environment for the CLI we start. The calling session exports CLAUDE_CODE_SESSION_ID, CLAUDE_CODE_CHILD_SESSION,
 * CLAUDE_CODE_MESSAGING_*, CLAUDECODE… — inherited, they make the new CLI act as a child of the caller (it exits at once).
 * Keep only Claude settings that belong to the user: the config dir and the model-provider switches. VIXTAB_* stays (except
 * the caller's window pid): a VIXTAB_CLAUDE_BIN wrapper that runs claude as another OS user may need them.
 */
export function cleanEnv(): Record<string, string> {
  const keep = /^(CLAUDE_(CONFIG_DIR|CODE_USE_(BEDROCK|VERTEX|FOUNDRY))|VIXTAB_(?!EXT_HOST_PID$).*)$/i;
  const drop = /^(CLAUDE.*|AI_AGENT|MCP_.*|VSCODE_.*|TERM_PROGRAM.*|ELECTRON_.*|GIT_ASKPASS|OTEL_.*|VIXTAB_EXT_HOST_PID)$/i;
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && (keep.test(k) || !drop.test(k))) e[k] = v;
  e.TERM = "xterm-256color";
  return e;
}

// Screen text without ANSI codes and without whitespace (ConPTY replaces runs of spaces with cursor moves).
export const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78DEHM]/g;
export const flat = (s: string) => s.replace(ANSI, "").replace(/\s+/g, "");

/**
 * Keys for a program that VixTab runs in a terminal. One that has ended reads none, and that is no error of the write: it can end at any moment, also between
 * 2 keys. Windows says EPIPE then, and later that the terminal is closed; bun may not know the exit code yet. Who needs to know asks for it (exitCode).
 */
export function press(p: { exitCode: number | null; terminal: { closed: boolean; write(s: string): unknown } }, keys: string): void {
  try {
    p.terminal.write(keys);
  } catch (e) {
    if (p.exitCode === null && !p.terminal.closed && (e as NodeJS.ErrnoException).code !== "EPIPE") throw e;
  }
}

export class TrustNeeded extends Error {}

/**
 * Would Claude Code resume this session in a tab? The rule of its VS Code extension (the "Resume precheck" in its log; read in 2.1.357 and
 * 2.1.358): the transcript holds a line of type user, assistant, system or attachment, looked for as this text anywhere in the file. A title is not
 * enough: without such a line the tab shows an empty conversation, on another session id.
 */
export const MESSAGE_LINES = ["user", "assistant", "system", "attachment"].map((t) => `"type":"${t}"`);
export function resumable(transcript: string): boolean {
  const text = textOf(transcript);
  return MESSAGE_LINES.some((m) => text.includes(m));
}
const textOf = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return ""; // not written yet
  }
};
/** The types of a transcript's lines, each once: what an error says of it. */
const lineTypes = (transcript: string) => [...new Set([...textOf(transcript).matchAll(/^\{"type":"([\w-]+)"/gm)].map((m) => m[1]))].join(", ");

/** Model Claude Code records on the error messages it writes itself (an unknown model, an API error). */
export const SYNTHETIC = "<synthetic>";
type Answer = { model: string; text: string; done: boolean };
/** The last assistant message of a transcript: its model, its text and whether the turn ended. */
export function lastAnswer(transcript: string): Answer | null {
  if (!existsSync(transcript)) return null;
  const lines = readFileSync(transcript, "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"type":"assistant"')) continue;
    try {
      const l = JSON.parse(lines[i]);
      if (l.type !== "assistant" || l.isMeta || typeof l.message?.model !== "string") continue;
      const text = (Array.isArray(l.message.content) ? l.message.content : []).map((b: any) => b?.text ?? "").join("");
      return { model: l.message.model, text, done: !!l.message.stop_reason || l.message.model === SYNTHETIC };
    } catch {}
  }
  return null;
}

/** Token totals, as the remote protocol and `ticket usage` report them. `turns`: assistant messages (model calls). */
export type Tokens = { input: number; output: number; cacheCreation: number; cacheRead: number; turns: number };

/**
 * The token totals of a session: its transcript and its sub-agents' transcripts (<id>/subagents/*.jsonl next to it). Claude
 * Code writes one line per content block of an assistant message, each with the message's id and usage, so every message is
 * counted once (the largest value of each field). Counts only: no text is kept. Read-only.
 */
export function sessionTokens(transcript: string): Tokens {
  const sub = join(dirname(transcript), basename(transcript, ".jsonl"), "subagents");
  const files = [transcript, ...(existsSync(sub) ? readdirSync(sub).filter((f) => f.endsWith(".jsonl")).map((f) => join(sub, f)) : [])];
  const byMsg = new Map<string, number[]>();
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.includes('"usage"') || !line.includes('"assistant"')) continue;
      try {
        const l = JSON.parse(line), u = l?.message?.usage;
        if (l.type !== "assistant" || !u || typeof u !== "object" || l.message.model === SYNTHETIC) continue;
        const v = [u.input_tokens, u.output_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens].map((n) => (Number.isFinite(n) ? Number(n) : 0));
        const key = `${basename(f)}:${l.message.id ?? l.uuid ?? byMsg.size}`;
        const had = byMsg.get(key);
        byMsg.set(key, had ? had.map((n, i) => Math.max(n, v[i])) : v);
      } catch {}
    }
  }
  const t: Tokens = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0, turns: byMsg.size };
  for (const [i, o, cc, cr] of byMsg.values()) [t.input, t.output, t.cacheCreation, t.cacheRead] = [t.input + i, t.output + o, t.cacheCreation + cc, t.cacheRead + cr];
  return t;
}

export const noTokens = (): Tokens => ({ input: 0, output: 0, cacheCreation: 0, cacheRead: 0, turns: 0 });
export const addTokens = (a: Tokens, b: Tokens): Tokens => ({
  input: a.input + b.input, output: a.output + b.output, cacheCreation: a.cacheCreation + b.cacheCreation,
  cacheRead: a.cacheRead + b.cacheRead, turns: a.turns + b.turns,
});
const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
const fromUsage = (u: any, turns: number): Tokens => ({
  input: n(u?.input_tokens), output: n(u?.output_tokens), cacheCreation: n(u?.cache_creation_input_tokens),
  cacheRead: n(u?.cache_read_input_tokens), turns,
});

/**
 * The tokens of the assistant messages of a transcript or a stream-json output. Claude Code writes one line per content block
 * of a response, each with the response's usage: a message id is counted once (its last line). Claude Code's own error
 * messages (model <synthetic>) are not model responses.
 */
export function messageTokens(text: string): Tokens {
  const byId = new Map<string, any>();
  const loose: any[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"assistant"') || !line.includes('"usage"')) continue;
    try {
      const l = JSON.parse(line);
      if (l?.type !== "assistant" || !l.message?.usage || l.message.model === SYNTHETIC) continue;
      if (typeof l.message.id === "string") byId.set(l.message.id, l.message.usage);
      else loose.push(l.message.usage);
    } catch {} // a line still being written
  }
  return [...byId.values(), ...loose].reduce((t: Tokens, u) => addTokens(t, fromUsage(u, 1)), noTokens());
}

/** The usage of the last `result` line of a stream-json output (claude -p): the whole conversation, with its num_turns. */
export function resultTokens(text: string): Tokens | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"result"')) continue;
    try {
      const o = JSON.parse(lines[i]);
      if (o?.type === "result" && o.usage) return fromUsage(o.usage, n(o.num_turns));
    } catch {}
  }
  return null;
}

/** Sub-agent transcripts of a session: <transcript without .jsonl>/subagents/*.jsonl. */
export function subagentTranscripts(transcript: string): string[] {
  const d = join(transcript.replace(/\.jsonl$/, ""), "subagents");
  try {
    return readdirSync(d).filter((f) => f.endsWith(".jsonl")).sort().map((f) => join(d, f));
  } catch {
    return [];
  }
}
/** sessionTokens, with whether the transcript exists and how many sub-agent transcripts it has. Read only. */
export function transcriptTokens(transcript: string): { found: boolean; subagents: number; tokens: Tokens } {
  return { found: existsSync(transcript), subagents: subagentTranscripts(transcript).length, tokens: sessionTokens(transcript) };
}

/**
 * Create a Claude Code session with a custom title, without any model turn unless `model` is given (so the tab later runs
 * the default model and spends no tokens): run the interactive CLI in a pseudo-terminal, type `/rename <label>`, then `/exit`.
 *
 * Folder trust. `vscodeTrusted`: the folder is open in a VS Code window where the VixTab extension runs — VS Code runs
 * extensions only in workspaces it trusts, and the Claude Code tab there runs without the CLI's own trust prompt. The
 * bootstrap CLI then gets CLAUDE_CODE_SANDBOXED=1, Claude Code's documented switch that treats the workspace as trusted, so it
 * does not stop at "Do you trust the files in this folder?". It only types /rename and /exit (no model turn, no tool), and the
 * variable is not passed on: the real session runs in the VS Code tab with VS Code's environment. Nothing is persisted to
 * ~/.claude.json. Otherwise the prompt is answered only when `trust` is true (the user said so), else TrustNeeded is thrown.
 *
 * `model`: the tab runs on that model instead of the default. On resume Claude Code restores the model of the session's last
 * assistant message (unless --model or ANTHROPIC_MODEL is given), and the VS Code tab starts its CLI without --model. So the
 * bootstrap CLI gets `--model <m>` (a flag for that process only: no settings file is written, unlike `/model`) and sends one
 * short prompt that the model answers. That one turn is the only cost.
 *
 * The id it returns is that of a session that a tab can resume (`resumable`), looked at once its CLI has ended. The CLI writes the title at once and
 * the lines of the /rename command about 1 s later, more on a busy machine; one that is told to exit in between can end without them. Such a session
 * is of no use: its files go, and the session is made once more.
 */
export async function createLabeledSession(label: string, cwd: string, trust: boolean, o: SessionOptions = {}): Promise<string> {
  let held = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const id = crypto.randomUUID(), transcript = transcriptPath(cwd, id);
    await runToTitle(id, transcript, label, cwd, trust, o);
    if (resumable(transcript)) return id;
    held = lineTypes(transcript) || "nothing";
    tidy(transcript);
    tidy(transcript.replace(/\.jsonl$/, ""), { recursive: true }); // <id>/custom-title.json: Claude Code keeps the title there too
  }
  return fail(
    `the session for ${label} was made twice, and Claude Code would resume neither: its transcript holds ${held}, but no message line (user, assistant, system or attachment). No tab was opened. The machine may be overloaded: try again later; if it happens every time, this version of Claude Code writes its transcripts in another way than VixTab knows`,
    3,
  );
}
type SessionOptions = { vscodeTrusted?: boolean; model?: string };

/** Until `is` holds, at most `ms`: whether it does. */
async function holds(is: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; !is(); await sleep(50)) if (Date.now() >= end) return false;
  return true;
}

/** 1 run of the CLI for createLabeledSession: /rename (and the model's turn), then /exit. When it returns, the CLI has ended. */
async function runToTitle(id: string, transcript: string, label: string, cwd: string, trust: boolean, o: SessionOptions): Promise<void> {
  const bin = findClaudeBinary() ?? fail("Claude Code CLI not found: install the Claude Code VS Code extension (or set VIXTAB_CLAUDE_BIN)", 3);
  const titled = () => textOf(transcript).includes('"type":"custom-title"');
  const from = Date.now();
  let screen = "";
  const dec = new TextDecoder();
  const p: any = spawnOwn([bin, "-n", label, "--session-id", id, ...(o.model ? ["--model", o.model] : [])], {
    cwd: native(cwd),
    env: o.vscodeTrusted ? { ...cleanEnv(), CLAUDE_CODE_SANDBOXED: "1" } : cleanEnv(),
    terminal: {
      cols: 200,
      rows: 50,
      data(_t: unknown, d: Uint8Array) {
        screen = (screen + dec.decode(d, { stream: true })).slice(-200_000);
      },
    },
  } as any);
  const type = (s: string) => press(p, s), ended = () => p.exitCode !== null;
  /** Type a line, and Enter once the CLI shows it (or after `ms`: how it draws a line is not fixed). */
  const enter = async (s: string, ms = 500) => {
    const seen = screen.length;
    type(s);
    await holds(() => flat(screen.slice(seen)).includes(flat(s)) || ended(), ms);
    type("\r");
  };
  const abort = (code: number, why: string): never => {
    try {
      p.kill();
    } catch {}
    fail(`${why}\n--- CLI screen (tail) ---\n${screen.replace(ANSI, "").slice(-1500)}`, code);
  };
  /** What did not come: because the CLI has ended, or else `why`. */
  const missing = (why: string) => abort(3, ended() ? `Claude CLI exited early (code ${p.exitCode})` : why);
  try {
    let ready = false, trustAnswered = false;
    const prompts = () => /bypasspermissions|forshortcuts/i.test(flat(screen));
    for (let i = 0; i < 120 && !ready; i++, await holds(() => ready || prompts(), 500)) {
      const s = flat(screen);
      if (prompts()) ready = true;
      else if (/trustthisfolder|Yes,Itrust|Doyoutrustthefiles/i.test(s) && !trustAnswered) {
        if (!trust) throw new TrustNeeded(cwd);
        // Read the option order and the pointer from the FIRST full drawing of the prompt ("❯ No, exit / Yes, I trust this
        // folder" in 2.1.280–2.1.310, "❯ 1. Yes … / 2. No, exit" in others). Later redraws cannot be read as text: ConPTY only
        // repaints the cells that changed, with cursor moves, so the new "❯" lands at the end of the stream, not on its line.
        // Then press the arrow key the right number of times. Enter on "No, exit" quits the CLI — that is caught below.
        await sleep(300);
        const f = flat(screen);
        const opts = [...f.matchAll(/(❯)?(?:\d\.)?(Yes,Itrust|Yes,proceed|No,exit)/gi)].map((m) => ({ yes: /^Yes/i.test(m[2]), ptr: !!m[1] }));
        const yes = opts.findIndex((o) => o.yes), at = opts.findIndex((o) => o.ptr);
        if (yes < 0 || at < 0) abort(3, "could not read the options of the trust prompt");
        for (let k = 0; k < Math.abs(yes - at); k++) {
          type(yes > at ? "\x1b[B" : "\x1b[A");
          await sleep(400);
        }
        type("\r");
        trustAnswered = true;
        screen = "";
        await sleep(1000);
      } else if (/Choosethetextstyle|Syntaxtheme:|Securitynotes:.*PressEntertocontinue|PressEntertocontinue/i.test(s)) {
        type("\r"); // first-run screens: keep the defaults
        screen = "";
        await sleep(1000);
      }
      if (ended()) break;
    }
    if (!ready || ended()) missing("Claude CLI not ready after 60 s");
    const startMs = Date.now() - from;
    for (let attempt = 0; attempt < 2 && !titled() && !ended(); attempt++) {
      if (attempt) {
        type("\x1b");
        await sleep(300);
        type("\x1b");
        await sleep(300);
      }
      await enter(`/rename ${label}`);
      await holds(() => titled() || ended(), 10_000);
    }
    if (!titled()) missing(`Claude CLI did not write the session title to ${native(transcript)}`);
    if (o.model) {
      await enter(`VixTab opened this tab on the ${o.model} model. Reply with one word: ready`);
      let a: Answer | null = null;
      for (let i = 0; i < 240 && !(a = lastAnswer(transcript))?.done && !ended(); i++) await sleep(500);
      if (!a?.done) missing(`the ${o.model} model did not answer within 120 s`);
      else if (a.model === SYNTHETIC) abort(3, `the model "${o.model}" did not answer: ${a.text.slice(0, 300)}`);
    }
    // The lines that a tab needs come after the title, sooner than the CLI took to start on this machine just now. One that keeps them until it
    // ends writes them then: it is asked to end all the same.
    await holds(() => resumable(transcript) || ended(), startMs);
    if (!ended()) await enter("/exit", 300);
    // Whatever it still has to write is lost when it is stopped: one that has not written those lines gets as long as for its start.
    if (!(await holds(ended, 10_000)) && !resumable(transcript)) await holds(ended, 50_000);
  } finally {
    if (p.exitCode === null) {
      try {
        p.kill();
        await Promise.race([p.exited, sleep(10_000)]);
      } catch {}
    }
  }
}
