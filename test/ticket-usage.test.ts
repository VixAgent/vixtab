// vixtab ticket usage: token counts of a ticket's sessions from sample transcripts (a sub-agent's included) and a headless
// run's stream.jsonl. Counts only: no text of the samples may reach the output.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatUsage, ticketUsage } from "../src/core/ticketusage.ts";
import { messageTokens, resultTokens, transcriptPath, transcriptTokens } from "../src/core/claude.ts";
import type { Config } from "../src/core/config.ts";
import type { TabEvent } from "../src/core/tabs.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-ticket-usage-"));
const repo = join(root, "repo"), home = join(root, "repo.vixtab");
const c = { repo, home, sessionPrefix: "VE" } as Config;
const SECRET = "do-not-print-this-text";
let oldDir: string | undefined;

const usage = (i: number, o: number, cw: number, cr: number) => ({ input_tokens: i, output_tokens: o, cache_creation_input_tokens: cw, cache_read_input_tokens: cr });
const assistant = (id: string | null, u: object, model = "claude-sonnet-5-5") =>
  JSON.stringify({ type: "assistant", message: { ...(id ? { id } : {}), model, role: "assistant", content: [{ type: "text", text: SECRET }], usage: u } });
const user = JSON.stringify({ type: "user", message: { role: "user", content: SECRET } });
const lines = (...l: string[]) => l.join("\n") + "\n";

// Main transcript: msg_a written as 2 lines (2 content blocks, same usage), msg_b, a synthetic error message (not counted).
const MAIN = lines(user, assistant("msg_a", usage(10, 100, 1000, 0)), assistant("msg_a", usage(10, 100, 1000, 0)), user,
  assistant("msg_b", usage(2, 50, 200, 1000)), assistant("msg_x", usage(0, 0, 0, 0), "<synthetic>"), '{"type":"assistant","message":{"usa');
// Its sub-agent: 1 response.
const SUB = lines(user, assistant("msg_s", usage(3, 30, 300, 3000)));
// Headless stream: assistant lines and the result line with the conversation's usage.
const STREAM = lines(
  JSON.stringify({ type: "system", subtype: "init", session_id: "run-1" }),
  assistant("msg_h", usage(1, 1, 1, 1)),
  JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 4, result: SECRET, usage: usage(7, 70, 700, 7000) }),
);

