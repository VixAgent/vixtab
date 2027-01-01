// The headless orchestrator (orchestrator run --headless) with a fake `claude` (VIXTAB_CLAUDE_BIN): one turn per event, the
// same session resumed, one JSON line per turn, no turn without an event, the hand-over from a large transcript, the usage
// limit and the gate, a clean stop (stop file, SIGTERM) and going on with the same session. No tokens.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type OrchDeps, type RunOptions, type TurnLine, contextTokens, eventPrompt, orchestratorDir, orchestratorPrompt, parseTokens, readState, runOrchestrator,
  skillText, turnAnswer,
} from "../src/commands/orchestrator.ts";
import type { Config } from "../src/core/config.ts";
import { emitEvent } from "../src/core/events.ts";
import { alive } from "../src/core/proc.ts";
import { IS_WIN, VixError, sleep } from "../src/core/util.ts";
import { gitWith } from "./git.ts";
import { printed } from "./printed.ts";
import { LIMIT, until } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-orchestrator-"));
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of ["VIXTAB_CLAUDE_BIN", "CLAUDE_CONFIG_DIR"]) saved[k] = process.env[k];
  process.env.VIXTAB_CLAUDE_BIN = fake;
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {} // Windows: a process that is still exiting holds a file
});

// The fake claude: logs each call (calls.log next to it: session id, resume or not, arguments, prompt, pid), prints the
// stream-json lines of one turn (init, assistant, result: "answer: <last line of the prompt>", or a note for a hand-over
// prompt) and appends that turn to its transcript under CLAUDE_CONFIG_DIR, whose last assistant message has a context of
// CONTEXT=<n> tokens (default 1000). SLEEP=<ms> sleeps first (not when VixTab sends the event again after a stop); USAGE
// stops at the usage limit (not in the turn that goes on after it); NOSTART exits before the init line, CRASH (Windows) with an access violation.
const fakeDir = join(root, "fake");
mkdirSync(fakeDir, { recursive: true });
writeFileSync(
  join(fakeDir, "claude.ts"),
  `import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const prompt = await Bun.stdin.text();
const at = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);
const sid = at("--resume") ?? at("--session-id") ?? "none";
const num = (k, d) => Number(new RegExp(k + "=(\\\\d+)").exec(prompt)?.[1] ?? d);
appendFileSync(join(import.meta.dir, "calls.log"), JSON.stringify({ session: sid, resume: !!at("--resume"), args, prompt, pid: process.pid, orchestrator: process.env.VIXTAB_ORCHESTRATOR ?? null, headless: process.env.VIXTAB_HEADLESS ?? null }) + "\\n");
const out = (o) => console.log(JSON.stringify(o));
if (prompt.includes("NOSTART")) { console.error("fake claude: no conversation found"); process.exit(1); }
if (prompt.includes("CRASH")) require("bun:ffi").dlopen("kernel32.dll", { ExitProcess: { args: ["u32"], returns: "void" } }).symbols.ExitProcess(0xc0000005);
out({ type: "system", subtype: "init", session_id: sid });
if (num("SLEEP", 0) && !prompt.includes("VixTab was stopped")) await Bun.sleep(num("SLEEP", 0));
if (prompt.includes("USAGE") && !prompt.includes("it has reset now")) {
  const text = "Claude AI usage limit reached|" + (Math.floor(Date.now() / 1000) - 5);
  out({ type: "assistant", message: { content: [{ type: "text", text }] }, error: "rate_limit" });
  out({ type: "result", subtype: "success", is_error: true, result: text, num_turns: 1 });
  process.exit(1);
}
const answer = prompt.includes("Write the hand-over note") ? "NOTE: T-001 runs headless; T-002 waits for it" : "answer: " + prompt.trim().split("\\n").at(-1);
const context = num("CONTEXT", 1000);
const dir = join(process.env.CLAUDE_CONFIG_DIR, "projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"));
mkdirSync(dir, { recursive: true });
const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: context - 20, output_tokens: 10 };
appendFileSync(join(dir, sid + ".jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: prompt } }) + "\\n" + JSON.stringify({ type: "assistant", message: { id: "m" + Date.now(), model: "fake", content: [{ type: "text", text: answer }], usage } }) + "\\n");
out({ type: "assistant", message: { model: "fake", content: [{ type: "text", text: answer }], usage: { input_tokens: 1, output_tokens: 1 } } });
out({ type: "result", subtype: "success", is_error: false, result: answer, session_id: sid, num_turns: 1 });
`,
);
const fake = IS_WIN ? join(fakeDir, "claude.cmd") : join(fakeDir, "claude");
writeFileSync(fake, IS_WIN ? `@echo off\r\n"${process.execPath}" "%~dp0claude.ts" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/claude.ts" "$@"\n`);
if (!IS_WIN) chmodSync(fake, 0o755);
type Call = { session: string; resume: boolean; args: string[]; prompt: string; pid: number; orchestrator: string | null; headless: string | null };
const calls = (sid?: string): Call[] => {
  const f = join(fakeDir, "calls.log");
  const all = existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Call) : [];
  return sid ? all.filter((x) => x.session === sid) : all;
};

