// Light worktrees: doctor's package cache, volume and Rust checks (stubbed paths), and vixtab worktree list / prune through
// the CLI in a throwaway repository with a local bare remote.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { bunCacheDir, packageCacheChecks, rustCheck, tomlStrings, volumeOf } from "../src/core/pkgcache.ts";
import { norm } from "../src/core/util.ts";
import { gitWith } from "./git.ts";
import { printed } from "./printed.ts";
import { LIMIT } from "./wait.ts";

// ── Unit: TOML, volumes, the bun cache lookup, the checks ──────────────────────────────────────────────────────────────
/** A fake file system for the readers: paths with forward slashes. */
const files = (m: Record<string, string>) => (f: string) => m[norm(f)] ?? null;

describe("tomlStrings", () => {
  test("tables, dotted keys, inline tables, comments, both string kinds", () => {
    const t = tomlStrings(`# comment\n[install]\nregistry = "https://example.invalid"\n[install.cache]\ndir = "E:\\\\cache\\\\bun" # trailing\n\n[[array]]\nx = "skip"\n[build]\ntarget-dir = '/shared/target'\nother.inner = "v"\nc = { dir = "inline", n = 1 }\n`);
    expect(t["install.registry"]).toBe("https://example.invalid");
    expect(t["install.cache.dir"]).toBe("E:\\cache\\bun");
    expect(t["array.x"]).toBeUndefined();
    expect(t["build.target-dir"]).toBe("/shared/target");
    expect(t["build.other.inner"]).toBe("v");
    expect(t["build.c.dir"]).toBe("inline");
  });
});

describe("volumeOf", () => {
  test("Windows: the drive letter, case and slashes do not matter; UNC shares", () => {
    const v = (p: string) => volumeOf(p, { win: true }).key;
    expect(v("E:/cache/bun")).toBe(v("e:\\projects\\x.vixtab"));
    expect(v("C:/Users/u/.bun/install/cache")).not.toBe(v("D:/projects/x.vixtab"));
    expect(v("\\\\server\\share\\cache")).toBe(v("//SERVER/share/other"));
    expect(v("\\\\server\\share\\cache")).not.toBe(v("\\\\server\\other"));
    expect(volumeOf("d:/x", { win: true })).toEqual({ key: "D:", label: "D:", root: "D:/" });
  });
  test("Linux/macOS: the device id of the nearest existing folder, labelled with its mount point", () => {
    const exists = (p: string) => ["/", "/home", "/home/u", "/home/u/.bun", "/mnt", "/mnt/data", "/mnt/data/projects"].includes(p);
    const dev = (p: string) => (p.startsWith("/mnt/data") ? 2 : 1);
    const o = { win: false, exists, dev };
    const cache = volumeOf("/home/u/.bun/install/cache", o), home = volumeOf("/mnt/data/projects/app.vixtab", o);
    expect(cache.key).not.toBe(home.key);
    expect(home.label).toBe("/mnt/data");
    expect(cache.label).toBe("/");
    expect(volumeOf("/mnt/data/projects/cache", o).key).toBe(home.key);
  });
});

describe("bun's cache folder", () => {
  // Absolute in the test's own terms: on Windows "/repo" resolves onto the current drive.
  const R = norm(resolve("/repo")), H = norm(resolve("/home/u"));
  const project = { [`${R}/bunfig.toml`]: `[install.cache]\ndir = "/from/project"\n` };
  const global = { [`${H}/.bunfig.toml`]: `[install.cache]\ndir = "/from/global"\n` };
  const find = (cenv: Record<string, string>, env: Record<string, string>, fs: Record<string, string>) => bunCacheDir(R, cenv, { env, home: H, read: files(fs) });

  test("order: the config's env, BUN_INSTALL_CACHE_DIR, the project's bunfig.toml, ~/.bunfig.toml, the default", () => {
    const all = { ...project, ...global };
    expect(find({ BUN_INSTALL_CACHE_DIR: "/from/config" }, { BUN_INSTALL_CACHE_DIR: "/from/env" }, all)).toMatchObject({ dir: "/from/config", source: "config-env" });
    expect(find({}, { BUN_INSTALL_CACHE_DIR: "/from/env" }, all)).toMatchObject({ dir: "/from/env", source: "env" });
    expect(find({}, {}, all)).toMatchObject({ dir: "/from/project", source: "project" });
    expect(find({}, {}, global)).toMatchObject({ dir: "/from/global", source: "global" });
    expect(find({}, {}, {})).toMatchObject({ dir: `${H}/.bun/install/cache`, source: "default" });
    expect(find({}, { BUN_INSTALL: "/opt/bun" }, {}).dir).toBe("/opt/bun/install/cache");
  });
  test("a per-ticket value in the config's env is not one shared folder; the short form; relative and ~ paths", () => {
    expect(find({ BUN_INSTALL_CACHE_DIR: "{worktree}/.cache" }, {}, global).source).toBe("global");
    expect(find({}, {}, { [`${R}/bunfig.toml`]: `[install]\ncache = "rel/cache"\n` }).dir).toBe(norm(resolve(R, "rel/cache")));
    expect(find({}, {}, { [`${H}/.bunfig.toml`]: `[install.cache]\ndir = "~/bun-cache"\n` }).dir).toBe(norm(join(H, "bun-cache")));
  });
});

