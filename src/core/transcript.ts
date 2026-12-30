// Importing a Claude Code session transcript written on another machine (a job runner) so that this machine's Claude Code
// can resume it in a tab: `vixtab session import`, `vixtab remote open`, and the check `vixtab doctor` runs.
//
// The transcript format is NOT a public API of Claude Code. Everything that depends on it lives in this module. Checked with
// Claude Code 2.1.332 (Windows), the version below; `vixtab doctor` re-checks it whenever Claude Code changes version.
//
// What was found with 2.1.332:
// - A transcript is JSON lines in projects/<folder>/<session id>.jsonl. Conversation lines (user, assistant, system,
//   attachment, …) have a `uuid` and a `parentUuid`; Claude Code rebuilds the conversation by following `parentUuid` from the
//   last line. Every other line is metadata of the session: title (custom-title, agent-name, ai-title), account
//   (session-owner, hybrid-organization, bridge-session, history-suppression), the exact API requests sent (api-request,
//   api-request-blob, api-request-shape), file backups (file-history-*), costs, modes, queue operations, artifacts…
// - `claude --resume <id>` loads a transcript whose `session-owner` names another account and sends the next prompt under the
//   account that is logged in here. Earlier turns' thinking blocks are sent back as they are: one whose signature was altered
//   on purpose was accepted (claude-opus-5-5), so a signature made for another account's session is not a reason to strip
//   them. They are kept.
// - Claude Code reads the title from the custom-title line (the tab label), and `sessionId`/`cwd` from each line.
// - The VS Code extension's session list leaves out "programmatic" sessions: an `entrypoint` of sdk-cli, sdk-ts or sdk-py in
//   the first or last lines (what `claude -p` writes), or a `sessionKind` of daemon/daemon-worker. `claude-vscode.editor.open`
//   on a session that is not listed opens an empty conversation. `claude --resume <id>` does not filter.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CACHE } from "./bridge.ts";
import { type SessionEntry, ANSI, claudeDir, claudeVersion, cleanEnv, flat, projectDir, registry, transcriptPath } from "./claude.ts";
import type { Check } from "./headless.ts";
import { spawnOwn } from "./program.ts";
import { fail, native, nowIso, sleep, tidy, writeAtomic } from "./util.ts";

export const TRANSCRIPT_CHECKED_WITH = "2.1.332";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID.test(s);

/** The text of a transcript file: plain JSON lines, or gzip-compressed (by its first bytes, whatever its name). */
export function readTranscript(file: string): string {
  if (!existsSync(file)) fail(`no such file: ${native(file)}`, 2);
  return transcriptText(new Uint8Array(readFileSync(file)));
}
export function transcriptText(bytes: Uint8Array): string {
  let b = bytes;
  if (b[0] === 0x1f && b[1] === 0x8b) {
    try {
      b = Bun.gunzipSync(b as Uint8Array<ArrayBuffer>);
    } catch (e) {
      fail(`the transcript is not a valid gzip file (${e instanceof Error ? e.message : String(e)})`, 2);
    }
  }
  return new TextDecoder().decode(b).replace(/^\uFEFF/, "");
}

export type Imported = {
  id: string; file: string; label: string;
  /** Model of the last assistant message: Claude Code resumes on it. */
  model: string | null;
  /** The session id and folder on the machine it comes from. */
  fromId: string | null; fromCwd: string | null;
  kept: number;
  /** Lines left out, by reason. */
  dropped: Record<string, number>;
};

/** Lines whose type is replaced by the import's own (the title is the label). */
const TITLE_TYPES = new Set(["custom-title", "agent-name", "ai-title"]);
/** Model Claude Code records on the error messages it writes itself. */
const SYNTHETIC = "<synthetic>";
/** Fields that carry message content, never references to lines: not searched for uuids (they can be large). */
const CONTENT_FIELDS = new Set(["message", "toolUseResult", "attachment", "rendered", "content", "lastPrompt", "summary"]);

const isChain = (l: any) => typeof l?.uuid === "string" && "parentUuid" in l;
/** Entry points of sessions started without a terminal (claude -p, the Agent SDK): hidden from the VS Code session list. */
const PROGRAMMATIC = new Set(["sdk-cli", "sdk-ts", "sdk-py"]);

/** Every string of `v` that is a key of `map` replaced by its value (objects and arrays are copied, not changed in place). */
function remap(v: any, map: Map<string, string>): any {
  if (typeof v === "string") return map.get(v) ?? v;
  if (Array.isArray(v)) return v.map((x) => remap(x, map));
  if (v && typeof v === "object") {
    const o: any = {};
    for (const [k, x] of Object.entries(v)) o[k] = CONTENT_FIELDS.has(k) ? x : remap(x, map);
    return o;
  }
  return v;
}

