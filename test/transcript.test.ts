// session import: a Claude Code transcript from another machine becomes a session of a folder here (sample with fake content).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcriptPath } from "../src/core/claude.ts";
import { SAMPLE, SAMPLE_ANSWER, importTranscript, readTranscript, sampleTranscript } from "../src/core/transcript.ts";
import { VixError, native } from "../src/core/util.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-transcript-"));
const folder = join(root, "work", "app");
mkdirSync(folder, { recursive: true });
const before = process.env.CLAUDE_CONFIG_DIR;
beforeAll(() => void (process.env.CLAUDE_CONFIG_DIR = join(root, "claude")));
afterAll(() => {
  if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = before;
  rmSync(root, { recursive: true, force: true });
});
const linesOf = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const codeOf = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e instanceof VixError ? e.code : -1;
  }
  return 0;
};

describe("session import", () => {
  test("rewrites sessionId, cwd and the title, keeps the conversation and its links, lands at transcriptPath", () => {
    const r = importTranscript(sampleTranscript(), folder, "APP-JOB-1");
    expect(r.file).toBe(transcriptPath(folder, r.id));
    expect(r).toMatchObject({ model: "claude-sonnet-5-5", fromId: SAMPLE.id, fromCwd: SAMPLE.cwd, label: "APP-JOB-1" });
    const L = linesOf(r.file);
    const text = readFileSync(r.file, "utf8");
    expect(text).not.toContain(SAMPLE.id);
    expect(text).not.toContain(`"cwd":"${SAMPLE.cwd}"`);
    expect(text).not.toContain("RUN-JOB-1");
    for (const l of L) if ("sessionId" in l) expect(l.sessionId).toBe(r.id);
    for (const l of L) if ("cwd" in l) expect(l.cwd).toBe(native(folder));
    // A runner's claude -p session (entrypoint sdk-cli, a daemon sessionKind) is not listed by the VS Code panel: rewritten.
    expect(sampleTranscript()).toContain('"entrypoint":"sdk-cli"');
    expect(text).not.toContain("sdk-cli");
    expect(text).not.toContain("sessionKind");
    for (const l of L) if (typeof l.uuid === "string") expect(l.entrypoint).toBe("cli");
    // The title first and last, as /rename leaves it.
    expect(L.slice(0, 2)).toEqual([{ type: "custom-title", customTitle: "APP-JOB-1", sessionId: r.id }, { type: "agent-name", agentName: "APP-JOB-1", sessionId: r.id }]);
    expect(L.slice(-2)).toEqual(L.slice(0, 2));
    // The conversation in its order, every line with a new uuid, the parent links kept.
    const chain = L.filter((l) => typeof l.uuid === "string");
    expect(chain.map((l) => `${l.type}${l.message?.content?.[0]?.type ? `/${l.message.content[0].type}` : ""}`)).toEqual([
      "user", "attachment", "assistant/thinking", "assistant/tool_use", "user/tool_result", "assistant/text", "system",
    ]);
    expect(chain.some((l) => l.uuid.startsWith("00000000-0000-4000-8000-"))).toBe(false);
    expect(chain[0].parentUuid).toBeNull();
    for (let i = 1; i < chain.length; i++) expect(chain[i].parentUuid).toBe(chain[i - 1].uuid);
    expect(chain[4].sourceToolAssistantUUID).toBe(chain[3].uuid);
    expect(chain[2].message.content[0].signature).toBe("c2FtcGxlLXNpZ25hdHVyZQ=="); // thinking blocks are kept as they are
    expect(chain[5].message.content[0].text).toBe(`${SAMPLE_ANSWER}.`);
    // This conversation's summary and last prompt follow the new uuids; another session's summary is left out.
    const summaries = L.filter((l) => l.type === "summary");
    expect(summaries).toEqual([{ type: "summary", summary: "Fixed the greeting", leafUuid: chain[5].uuid }]);
    expect(L.filter((l) => l.type === "last-prompt")).toEqual([{ type: "last-prompt", lastPrompt: "Fix the greeting in hello.txt.", leafUuid: chain[6].uuid, sessionId: r.id }]);
    // The other machine's metadata is left out.
    const types = new Set(L.map((l) => l.type));
    for (const t of ["session-owner", "api-request", "api-request-blob", "file-history-snapshot", "queue-operation", "mode", "permission-mode", "cost-state"]) expect(types.has(t)).toBe(false);
    expect(r.dropped).toMatchObject({ "session-owner": 1, "api-request": 1, "summary of another session": 1, "unreadable line": 1, title: 2 });
    expect(r.kept).toBe(chain.length + 2);
  });

  test("gzip in; 2 imports of one transcript share no uuid; a taken --id, a bad label and a file without messages are refused", () => {
    const gz = join(root, "job.jsonl.gz");
    writeFileSync(gz, Bun.gzipSync(new TextEncoder().encode(sampleTranscript())));
    const id = crypto.randomUUID();
    const a = importTranscript(readTranscript(gz), folder, "APP-JOB-2", id);
    expect(a.id).toBe(id);
    const b = importTranscript(readTranscript(gz), folder, "APP-JOB-2");
    const uuids = (f: string) => new Set(linesOf(f).flatMap((l) => (typeof l.uuid === "string" ? [l.uuid] : [])));
    const ua = uuids(a.file);
    expect(ua.size).toBe(7);
    expect([...uuids(b.file)].some((u) => ua.has(u))).toBe(false);
    expect(codeOf(() => importTranscript(sampleTranscript(), folder, "APP-JOB-2", id))).toBe(5);
    expect(codeOf(() => importTranscript(sampleTranscript(), folder, "two\nlines"))).toBe(2);
    expect(codeOf(() => importTranscript(sampleTranscript(), folder, "X", "not-a-uuid"))).toBe(2);
    expect(codeOf(() => importTranscript('{"type":"summary","summary":"x","leafUuid":"y"}\n', folder, "X"))).toBe(2);
  });

  test("the CLI prints session=<uuid> and what it left out", () => {
    const file = join(root, "plain.jsonl");
    writeFileSync(file, sampleTranscript());
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "session", "import", file, "--cwd", folder, "--label", "APP-JOB-3"], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, "claude") },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(r.stderr.toString()).toBe("");
    expect(r.exitCode).toBe(0);
    const out = r.stdout.toString();
    const m = /^session=([0-9a-f-]{36}) file=(.+) model=claude-sonnet-5-5 lines=9$/m.exec(out);
    expect(m).not.toBeNull();
    expect(linesOf(m![2])[0]).toEqual({ type: "custom-title", customTitle: "APP-JOB-3", sessionId: m![1] });
    expect(out).toContain(`from: session ${SAMPLE.id} in ${SAMPLE.cwd} — left out: `);
    expect(out).toContain("1 session-owner");
    const usage = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "session", "import", file], { stdout: "pipe", stderr: "pipe" });
    expect(usage.exitCode).toBe(2);
  }, LIMIT);
});
