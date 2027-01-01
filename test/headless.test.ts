// Headless mode (a runner without VS Code): doctor and status with a fake `claude` wrapper, in a throwaway repository.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv } from "../src/core/claude.ts";
import { wrapperUser } from "../src/core/headless.ts";
import { gitWith } from "./git.ts";
import { printed } from "./printed.ts";
import { LIMIT } from "./wait.ts";

const IS_WIN = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "vixtab-headless-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cli = join(import.meta.dir, "..", "src", "cli.ts");

// A fake claude: the wrapper prints a version (a real one would run `sudo -u <user> claude "$@"`).
const wrapper = join(root, IS_WIN ? "claude-wrapper.cmd" : "claude-wrapper");
writeFileSync(wrapper, IS_WIN ? "@echo off\r\necho 2.1.999 (Claude Code)\r\n" : "#!/bin/sh\necho '2.1.999 (Claude Code)'\n", { mode: 0o755 });

// A logged-in Claude config and a fresh usage reading of that account in the cache (no network needed).
const account = "runner@example.invalid";
const loggedIn = join(root, "claude-in"), empty = join(root, "claude-out"), cache = join(root, "cache");
mkdirSync(loggedIn, { recursive: true });
mkdirSync(empty, { recursive: true });
mkdirSync(cache, { recursive: true });
writeFileSync(join(loggedIn, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "test-token", expiresAt: Date.now() + 86_400_000, subscriptionType: "max" } }));
writeFileSync(join(loggedIn, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: account } }));
const now = Date.now();
writeFileSync(join(cache, "usage.json"), JSON.stringify({ account, last: { at: now + 3_600_000, account, plan: "max", limits: [{ kind: "session", label: "Session", percent: 10, resetsAt: null }], extra: null } }));

writeFileSync(join(root, "empty.gitconfig"), "");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: loggedIn,
  VIXTAB_CACHE_DIR: cache,
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_CLAUDE_BIN: wrapper,
};
delete env.VIXTAB_HOME;
delete env.VIXTAB_REPO;
delete env.VIXTAB_USAGE_LIMIT;

const sh = (cmd: string[], cwd: string, e = env) => {
  const r = Bun.spawnSync(cmd, { cwd, env: e, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = gitWith({ env });
const vt = (cwd: string, a: string[], e = env) => sh([process.execPath, cli, ...a], cwd, e);

const P = join(root, "project");
git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
git(root, "clone", "-q", "origin.git", "project");
git(P, "checkout", "-q", "-B", "main");
git(P, "config", "user.name", "Test");
git(P, "config", "user.email", "test@example.invalid");
writeFileSync(join(P, "README.md"), "# Demo\n");
git(P, "add", "README.md");
git(P, "commit", "-q", "-m", "initial");
git(P, "push", "-q", "-u", "origin", "main");

describe("headless doctor and status", () => {
  test("init", () => expect(vt(P, ["init"]).code).toBe(0));

  test("doctor --headless: every check passes with a fake claude wrapper, no extension check", () => {
    const r = vt(P, ["doctor", "--headless", "--json"]);
    const checks = printed(r) as { status: string; name: string; detail: string }[];
    const names = checks.map((x) => x.name);
    for (const n of ["mode", "claude", "wrapper", "usage", "board", "worktrees", "remote", "heavy cap"]) expect(names).toContain(n);
    for (const n of ["extension", "trust", "skills", "cli", "sessions"]) expect(names).not.toContain(n);
    expect(checks.filter((x) => x.status === "FAIL")).toEqual([]);
    expect(checks.find((x) => x.name === "claude")!.detail).toContain("2.1.999");
    expect(checks.find((x) => x.name === "wrapper")!.detail).toContain("runs claude as");
    expect(checks.find((x) => x.name === "usage")!.detail).toContain(account);
    expect(r.code).toBe(0);
    const text = vt(P, ["doctor", "--headless"]);
    expect(text.code).toBe(0);
    expect(text.out).not.toMatch(/extension/i);
  }, LIMIT);

  test("a missing login fails the usage check with a clear line, exit code 1", () => {
    const r = vt(P, ["doctor", "--headless"], { ...env, CLAUDE_CONFIG_DIR: empty });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^FAIL usage +not logged in: no claude\.ai login/m);
    expect(r.out).toContain("/login");
  }, LIMIT);

  test("a repository that git refuses, as another user owns it: said with git's own words and the command it names", () => {
    const r = vt(P, ["doctor", "--headless", "--json"], { ...env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" });
    expect(printed(r).find((x: { name: string }) => x.name === "repo")).toMatchObject({ status: "FAIL", detail: expect.stringContaining("dubious ownership"), fix: expect.stringMatching(/^git config --global --add safe\.directory /) });
    expect(r.code).toBe(1);
  }, LIMIT);

  test("a wrapper that fails fails the claude check", () => {
    const bad = join(root, IS_WIN ? "bad.cmd" : "bad");
    writeFileSync(bad, IS_WIN ? "@echo off\r\nexit /b 3\r\n" : "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    const r = vt(P, ["doctor", "--headless", "--json"], { ...env, VIXTAB_CLAUDE_BIN: bad });
    const checks = printed(r) as { status: string; name: string }[];
    expect(checks.find((x) => x.name === "claude")!.status).toBe("FAIL");
    expect(checks.find((x) => x.name === "wrapper")!.status).toBe("FAIL");
    expect(r.code).toBe(1);
  }, LIMIT);

  test("status --headless: ready, the board, no extension or window line", () => {
    const r = vt(P, ["status", "--headless"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("(headless, no VS Code): ready");
    expect(r.out).toMatch(/board +.*0 ticket\(s\)/);
    expect(r.out).not.toMatch(/extension|window \d/i);
    const j = printed(vt(P, ["status", "--headless", "--json"]));
    expect(j.headless).toBe(true);
    expect(j.ready).toBe(true);
    expect(j.extension).toBeUndefined();
  }, LIMIT);
});

describe("wrapper user and environment", () => {
  const w = (name: string, text: string) => {
    const f = join(root, name);
    writeFileSync(f, text);
    return wrapperUser(f);
  };
  test("reads the user the wrapper switches to", () => {
    expect(w("w1", '#!/bin/sh\nexec sudo -n -u runner -- claude "$@"\n')).toBe("runner");
    expect(w("w2", '#!/bin/sh\nexec sudo --user=ci-bot claude "$@"\n')).toBe("ci-bot");
    expect(w("w3", '#!/bin/sh\nexec runuser -u "agent" -- claude "$@"\n')).toBe("agent");
    expect(w("w4", '#!/bin/sh\nexec su - builder -c "claude $*"\n')).toBe("builder");
    expect(w("w5", '#!/bin/sh\n# sudo -u nobody\nexec claude "$@"\n')).toBeNull();
  });
  test("cleanEnv keeps VIXTAB_* for the wrapper, drops the caller's session variables", () => {
    const saved = { ...process.env };
    try {
      process.env.VIXTAB_CLAUDE_BIN = "/x/wrapper";
      process.env.VIXTAB_RUNNER_USER = "runner";
      process.env.VIXTAB_EXT_HOST_PID = "123";
      process.env.CLAUDECODE = "1";
      const e = cleanEnv();
      expect(e.VIXTAB_CLAUDE_BIN).toBe("/x/wrapper");
      expect(e.VIXTAB_RUNNER_USER).toBe("runner");
      expect(e.VIXTAB_EXT_HOST_PID).toBeUndefined();
      expect(e.CLAUDECODE).toBeUndefined();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
