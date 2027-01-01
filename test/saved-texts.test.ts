// A file with text that a person or a session wrote is never cut short: a write that fails half way (full.ts), a rename that is refused, somebody who
// writes at the same time. The old text or the new one is there, and the command says which file could not be written.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { boardDir, commitOnBoard, createBoard } from "../src/core/boardstore.ts";
import { loadConfig } from "../src/core/config.ts";
import { alive } from "../src/core/proc.ts";
import { skillsStatus, stamped } from "../src/core/skills.ts";
import { VixError, fileHooks, saveTexts, writeAtomic } from "../src/core/util.ts";
import { addRow, renderTicket } from "../src/core/board.ts";
import { putProgram } from "../src/commands/setup.ts";
import { type Out, cli, concurrent, e2e } from "./e2e.ts";
import { LIMIT } from "./wait.ts";

const { root, sh, git, vt, repo } = e2e("vixtab-saved-");
const FULL = join(import.meta.dir, "full.ts"), LEFT = /\.tmp$/;
/** The CLI on a drive that has no room for a text with `mark` in it. */
const full = (mark: string, cwd: string, args: string[], more: Record<string, string> = {}): Promise<Out> => sh([process.execPath, "--preload", FULL, cli, ...args], cwd, { FULL_AT: mark, ...more });
/** A program of Windows that has `file` open for `ms`, and lets others only `share` it: a viewer, a backup, a scanner. It has it once this returns. */
async function holding(file: string, share: "None" | "ReadWrite", ms: number) {
  const p = Bun.spawn(["powershell", "-NoProfile", "-Command", `$f=[IO.File]::Open('${file}','Open','Read','${share}'); 'held'; [Console]::Out.Flush(); Start-Sleep -Milliseconds ${ms}`], { stdout: "pipe", stdin: "ignore", stderr: "ignore" });
  await p.stdout.getReader().read();
  return p;
}
const refuse = (code: string) => {
  throw Object.assign(new Error(`${code}: refused, rename`), { code });
};
/** What the command said: 1 line, about this file. */
const says = (r: Out, file: string, why = "ENOSPC: no space left on device") => {
  expect([r.code, r.err.trim().split("\n").length]).toEqual([1, 1]);
  expect(r.err.replaceAll("\\", "/")).toContain(`cannot write ${file.replaceAll("\\", "/")}: ${why}`);
};
const read = (f: string) => readFileSync(f, "utf8");

/** A project with 1 ticket, whose session has written an Answer that nobody has committed yet. */
async function board(name: string) {
  const P = await repo(join(root, name), { "README.md": "# Demo\n" }), B = join(`${P}.vixtab`, "board");
  expect((await vt(P, "init")).code).toBe(0);
  expect((await vt(P, "ticket", "new", "First")).code).toBe(0);
  const T = join(B, "T-001-first.md"), R = join(B, "README.md");
  writeFileSync(T, `${read(T)}\nWHAT I FOUND\n${"a line of the answer\n".repeat(200)}`);
  return { P, B, T, R, answer: read(T), table: read(R), log: () => git(B, "log", "--format=%s") };
}