let n = 0;
const config = (): Config => {
  const home = join(root, `p${++n}`);
  mkdirSync(home, { recursive: true });
  return {
    repo: home, home, locks: join(home, "locks"), prefix: "T-", digits: 3, sessionPrefix: "TS", board: "tickets", remote: "origin", branch: "main",
    sessions: { max: 0, minFreeRamMB: 0, maxRam: null, maxSwapMB: 0, maxCommit: 1, maxCpu: 1, reserveMB: 1024 },
    tabs: { mode: "auto", inWindowMax: null, columnsMax: 3, perWindowMax: null }, headless: { max: 2, memMB: null, merge: "session" }, heavy: { cap: "none" },
  } as unknown as Config;
};
/** A stdin that the test writes lines to. */
function channel() {
  const q: string[] = [];
  let wake: (() => void) | null = null, closed = false;
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  const it: AsyncIterable<string> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (q.length) yield q.shift()!;
        if (closed) return;
        await new Promise<void>((r) => (wake = r));
      }
    },
  };
  return { it, send: (s: string) => (q.push(s), poke()), close: () => ((closed = true), poke()) };
}
type Run = { lines: TurnLine[]; said: string[]; done: Promise<number>; c: Config; o: RunOptions };
function start(c: Config, o: Partial<RunOptions>, input: AsyncIterable<string> | null, d?: OrchDeps): Run {
  const lines: TurnLine[] = [], said: string[] = [];
  const full: RunOptions = {
    name: "orchestrator", stdin: true, wait: null, everyMs: 5000, rebase: false, events: null, handoverAt: 100_000, gate: false, gateWaitMs: 0,
    fresh: false, signals: false, out: (l) => lines.push(JSON.parse(l)), say: (l) => said.push(l), ...o,
  };
  return { lines, said, c, o: full, done: runOrchestrator(c, full, input, d) };
}
const stop = (r: Run) => writeFileSync(join(orchestratorDir(r.c, r.o.name), "stop"), "test\n");

