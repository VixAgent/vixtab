import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMIT } from "./wait.ts";

/** The test files after this one in the same process have these back. */
const saved = ["CLAUDE_CONFIG_DIR", "VIXTAB_PREFS", "VIXTAB_SKILLS_SCOPE", "HOME", "USERPROFILE"].map((k) => [k, process.env[k]] as const);
// A private Claude config dir and prefs file: the tests must never touch the real ~/.claude/skills or ~/.vixtab/config.json.
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "vixtab-claude-"));
process.env.VIXTAB_PREFS = join(mkdtempSync(join(tmpdir(), "vixtab-prefs-")), "config.json");
delete process.env.VIXTAB_SKILLS_SCOPE;
// A home without an installed CLI: with one, only that CLI writes skills (skills-installed.test.ts).
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(tmpdir(), "vixtab-home-"));
afterAll(() => {
  for (const [k, v] of saved) v === undefined ? delete process.env[k] : (process.env[k] = v);
});
const { applyScope, currentScope, globalSkillsDir, installProjectSkills, installSkills, projectSkillsDir, removeSkills, savedScope, skillsStatus } = await import("../src/core/skills.ts");

describe("skills scope", () => {
  test("defaults to every project; the choice is saved and applied", () => {
    expect(savedScope()).toBeNull();
    expect(currentScope()).toBe("global");
    applyScope("global");
    expect(skillsStatus(globalSkillsDir()).map((s) => s.state)).toEqual(["ok", "ok"]);
    applyScope("project");
    expect(savedScope()).toBe("project");
    expect(currentScope()).toBe("project");
    expect(skillsStatus(globalSkillsDir()).every((s) => s.state === "missing")).toBe(true);
    process.env.VIXTAB_SKILLS_SCOPE = "global";
    expect(currentScope()).toBe("global");
    delete process.env.VIXTAB_SKILLS_SCOPE;
    applyScope("global");
    expect(JSON.parse(readFileSync(process.env.VIXTAB_PREFS!, "utf8")).skillsScope).toBe("global");
    removeSkills(globalSkillsDir()); // leave the user-level folder empty for the tests below
  });
});

function repo(): string {
  const d = mkdtempSync(join(tmpdir(), "vixtab-skills-"));
  expect(Bun.spawnSync(["git", "init", "-q", d]).exitCode).toBe(0);
  return d;
}

describe("skill copies tell their version", () => {
  test("an installed copy carries the VixTab version in its marker line", async () => {
    const { VERSION } = await import("../src/version.ts");
    const r = repo();
    installProjectSkills(r);
    const st = skillsStatus(projectSkillsDir(r));
    expect(st.map((s) => s.version)).toEqual([VERSION, VERSION]);
    expect(readFileSync(st[0].file, "utf8")).toContain(`<!-- vixtab-managed v${VERSION}:`);
    writeFileSync(st[1].file, readFileSync(st[1].file, "utf8").replace(`v${VERSION}`, "v0.0.1"));
    expect(skillsStatus(projectSkillsDir(r))[1]).toMatchObject({ state: "outdated", version: "0.0.1" });
  }, LIMIT);
});

describe("skills are per project", () => {
  test("install puts both skills in <repo>/.claude/skills and keeps them out of git", () => {
    const r = repo();
    installProjectSkills(r);
    expect(skillsStatus(projectSkillsDir(r)).map((s) => s.state)).toEqual(["ok", "ok"]);
    const exclude = readFileSync(join(r, ".git", "info", "exclude"), "utf8");
    expect(exclude).toContain("/.claude/skills/vixtab-orchestrate/");
    expect(exclude).toContain("/.claude/skills/vixtab-ticket/");
    const status = Bun.spawnSync(["git", "status", "--porcelain", "--untracked-files=all"], { cwd: r }).stdout.toString();
    expect(status).not.toContain("vixtab-");
    installProjectSkills(r); // idempotent: no duplicate exclude lines
    expect(readFileSync(join(r, ".git", "info", "exclude"), "utf8").split("/.claude/skills/vixtab-ticket/").length).toBe(2);
  }, LIMIT);

  test("nothing is written to the user-level skills folder", () => {
    installProjectSkills(repo());
    expect(skillsStatus(globalSkillsDir()).every((s) => s.state === "missing")).toBe(true);
  }, LIMIT);

  test("remove deletes only VixTab's own copies; an edited copy is kept", () => {
    const g = globalSkillsDir();
    installSkills(g);
    const edited = join(g, "vixtab-ticket", "SKILL.md");
    writeFileSync(edited, "my own version\n");
    const notes = removeSkills(g);
    expect(existsSync(join(g, "vixtab-orchestrate"))).toBe(false);
    expect(existsSync(edited)).toBe(true);
    expect(notes.join("\n")).toContain("kept");
  });

  test("other skills next to them are untouched", () => {
    const r = repo();
    mkdirSync(join(projectSkillsDir(r), "team-skill"), { recursive: true });
    writeFileSync(join(projectSkillsDir(r), "team-skill", "SKILL.md"), "x");
    installProjectSkills(r);
    removeSkills(projectSkillsDir(r));
    expect(existsSync(join(projectSkillsDir(r), "team-skill", "SKILL.md"))).toBe(true);
    expect(skillsStatus(projectSkillsDir(r)).every((s) => s.state === "missing")).toBe(true);
  }, LIMIT);
});