describe("the board", () => {
  concurrent("a ticket with an Answer that is not committed: no room for it leaves it and the table as they were; with room again the command goes on", async () => {
    const { P, B, T, R, answer, table, log } = await board("ask"), before = await log();
    const r = await full("WHAT I FOUND", P, ["ticket", "ask", "T-001", "Stock or water?"]);
    expect(read(T)).toBe(answer);
    expect(read(R)).toBe(table);
    says(r, T);
    expect(r.err).toContain("; nothing was changed");
    expect(readdirSync(B).filter((f) => LEFT.test(f))).toEqual([]);
    expect(await log()).toBe(before);
    expect((await vt(P, "ticket", "ask", "T-001", "Stock or water?")).code).toBe(0);
    expect(await git(B, "show", "HEAD:T-001-first.md")).toContain("WHAT I FOUND\n");
    expect(read(R)).toContain("❓ ASK");
  });

  concurrent("the second file cannot be replaced: the first gets its old text back, a new one goes again; not over what somebody has written into it", async () => {
    const { P, B, T, R, answer, table, log } = await board("second"), c = loadConfig(P), before = await log(), rename = fileHooks.rename;
    const refusing = async (file: string, files: Record<string, string>, first = () => {}) => {
      fileHooks.rename = (a, b) => {
        if (b !== file) return rename(a, b);
        first();
        throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
      };
      try {
        return await commitOnBoard(c, "a line", () => files).then(() => null, (e) => e as VixError);
      } finally {
        fileHooks.rename = rename;
      }
    };
    const e = await refusing(T, { "README.md": "new table\n", "notes/new.md": "new\n", "T-001-first.md": "new ticket\n" });
    expect([read(R), read(T), existsSync(join(B, "notes", "new.md"))]).toEqual([table, answer, false]);
    expect(e).toBeInstanceOf(VixError);
    expect([e!.message.endsWith("EIO: i/o error, rename; nothing was changed"), (e!.cause as any).code]).toEqual([true, "EIO"]);
    // Where the drive has no hard links, the old text comes back from memory.
    const noLink = `${R}.${process.pid}-was.tmp`;
    mkdirSync(noLink);
    await refusing(T, { "README.md": "new table\n", "T-001-first.md": "new ticket\n" });
    rmSync(noLink, { recursive: true });
    expect([read(R), read(T)]).toEqual([table, answer]);
    expect((await refusing(T, { "README.md": "new table\n", "T-001-first.md": "new ticket\n" }, () => writeFileSync(R, "by hand\n")))!.message).toContain(`${join(B, "README.md")} stays as now`);
    expect([read(R), read(T), await log()]).toEqual(["by hand\n", answer, before]);
    expect([B, join(B, "notes")].flatMap((d) => readdirSync(d)).filter((f) => LEFT.test(f))).toEqual([]);
  });

  concurrent("a commit that git refuses: ticket and table are as they were, a new ticket is gone, and the next command goes on; what a session wrote meanwhile stays", async () => {
    const { P, B, T, R, answer, table, log } = await board("commit"), before = await log(), hook = join(B, ".git", "hooks", "pre-commit");
    mkdirSync(dirname(hook), { recursive: true });
    const no = (more = "") => (writeFileSync(hook, `#!/bin/sh\n${more}echo no room here >&2\nexit 1\n`), chmodSync(hook, 0o755));
    no();
    for (const args of [["ask", "T-001", "Stock or water?"], ["claim", "T-001", "--as", "somebody"], ["new", "Second"]]) {
      const r = await vt(P, "ticket", ...args);
      expect([args[0], r.code, read(T) === answer, read(R) === table]).toEqual([args[0], 1, true, true]);
      expect(r.err).toEndWith("no room here; nothing was changed\n");
    }
    expect([await log(), await git(B, "status", "--porcelain"), readdirSync(B).filter((f) => f.startsWith("T-"))]).toEqual([before, " M T-001-first.md\n", ["T-001-first.md"]]);
    // The old text comes back without any room on the drive.
    const r = await full("**Status:** ☐ TODO", P, ["ticket", "ask", "T-001", "Stock or water?"]);
    expect([r.code, r.err.endsWith("no room here; nothing was changed\n"), read(T) === answer, read(R) === table]).toEqual([1, true, true, true]);
    expect(readdirSync(B).filter((f) => LEFT.test(f))).toEqual([]);
    // Nor does it need the second name of the old file, which it has from its first moment on.
    no("rm -f ./*-was.tmp\n");
    expect((await vt(P, "ticket", "ask", "T-001", "Stock or water?")).err).toEndWith("no room here; nothing was changed\n");
    expect([read(T), read(R)]).toEqual([answer, table]);
    // An empty file is one too: git's word that there is none is not taken for its text.
    writeFileSync(join(P, "empty.md"), "");
    expect([(await vt(P, "board", "write", "notes.md", "--file", join(P, "empty.md"))).code, existsSync(join(B, "notes.md"))]).toEqual([1, false]);
    no("echo said meanwhile >> T-001-first.md\n");
    expect((await vt(P, "ticket", "ask", "T-001", "Stock or water?")).err).toContain(`${join("board", "T-001-first.md")} stays as now`);
    expect([read(R), read(T).endsWith("said meanwhile\n")]).toEqual([table, true]);
    rmSync(hook);
    expect((await vt(P, "ticket", "new", "Second")).out).toMatch(/^id=T-002 /m);
  });

  concurrent("a commit that is made although git ends with an error (it cannot put its index in place) is one: nothing is put back", async () => {
    const { P, B } = await board("made"), c = loadConfig(P), real = Bun.spawnSync, spy = spyOn(Bun, "spawnSync");
    let n = 0;
    spy.mockImplementation(((cmd: string[], o: any) => {
      const mine = String(o?.cwd ?? "").replaceAll("\\", "/") === B.replaceAll("\\", "/");
      if (mine && cmd.includes("add")) return real(["git", "no-such-command"], o);
      const r = real(cmd as any, o);
      return mine && cmd.includes("commit") ? (n++, Object.assign(Object.create(r), { exitCode: 128, success: false, stdout: r.stdout, stderr: r.stderr })) : r;
    }) as any);
    try {
      expect(await commitOnBoard(c, "a line", () => ({ "README.md": "new table\n" }))).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      spy.mockRestore();
    }
    expect(n).toBeGreaterThan(0);
    expect([read(join(B, "README.md")), await git(B, "show", "HEAD:README.md")]).toEqual(["new table\n", "new table\n"]);
  });

  concurrent("a session that writes its Answer while a command changes the same file keeps it: the change is made in the new text", async () => {
    const { P, B, T } = await board("meanwhile");
    let n = 0;
    await commitOnBoard(loadConfig(P), "a line", (at) => {
      const was = at("T-001-first.md")!;
      if (n++ < 2) writeFileSync(T, `${was}said ${n}\n`); // after it was read, before it is written
      return { "T-001-first.md": was.replace("☐ TODO", "☐ LATER") };
    });
    expect(n).toBe(3);
    for (const text of [read(T), await git(B, "show", "HEAD:T-001-first.md")]) {
      expect(text).toContain("☐ LATER");
      expect(text).toEndWith("said 1\nsaid 2\n");
    }
  });

  concurrent("what a killed command has left beside a ticket is no ticket, is not committed, and goes with a later command", async () => {
    const { P, B } = await board("left"), dead = Bun.spawn([process.execPath, "-e", ""]), left = [`T-007-gone.md.${dead.pid}.tmp`, `README.md.${dead.pid}-was.tmp`];
    await dead.exited;
    const own = join(B, `notes.${dead.pid}.tmp`); // not a name that VixTab gives
    for (const f of [...left.map((n) => join(B, n)), own]) writeFileSync(f, "half a tick"), utimesSync(f, Date.now() / 1000 - 120, Date.now() / 1000 - 120);
    expect((await vt(P, "ticket", "list")).out).not.toContain("T-007");
    expect((await vt(P, "ticket", "new", "Second")).out).toMatch(/^id=T-002 /m);
    expect([...left.map((n) => existsSync(join(B, n))), existsSync(own)]).toEqual([false, false, true]);
    expect(await git(B, "log", "--name-only", "--format=")).not.toContain(".tmp");
  });

  concurrent("a board that lost its .git keeps its table when init makes a new one", async () => {
    const { P, B, T, R, answer, table } = await board("nogit");
    rmSync(join(B, ".git"), { recursive: true, force: true });
    expect((await vt(P, "init")).code).toBe(0);
    expect([read(R), read(T)]).toEqual([table, answer]);
    expect(await git(B, "show", "HEAD:README.md")).toBe(table);
    expect((await vt(P, "ticket", "ask", "T-001", "Go on?")).code).toBe(0);
    expect(await git(B, "show", "HEAD:T-001-first.md")).toContain("WHAT I FOUND\n");
  });

  concurrent("a board that cannot be made in a folder that is there leaves nothing half: the next init makes it", async () => {
    const P = await repo(join(root, "empty"), { "README.md": "# Demo\n" }), B = join(`${P}.vixtab`, "board");
    mkdirSync(B, { recursive: true });
    says(await full("# Tickets", P, ["init"]), join(B, "README.md"));
    expect(readdirSync(B)).toEqual([]);
    expect((await vt(P, "init")).code).toBe(0);
    expect((await vt(P, "ticket", "new", "First")).code).toBe(0);
  });

  concurrent("a new board that cannot take its name, as another program has a file of it open: 1 line says so, and nothing is left", async () => {
    const P = await repo(join(root, "noname"), { "README.md": "# Demo\n" }), c = loadConfig(P), rename = fileHooks.rename;
    fileHooks.rename = (a, b) => (b === boardDir(c) ? refuse("EACCES") : rename(a, b));
    let e: unknown;
    try {
      e = await createBoard(c).then(() => null, (e) => e);
    } finally {
      fileHooks.rename = rename;
    }
    expect(e).toBeInstanceOf(VixError);
    expect((e as Error).message).toMatch(/^cannot give the new board its name, .*board \(nothing was made: run the same command again\): EACCES: refused, rename$/);
    expect(readdirSync(c.home).filter((f) => f.startsWith("board"))).toEqual([]);
    expect((await vt(P, "init")).code).toBe(0);
  });

  concurrent("a command that is killed while it writes a ticket in place: the whole text stays beside it, and each later command says so until it is gone", async () => {
    const { P, B, T } = await board("cut"), pre = join(root, "cut.ts"), old = Date.now() / 1000 - 120;
    writeFileSync(pre, `Bun.sleepSync = () => {};
const fs = require("node:fs"), { renameSync, writeSync } = fs;
fs.renameSync = (a, b) => { if (String(b).endsWith("T-001-first.md")) throw Object.assign(new Error("EPERM: refused, rename"), { code: "EPERM" }); renameSync(a, b); };
fs.writeSync = (fd, b, o, n, at) => { writeSync(fd, b, 0, b.length >> 1, at); process.kill(process.pid, "SIGKILL"); for (;;); };`);
    await sh([process.execPath, "--preload", pre, cli, "ticket", "ask", "T-001", "Stock or water?"], P);
    const [left, ...more] = readdirSync(B).filter((f) => f.endsWith(".new")), whole = join(B, left);
    expect([left, more]).toEqual([expect.stringMatching(/^T-001-first\.md\.\d+\.new$/), []]);
    for (const text of ["a line of the answer\n".repeat(200), "Stock or water?"]) expect(read(whole)).toContain(text);
    for (const f of readdirSync(B)) if (f !== ".git") utimesSync(join(B, f), old, old);
    for (const title of ["Second", "Third"]) {
      const r = await vt(P, "ticket", "new", title);
      expect([r.code, r.err]).toEqual([0, `Warning: a command was stopped while it wrote T-001-first.md (the whole text is in ${whole}): put that text in its place, or delete it.\n`]);
    }
    renameSync(whole, T);
    expect((await vt(P, "ticket", "new", "Fourth")).err).toBe("");
    expect(readdirSync(B).filter((f) => LEFT.test(f))).toEqual([]);
  });

  // 1 init is slow to start git, another one runs in that time. The first one's commit fails, or not.
  for (const fails of [true, false])
    concurrent(`2 inits at once${fails ? ", and the slow one fails" : ""}: the board of the other one stays, and what is on it`, async () => {
      const P = await repo(join(root, `twice-${fails}`), { "README.md": "# Demo\n" }), home = `${P}.vixtab`, B = join(home, "board"), slow = join(root, `slow-${fails}.ts`), at = join(root, `at-${fails}`), go = join(root, `go-${fails}`);
      writeFileSync(slow, `const real = Bun.spawnSync, fs = require("node:fs");
Bun.spawnSync = (cmd, o) => {
  if (cmd.includes("init")) for (fs.writeFileSync(${JSON.stringify(at)}, ""); !fs.existsSync(${JSON.stringify(go)}); ) Bun.sleepSync(20);
  return ${fails} && cmd.includes("commit") ? real(["git", "no-such-command"], o) : real(cmd, o);
};`);
      const first = sh([process.execPath, "--preload", slow, cli, "init"], P);
      while (!existsSync(at)) await Bun.sleep(20);
      const second = vt(P, "init");
      // It waits for the first one; were it over before that one, there would be a ticket on its board by then.
      if (await Promise.race([second, Bun.sleep(3000)])) await vt(P, "ticket", "new", "First");
      writeFileSync(go, "");
      const all = [await first, await second];
      expect(all.map((r) => [r.code, /Created: .*board/.test(r.out)])).toEqual([fails ? [1, false] : [0, true], [0, fails]]);
      expect(await git(B, "log", "--format=%s")).toBe("vixtab: create the board\n");
      expect(await git(B, "status", "--porcelain")).toBe("");
      expect(readdirSync(home).filter((f) => f.startsWith("board"))).toEqual(["board"]);
      expect((await vt(P, "ticket", "new", "Second")).code).toBe(0);
    });

  concurrent("what a killed init has left goes with the next one", async () => {
    const P = await repo(join(root, "killed"), { "README.md": "# Demo\n" }), home = `${P}.vixtab`, dead = Bun.spawn([process.execPath, "-e", ""]);
    await dead.exited;
    mkdirSync(join(home, `board.${dead.pid}.tmp`, ".git"), { recursive: true });
    mkdirSync(join(home, `board.${process.pid}.tmp`)); // of one that is at it
    expect((await vt(P, "init")).code).toBe(0);
    expect(readdirSync(home).filter((f) => f.startsWith("board")).sort()).toEqual(["board", `board.${process.pid}.tmp`].sort());
  });

  concurrent("a migration without room: no half board, the config that was there stays, and the next one does it all", async () => {
    const config = `${JSON.stringify({ board: "tickets", branch: "main", test: "bun test" })}\n`, mine = '{ "test": "what I had here" }\n';
    const P = await repo(join(root, "migrate"), {
      "vixtab.config.json": config,
      "tickets/README.md": addRow("# Tickets\n", { id: "T-001", file: "T-001-first.md", title: "First", after: [] }),
      "tickets/T-001-first.md": renderTicket("T-001", "First", {}),
    });
    const home = `${P}.vixtab`, target = join(home, "vixtab.config.json");
    mkdirSync(home, { recursive: true });
    writeFileSync(target, mine);
    says(await full('"board":"tickets"', P, ["board", "migrate"]), target);
    expect([read(target), existsSync(join(home, "board"))]).toEqual([mine, false]);
    const r = await full("# T-001: First", P, ["board", "migrate"]);
    expect([r.code, existsSync(join(home, "board"))]).toEqual([1, false]);
    expect((await vt(P, "board", "migrate")).code).toBe(0);
    expect([read(target), (await git(join(home, "board"), "ls-files")).trim().split("\n")]).toEqual([config, ["README.md", "T-001-first.md", "TEMPLATE.md"]]);
  });
});