/**
 * The transcript `text` as a session of `folder` on this machine, labeled `label`: written to transcriptPath(folder, id).
 *
 * - Kept, in their order: every conversation line, the summaries of this conversation and its last "last-prompt" line (which
 *   names the line the conversation ends on).
 * - Changed: `sessionId` (and `session_id`) is the new id on every line, `cwd` is `folder`, every line uuid is a new one (the
 *   references between lines follow), so importing the same transcript twice gives 2 independent sessions. An `entrypoint`
 *   of a session run without a terminal (sdk-cli, sdk-ts, sdk-py: what a runner's `claude -p` writes) becomes "cli" and
 *   `sessionKind` goes: the VS Code panel does not list such sessions, and a tab opens only a listed one.
 * - Added: a custom-title and an agent-name line with `label`, first and last (as /rename leaves them).
 * - Left out: lines that do not parse, summaries of other sessions (other projects'), and the metadata of the session on the
 *   other machine: its title, its account (session-owner…), the API requests it sent, its file backups (not on this
 *   machine), costs, modes and queue state. Claude Code writes its own when the session resumes here.
 */
export function importTranscript(text: string, folder: string, label: string, id: string = crypto.randomUUID()): Imported {
  if (!isUuid(id)) fail(`--id: not a UUID: ${id}`, 2);
  if (!label.trim() || /[\r\n\t]/.test(label) || [...label].length > 100) fail("--label: 1 to 100 characters on one line", 2);
  if (existsSync(transcriptPath(folder, id))) fail(`a session ${id} exists already (${native(transcriptPath(folder, id))}): pass another --id, or none`, 5);
  const dropped: Record<string, number> = {};
  const drop = (why: string) => (dropped[why] = (dropped[why] ?? 0) + 1);
  const rows: any[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      const l = JSON.parse(raw);
      if (l && typeof l === "object" && !Array.isArray(l)) rows.push(l);
      else drop("not a JSON object");
    } catch {
      drop("unreadable line");
    }
  }
  const map = new Map<string, string>();
  for (const l of rows) if (isChain(l) && !map.has(l.uuid)) map.set(l.uuid, crypto.randomUUID());
  if (!rows.some((l) => isChain(l) && (l.type === "user" || l.type === "assistant")))
    fail("not a Claude Code transcript: it has no user or assistant message", 2);

  const first = rows.find(isChain);
  const fromId = typeof first?.sessionId === "string" ? first.sessionId : null;
  const fromCwd = typeof first?.cwd === "string" ? first.cwd : null;
  const cwd = native(folder);
  const kept: any[] = [];
  let lastPrompt: any = null;
  for (const l of rows) {
    if (isChain(l)) kept.push(l);
    else if (l.type === "summary") typeof l.leafUuid === "string" && map.has(l.leafUuid) ? kept.push(l) : drop("summary of another session");
    else if (l.type === "last-prompt" && typeof l.leafUuid === "string" && map.has(l.leafUuid)) {
      if (lastPrompt) drop("last-prompt");
      lastPrompt = l;
    } else drop(TITLE_TYPES.has(l.type) ? "title" : typeof l.type === "string" ? l.type : "no type");
  }
  const fix = (l: any) => {
    const o = remap(l, map);
    if ("sessionId" in o) o.sessionId = id;
    if ("session_id" in o) o.session_id = id;
    if ("cwd" in o) o.cwd = cwd;
    // A runner's `claude -p` session is "sdk-cli": the VS Code panel lists no such session, so a tab could not open it.
    if (typeof o.entrypoint === "string" && PROGRAMMATIC.has(o.entrypoint)) o.entrypoint = "cli";
    delete o.sessionKind;
    return JSON.stringify(o);
  };
  const title = [JSON.stringify({ type: "custom-title", customTitle: label, sessionId: id }), JSON.stringify({ type: "agent-name", agentName: label, sessionId: id })];
  const out = [...title, ...kept.map(fix), ...(lastPrompt ? [fix(lastPrompt)] : []), ...title];
  let model: string | null = null;
  for (let i = kept.length - 1; i >= 0 && !model; i--) {
    const m = kept[i].type === "assistant" ? kept[i].message?.model : undefined;
    if (typeof m === "string" && m !== SYNTHETIC) model = m;
  }
  const file = join(projectDir(folder), `${id}.jsonl`);
  mkdirSync(projectDir(folder), { recursive: true });
  writeAtomic(file, out.join("\n") + "\n");
  return { id, file, label, model, fromId, fromCwd, kept: kept.length + (lastPrompt ? 1 : 0), dropped };
}

