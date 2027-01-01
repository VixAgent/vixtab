// vixtab doctor looks, and says what it saw: a check that cannot be made is a line like the others, and never the end of them all.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LIMIT, cli, e2e } from "./e2e.ts";
import { printed } from "./printed.ts";

const WIN = process.platform === "win32", { root, repo, sh, env } = e2e("vixtab-doctor-");

/** A `claude` that shows its first-run screen and is gone at the first Ctrl-C: the real one does that while it starts, for longer on a busy machine. */
const claude = join(root, WIN ? "claude.cmd" : "claude");
writeFileSync(join(root, "claude.ts"), `if (process.argv.includes("--version")) console.log("2.1.999 (Claude Code)"), process.exit(0);
process.stdin.setRawMode(true);
process.stdin.on("data", () => process.exit(130));
console.log("Choose the text style");
`);
writeFileSync(claude, WIN ? `@echo off\r\n"${process.execPath}" "%~dp0claude.ts" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/claude.ts" "$@"\n`);
if (!WIN) chmodSync(claude, 0o755);

type Line = { status: string; name: string; detail: string };
/** doctor --json (and `more`) in a project of its own, on a machine whose home and cache `on` has prepared. */
async function doctor(name: string, on: (home: string) => void = () => {}, more: string[] = [], bin = claude): Promise<{ code: number; lines: Line[] }> {
  const home = join(root, name, "home");
  for (const d of ["cache", ".vscode/extensions"]) mkdirSync(join(home, d), { recursive: true }); // with VS Code: all checks
  const P = await repo(join(root, name), { "a.txt": "a\n" });
  on(home);
  const r = await sh([process.execPath, cli, "doctor", "--json", ...more], P, {
    ...env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, "claude"), VIXTAB_CACHE_DIR: join(home, "cache"), VIXTAB_PREFS: join(home, "prefs.json"), VIXTAB_CLAUDE_BIN: bin,
  });
  return { code: r.code, lines: printed(r) };
}
/** The last lines there are: whatever comes before them has not ended the command. */
const LAST = ["heavy cap", "gate", "usage"];

test("a Claude CLI that has ended before the second Ctrl-C", async () => {
  const { code, lines } = await doctor("ctrlc");
  expect(code).toBe(0);
  expect(lines.filter((l) => l.name === "import")).toEqual([expect.objectContaining({ status: "WARN", detail: expect.stringContaining("not checked: the Claude CLI shows its first-run or login screens") })]);
  expect(lines.map((l) => l.name).slice(-3)).toEqual(LAST);
}, LIMIT);

test("a check that throws says so in its own line, and the others are there", async () => {
  const { code, lines } = await doctor("throws", (home) => {
    writeFileSync(join(home, "cache", "windows"), "no folder"); // of the windows' records
    mkdirSync(join(home, "claude", "skills", "vixtab-ticket", "SKILL.md"), { recursive: true }); // no file
  });
  expect(code).toBe(0);
  const failed = lines.filter((l) => l.detail.startsWith("check failed: "));
  expect(failed.map((l) => [l.status, l.name])).toEqual([["WARN", "trust"], ["WARN", "extension"], ["WARN", "skills"]]);
  for (const l of failed) expect(l.detail).toMatch(/^check failed: \S+: /); // the system's own words: ENOTDIR, EISDIR
  expect(lines.map((l) => l.name)).toEqual(expect.arrayContaining(["vixtab", "git", "repo", "board", "home", "claude", "import", ...LAST]));
}, LIMIT);

test("without VS Code a check that throws is a FAIL: a runner goes by the exit code", async () => {
  const { code, lines } = await doctor("headless", (home) => {
    rmSync(join(home, ".vscode", "extensions"), { recursive: true });
    writeFileSync(join(home, ".vscode", "extensions"), "no folder"); // where Claude Code is looked for
  }, ["--headless"], "");
  expect(code).toBe(1);
  expect(lines.filter((l) => l.detail.startsWith("check failed: "))).toEqual([expect.objectContaining({ status: "FAIL", name: "claude", detail: expect.stringContaining("ENOTDIR") })]);
  expect(lines.map((l) => l.name)).toEqual(expect.arrayContaining(["vixtab", "repo", "usage", "board", "worktrees", "remote", "heavy cap"]));
}, LIMIT);