describe("other files of the user", () => {
  concurrent("the preferences: a new one that cannot be written leaves those that are set", async () => {
    const dir = join(root, "prefs-full"), file = join(dir, "config.json"), more = { VIXTAB_PREFS: file }, mine = '{ "usageLimit": 80, "skillsScope": "project" }\n';
    mkdirSync(dir);
    writeFileSync(file, mine);
    const r = await full("usageLimit", root, ["usage", "limit", "90"], more);
    expect(read(file)).toBe(mine);
    says(r, file);
    expect((await sh([process.execPath, cli, "usage", "limit", "90"], root, more)).code).toBe(0);
    expect([JSON.parse(read(file)), readdirSync(dir)]).toEqual([{ usageLimit: 90, skillsScope: "project" }, ["config.json"]]);
  });

  concurrent("git's own exclude file: a line that cannot be added leaves the others, and the command says so", async () => {
    const P = await repo(join(root, "exclude"), { "README.md": "# Demo\n" }), file = join(P, ".git", "info", "exclude"), bin = join(root, "no-code");
    // A `code` that opens no window, and no other one in the PATH.
    mkdirSync(bin);
    writeFileSync(join(bin, "code"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "code"), 0o755);
    writeFileSync(join(bin, "code.cmd"), "@exit /b 1\r\n");
    const PATH = [bin, dirname(Bun.which("git")!)].join(delimiter), mine = "# mine\n/secret.txt\n/plans/", args = ["tab", "new-window"];
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, mine);
    const r = await full("/.vixtab/", P, args, { PATH, Path: PATH });
    expect(read(file)).toBe(mine); // no half a line either: it could hide more than the whole one
    expect(r.code).toBe(7); // no window
    expect(r.err.replaceAll("\\", "/")).toMatch(/^Warning: cannot write \S*\/project\/\.git\/info\/exclude: ENOSPC: no space left on device/);
    for (let i = 0; i < 2; i++) expect((await sh([process.execPath, cli, ...args], P, { PATH, Path: PATH })).err).not.toContain("Warning");
    expect(read(file)).toBe(`${mine}\n/.vixtab/\n`);
  });

  concurrent("git's own exclude file: a whole line stays, as another command may have added the same one just now", async () => {
    const P = await repo(join(root, "exclude-both"), { "README.md": "# Demo\n" }), file = join(P, ".git", "info", "exclude");
    const code = `(await import(${JSON.stringify(join(import.meta.dir, "../src/core/exclude.ts"))})).excludeFromGit(${JSON.stringify(P)}, "/one/", "/two/")`;
    for (const [part, left] of [["1", "# mine\n/one/\n/two/\n"], ["0.75", "# mine\n/one/\n"]]) {
      writeFileSync(file, "# mine\n");
      expect((await sh([process.execPath, "--preload", FULL, "-e", code], P, { FULL_AT: "/one/", FULL_PART: part })).code).toBe(1);
      expect(read(file)).toBe(left);
    }
  });

  concurrent("a skill: the older copy stays one that an upgrade replaces", async () => {
    const home = join(root, "skills-full"), dir = join(home, "skills"), name = "vixtab-ticket", file = join(dir, name, "SKILL.md"), old = stamped(name).replace(/ v\d+\.\d+\.\d+:/, " v0.9.0:");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, old);
    const code = `const { installSkills } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/skills.ts"))}); try { installSkills(process.argv.at(-1)); } catch (e) { console.error(e.message); process.exit(1); }`;
    const r = await sh([process.execPath, "--preload", FULL, "-e", code, dir], home, { FULL_AT: "name: vixtab-ticket" });
    expect(read(file)).toBe(old);
    expect(r.err.replaceAll("\\", "/")).toContain(`cannot write ${file.replaceAll("\\", "/")}: ENOSPC`);
    expect(skillsStatus(dir).find((s) => s.name === name)!.state).toBe("outdated");
  });
});

