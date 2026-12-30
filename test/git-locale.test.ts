// The locale VixTab gives git on Windows (gitEnv): when it is set, and that git and its hooks do the same with it as without.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitBytes, gitEnv, run } from "../src/core/run.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-locale-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("git gets a locale on Windows only, and only when none is set", () => {
  expect(gitEnv({ PATH: "p" }, true)).toEqual({ PATH: "p", LC_CTYPE: "C.UTF-8" });
  expect(gitEnv({ PATH: "p", LC_ALL: undefined, LC_MESSAGES: "de_DE.UTF-8" }, true)).toEqual({ PATH: "p", LC_ALL: undefined, LC_MESSAGES: "de_DE.UTF-8", LC_CTYPE: "C.UTF-8" });
  for (const set of [{ LC_ALL: "C" }, { LC_CTYPE: "vi_VN.UTF-8" }, { LANG: "de_DE.UTF-8" }, { Lang: "C" }, { LANG: "" }] as Record<string, string>[])
    expect(gitEnv(set, true)).toBe(set); // the user's value stays, as it is
  const env = { PATH: "p" };
  expect(gitEnv(env, false)).toBe(env);
  expect(env).toEqual({ PATH: "p" }); // the caller's object is never changed
});

/** A repository made and read by `git`: names, a branch and a message with accents and an emoji, and a hook that writes down its locale. */
function story(dir: string, git: (cwd: string, ...a: string[]) => string) {
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  const hook = join(dir, ".git", "hooks", "pre-commit");
  writeFileSync(hook, `#!/bin/sh\nx='wōṙds'\necho "$LC_ALL|$LC_CTYPE|$LANG|\${#x}" > hook.txt\n`);
  chmodSync(hook, 0o755);
  writeFileSync(join(dir, "wōṙds 🚀.txt"), "cōntent\n");
  git(dir, "checkout", "-q", "-b", "bṙanch/wōṙds-🚀");
  git(dir, "add", "wōṙds 🚀.txt");
  git(dir, "commit", "-q", "-m", "Chänge wōṙds 🚀");
  return {
    log: git(dir, "log", "-1", "--format=%an|%s|%D", "--name-only"),
    status: git(dir, "status", "--porcelain", "-z"),
    hook: readFileSync(join(dir, "hook.txt"), "utf8"),
  };
}

test("names, messages and a hook's locale are the same as without it", () => {
  const env: Record<string, string | undefined> = { ...process.env, GIT_CONFIG_GLOBAL: join(root, "none"), GIT_CONFIG_NOSYSTEM: "1" };
  for (const k of Object.keys(env)) if (/^(LC_.*|LANG|LANGUAGE|GIT_DIR|GIT_INDEX_FILE|GIT_WORK_TREE)$/i.test(k)) delete env[k];
  Object.assign(env, { GIT_AUTHOR_NAME: "Zoë Ṙay", GIT_AUTHOR_EMAIL: "a@example.invalid", GIT_COMMITTER_NAME: "Zoë Ṙay", GIT_COMMITTER_EMAIL: "a@example.invalid" });
  const ok = (r: { code: number; out: string; err: string }) => (expect(r).toMatchObject({ code: 0 }), r.out);
  const ours = story(join(root, "ours"), (cwd, ...a) => ok(run(["git", ...a], cwd, env)));
  const plain = story(join(root, "plain"), (cwd, ...a) => {
    const r = Bun.spawnSync(["git", ...a], { cwd, env, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    return ok({ code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() });
  });
  expect(ours).toEqual(plain);
  expect(ours.log).toContain("Zoë Ṙay|Chänge wōṙds 🚀|HEAD -> bṙanch/wōṙds-🚀");
  expect(ours.status).toBe("?? hook.txt\0");
  if (process.platform === "win32") expect(ours.hook).toBe("|C.UTF-8||5\n");
}, LIMIT);

test("gitBytes passes bytes in and out unchanged", () => {
  const dir = join(root, "bytes"), bytes = new Uint8Array([0, 255, 13, 10, 196, 145]);
  mkdirSync(dir);
  expect(run(["git", "init", "-q"], dir).code).toBe(0);
  const id = gitBytes(dir, ["hash-object", "-w", "--stdin"], bytes);
  expect(id.exitCode).toBe(0);
  const back = gitBytes(dir, ["cat-file", "blob", id.stdout.toString().trim()]);
  expect(new Uint8Array(back.stdout)).toEqual(bytes);
  expect(gitBytes(dir, ["cat-file", "blob", "nope"]).stderr.toString()).toContain("nope");
}, LIMIT);
