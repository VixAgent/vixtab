// A session that VixTab makes for a tab is handed over only once Claude Code would resume it: createLabeledSession with a fake `claude` in a terminal,
// which writes the title at once and the message lines later, only when it ends, or never, and loses what it has not written when it is told to exit.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLabeledSession, projectDir, resumable, transcriptPath } from "../src/core/claude.ts";
import { IS_WIN, VixError } from "../src/core/util.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-labeled-"));
const line = (o: object) => JSON.stringify(o) + "\n";

// The fake: "? for shortcuts" when it is ready; /rename writes the title, /exit ends it. The folder it runs in says the rest: where its transcripts are
// (`store`), and in `plan`, 1 word for each of its runs, when the message lines come: soon (1 s after the title, as the real one's), end (while it
// ends), never. Or when the CLI is gone before VixTab has sent the last key: gone (in the middle of /rename), left (as soon + in the middle of /exit).
// Every run is a line of `runs`.
const FAKE = `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const here = process.cwd(), id = process.argv[process.argv.indexOf("--session-id") + 1], file = join(readFileSync(join(here, "store"), "utf8"), id + ".jsonl");
const runs = join(here, "runs"), nth = existsSync(runs) ? readFileSync(runs, "utf8").split("\\n").length - 1 : 0;
const plan = readFileSync(join(here, "plan"), "utf8").split(" "), how = plan[Math.min(nth, plan.length - 1)];
appendFileSync(runs, id + "\\n");
const put = (o) => appendFileSync(file, JSON.stringify({ ...o, sessionId: id }) + "\\n");
const lines = () => put({ parentUuid: null, isSidechain: false, type: "system", subtype: "local_command", content: "/rename" });
process.stdin.setRawMode(true);
await Bun.sleep(2500); // a start takes longer than what follows it, as the real one's
let typed = "";
process.stdin.on("data", (d) => {
  typed += d;
  if (how === "gone" || (how === "left" && typed.endsWith("/exit"))) process.exit(7);
  for (let i; (i = typed.indexOf("\\r")) >= 0; typed = typed.slice(i + 1)) {
    const cmd = typed.slice(0, i);
    if (cmd.startsWith("/rename ")) {
      mkdirSync(file.slice(0, -6), { recursive: true }); // <id>/ beside <id>.jsonl, as the real one
      writeFileSync(join(file.slice(0, -6), "custom-title.json"), JSON.stringify({ customTitle: cmd.slice(8), by: "user" }));
      put({ type: "custom-title", customTitle: cmd.slice(8) });
      put({ type: "agent-name", agentName: cmd.slice(8) });
      if (how === "soon" || how === "left") setTimeout(lines, 1000);
    } else if (cmd === "/exit") {
      if (how === "end") lines();
      process.exit(0);
    }
  }
});
console.log("? for shortcuts");
`;

const bin = join(root, IS_WIN ? "claude.cmd" : "claude");
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  writeFileSync(join(root, "claude.ts"), FAKE);
  writeFileSync(bin, IS_WIN ? `@echo off\r\n"${process.execPath}" "%~dp0claude.ts" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/claude.ts" "$@"\n`);
  if (!IS_WIN) chmodSync(bin, 0o755);
  for (const k of ["VIXTAB_CLAUDE_BIN", "CLAUDE_CONFIG_DIR"]) saved[k] = process.env[k];
  Object.assign(process.env, { VIXTAB_CLAUDE_BIN: bin, CLAUDE_CONFIG_DIR: join(root, "config") });
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
});

/** Runs createLabeledSession in a new folder, with the fake as `plan` says: its runs, and the transcripts that are left. */
async function make(plan: string) {
  const cwd = mkdtempSync(join(root, "project-")), store = projectDir(cwd);
  writeFileSync(join(cwd, "plan"), plan);
  writeFileSync(join(cwd, "store"), store);
  const r = await createLabeledSession("TS-T-001", cwd, false, { vscodeTrusted: true }).then((id) => ({ id, error: null }), (error: unknown) => ({ id: null, error }));
  return { ...r, cwd, runs: readFileSync(join(cwd, "runs"), "utf8").trim().split("\n"), left: existsSync(store) ? readdirSync(store) : [] };
}

describe("a session made for a tab", () => {
  test.concurrent("is told to exit only once its message lines are there", async () => {
    const r = await make("soon");
    expect(r.error).toBeNull();
    expect(r.runs).toEqual([r.id!]);
    expect(resumable(transcriptPath(r.cwd, r.id!))).toBe(true);
  }, LIMIT);

  test.concurrent("may write them while it ends", async () => {
    const r = await make("end");
    expect([r.error, r.runs]).toEqual([null, [r.id!]]);
    expect(resumable(transcriptPath(r.cwd, r.id!))).toBe(true);
  }, LIMIT);

  test.concurrent("is made once more when it ended without them, and the first one's files go", async () => {
    const r = await make("never soon");
    expect(r.error).toBeNull();
    expect(r.runs).toHaveLength(2);
    expect(r.id).toBe(r.runs[1]);
    expect(r.left.sort()).toEqual([r.id!, `${r.id}.jsonl`]);
  }, LIMIT);

  test.concurrent("is good when its CLI has ended before it was sent the last key", async () => {
    const r = await make("left");
    expect([r.error, r.runs]).toEqual([null, [r.id!]]);
    expect(resumable(transcriptPath(r.cwd, r.id!))).toBe(true);
  }, LIMIT);

  test.concurrent("a CLI that is gone before it has the title: the error says so, with its exit code", async () => {
    const r = await make("gone");
    expect(r.error).toBeInstanceOf(VixError);
    const e = r.error as VixError;
    expect([e.code, e.message]).toEqual([3, expect.stringContaining("Claude CLI exited early (code 7)")]);
    expect([r.runs.length, r.left]).toEqual([1, []]);
  }, LIMIT);

  test.concurrent("is not handed over when the second one has none either: the error says what the transcript holds", async () => {
    const r = await make("never");
    expect(r.error).toBeInstanceOf(VixError);
    const e = r.error as VixError;
    expect([e.code, e.message]).toEqual([3, expect.stringMatching(/TS-T-001 was made twice.* holds custom-title, agent-name, but no message line.* No tab was opened/)]);
    expect([r.runs.length, r.left]).toEqual([2, []]);
  }, LIMIT);
});

test("resumable: a line of type user, assistant, system or attachment, as Claude Code's extension asks; a title is not enough", () => {
  const f = join(root, "s.jsonl");
  expect([existsSync(f), resumable(f)]).toEqual([false, false]);
  const title = line({ type: "custom-title", customTitle: "T-1", sessionId: "s" }) + line({ type: "agent-name", agentName: "T-1", sessionId: "s" });
  writeFileSync(f, title + line({ type: "mode", mode: "normal" }) + line({ type: "cost-state" }));
  expect(resumable(f)).toBe(false);
  for (const type of ["user", "assistant", "system", "attachment"]) {
    writeFileSync(f, title + line({ parentUuid: null, isSidechain: false, type }));
    expect([type, resumable(f)]).toEqual([type, true]);
  }
});