describe("the settings of the user that cannot be read", () => {
  concurrent("they are never replaced: nothing is saved, and what is wrong is said, by doctor too; an empty file holds none", async () => {
    const dir = join(root, "prefs-broken"), file = join(dir, "config.json"), more = { VIXTAB_PREFS: file }, limit = (n: string) => sh([process.execPath, cli, "usage", "limit", n], root, more);
    mkdirSync(dir);
    for (const mine of ['{ "usageLimit": 80, // mine\n "skillsScope": "project" }\n', '["usageLimit"]\n', '{ "usageLim']) {
      writeFileSync(file, mine);
      const r = await limit("90");
      expect([r.code, read(file), r.err.trim().split("\n").length]).toEqual([1, mine, 1]);
      expect(r.err).toContain(`${file} cannot be read (`);
      expect(r.err).toContain("mend the file, or delete it. Nothing was saved.");
    }
    const lines = (await sh([process.execPath, cli, "doctor", "--headless"], root, { ...more, CLAUDE_CONFIG_DIR: join(dir, "claude"), VIXTAB_CACHE_DIR: join(dir, "cache") })).out;
    expect(lines).toMatch(/^WARN +settings +\S*config\.json cannot be read \(.+\): the defaults count/m);
    // The mark that editors and PowerShell on Windows put first is no error.
    writeFileSync(file, '\uFEFF{ "skillsScope": "project" }\r\n');
    expect([(await limit("90")).code, JSON.parse(read(file))]).toEqual([0, { skillsScope: "project", usageLimit: 90 }]);
    for (const none of ["", " \n", "null\n"]) {
      writeFileSync(file, none);
      expect([(await limit("90")).code, JSON.parse(read(file))]).toEqual([0, { usageLimit: 90 }]);
    }
  });

  concurrent("they are whole, and another program has them open: a moment is waited for on Windows; else the reason is said, and not to delete them", async () => {
    const dir = join(root, "prefs-busy"), file = join(dir, "config.json"), mine = '{ "skillsScope": "project" }\n';
    const limit = (n: string) => sh([process.execPath, "--preload", FULL, cli, "usage", "limit", "90"], root, { VIXTAB_PREFS: file, BUSY_AT: "prefs-busy/config.json", BUSY_N: n });
    mkdirSync(dir);
    writeFileSync(file, mine);
    const r = await limit("100000");
    expect([r.code, read(file)]).toEqual([1, mine]);
    expect(r.err).toContain("config.json cannot be read (EBUSY: resource busy or locked, open): see what refuses it");
    expect(r.err).not.toContain("delete");
    if (process.platform !== "win32") return;
    expect((await limit("3")).code).toBe(0);
    expect(JSON.parse(read(file))).toEqual({ skillsScope: "project", usageLimit: 90 });
  });

  concurrent("a config that init cannot write is not there half, and the next init writes it", async () => {
    const P = await repo(join(root, "init"), { "README.md": "# Demo\n" }), file = join(`${P}.vixtab`, "vixtab.config.json");
    says(await full('"branch": "main"', P, ["init"]), file);
    expect([existsSync(file), readdirSync(dirname(file)).filter((f) => LEFT.test(f))]).toEqual([false, []]);
    expect((await vt(P, "init")).code).toBe(0);
    expect(JSON.parse(read(file)).branch).toBe("main");
    writeFileSync(file, `\uFEFF${JSON.stringify({ ticketPrefix: "JOB-" })}\r\n`); // as an editor on Windows may save it
    expect((await vt(P, "ticket", "new", "First")).out).toMatch(/^id=JOB-001 /m);
  });
});