describe("pieces", () => {
  test("the context of the last model call, from a transcript; the answer of a turn", () => {
    const a = (u: object, more: object = {}) => JSON.stringify({ type: "assistant", message: { model: "m", content: [{ type: "text", text: "x" }], usage: u }, ...more });
    const t = [a({ input_tokens: 5, output_tokens: 5 }), a({ input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 40_000, output_tokens: 7 }),
      JSON.stringify({ type: "assistant", message: { model: "<synthetic>", content: [], usage: { input_tokens: 0 } } }), '{"type":"user"'].join("\n");
    expect(contextTokens(t)).toBe(40_110);
    expect(contextTokens(a({ input_tokens: 9 }, { isSidechain: true }))).toBeNull();
    expect(contextTokens("")).toBeNull();
    expect(turnAnswer('{"type":"assistant","message":{"content":[{"type":"text","text":"half"}]}}\n{"type":"result","subtype":"success","is_error":false,"result":"done T-1"}')).toEqual({ text: "done T-1", isError: false });
    expect(turnAnswer('{"type":"result","subtype":"error_max_turns","is_error":false}')).toEqual({ text: "", isError: true });
    expect(turnAnswer('{"type":"assistant","message":{"content":[{"type":"text","text":"cut off"}]}}')).toEqual({ text: "cut off", isError: false });
    expect(turnAnswer("")).toBeNull();
    expect([parseTokens("120000"), parseTokens("120k"), parseTokens("1.5m")]).toEqual([120_000, 120_000, 1_500_000]);
    expect(() => parseTokens("lots")).toThrow(VixError);
  });

  test("the first prompt: the skill with its headless section and the goal, or --prompt-file; a hand-over note; an event", () => {
    const c = config();
    const s = skillText("ship the soup");
    expect([s.startsWith("# VixTab orchestrator"), s.includes("$ARGUMENTS"), s.includes("vixtab-managed"), s.includes("ship the soup"), s.includes("## 6. Headless orchestrator")]).toEqual([true, false, false, true, true]);
    const p = orchestratorPrompt(c, "orchestrator", { prompt: "ship the soup" });
    expect(p).toMatch(/^You are the VixTab orchestrator of this repository \(board: .*\), running headless/);
    const f = join(c.home, "prompt.md");
    writeFileSync(f, "My own orchestrator prompt.\n");
    const h = orchestratorPrompt(c, "orchestrator", { promptFile: f, prompt: "goal" }, { from: "sid-1", note: "NOTE: T-001 runs" });
    expect(h).toBe("My own orchestrator prompt.\n\ngoal\n\n## Hand-over note\n\nThe previous orchestrator session (sid-1) handed over to you. Continue from this note; do not dispatch again what it lists as dispatched or running.\n\nNOTE: T-001 runs\n");
    expect(eventPrompt({ source: "wait", event: "done T-001", at: 0 })).toBe("[wait] done T-001\n");
    expect(eventPrompt({ source: "stdin", event: "go", at: 0, interrupted: true })).toMatch(/^VixTab was stopped during this event's turn.*\n\[stdin\] go\n$/);
  });
});

describe("a run", () => {
  test("3 stdin lines: 3 resumed turns of one session; an event of vixtab events; no event for a minute: no turn; a large transcript: one hand-over and a new session", async () => {
    // The idle run starts first and gets nothing but an event of a type it does not take, for a minute.
    const ci = config(), idleIn = channel();
    const idle = start(ci, { name: "idle", events: ["ask", "done"] }, idleIn.it);
    await until("idle start", () => idle.lines.length === 1);
    const idleFrom = Date.now();
    emitEvent(ci, "claimed", "T-009", { session: "someone" });

    const c = config(), input = channel();
    const r = start(c, { events: ["ask", "done", "failed", "exit", "released"] }, input.it);
    await until("start", () => r.lines.length === 1);
    const first = r.lines[0], sid = first.session_id;
    expect(first).toEqual({ seq: 1, event: null, answer: expect.stringMatching(/^answer: /), kind: "start", session_id: sid, context_tokens: 1000 });
    expect(sid).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls(sid)[0].args).toEqual(expect.arrayContaining(["-p", "--session-id", sid, "--output-format", "stream-json", "--verbose", "-n", "TS-orchestrator"]));
    expect(calls(sid)[0].prompt).toContain("## 6. Headless orchestrator");
    expect([calls(sid)[0].orchestrator, calls(sid)[0].headless]).toEqual(["orchestrator", null]);

    for (const l of ["split job 42", "route the question of T-003", "wait for job 7"]) input.send(`${l}\n`);
    await until("3 turns", () => r.lines.length === 4);
    expect(r.lines.slice(1).map((l) => [l.seq, l.kind, l.source, l.event, l.answer, l.session_id])).toEqual([
      [2, "event", "stdin", "split job 42", "answer: [stdin] split job 42", sid],
      [3, "event", "stdin", "route the question of T-003", "answer: [stdin] route the question of T-003", sid],
      [4, "event", "stdin", "wait for job 7", "answer: [stdin] wait for job 7", sid],
    ]);
    const resumed = calls(sid).slice(1);
    expect(resumed.map((x) => [x.resume, x.args[x.args.indexOf("--resume") + 1], x.prompt])).toEqual([
      [true, sid, "[stdin] split job 42\n"], [true, sid, "[stdin] route the question of T-003\n"], [true, sid, "[stdin] wait for job 7\n"],
    ]);

    // vixtab events: a "done" is a turn, a "claimed" is not (not in --events).
    emitEvent(c, "claimed", "T-001", { session: "x" });
    const done = emitEvent(c, "done", "T-001", { session: "x" })!;
    await until("events turn", () => r.lines.length === 5);
    expect(r.lines[4]).toMatchObject({ seq: 5, kind: "event", source: "events", event: `${done.seq} ${done.at} done T-001 session=x`, session_id: sid });

    // A turn whose transcript says the context is large: the note, then a new session from it.
    input.send("CONTEXT=500000\n");
    await until("hand-over", () => r.lines.length === 8);
    const [big, note, fresh] = r.lines.slice(5);
    expect([big.kind, big.context_tokens, note.kind, note.answer, note.session_id, fresh.kind, fresh.handover_from]).toEqual(["event", 500_000, "handover", "NOTE: T-001 runs headless; T-002 waits for it", sid, "start", sid]);
    expect(fresh.session_id).not.toBe(sid);
    expect(calls(fresh.session_id)[0].prompt).toMatch(/## Hand-over note\n\nThe previous orchestrator session \(.+\) handed over to you[\s\S]*NOTE: T-001 runs headless/);
    expect(readFileSync(join(orchestratorDir(c, "orchestrator"), "handover-1.md"), "utf8")).toBe("NOTE: T-001 runs headless; T-002 waits for it\n");
    input.send("after the hand-over\n");
    await until("next turn", () => r.lines.length === 9);
    expect(r.lines[8]).toMatchObject({ seq: 9, kind: "event", session_id: fresh.session_id });
    expect(calls(fresh.session_id).at(-1)!.resume).toBe(true);
    const st = readState(orchestratorDir(c, "orchestrator"))!;
    expect([st.sessionId, st.sessions, st.seq, st.handovers, st.pending.length]).toEqual([fresh.session_id, [sid, fresh.session_id], 9, 1, 0]);
    expect(readFileSync(join(orchestratorDir(c, "orchestrator"), "turns.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    stop(r);
    expect(await r.done).toBe(0);

    // A minute without an event of its types: the idle run made its first turn only.
    await sleep(Math.max(0, 60_000 - (Date.now() - idleFrom)));
    expect([idle.lines.length, calls(idle.lines[0].session_id).length]).toEqual([1, 1]);
    idleIn.close();
    stop(idle);
    expect(await idle.done).toBe(0);
  }, LIMIT);

  test("stopped during a turn: claude is stopped, the event stays queued; the next run goes on with the same session and sends it again", async () => {
    const c = config(), input = channel();
    const r = start(c, {}, input.it);
    await until("start", () => r.lines.length === 1);
    const sid = r.lines[0].session_id;
    input.send("SLEEP=60000 long work\n");
    await until("the long turn runs", () => calls(sid).length === 2);
    const pid = calls(sid)[1].pid;
    stop(r);
    expect(await r.done).toBe(0);
    await until("claude stopped", () => !alive(pid));
    let st = readState(orchestratorDir(c, "orchestrator"))!;
    expect([r.lines.length, st.pending.map((p) => [p.event, p.interrupted])]).toEqual([1, [["SLEEP=60000 long work", true]]]);
    expect(r.said.at(-1)).toMatch(/^stopped after turn 1 \(1 event\(s\) queued for the next run\)$/);

    // Again: no first turn (same session), the queued event first, then the run ends with its stdin.
    const again = channel();
    again.close();
    const r2 = start(c, {}, again.it);
    expect(await r2.done).toBe(0);
    expect(r2.lines.map((l) => [l.seq, l.kind, l.event, l.session_id])).toEqual([[2, "event", "SLEEP=60000 long work", sid]]);
    expect(calls(sid).at(-1)!.prompt).toMatch(/^VixTab was stopped during this event's turn.*\n\[stdin\] SLEEP=60000 long work\n$/);
    st = readState(orchestratorDir(c, "orchestrator"))!;
    expect([st.pending.length, st.seq]).toEqual([0, 2]);
    // --new: a new session.
    const r3 = start(c, { fresh: true }, null);
    expect(await r3.done).toBe(0);
    expect([r3.lines.length, r3.lines[0].kind, r3.lines[0].seq, r3.lines[0].session_id === sid]).toEqual([1, "start", 3, false]);
  }, LIMIT);

  test("one run per name (exit 5); a turn that starts no session ends the run (exit 3) and keeps its event", async () => {
    const c = config(), input = channel();
    const r = start(c, {}, input.it);
    await until("start", () => r.lines.length === 1);
    let code = 0;
    try {
      await runOrchestrator(c, { ...r.o, out: () => {}, say: () => {} }, null);
    } catch (e) {
      code = (e as VixError).code;
    }
    expect(code).toBe(5);
    input.send("NOSTART\n");
    expect(await r.done).toBe(3);
    expect(r.said.some((l) => /turn 2: claude did not start a session \(exit 1\):\nfake claude: no conversation found/.test(l))).toBe(true);
    expect(readState(orchestratorDir(c, "orchestrator"))!.pending.map((p) => p.event)).toEqual(["NOSTART"]);
  }, LIMIT);

  test.skipIf(!IS_WIN)("a claude that crashed in a turn is named", async () => {
    const input = channel(), r = start(config(), {}, input.it);
    await until("start", () => r.lines.length === 1);
    input.send("CRASH\n");
    expect(await r.done).toBe(3);
    expect(r.said).toContainEqual(expect.stringMatching(/^turn 2: vixtab: \S+ ended with 0xC0000005 \(.+\): exit 139$/));
    expect(r.said).toContainEqual(expect.stringMatching(/^turn 2: claude did not start a session \(exit 139\)/));
  }, LIMIT);

  test("the gate: no turn at the usage limit until it resets; a turn that stops at the limit goes on once; a closed resource gate delays a turn, then it runs", async () => {
    const c = config(), input = channel();
    // The usage limit once, then RAM stays high (sessions.max and headless.max are not the orchestrator's).
    const gates = [["usage: 5-hour session 97 % ≥ 96 %"]];
    const waits: (number[] | undefined)[] = [];
    const d: OrchDeps = {
      gate: async () => ({ line: "test", missing: gates.shift() ?? ["sessions 9 ≥ max 2", "RAM 95 % > 92 %", "headless runs 3 ≥ max 2"] }),
      waitUsage: async (o) => (waits.push(o.seed), "below the limit (test)"),
    };
    const r = start(c, { gate: true, gateWaitMs: 300, gatePollMs: 50 }, input.it, d);
    await until("start", () => r.lines.length === 1);
    expect(waits).toEqual([undefined]); // the usage limit before the first turn
    expect(r.said.some((l) => /^resource gate closed \(RAM 95 % > 92 %\) — the turn waits up to/.test(l))).toBe(true); // sessions.max does not count
    expect(r.said.some((l) => /^resource gate still closed \(RAM 95 % > 92 %\): the turn runs anyway/.test(l))).toBe(true);
    const sid = r.lines[0].session_id;
    input.send("USAGE stop here\n");
    await until("usage turn", () => r.lines.length === 2);
    expect(waits.length).toBe(2);
    expect(waits[1]![0]).toBeGreaterThan(Date.now() - 60_000); // the reset time claude gave
    expect(r.lines[1]).toMatchObject({ seq: 2, kind: "event", event: "USAGE stop here", session_id: sid, answer: "answer: You stopped at the Claude usage limit; it has reset now. Continue where you stopped: finish handling [stdin] USAGE stop here." });
    expect(r.lines[1].error).toBeUndefined();
    expect(calls(sid).slice(-2).map((x) => x.resume)).toEqual([true, true]);
    input.close();
    expect(await r.done).toBe(0);
  }, LIMIT);
});

describe("cli", () => {
  const cli = join(import.meta.dir, "..", "src", "cli.ts");
  writeFileSync(join(root, "empty.gitconfig"), "");
  const env = (): Record<string, string> => {
    const e: Record<string, string> = {
      ...(process.env as Record<string, string>),
      GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1", CLAUDE_CONFIG_DIR: join(root, "claude-cli"),
      VIXTAB_PREFS: join(root, "prefs", "config.json"), VIXTAB_CLAUDE_BIN: fake, VIXTAB_USAGE_LIMIT: "100", VIXTAB_CACHE_DIR: join(root, "cache-cli"),
    };
    for (const k of ["VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_HEADLESS"]) delete e[k];
    return e;
  };
  const sh = (cmd: string[], cwd: string) => {
    const r = Bun.spawnSync(cmd, { cwd, env: env(), stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const git = gitWith({ env: () => env() });
  const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
  const project = (name: string) => {
    const dir = join(root, name), P = join(dir, "project");
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(dir, "clone", "-q", "origin.git", "project");
    git(P, "checkout", "-q", "-B", "main");
    git(P, "config", "user.name", "Test");
    git(P, "config", "user.email", "test@example.invalid");
    writeFileSync(join(P, "README.md"), "# Demo\n");
    git(P, "add", "README.md");
    git(P, "commit", "-q", "-m", "initial");
    git(P, "push", "-q", "-u", "origin", "main");
    expect(vt(P, "init").code).toBe(0);
    return P;
  };
  /** The runner as its own process: its stdout lines as they come. */
  function runner(P: string, ...a: string[]) {
    const p = Bun.spawn([process.execPath, cli, "orchestrator", "run", "--headless", "--no-gate", ...a], { cwd: P, env: env(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const lines: TurnLine[] = [];
    let err = "";
    void (async () => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const ch of p.stdout as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(ch, { stream: true });
        for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) if (buf.slice(0, i).trim()) lines.push(JSON.parse(buf.slice(0, i)));
      }
    })();
    void (async () => {
      for await (const ch of p.stderr as unknown as AsyncIterable<Uint8Array>) err += new TextDecoder().decode(ch);
    })();
    return { p, lines, err: () => err, send: (l: string) => (p.stdin.write(`${l}\n`), p.stdin.flush()) };
  }

  test("orchestrator run --headless: stdin lines and vixtab wait events are turns, JSON lines on stdout; status; stop", async () => {
    const P = project("cli");
    expect(vt(P, "ticket", "new", "Soup").code).toBe(0);
    const r = runner(P, "--wait", "--every", "5", "--no-rebase");
    await until("start", () => r.lines.length === 1);
    const sid = r.lines[0].session_id;
    r.send("split job 42");
    await until("stdin turn", () => r.lines.length === 2);
    expect(r.lines[1]).toMatchObject({ seq: 2, event: "split job 42", source: "stdin", kind: "event", session_id: sid });
    // A question on the board is a wait event: ask T-001 #1.
    expect(vt(P, "ticket", "claim", "T-001", "--as", "someone").code).toBe(0);
    expect(vt(P, "ticket", "ask", "T-001", "Which soup?").code).toBe(0);
    await until("wait turn", () => r.lines.length === 3);
    expect(r.lines[2]).toMatchObject({ seq: 3, event: "ask T-001 #1", source: "wait", kind: "event", session_id: sid, answer: "answer: [wait] ask T-001 #1" });
    const s = vt(P, "orchestrator", "status");
    expect(s.out).toMatch(/^orchestrator orchestrator: running \(pid \d+\)\nsession \S+ · turns 3 · hand-overs 0 · context 1000 tokens · queued 0 · last turn /);
    expect(printed(vt(P, "orchestrator", "status", "--json"))).toMatchObject({ running: true, state: { sessionId: sid, seq: 3 } });
    expect(vt(P, "orchestrator", "run", "--headless", "--no-gate", "--no-stdin").code).toBe(5); // one run per name
    const st = vt(P, "orchestrator", "stop");
    expect([st.code, /^Stopped the orchestrator orchestrator \(pid \d+\)\./.test(st.out)]).toEqual([0, true]);
    expect(await r.p.exited).toBe(0);
    expect(r.err()).toMatch(/stopped after turn 3\n$/);
    expect(vt(P, "orchestrator", "status").out).toMatch(/^orchestrator orchestrator: not running\n/);
    expect(vt(P, "orchestrator", "run").code).toBe(2); // --headless only
  }, LIMIT);

  test.skipIf(IS_WIN)("SIGTERM stops a run cleanly", async () => {
    const P = project("cli-term");
    const r = runner(P);
    await until("start", () => r.lines.length === 1);
    r.p.kill("SIGTERM");
    expect(await r.p.exited).toBe(0);
    expect(r.err()).toMatch(/stop requested: stopping[\s\S]*stopped after turn 1\n$/);
  }, LIMIT);
});