describe("doctor's package cache check", () => {
  const c = { repo: "/repo", home: "/projects/repo.vixtab", env: {} };
  const vol = (p: string) => (p.startsWith("/projects") || p.startsWith("/shared") ? { key: "B", label: "B:", root: "B:/" } : { key: "A", label: "A:", root: "A:/" });
  const lock = (...names: string[]) => (p: string) => names.some((n) => norm(p).endsWith(`/${n}`));
  const base = { env: {}, home: "/home/u", volume: vol, win: true };

  test("bun: a cache on another volume warns with the measured effect and the exact ~/.bunfig.toml lines", () => {
    const [x] = packageCacheChecks(c, { ...base, read: files({}), exists: lock("bun.lock") });
    expect(x.status).toBe("WARN");
    expect(x.detail).toContain("606 MB");
    expect(x.fix).toContain("[install.cache]");
    expect(x.fix).toContain('dir = "B:/cache/bun"');
  });
  test("bun: an existing [install.cache] table gets one line added, not a second header", () => {
    const [x] = packageCacheChecks(c, { ...base, read: files({ [`${norm(join("/home/u", ".bunfig.toml"))}`]: "[install.cache]\ndisable = false\n" }), exists: lock("bun.lockb") });
    expect(x.fix).toStartWith("under [install.cache]");
  });
  test("bun: a cache on the worktrees' volume is OK", () => {
    const [x] = packageCacheChecks(c, { ...base, env: { BUN_INSTALL_CACHE_DIR: "/shared/bun" }, read: files({}), exists: lock("bun.lock") });
    expect(x.status).toBe("OK");
  });
  test("pnpm: the store's volume; npm: no line and no crash", () => {
    const pnpm = (store: string | null) => packageCacheChecks(c, { ...base, read: files({}), exists: lock("pnpm-lock.yaml"), pnpmStore: () => store });
    expect(pnpm("/elsewhere/store")[0]).toMatchObject({ status: "WARN" });
    expect(pnpm("/elsewhere/store")[0].fix).toContain("store-dir");
    expect(pnpm("/projects/.pnpm-store")[0].status).toBe("OK");
    expect(pnpm(null)[0].status).toBe("OK");
    // What the project itself names is read, not asked for.
    const named = (file: string, text: string) => packageCacheChecks(c, { ...base, read: files({ [norm(join(c.repo, file))]: text }), exists: lock("pnpm-lock.yaml"), pnpmStore: () => null })[0].detail;
    for (const [file, text] of [[".npmrc", "a=1\n store-dir = /named/store\n"], ["pnpm-workspace.yaml", "packages:\n  - a\nstoreDir: '/named/store' # ours\n"]]) expect(norm(named(file, text))).toContain("/named/store");
    expect(named(".npmrc", "store-dir=${HOME}/store\n")).toContain("unknown");
    expect(packageCacheChecks(c, { ...base, read: files({}), exists: lock("package-lock.json") })).toEqual([]);
  });
});

describe("doctor's Rust check", () => {
  const H = norm(resolve("/home/u"));
  const check = (cenv: Record<string, string>, env: Record<string, string> = {}, fs: Record<string, string> = {}) =>
    rustCheck({ repo: "/repo", env: cenv }, { cargo: true, env, home: H, read: files(fs) });
  test("warns without CARGO_TARGET_DIR or RUSTC_WRAPPER, explains the trade-off", () => {
    const x = check({})!;
    expect(x.status).toBe("WARN");
    expect(x.fix).toContain('"CARGO_TARGET_DIR"');
    expect(x.fix).toContain("one at a time");
    expect(x.fix).toContain("sccache");
  });
  test("CARGO_TARGET_DIR in the config's env or RUSTC_WRAPPER in the environment: OK; a per-ticket folder still warns", () => {
    expect(check({ CARGO_TARGET_DIR: "/shared/target" })!.status).toBe("OK");
    expect(check({}, { RUSTC_WRAPPER: "sccache" })!.status).toBe("OK");
    expect(check({ CARGO_TARGET_DIR: "{worktree}/target" })!.status).toBe("WARN");
    expect(check({ CARGO_TARGET_DIR: "{worktree}/target" }, { CARGO_TARGET_DIR: "/shared" })!.status).toBe("WARN");
    expect(check({}, {}, { [`${H}/.cargo/config.toml`]: `[build]\ntarget-dir = "/shared/target"\n` })!.status).toBe("OK");
  });
  test("no Cargo.toml: no line", () => {
    expect(rustCheck({ repo: "/repo", env: {} }, { cargo: false })).toBeNull();
  });
});