describe("the installed program", () => {
  const dirOf = (name: string) => (mkdirSync(join(root, name), { recursive: true }), join(root, name));
  concurrent("setup: the one that is there stays until the new one is whole, and has its name again when that cannot take it", () => {
    const dir = dirOf("bin"), target = join(dir, `vixtab${process.platform === "win32" ? ".exe" : ""}`), rename = fileHooks.rename, put = (text: string) => putProgram(target, (f) => writeFileSync(f, text));
    const half = () => putProgram(target, (f) => {
      writeFileSync(f, "ne");
      throw new Error("ENOSPC: no space left on device, copyfile");
    });
    expect(half).toThrow(/^cannot write .*vixtab(\.exe)?: ENOSPC: no space left on device, copyfile$/);
    expect(readdirSync(dir)).toEqual([]);
    put("old");
    expect(half).toThrow("; the one that is there stays");
    fileHooks.rename = (a, b) => {
      if (LEFT.test(a)) throw Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO" });
      rename(a, b);
    };
    try {
      expect(() => put("new")).toThrow("EIO: i/o error, rename; the one that is there stays");
    } finally {
      fileHooks.rename = rename;
    }
    expect(readdirSync(dir).map((f) => [join(dir, f), read(join(dir, f))])).toEqual([[target, "old"]]);
    // The time of its source, as a copy has on Windows, would let another setup take it for what a killed one left.
    const times: number[] = [];
    fileHooks.rename = (a, b) => (LEFT.test(a) && times.push(statSync(a).mtimeMs), rename(a, b));
    try {
      putProgram(target, (f) => (writeFileSync(f, "new"), utimesSync(f, 1e9, 1e9)));
    } finally {
      fileHooks.rename = rename;
    }
    expect(times).toEqual([expect.any(Number)]);
    expect(Date.now() - times[0]).toBeLessThan(LIMIT);
    expect(read(target)).toBe("new");
    if (process.platform !== "win32") expect(statSync(target).mode & 0o777).toBe(0o755);
  });

  test.skipIf(process.platform !== "win32")("setup: when the one that stepped aside cannot come back either, both reasons are said, and where it is", () => {
    const dir = dirOf("bin-aside"), target = join(dir, "vixtab.exe"), rename = fileHooks.rename;
    writeFileSync(target, "old");
    fileHooks.rename = (a, b) => (a === target ? rename(a, b) : refuse(LEFT.test(a) ? "EIO" : "ENXIO"));
    try {
      expect(() => putProgram(target, (f) => writeFileSync(f, "new"))).toThrow(/EIO: refused, rename; the one that was there cannot take its name again: ENXIO: refused, rename; there is none now\. The last one is .*vixtab\.old-\d+\.exe: rename it to vixtab\.exe, or run setup again$/);
    } finally {
      fileHooks.rename = rename;
    }
    expect(readdirSync(dir).map((f) => read(join(dir, f)))).toEqual(["old"]);
  });

  concurrent("setup from a checkout: a shim that cannot be written leaves the one that is there, also one that a killed setup has moved away", async () => {
    const home = dirOf("home"), more = { HOME: home, USERPROFILE: home }, args = ["setup", "--bin"], shim = join(home, ".vixtab", "bin", "vixtab");
    expect((await sh([process.execPath, cli, ...args], root, more)).code).toBe(0);
    writeFileSync(shim, "#!/usr/bin/env bash\necho older\n");
    says(await full("exec ", root, args, more), shim);
    expect(read(shim)).toContain("echo older");
    expect((await sh([process.execPath, cli, ...args], root, more)).code).toBe(0);
    expect(read(shim)).toContain("cli.ts");
    const old = join(dirname(shim), "vixtab.old-1700000000000.exe");
    renameSync(shim, old);
    const r = await full("exec ", root, args, more);
    says(r, shim);
    expect(r.err).toContain(`The last one is ${old}: rename it to vixtab`);
    expect(readdirSync(dirname(shim))).toEqual(["vixtab.old-1700000000000.exe"]);
    expect((await sh([process.execPath, cli, ...args], root, more)).code).toBe(0);
    expect(readdirSync(dirname(shim))).toEqual(["vixtab"]);
  });
});

