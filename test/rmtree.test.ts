// Deleting worktree folders for real: the shared delete code (links never followed, long paths, read-only files, locked
// files reported), and ticket done / release / worktree prune through the CLI in a throwaway repository.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { readEvents } from "../src/core/events.ts";
import { clearTree, deleteTree, extendedPath, plainPath, stayedWarning } from "../src/core/rmtree.ts";

const WIN = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "vixtab-rmtree-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const put = (file: string, text = "x\n") => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
};
/** A link to a folder: a junction on Windows (what bun makes), a symbolic link elsewhere. */
const linkDir = (target: string, at: string) => {
  mkdirSync(join(at, ".."), { recursive: true });
  symlinkSync(target, at, WIN ? "junction" : "dir");
};
/** A path inside `dir` longer than 260 characters in all. */
const deep = (dir: string) => {
  let d = dir;
  while (d.length < 320) d = join(d, "a-rather-long-folder-name-0123456789");
  return join(d, "file.txt");
};

/**
 * Windows: hold `file` open without share-delete in a separate process (its command line does not name the file, and it
 * runs outside the worktree, so done does not stop it). Returns the function that lets it go.
 */
async function hold(file: string): Promise<() => Promise<void>> {
  const script = "$f = [System.IO.File]::Open($env:HOLD_FILE, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Seconds 300";
  const p = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], {
    cwd: root, env: { ...process.env, HOLD_FILE: file }, stdout: "pipe", stderr: "pipe",
  });
  const reader = p.stdout.getReader();
  let seen = "";
  while (!seen.includes("held")) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the holder exited: ${await new Response(p.stderr).text()}`);
    seen += new TextDecoder().decode(value);
  }
  return async () => {
    p.kill();
    await p.exited;
  };
}

// ── Unit: the shared delete code ───────────────────────────────────────────────────────────────────────────────────────
describe("clearTree / deleteTree", () => {
  test("links and junctions are unlinked, never followed; hard links leave the other name intact", () => {
    const base = join(root, "unit-links"), outside = join(base, "outside"), dir = join(base, "tree");
    put(join(outside, "pkg", "index.js"), "keep\n");
    put(join(outside, "hard.js"), "hard\n");
    put(join(dir, "node_modules", "real", "index.js"));
    linkDir(join(outside, "pkg"), join(dir, "node_modules", "linked"));
    linkSync(join(outside, "hard.js"), join(dir, "node_modules", "hard.js"));
    const r = clearTree(dir);
    expect(r).toMatchObject({ gone: true, stayed: 0, failed: 0 });
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(outside, "pkg", "index.js"), "utf8")).toBe("keep\n");
    expect(readFileSync(join(outside, "hard.js"), "utf8")).toBe("hard\n");
  });

  test("the folder itself a link: only the link goes", () => {
    const base = join(root, "unit-rootlink"), target = join(base, "target");
    put(join(target, "a.txt"));
    linkDir(target, join(base, "link"));
    expect(clearTree(join(base, "link")).gone).toBe(true);
    expect(existsSync(join(target, "a.txt"))).toBe(true);
  });

  test("paths longer than 260 characters and read-only files are deleted", () => {
    const dir = join(root, "unit-deep");
    const file = deep(dir);
    put(file);
    put(join(dir, "ro.txt"));
    chmodSync(join(dir, "ro.txt"), 0o444);
    expect(file.length).toBeGreaterThan(260);
    expect(clearTree(dir)).toMatchObject({ gone: true, stayed: 0 });
    expect(existsSync(dir)).toBe(false);
  });

  test("keepFiles: links and empty folders go, files stay and are counted, not reported as failures", () => {
    const dir = join(root, "unit-keep"), outside = join(root, "unit-keep-target");
    put(join(outside, "x.js"));
    put(join(dir, "a", "b.txt"), "12345");
    mkdirSync(join(dir, "empty", "inner"), { recursive: true });
    linkDir(outside, join(dir, "link"));
    const r = clearTree(dir, true);
    expect(r).toMatchObject({ gone: false, stayed: 1, bytes: 5, failed: 0 });
    expect(existsSync(join(dir, "a", "b.txt"))).toBe(true);
    expect(existsSync(join(dir, "empty"))).toBe(false);
    expect(existsSync(join(dir, "link"))).toBe(false);
    expect(existsSync(join(outside, "x.js"))).toBe(true);
  });

  test("a folder that is not there is gone", () => {
    expect(clearTree(join(root, "no-such-folder"))).toMatchObject({ gone: true, stayed: 0, failed: 0 });
  });

  test.if(WIN)("extended-length paths: drive and UNC forms, back to the usual spelling", () => {
    expect(extendedPath("C:/a/b/../c")).toBe("\\\\?\\C:\\a\\c");
    expect(extendedPath("\\\\server\\share\\x")).toBe("\\\\?\\UNC\\server\\share\\x");
    expect(extendedPath("\\\\?\\C:\\a")).toBe("\\\\?\\C:\\a");
    expect(plainPath("\\\\?\\C:\\a\\c")).toBe("C:\\a\\c");
    expect(plainPath("\\\\?\\UNC\\server\\share\\x")).toBe("\\\\server\\share\\x");
  });

  test.if(WIN)("a file held open without share-delete stays: counted, named with its error code; it goes once let go", async () => {
    const dir = join(root, "unit-held");
    put(join(dir, "node_modules", "held.node"), "0123456789");
    put(join(dir, "node_modules", "free.js"));
    const release = await hold(join(dir, "node_modules", "held.node"));
    let r;
    try {
      r = await deleteTree(dir, { rounds: 2, waitMs: 100 });
    } finally {
      await release();
    }
    expect(r).toMatchObject({ gone: false, stayed: 1, bytes: 10, failed: 1 });
    expect(r.stuck[0].path).toEndWith("held.node");
    expect(["EBUSY", "EPERM", "EACCES"]).toContain(r.stuck[0].code);
    expect(existsSync(join(dir, "node_modules", "free.js"))).toBe(false);
    const text = stayedWarning(dir, r, "Fix it.");
    expect(text).toStartWith("WARNING: ");
    expect(text).toContain("1 file(s), 1K, stayed");
    expect(text).toContain("held.node");
    expect(text).toContain(r.stuck[0].code);
    expect(text).toContain("Fix it.");
    expect(clearTree(dir).gone).toBe(true);
  }, 60_000);
});

// ── CLI: ticket done / release / worktree prune, in a throwaway repository ─────────────────────────────────────────────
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
const git = (cwd: string, ...a: string[]) => {
  const r = sh(["git", ...a], cwd);
  if (r.code !== 0) throw new Error(`git ${a.join(" ")}: ${r.err}`);
  return r.out;
};
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
const ok = (r: { code: number; out: string; err: string }) => {
  if (r.code !== 0) throw new Error(`exit ${r.code}\n${r.out}\n${r.err}`);
  return r.out;
};

describe("ticket done / release / worktree prune delete the whole worktree folder", () => {
  const dir = join(root, "cli"), P = join(dir, "project"), H = `${P}.vixtab`, outside = join(dir, "outside");
  const W = (id: string) => join(H, `wt-${id}`);
  const answer = (id: string) => {
    const f = readdirSync(join(H, "board")).find((x) => x.startsWith(`${id}-`))!;
    writeFileSync(join(H, "board", f), readFileSync(join(H, "board", f), "utf8").replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
  };
  /** Claim, commit one file, merge: the ticket is ready for done. */
  const merged = (id: string) => {
    ok(vt(P, "ticket", "claim", id, "--as", `S-${id}`));
    put(join(W(id), `${id}.txt`), `${id}\n`);
    git(W(id), "add", `${id}.txt`);
    git(W(id), "commit", "-q", "-m", `${id}: work`);
    ok(vt(P, "ticket", "merge", id, "--", "git", "--version"));
    answer(id);
  };
  /** An ignored node_modules with real files and a link to a folder outside the worktree. */
  const packages = (id: string) => {
    put(join(W(id), "node_modules", "real", "index.js"), "real\n");
    put(join(W(id), "node_modules", ".bin", "tool.cmd"), "tool\n");
    linkDir(join(outside, "pkg"), join(W(id), "node_modules", "linked"));
  };
  const branchExists = (b: string) => git(P, "branch", "--list", b).trim() !== "";

  test("setup", () => {
    mkdirSync(dir, { recursive: true });
    put(join(outside, "pkg", "index.js"), "keep\n");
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
    for (const t of ["Links", "Deep", "Half removed", "Held", "Release clean", "Release dirty"]) ok(vt(P, "ticket", "new", t));
  }, 60_000);

  test("(a) done: node_modules with a link outside — the folder is gone, the link's target keeps its files", () => {
    merged("T-001");
    packages("T-001");
    const out = ok(vt(P, "ticket", "done", "T-001"));
    expect(out).toContain("Removed worktree and branch vixtab/T-001");
    expect(existsSync(W("T-001"))).toBe(false);
    expect(readFileSync(join(outside, "pkg", "index.js"), "utf8")).toBe("keep\n");
    expect(branchExists("vixtab/T-001")).toBe(false);
    const done = readEvents(H).find((e) => e.type === "done" && e.id === "T-001")!;
    expect(done.leftover).toBeUndefined();
  }, 120_000);

  test.if(WIN)("(b) done: a path longer than 260 characters inside the worktree is deleted", () => {
    merged("T-002");
    const file = deep(join(W("T-002"), "node_modules"));
    put(file);
    expect(file.length).toBeGreaterThan(260);
    ok(vt(P, "ticket", "done", "T-002"));
    expect(existsSync(W("T-002"))).toBe(false);
  }, 120_000);

  test("(c) git's half remove (the worktree's .git file gone): the rest is deleted, not kept", () => {
    merged("T-003");
    packages("T-003");
    put(join(W("T-003"), "untracked-notes.txt"));
    rmSync(join(W("T-003"), ".git"));
    // removeWorktree itself: done's own checks need the worktree's git, which this simulation has taken away.
    const script = join(root, "remove-worktree.ts");
    const src = join(import.meta.dir, "..", "src").replace(/\\/g, "/");
    writeFileSync(script, [
      `import { loadConfig } from "${src}/core/config.ts";`,
      `import { removeWorktree } from "${src}/commands/ticket.ts";`,
      `const left = await removeWorktree(loadConfig(), process.argv[2], process.argv[3]);`,
      `console.log("LEFT=" + JSON.stringify(left));`,
    ].join("\n"));
    const out = ok(sh([process.execPath, script, W("T-003"), "T-003"], P));
    expect(out).toContain("half removed");
    expect(out).toContain("LEFT=null");
    expect(existsSync(W("T-003"))).toBe(false);
    expect(readFileSync(join(outside, "pkg", "index.js"), "utf8")).toBe("keep\n");
    expect(git(P, "worktree", "list")).not.toContain("wt-T-003");
    expect(branchExists("vixtab/T-003")).toBe(false);
  }, 120_000);

  test.if(WIN)("(d) done: a file held open stays — WARNING names it, done exits 0, the event has leftover; prune finishes later", async () => {
    merged("T-004");
    packages("T-004");
    const held = join(W("T-004"), "node_modules", "real", "addon.node");
    put(held, "0123456789");
    const release = await hold(held);
    let r;
    try {
      r = vt(P, "ticket", "done", "T-004");
    } finally {
      await release();
    }
    const out = ok(r);
    expect(out).toContain("WARNING: ");
    expect(out).toContain("could not be deleted completely: 1 file(s)");
    expect(out).toContain("addon.node");
    expect(out).toMatch(/EBUSY|EPERM|EACCES/);
    expect(out).toContain("vixtab worktree prune");
    expect(readFileSync(join(outside, "pkg", "index.js"), "utf8")).toBe("keep\n");
    expect(existsSync(join(W("T-004"), "node_modules", "real", "index.js"))).toBe(false);
    const done = readEvents(H).find((e) => e.type === "done" && e.id === "T-004")!;
    expect(done.leftover).toEqual({ files: 1, bytes: 10 });
    expect(ok(vt(P, "ticket", "show", "T-004"))).toContain("✅ DONE");
    // git no longer counts it as a worktree (its .git file went first): prune sees a folder of a ✅ DONE ticket.
    expect(git(P, "worktree", "list")).not.toContain("wt-T-004");
    ok(vt(P, "worktree", "prune"));
    expect(existsSync(W("T-004"))).toBe(false);
  }, 180_000);

  test("release of a clean worktree deletes it with its node_modules; one with uncommitted changes stays untouched", () => {
    ok(vt(P, "ticket", "claim", "T-005", "--as", "S-T-005"));
    packages("T-005");
    ok(vt(P, "ticket", "release", "T-005"));
    expect(existsSync(W("T-005"))).toBe(false);
    expect(readFileSync(join(outside, "pkg", "index.js"), "utf8")).toBe("keep\n");

    ok(vt(P, "ticket", "claim", "T-006", "--as", "S-T-006"));
    packages("T-006");
    put(join(W("T-006"), "README.md"), "# Changed\n");
    const out = ok(vt(P, "ticket", "release", "T-006"));
    expect(out).toContain("has unmerged work");
    expect(existsSync(join(W("T-006"), "node_modules", "real", "index.js"))).toBe(true);
    expect(readFileSync(join(W("T-006"), "README.md"), "utf8")).toBe("# Changed\n");
  }, 120_000);
});