/** "12 api-request, 3 session-owner" — what an import left out, most first. */
export const droppedLine = (d: Record<string, number>) =>
  Object.entries(d)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n} ${k}`)
    .join(", ") || "nothing";

// ── A sample transcript (fake content), for the tests and for vixtab doctor ────────────────────────────────────────────────
/** The text of the sample's last answer: shown on the screen once the CLI has loaded the imported sample. */
export const SAMPLE_ANSWER = "vixtab-import-check: the greeting is fixed";
export const SAMPLE = { id: "0f6d2b8e-1c4a-4e5f-9a7b-3c2d1e0f9a8b", cwd: "/srv/runner/jobs/app", other: "77777777-7777-4777-8777-777777777777" };

/** A finished session as Claude Code 2.1.332 writes it on a runner: conversation lines and the metadata around them. */
export function sampleTranscript(): string {
  const s = SAMPLE.id;
  const base = { isSidechain: false, userType: "external", entrypoint: "sdk-cli", cwd: SAMPLE.cwd, sessionId: s, version: TRANSCRIPT_CHECKED_WITH, gitBranch: "job/hello-1" };
  const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const msg = (content: any[], stop: string | null) => ({
    model: "claude-sonnet-5-5", id: "msg_sample01", type: "message", role: "assistant", content, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 7 },
  });
  const at = (sec: number) => `2026-11-26T09:00:${String(sec).padStart(2, "0")}.000Z`;
  const lines: any[] = [
    { type: "custom-title", customTitle: "RUN-JOB-1", sessionId: s },
    { type: "agent-name", agentName: "RUN-JOB-1", sessionId: s },
    { type: "mode", mode: "normal", sessionId: s },
    { type: "permission-mode", permissionMode: "bypassPermissions", sessionId: s },
    { type: "session-owner", accountUuid: "11111111-1111-4111-8111-111111111111", organizationUuid: "22222222-2222-4222-8222-222222222222", sessionId: s },
    { type: "queue-operation", operation: "enqueue", timestamp: at(0), sessionId: s },
    { parentUuid: null, ...base, type: "user", message: { role: "user", content: "Fix the greeting in hello.txt." }, uuid: u(1), timestamp: at(1), promptId: "p1", sessionKind: "daemon-worker" },
    { parentUuid: u(1), ...base, type: "attachment", attachment: { type: "environment", snapshot: { workingDirectory: SAMPLE.cwd, platform: "linux" } }, uuid: u(2), timestamp: at(1) },
    { parentUuid: u(2), ...base, type: "assistant", message: msg([{ type: "thinking", thinking: "", signature: "c2FtcGxlLXNpZ25hdHVyZQ==" }], null), requestId: "req_sample01", uuid: u(3), timestamp: at(3) },
    { parentUuid: u(3), ...base, type: "assistant", message: msg([{ type: "tool_use", id: "toolu_sample01", name: "Bash", input: { command: "cat hello.txt" } }], "tool_use"), requestId: "req_sample01", uuid: u(4), timestamp: at(4) },
    { type: "api-request", sessionId: s, id: "r1", timestamp: at(4), params: { model: "claude-sonnet-5-5" } },
    { type: "api-request-blob", sessionId: s, hash: "abc", message: { role: "user", content: "…" } },
    { parentUuid: u(4), ...base, type: "user", message: { role: "user", content: [{ tool_use_id: "toolu_sample01", type: "tool_result", content: "helo world" }] }, toolUseResult: { stdout: "helo world", stderr: "" }, sourceToolAssistantUUID: u(4), uuid: u(5), timestamp: at(5) },
    { type: "file-history-snapshot", messageId: u(1), snapshot: { messageId: u(1), trackedFileBackups: {}, timestamp: at(5) }, isSnapshotUpdate: false },
    { parentUuid: u(5), ...base, type: "assistant", message: msg([{ type: "text", text: `${SAMPLE_ANSWER}.` }], "end_turn"), requestId: "req_sample02", uuid: u(6), timestamp: at(8) },
    { parentUuid: u(6), ...base, type: "system", subtype: "turn_duration", durationMs: 7000, messageCount: 6, isMeta: false, uuid: u(7), timestamp: at(8) },
    { type: "summary", summary: "Another project's session", leafUuid: SAMPLE.other },
    { type: "summary", summary: "Fixed the greeting", leafUuid: u(6) },
    { type: "last-prompt", lastPrompt: "Fix the greeting in hello.txt.", leafUuid: u(7), sessionId: s },
    { type: "cost-state", sessionId: s, totalCostUSD: 0.01, modelUsage: {} },
  ];
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n" + '{"type":"assistant","trunc'; // a line cut off at the end
}

// ── vixtab doctor: does this Claude Code still resume an imported transcript? ──────────────────────────────────────────────
const checkFile = () => join(CACHE, "import-check.json");
/** The folder the check imports its sample into (always the same one: Claude Code remembers every folder it ran in). */
const checkFolder = () => join(CACHE, "import-check", "project");
export const CHECK_LABEL = "VIXTAB-IMPORT-CHECK";

/**
 * Import the sample into a folder of VixTab's cache, start `claude --resume <id>` there in a pseudo-terminal (no prompt is
 * sent: no tokens), and look for the sample's last answer on the screen and the session in Claude Code's session registry.
 * The result is kept per Claude Code version: the CLI runs again only after an update (or after a failed check).
 */
export async function importCheck(bin: string, o: { force?: boolean; timeoutMs?: number } = {}): Promise<Check> {
  const v = claudeVersion()?.join(".") ?? "unknown", config = native(claudeDir());
  const name = "import";
  try {
    const c = JSON.parse(readFileSync(checkFile(), "utf8"));
    if (!o.force && c?.version === v && c.config === config && c.ok)
      return { status: "OK", name, detail: `Claude Code ${v} resumes an imported transcript (checked ${c.at}; format checked with ${TRANSCRIPT_CHECKED_WITH})` };
  } catch {}
  const dir = checkFolder();
  mkdirSync(dir, { recursive: true });
  tidy(projectDir(dir), { recursive: true });
  let screen = "", why = "", firstRun = false;
  let p: any = null;
  try {
    const r = importTranscript(sampleTranscript(), dir, CHECK_LABEL);
    const dec = new TextDecoder();
    p = spawnOwn([bin, "--resume", r.id], {
      cwd: native(dir),
      // A folder VixTab made, with nothing in it; nothing is sent to the model.
      env: { ...cleanEnv(), CLAUDE_CODE_SANDBOXED: "1" },
      terminal: { cols: 200, rows: 50, data: (_t: unknown, d: Uint8Array) => void (screen = (screen + dec.decode(d, { stream: true })).slice(-100_000)) },
    } as any);
    const want = flat(SAMPLE_ANSWER), ms = o.timeoutMs ?? 30_000;
    let entry: SessionEntry | undefined, shown = false;
    for (const end = Date.now() + ms; Date.now() < end && !(shown && entry); await sleep(300)) {
      const s = flat(screen);
      shown ||= s.includes(want);
      entry ??= registry().find((e) => e.pid === p.pid && e.sessionId === r.id);
      if (p.exitCode !== null) break;
      // First-run screens (theme, login) of a Claude config that was never used: no key is pressed (a login opens a browser).
      if (!shown && /Choosethetextstyle|Syntaxtheme:|Selectloginmethod|PressEntertocontinue/i.test(s)) {
        firstRun = true;
        why = `the Claude CLI shows its first-run or login screens (config ${native(claudeDir())})`;
        break;
      }
    }
    if (!why && !shown) why = p.exitCode !== null ? `the CLI exited (code ${p.exitCode}) without showing the imported history` : `the CLI did not show the imported history within ${ms / 1000} s`;
    else if (!why && !entry) why = "the CLI showed the history but did not register the imported session id";
  } catch (e) {
    why = e instanceof Error ? e.message : String(e);
  } finally {
    if (p && p.exitCode === null) {
      for (let i = 0; i < 2; i++) {
        p.terminal.write("\x03"); // Ctrl-C twice: exit without a command in the prompt history
        await sleep(400);
      }
      for (let i = 0; i < 20 && p.exitCode === null; i++) await sleep(250);
      if (p.exitCode === null) {
        try {
          p.kill();
        } catch {}
      }
    }
    tidy(projectDir(dir), { recursive: true });
  }
  try {
    mkdirSync(CACHE, { recursive: true });
    writeAtomic(checkFile(), JSON.stringify({ version: v, config, ok: !why, at: nowIso(), why: why || undefined }) + "\n");
  } catch {}
  if (!why) return { status: "OK", name, detail: `Claude Code ${v} resumes an imported transcript (format checked with ${TRANSCRIPT_CHECKED_WITH})` };
  const tail = screen.replace(ANSI, " ").replace(/\s+/g, " ").trim().slice(-300);
  if (firstRun)
    return { status: "WARN", name, detail: `not checked: ${why}`, fix: "run claude once in a terminal (theme, login), then vixtab doctor again" };
  return {
    status: "WARN", name,
    detail: `Claude Code ${v} did not resume an imported sample transcript: ${why}${tail ? ` — screen: …${tail}` : ""}`,
    fix: `the transcript format may have changed since ${TRANSCRIPT_CHECKED_WITH}: remote open falls back to .vixtab-result.md tabs until VixTab is updated`,
  };
}