describe("a file that cannot be replaced, as another program has it open", () => {
  concurrent("it is written in place, and has its old text again when what follows fails", async () => {
    const d = mkdtempSync(join(root, "place-")), file = join(d, "a.md"), other = join(d, "b.md"), rename = fileHooks.rename, wait = spyOn(Bun, "sleepSync").mockImplementation(() => {});
    fileHooks.rename = (a, b) => (b === file ? refuse("EPERM") : rename(a, b));
    try {
      for (const text of ["a longer text\n".repeat(9), "short\n", ""]) {
        writeFileSync(file, "the old text\n");
        writeFileSync(other, "other\n");
        saveTexts({ [file]: text, [other]: "new\n" }, { [file]: "the old text\n" });
        expect([read(file), read(other)]).toEqual([text, "new\n"]);
        expect(() => saveTexts({ [other]: "newer\n", [file]: "newer\n" }, {}, () => refuse("EIO"))).toThrow("EIO: refused, rename; nothing was changed");
        expect([read(file), read(other), readdirSync(d).sort()]).toEqual([text, "new\n", ["a.md", "b.md"]]);
      }
      expect(wait).toHaveBeenCalled(); // for the other program to be done with it
      expect(() => writeAtomic(file, "x")).toThrow("EPERM"); // what only VixTab needs is not worth the risk
      // Nor is it done where the whole new text cannot stay beside it meanwhile.
      writeFileSync(file, "the old text\n");
      fileHooks.rename = () => refuse("EPERM");
      expect(() => saveTexts({ [file]: "new\n" })).toThrow("EPERM: refused, rename; nothing was changed");
      expect([read(file), readdirSync(d).sort()]).toEqual(["the old text\n", ["a.md", "b.md"]]);
    } finally {
      fileHooks.rename = rename;
      wait.mockRestore();
    }
  });

  concurrent("without room it has its old text again; when that cannot be written either, the whole new text is beside it, and the command says where", async () => {
    const d = mkdtempSync(join(root, "place-full-")), file = join(d, "a.md"), text = "new line\n".repeat(50), was = "old line\n".repeat(20);
    const code = `const { fileHooks, saveTexts } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/util.ts"))}), [file, text] = process.argv.slice(-2), rename = fileHooks.rename;
      Bun.sleepSync = () => {};
      fileHooks.rename = (a, b) => { if (b === file) throw Object.assign(new Error("EPERM: refused"), { code: "EPERM" }); rename(a, b); };
      try { saveTexts({ [file]: text }); } catch (e) { console.error(e.message); process.exit(1); }`;
    const run = (mark: string) => sh([process.execPath, "--preload", FULL, "-e", code, file, text], d, { FULL_AT: mark, FULL_BY: "writeSync" });
    writeFileSync(file, was);
    let r = await run("new line");
    says(r, file);
    expect(r.err).toEndWith("; nothing was changed\n");
    expect([read(file), readdirSync(d)]).toEqual([was, ["a.md"]]);
    r = await run("line");
    says(r, file);
    const spare = readdirSync(d).filter((f) => f !== "a.md");
    expect(spare).toEqual([expect.stringMatching(/^a\.md\.\d+\.new$/)]);
    expect(r.err).toEndWith(`; only a part of it is there now, and the whole new text is in ${join(d, spare[0])}\n`);
    expect(read(join(d, spare[0]))).toBe(text);
  });

  test.skipIf(process.platform !== "win32")("on Windows, with a program that has it open", async () => {
    const { P, B, T } = await board("held");
    const p = await holding(T, "ReadWrite", 60_000);
    try {
      expect((await vt(P, "ticket", "ask", "T-001", "Stock or water?")).code).toBe(0);
      // It closes the file just before the old text is to come back: by then that is nowhere but in memory.
      const before = read(T);
      const closes = () => {
        for (p.kill(); alive(p.pid); ) Bun.sleepSync(10);
        throw new Error("the commit failed");
      };
      expect(() => saveTexts({ [T]: "new" }, {}, closes)).toThrow("the commit failed; nothing was changed");
      expect([read(T), readdirSync(B).filter((f) => LEFT.test(f))]).toEqual([before, []]);
    } finally {
      p.kill();
      await p.exited;
    }
    for (const line of ["WHAT I FOUND\n", "Stock or water?"]) expect(read(T)).toContain(line);
    // For a moment only, just when what follows has failed: each has its old text again, and the new one goes.
    const d = mkdtempSync(join(root, "held-")), file = join(d, "a.md"), added = join(d, "b.md");
    writeFileSync(file, "old");
    const held: Bun.Subprocess[] = [];
    const fails = () => {
      for (const f of [file, added]) {
        const flag = `${f}.held`;
        held.push(Bun.spawn(["powershell", "-NoProfile", "-Command", `$f=[IO.File]::Open('${f}','Open','Read','None'); [IO.File]::WriteAllText('${flag}',''); Start-Sleep -Milliseconds 900`], { stdout: "ignore", stdin: "ignore", stderr: "ignore" }));
        while (!existsSync(flag)) Bun.sleepSync(5);
      }
      throw new Error("the commit failed");
    };
    expect(() => saveTexts({ [file]: "new", [added]: "new" }, {}, fails)).toThrow("the commit failed; nothing was changed");
    await Promise.all(held.map((h) => h.exited));
    expect([read(file), readdirSync(d).sort()]).toEqual(["old", ["a.md", "a.md.held", "b.md.held"]]);
  });
});