const tabSession = "11111111-aaaa-4bbb-8ccc-000000000001";
const wt = join(home, "wt-T-001");
beforeAll(() => {
  oldDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  const t = transcriptPath(wt, tabSession);
  mkdirSync(join(t.replace(/\.jsonl$/, ""), "subagents"), { recursive: true });
  writeFileSync(t, MAIN);
  writeFileSync(join(t.replace(/\.jsonl$/, ""), "subagents", "agent-1.jsonl"), SUB);
  writeFileSync(join(t.replace(/\.jsonl$/, ""), "subagents", "agent-1.meta.json"), "{}");
  const run = join(home, "headless", "T-001");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "run.json"), JSON.stringify({ name: "T-001", label: "VE-T-001", cwd: repo, model: null, at: Date.now() - 3_600_000, host: "h", sessionId: "run-1", argv: [] }));
  writeFileSync(join(run, "session_id"), "run-1");
  writeFileSync(join(run, "stream.jsonl"), STREAM);
  writeFileSync(join(run, "exit"), JSON.stringify({ code: 0, reason: "exited", at: Date.now() }));
});
afterAll(() => {
  if (oldDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = oldDir;
  rmSync(root, { recursive: true, force: true });
});

describe("token counts", () => {
  test("a transcript: each message once, no synthetic messages, a half-written line skipped", () => {
    expect(messageTokens(MAIN)).toEqual({ input: 12, output: 150, cacheCreation: 1200, cacheRead: 1000, turns: 2 });
  });
  test("messages without an id are each counted", () => {
    expect(messageTokens(lines(assistant(null, usage(1, 2, 3, 4)), assistant(null, usage(1, 2, 3, 4)))).turns).toBe(2);
  });
  test("the result line of a stream, with num_turns", () => {
    expect(resultTokens(STREAM)).toEqual({ input: 7, output: 70, cacheCreation: 700, cacheRead: 7000, turns: 4 });
    expect(resultTokens(lines(user))).toBeNull();
  });
  test("a transcript plus its sub-agents", () => {
    const r = transcriptTokens(transcriptPath(wt, tabSession));
    expect(r).toEqual({ found: true, subagents: 1, tokens: { input: 15, output: 180, cacheCreation: 1500, cacheRead: 4000, turns: 3 } });
    expect(transcriptTokens(join(root, "none.jsonl")).found).toBe(false);
  });
});

describe("ticket usage", () => {
  const open = (label: string, sessionId: string, cwd: string): TabEvent => ({ ev: "open", at: 1, label, sessionId, pid: 1, cwd, window: 0, model: null });
  const log: TabEvent[] = [
    open("VE-T-001", tabSession, wt),
    open("VE-T-001", tabSession, wt), // opened twice: counted once
    open("VE-T-001", "other-project-session", join(root, "elsewhere")), // same label, another project
    open("VE-T-002", "22222222-aaaa-4bbb-8ccc-000000000002", repo),
  ];
  test("the headless run and the tab, per session and in total", () => {
    const u = ticketUsage(c, "T-001", { tabLog: log, sessions: [] });
    expect(u.sessions.map((s) => [s.kind, s.label, s.sessionId, s.source, s.subagents])).toEqual([
      ["headless", "VE-T-001", "run-1", "result", 0],
      ["tab", "VE-T-001", tabSession, "transcript", 1],
    ]);
    expect(u.total).toEqual({ input: 22, output: 250, cacheCreation: 2200, cacheRead: 11000, turns: 7 });
  });
  test("a resumed headless session: every run counts, each with its own result line", () => {
    for (const k of [1, 2]) {
      const run = join(home, "headless", "T-003", String(k));
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, "run.json"), JSON.stringify({ name: "T-003", label: "VE-T-003", cwd: repo, model: null, at: Date.now() - 3_600_000 + k, host: "h", sessionId: "run-3", argv: [], run: k }));
      writeFileSync(join(run, "session_id"), "run-3");
      writeFileSync(join(run, "stream.jsonl"), STREAM);
      writeFileSync(join(run, "exit"), JSON.stringify({ code: 0, reason: "exited", at: Date.now() }));
    }
    const u = ticketUsage(c, "T-003", { tabLog: [], sessions: [] });
    expect(u.sessions.map((s) => [s.kind, s.run, s.sessionId, s.source])).toEqual([["headless", 1, "run-3", "result"], ["headless", 2, "run-3", "result"]]);
    expect(u.total).toEqual({ input: 14, output: 140, cacheCreation: 1400, cacheRead: 14000, turns: 8 });
    expect(formatUsage(u)).toContain("VE-T-003 headless run 2 run-3");
  });
  test("a running session from the registry; a missing transcript gives zeros and source null", () => {
    const u = ticketUsage(c, "T-002", { tabLog: [], sessions: [{ pid: 1, sessionId: "33333333-aaaa-4bbb-8ccc-000000000003", cwd: repo, name: "VE-T-002" }] });
    expect(u.sessions).toEqual([{ label: "VE-T-002", kind: "tab", sessionId: "33333333-aaaa-4bbb-8ccc-000000000003", source: null, subagents: 0, input: 0, output: 0, cacheCreation: 0, cacheRead: 0, turns: 0 }]);
  });
  test("the text and JSON outputs carry counts only", () => {
    const u = ticketUsage(c, "T-001", { tabLog: log, sessions: [] });
    const text = formatUsage(u), json = JSON.stringify(u);
    expect(text).toContain("Total");
    expect(text).toContain("11,000");
    expect(text + json).not.toContain(SECRET);
    expect(formatUsage(ticketUsage(c, "T-009", { tabLog: [], sessions: [] }))).toContain("no sessions found");
  });
});
