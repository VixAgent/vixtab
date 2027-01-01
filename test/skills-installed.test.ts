// Skills and the CLI on one machine belong together: with a CLI in ~/.vixtab/bin, only that CLI's skills are written, whichever
// program runs init. Every run has its own home and Claude config folder: nothing here touches the real ones.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VERSION } from "../src/version.ts";
import { printed } from "./printed.ts";
import { LIMIT } from "./wait.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const OLD = "0.0.9";

function machine() {
  const root = mkdtempSync(join(tmpdir(), "vixtab-installed-")).replace(/\\/g, "/");
  const home = `${root}/home`, claude = `${root}/claude`, repo = `${root}/repo`;
  for (const d of [home, claude, repo]) mkdirSync(d);
  expect(Bun.spawnSync(["git", "init", "-q", repo]).exitCode).toBe(0);
  const env: Record<string, string | undefined> = {
    ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: claude, VIXTAB_PREFS: `${root}/prefs.json`, VIXTAB_CACHE_DIR: `${root}/cache`,
    VIXTAB_HOME: undefined, VIXTAB_REPO: undefined, VIXTAB_TICKET: undefined, VIXTAB_SKILLS_SCOPE: undefined,
  };
  const vt = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, CLI, ...args], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const version = (dir: string) => /vixtab-managed v(\d+\.\d+\.\d+)/.exec(readFileSync(join(dir, "vixtab-ticket", "SKILL.md"), "utf8"))?.[1];
  /** Another program as the installed CLI: a shim that writes skills of version 0.0.9. */
  const installOld = () => {
    mkdirSync(`${home}/.vixtab/bin`, { recursive: true });
    writeFileSync(`${home}/.vixtab/bin/vixtab`, `#!/usr/bin/env bash
[ "$1" = --version ] && { echo "vixtab ${OLD}"; exit 0; }
echo "$*" >> "$CLAUDE_CONFIG_DIR/calls"
dir="$CLAUDE_CONFIG_DIR/skills"; [ "$3" = --global ] || dir="$VIXTAB_REPO/.claude/skills"
for n in vixtab-orchestrate vixtab-ticket; do mkdir -p "$dir/$n"; echo "<!-- vixtab-managed v${OLD}: x -->" > "$dir/$n/SKILL.md"; done
`);
    chmodSync(`${home}/.vixtab/bin/vixtab`, 0o755);
  };
  const calls = () => (existsSync(`${claude}/calls`) ? readFileSync(`${claude}/calls`, "utf8").trim().split("\n") : []);
  return { vt, version, installOld, calls, global: `${claude}/skills`, project: `${repo}/.claude/skills` };
}

describe("the skills are those of the installed CLI", () => {
  test("init by another program lets the installed CLI write its own, once", () => {
    const m = machine();
    m.installOld();
    const first = m.vt("init");
    expect(first.out).toContain(`skills: installed by the installed vixtab ${OLD} (this program is ${VERSION})`);
    expect(m.version(m.global)).toBe(OLD);
    expect(m.vt("skills", "install", "--global").out).toContain("left as they are");
    expect(m.calls()).toEqual(["skills install --global"]);
  }, LIMIT);

  test("project copies follow the same rule, and say that they override the global ones", () => {
    const m = machine();
    m.installOld();
    const r = m.vt("skills", "install");
    expect(r.out).toContain(`installed by the installed vixtab ${OLD}`);
    expect(r.out).toContain("override");
    expect(m.version(m.project)).toBe(OLD);
    expect(m.calls()).toEqual(["skills install"]);
  }, LIMIT);

  test("none installed: this program's skills, and setup is named as missing", () => {
    const m = machine();
    const r = m.vt("skills", "install", "--global");
    expect(r.out).toContain("run vixtab setup");
    expect(m.version(m.global)).toBe(VERSION);
  }, LIMIT);

  test("setup changes both; doctor warns about skills of another version than the CLI", () => {
    const m = machine();
    m.installOld();
    m.vt("skills", "install", "--global");
    const warning = () => printed(m.vt("doctor", "--json")).filter((x: any) => x.name === "skills" && x.status === "WARN");
    expect(warning()).toEqual([]);
    // Never a plain `setup` here: it would add to the user's PATH.
    expect(m.vt("setup", "--bin", "--scope", "global").code).toBe(0);
    expect(m.version(m.global)).toBe(VERSION);
    expect(warning()).toEqual([]);
    const file = join(m.global, "vixtab-ticket", "SKILL.md");
    writeFileSync(file, readFileSync(file, "utf8").replace(`v${VERSION}`, "v0.0.1"));
    expect(JSON.stringify(warning())).toContain("skills install --global");
  }, LIMIT);
});