describe("what a rename would change", () => {
  const made: string[] = [], tmp = () => (made.push(mkdtempSync(join(tmpdir(), "vixtab-link-"))), made.at(-1)!);
  afterEach(() => made.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
  /** Windows lets only some users make a link to a file. */
  const links = (() => {
    const d = tmp();
    try {
      symlinkSync(join(d, "a"), join(d, "b"));
      return true;
    } catch {
      return false;
    }
  })();
  const unix = process.platform !== "win32", root0 = unix && process.getuid!() === 0;
  const ways: [string, (file: string, text: string) => unknown][] = [["writeAtomic", writeAtomic], ["saveTexts", (file, text) => saveTexts({ [file]: text })]];

  for (const [name, write] of ways) {
    test.skipIf(!links)(`${name}: a symbolic link stays one, and the file it leads to gets the text, there already or not`, () => {
      const d = tmp(), kept = join(d, "kept", "deep");
      mkdirSync(kept, { recursive: true });
      mkdirSync(join(d, "home"));
      symlinkSync(join("..", "kept", "deep"), join(d, "home", "dir"), "dir");
      symlinkSync(join("..", "config.json"), join(kept, "config.json")); // from the folder that it is in, not from the one that leads there
      symlinkSync(join("dir", "config.json"), join(d, "home", "config.json"));
      for (const text of ["first", "second"]) {
        write(join(d, "home", "config.json"), text);
        expect(read(join(d, "kept", "config.json"))).toBe(text);
      }
      expect([readlinkSync(join(d, "home", "config.json")), readlinkSync(join(kept, "config.json"))]).toEqual([join("dir", "config.json"), join("..", "config.json")]);
      expect([d, join(d, "home"), join(d, "kept"), kept].flatMap((x) => readdirSync(x)).filter((f) => LEFT.test(f))).toEqual([]);
      // A link that leads to nothing yet, and what follows fails: the link stays, and nothing is there again.
      symlinkSync("later.json", join(d, "soon"));
      if (name === "saveTexts") expect(() => saveTexts({ [join(d, "soon")]: "x" }, {}, () => refuse("EIO"))).toThrow("nothing was changed");
      expect([readlinkSync(join(d, "soon")), existsSync(join(d, "later.json"))]).toEqual(["later.json", false]);
      symlinkSync("round", join(d, "round"));
      expect(() => write(join(d, "round"), "x")).toThrow("ELOOP");
    });

    test.skipIf(!unix)(`${name}: the mode stays, and nobody else can read the text meanwhile; a device is written, not replaced`, () => {
      const d = tmp(), file = join(d, "config.json"), rename = fileHooks.rename, seen: number[] = [];
      fileHooks.rename = (a, b) => (seen.push(statSync(a).mode & 0o777), rename(a, b));
      try {
        for (const mode of [0o600, 0o666, 0o755]) {
          writeFileSync(file, "old");
          chmodSync(file, mode);
          write(file, "new");
          expect([read(file), statSync(file).mode & 0o777]).toEqual(["new", mode]);
        }
      } finally {
        fileHooks.rename = rename;
      }
      expect(seen).toEqual([0o600, 0o666, 0o755]);
      write("/dev/null", "x");
      expect(lstatSync("/dev/null").isCharacterDevice()).toBe(true);
    });
  }

  test.skipIf(!links)("a board, or its .git, that is a link to a drive that is not there: init makes nothing, and leaves the link", async () => {
    const { P, B } = await board("away");
    for (const at of [join(B, ".git"), B]) {
      renameSync(at, join(root, "away-now"));
      symlinkSync(join(root, "not-there", "board"), at);
      const r = await vt(P, "init");
      expect([r.code, r.err.includes(`${at} is a link to something that is not there now`), readlinkSync(at)]).toEqual([1, true, join(root, "not-there", "board")]);
      rmSync(at);
      renameSync(join(root, "away-now"), at);
    }
    expect((await vt(P, "ticket", "new", "Second")).code).toBe(0);
  });

  test.skipIf(root0)("a file that is read-only is left alone, as before, without a wait", () => {
    const d = tmp(), file = join(d, "config.json"), wait = spyOn(Bun, "sleepSync");
    writeFileSync(file, "mine");
    chmodSync(file, 0o444);
    expect(() => saveTexts({ [file]: "new" })).toThrow(/^cannot write .*config\.json: (EACCES|EPERM)/);
    expect(wait).not.toHaveBeenCalled();
    wait.mockRestore();
    expect([read(file), readdirSync(d)]).toEqual(["mine", ["config.json"]]);
    chmodSync(file, 0o666);
  });
});