// ── CLI: worktree list / prune and doctor's line, in a throwaway repository ────────────────────────────────────────────
const root = mkdtempSync(join(tmpdir(), "vixtab-worktree-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cli = join(import.meta.dir, "..", "src", "cli.ts");
writeFileSync(join(root, "empty.gitconfig"), "");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_MERGE_HEAVY: "0", // merges start their tests without a heavy slot of the machine (merge-heavy.test.ts tests those)
};
for (const k of ["VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_HEADLESS", "VIXTAB_HEADLESS_MERGE"]) delete env[k];
const sh = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = gitWith({ env });
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
const ok = (r: { code: number; out: string; err: string }) => {
  if (r.code !== 0) throw new Error(`exit ${r.code}\n${r.out}\n${r.err}`);
  return r.out;
};

describe("vixtab worktree list / prune", () => {
  const dir = join(root, "wt"), P = join(dir, "project"), H = `${P}.vixtab`;
  const W = (id: string) => join(H, `wt-${id}`);
  const put = (file: string, text = "x\n") => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, text);
  };
  const answer = (id: string) => {
    const f = readdirSync(join(H, "board")).find((x) => x.startsWith(`${id}-`))!;
    writeFileSync(join(H, "board", f), readFileSync(join(H, "board", f), "utf8").replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
  };
  const commit = (id: string, file: string) => {
    put(join(W(id), file), `${id}\n`);
    git(W(id), "add", file);
    git(W(id), "commit", "-q", "-m", `${id}: ${file}`);
  };
  const branchExists = (b: string) => git(P, "branch", "--list", b).trim() !== "";

  test("setup: DONE leftover, DOING, unmerged, unclaimed merged, DONE with changes, unknown folders", () => {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(dir, "clone", "-q", "origin.git", "project");
    git(P, "checkout", "-q", "-B", "main");
    git(P, "config", "user.name", "Test");
    git(P, "config", "user.email", "test@example.invalid");
    writeFileSync(join(P, "README.md"), "# Demo\n");
    writeFileSync(join(P, ".gitignore"), "node_modules/\n");
    git(P, "add", "-A");
    git(P, "commit", "-q", "-m", "initial");
    git(P, "push", "-q", "-u", "origin", "main");
    ok(vt(P, "init"));
    for (const t of ["Done leftover", "Doing", "Unmerged", "Unclaimed merged", "Done with changes"]) ok(vt(P, "ticket", "new", t));
    for (const id of ["T-001", "T-002", "T-003", "T-004", "T-005"]) ok(vt(P, "ticket", "claim", id, "--as", `S-${id}`));

    // T-001: merged and done, then its worktree comes back (a removal that failed half way leaves the same).
    commit("T-001", "one.txt");
    ok(vt(P, "ticket", "merge", "T-001", "--", "git", "--version"));
    answer("T-001");
    ok(vt(P, "ticket", "done", "T-001"));
    expect(existsSync(W("T-001"))).toBe(false);
    git(P, "fetch", "-q", "origin");
    git(P, "worktree", "add", "-q", "-b", "vixtab/T-001", W("T-001"), "origin/main");
    put(join(W("T-001"), "node_modules", "pkg", "index.js"));

    // T-002: a session works on it.
    put(join(W("T-002"), "node_modules", "pkg", "index.js"));
    // T-003: released with a commit that is not on main (release keeps the worktree), build output inside.
    commit("T-003", "three.txt");
    ok(vt(P, "ticket", "release", "T-003"));
    put(join(W("T-003"), "node_modules", "pkg", "index.js"));
    put(join(W("T-003"), "sub", "node_modules", "pkg", "index.js"));
    // T-004: released while it had an untracked file (kept), the file is gone since: no claim, nothing beyond main.
    put(join(W("T-004"), "scratch.txt"));
    ok(vt(P, "ticket", "release", "T-004"));
    expect(existsSync(W("T-004"))).toBe(true);
    rmSync(join(W("T-004"), "scratch.txt"));
    // T-005: done, its worktree back with an uncommitted file.
    answer("T-005");
    ok(vt(P, "ticket", "done", "T-005"));
    git(P, "worktree", "add", "-q", "-b", "vixtab/T-005", W("T-005"), "origin/main");
    put(join(W("T-005"), "notes.txt"));
    // Folders git does not know: T-009 with a stray file besides its build folder, T-010 with a build folder only.
    put(join(W("T-009"), "node_modules", "pkg", "index.js"));
    put(join(W("T-009"), "stray.txt"));
    put(join(W("T-010"), "node_modules", "pkg", "index.js"));
  }, LIMIT);

  test("list --json: board status, merged, changes, sizes, build folders, leftovers, total", () => {
    const j = JSON.parse(ok(vt(P, "worktree", "list", "--json")));
    const by = Object.fromEntries(j.worktrees.map((w: any) => [w.id, w]));
    expect(Object.keys(by).sort()).toEqual(["T-001", "T-002", "T-003", "T-004", "T-005", "T-009", "T-010"]);
    expect(by["T-001"]).toMatchObject({ leftover: true, why: "✅ DONE", merged: true, changes: false, git_worktree: true });
    expect(by["T-002"]).toMatchObject({ leftover: false, why: "⏳ DOING" });
    expect(by["T-003"]).toMatchObject({ leftover: false, merged: false, unmerged_commits: 1, changes: false });
    expect(by["T-003"].build.map((b: any) => b.path).sort()).toEqual(["node_modules", "sub/node_modules"]);
    expect(by["T-004"]).toMatchObject({ leftover: true, merged: true, changes: false });
    expect(by["T-004"].why).toStartWith("no claim");
    expect(by["T-005"]).toMatchObject({ leftover: false, why: "uncommitted changes", changes: true });
    expect(by["T-009"]).toMatchObject({ leftover: true, git_worktree: false });
    expect(by["T-003"].size).toBeGreaterThan(0);
    expect(j.total).toMatchObject({ worktrees: 7, leftovers: 4 });
    const text = ok(vt(P, "worktree", "list"));
    expect(text).toContain("7 worktree(s)");
    expect(text).toContain("4 leftover(s)");
  }, LIMIT);

  test("doctor reports the leftovers in one line", () => {
    const checks = printed(vt(P, "doctor", "--headless", "--json")) as { status: string; name: string; detail: string; fix?: string }[];
    const line = checks.find((x) => x.name === "worktrees" && x.detail.includes("ticket worktree(s)"))!;
    expect(line.status).toBe("WARN");
    expect(line.detail).toContain("7 ticket worktree(s)");
    expect(line.detail).toContain("4 leftover(s): T-001, T-004, T-009, T-010");
    expect(line.fix).toContain("vixtab worktree prune");
  }, LIMIT);

  test("prune --dry-run lists what would go and deletes nothing", () => {
    const out = ok(vt(P, "worktree", "prune", "--dry-run"));
    expect(out).toContain("Would remove 4 leftover worktree(s)");
    for (const id of ["T-001", "T-004", "T-009", "T-010"]) expect(out).toContain(`  ${id}  `);
    expect(out).toMatch(/Kept: .*T-002 \(⏳ DOING\).*T-003 \(1 commit\(s\) not on origin\/main\).*T-005 \(uncommitted changes\)/);
    for (const id of ["T-001", "T-002", "T-003", "T-004", "T-005", "T-009", "T-010"]) expect(existsSync(W(id))).toBe(true);
  }, LIMIT);

  test("prune removes the leftovers, keeps DOING, unmerged and changed worktrees", () => {
    ok(vt(P, "worktree", "prune"));
    for (const id of ["T-001", "T-004", "T-010"]) expect(existsSync(W(id))).toBe(false);
    expect(branchExists("vixtab/T-001")).toBe(false);
    expect(branchExists("vixtab/T-004")).toBe(false);
    // A folder git does not know, ticket not done: its build folder goes, its other files stay.
    expect(existsSync(join(W("T-009"), "node_modules"))).toBe(false);
    expect(existsSync(join(W("T-009"), "stray.txt"))).toBe(true);
    for (const id of ["T-002", "T-003", "T-005"]) expect(existsSync(W(id))).toBe(true);
    expect(branchExists("vixtab/T-003")).toBe(true);
    expect(existsSync(join(W("T-003"), "node_modules"))).toBe(true);
    expect(git(P, "worktree", "list")).not.toContain("wt-T-001");
  }, LIMIT);

  test("prune --build deletes the build folders of the worktrees that stay, never of a DOING ticket", () => {
    const out = ok(vt(P, "worktree", "prune", "--build"));
    expect(out).toContain("--build deleted the build folders of 1 worktree(s)");
    expect(existsSync(join(W("T-003"), "node_modules"))).toBe(false);
    expect(existsSync(join(W("T-003"), "sub", "node_modules"))).toBe(false);
    expect(existsSync(join(W("T-003"), "three.txt"))).toBe(true);
    expect(existsSync(join(W("T-002"), "node_modules"))).toBe(true);
    expect(git(W("T-003"), "status", "--porcelain").trim()).toBe("");
  }, LIMIT);
});
