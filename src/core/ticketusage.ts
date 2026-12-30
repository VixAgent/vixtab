// vixtab ticket usage: the tokens of every session that worked on a ticket, and their table.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type SessionEntry, type Tokens, addTokens, messageTokens, noTokens, registry, resultTokens, transcriptPath, transcriptTokens } from "./claude.ts";
import { type Config, labelName } from "./config.ts";
import { runsOf } from "./headless-runs.ts";
import { type TabEvent, readTabLog } from "./tabs.ts";
import { isInside } from "./util.ts";

/** One session of a ticket and its tokens. source: where they were read (null: nothing found). */
export type SessionUsage = Tokens & {
  label: string; kind: "tab" | "headless"; sessionId: string | null; source: "transcript" | "result" | "stream" | null; subagents: number;
  /** Headless: the run's number (a resumed session has one run per resume, each with its own result line). */
  run?: number;
};
export type TicketUsage = { ticket: string; sessions: SessionUsage[]; total: Tokens };

/**
 * The tokens of every session of a ticket: each of its headless runs (<home>/headless/<id>/<run>/: the stream's result line,
 * else its assistant messages while it runs or when it stopped before one), and each tab session labeled with the ticket that VixTab
 * opened (tab log) or that runs now (session registry), from its transcript and its sub-agents' transcripts. A session's cwd
 * must be in the repository or in <home> (its worktrees), so another project's tab with the same label is never counted.
 */
export function ticketUsage(c: Config, id: string, o: { tabLog?: TabEvent[]; sessions?: SessionEntry[] } = {}): TicketUsage {
  const out: SessionUsage[] = [];
  const runs = runsOf(c, id);
  for (const run of runs) {
    const text = (() => {
      try {
        return readFileSync(join(run.dir, "stream.jsonl"), "utf8");
      } catch {
        return null;
      }
    })();
    const result = text === null ? null : resultTokens(text);
    const tokens = result ?? (text === null ? noTokens() : messageTokens(text));
    out.push({ label: run.meta.label, kind: "headless", sessionId: run.sessionId, source: result ? "result" : text === null ? null : "stream", subagents: 0, run: run.run, ...tokens });
  }
  const ours = (label: unknown, cwd: unknown) =>
    typeof label === "string" && typeof cwd === "string" && labelName(c, label) === id && (isInside(cwd, c.repo) || isInside(cwd, c.home));
  const tabs = new Map<string, { label: string; cwd: string }>();
  for (const e of o.tabLog ?? readTabLog()) if (e.ev === "open" && e.sessionId && ours(e.label, e.cwd)) tabs.set(e.sessionId, { label: e.label, cwd: e.cwd });
  for (const s of o.sessions ?? registry()) if (s.sessionId && ours(s.name, s.cwd) && !tabs.has(s.sessionId)) tabs.set(s.sessionId, { label: s.name!, cwd: s.cwd });
  for (const run of runs) if (run.sessionId) tabs.delete(run.sessionId);
  for (const [sessionId, t] of tabs) {
    const r = transcriptTokens(transcriptPath(t.cwd, sessionId));
    out.push({ label: t.label, kind: "tab", sessionId, source: r.found ? "transcript" : null, subagents: r.subagents, ...r.tokens });
  }
  const total = out.reduce((s: Tokens, x) => addTokens(s, { input: x.input, output: x.output, cacheCreation: x.cacheCreation, cacheRead: x.cacheRead, turns: x.turns }), noTokens());
  return { ticket: id, sessions: out, total };
}

export function formatUsage(u: TicketUsage): string {
  if (!u.sessions.length) return `${u.ticket}: no sessions found (no headless run, no tab of this ticket in the tab log or running)`;
  const num = (x: number) => x.toLocaleString("en-US");
  const cols = ["input", "output", "cacheCreation", "cacheRead", "turns"] as const;
  const head = ["Input", "Output", "Cache write", "Cache read", "Turns"];
  const rows = [
    ...u.sessions.map((s) => [
      `${s.label} ${s.kind}${s.run ? ` run ${s.run}` : ""} ${s.sessionId?.slice(0, 8) ?? "?"}${s.subagents ? ` +${s.subagents} sub-agent(s)` : ""}${s.source ? "" : " (no transcript)"}`,
      ...cols.map((k) => num(s[k])),
    ]),
    ["Total", ...cols.map((k) => num(u.total[k]))],
  ];
  const w0 = Math.max(7, ...rows.map((r) => r[0].length));
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i + 1].length)));
  const line = (r: string[]) => [r[0].padEnd(w0), ...r.slice(1).map((x, i) => x.padStart(w[i]))].join("  ");
  return [line(["Session", ...head]), ...rows.map(line)].join("\n");
}
