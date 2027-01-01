// The private board (<home>/board) and legacy boards (a folder on <remote>/<branch>), through the CLI, in throwaway repositories.
// Each group has a project of its own and runs beside the others; its tests build on each other, in order.
import { describe, expect, spyOn } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addRow, boardReadme, renderTicket } from "../src/core/board.ts";
import { commitOnBoard } from "../src/core/boardstore.ts";
import { loadConfig } from "../src/core/config.ts";
import { cli, concurrent, e2e, inOrder } from "./e2e.ts";
import { printed } from "./printed.ts";
import { startsOf } from "./starts.ts";

// No user identity anywhere (board commits fall back to VixTab's own), isolated Claude config and VixTab prefs.
const { root, sh, git, vt, repo } = e2e("vixtab-boardstore-", {
  set: { VIXTAB_MERGE_HEAVY: "0" }, // merges start their tests without a heavy slot of the machine (merge-heavy.test.ts tests those)
});

/** <dir>/origin.git (bare) + <dir>/project with one commit on main, and `files` in that commit. */
const project = (name: string, files: Record<string, string> = {}) => repo(join(root, name), { "README.md": "# Demo\n", ...files });
/** `make()` once, on first use. */
const once = <T,>(make: () => Promise<T>) => {
  let made: Promise<T> | null = null;
  return () => (made ??= make());
};

describe("private board", () => {
  const made = once(() => project("private"));
  const at = async () => {
    const P = await made(), home = `${P}.vixtab`;
    return { P, home, B: join(home, "board") };
  };
  const step = inOrder();

  step("init creates the board and the config in the home, commits nothing in the project", async () => {
    const { P, home, B } = await at();
    const r = await vt(P, "init", "--push");
    expect(r.code).toBe(0);
    expect(r.out).toContain("--push is not needed");
    for (const f of [".git", "README.md", "TEMPLATE.md"]) expect(existsSync(join(B, f))).toBe(true);
    expect(existsSync(join(home, "vixtab.config.json"))).toBe(true);
    expect(existsSync(join(P, "vixtab.config.json"))).toBe(false);
    expect(await git(P, "status", "--porcelain")).toBe("");
    expect(await git(B, "log", "--format=%an <%ae> %s")).toBe("Somebody <somebody@example.invalid> vixtab: create the board\n");
    expect((await vt(P, "init")).out).toContain("Already initialized (nothing created)");
  });

  step("new, list, show, ask, answer, release: commits on the board, none on the project's remote", async () => {
    const { P, B } = await at();
    const n = await vt(P, "ticket", "new", "First", "--area", "a.md");
    expect(n.code).toBe(0);
    expect(n.out).toMatch(/^id=T-001 file=.*T-001-first\.md$/m);
    expect((await vt(P, "ticket", "new", "Second", "--after", "T-001", "--model", "sonnet")).out).toMatch(/^id=T-002 /m);
    expect(readFileSync(join(B, "T-002-second.md"), "utf8")).toContain("- **Model:** sonnet");
    const list = printed(await vt(P, "ticket", "list", "--json"));
    expect(list.map((t: any) => [t.id, t.status, t.after])).toEqual([["T-001", "☐ TODO", []], ["T-002", "☐ TODO", ["T-001"]]]);
    expect((await vt(P, "ticket", "ready")).out).toMatch(/^ready: T-001$/m);
    expect((await vt(P, "ticket", "ask", "T-001", "Stock or water?")).code).toBe(0);
    expect(printed(await vt(P, "ticket", "list", "--json"))[0].status).toBe("❓ ASK (unknown)");
    expect((await vt(P, "ticket", "answer", "T-001", "Stock.")).code).toBe(0);
    expect((await vt(P, "ticket", "show", "T-001", "--questions")).out).toMatch(/Stock or water\?[\s\S]*\*\*A \(.*\):\*\* Stock\./);
    expect((await vt(P, "ticket", "release", "T-001")).code).toBe(0);
    expect((await git(B, "log", "--format=%s")).trim().split("\n")).toEqual([
      "tickets: T-001 released by unknown", "tickets: T-001 answer", "tickets: T-001 question", "tickets: add Second", "tickets: add First",
      "vixtab: create the board",
    ]);
    expect(await git(B, "status", "--porcelain")).toBe("");
    await git(P, "fetch", "-q", "origin");
    expect(await git(P, "log", "--format=%s", "origin/main")).toBe("initial\n");
    expect(await git(P, "ls-tree", "-r", "--name-only", "origin/main")).toBe("README.md\n");
  });

  step("a commit of a file that git has is 1 process; one that git does not know, or that did not change, goes the whole way", async () => {
    const { P, B } = await at(), c = loadConfig(P), spawned = spyOn(Bun, "spawnSync"), head = async () => (await git(B, "rev-parse", "HEAD")).trim();
    /** The git commands of a commit of these files, and what it returned: "HEAD", or null. */
    const commit = async (files: Record<string, string>) => {
      spawned.mockClear();
      const sha = await commitOnBoard(c, "a line", () => files), ran = spawned.mock.calls.map(([cmd]) => (cmd as unknown as string[]).find((x) => /^(add|commit|diff|config|rev-parse)$/.test(x)));
      return [sha && (sha === (await head()) ? "HEAD" : sha), ran.filter((x) => x !== "config")]; // a machine whose user has none asks, once in this process
    };
    try {
      await commit({ "note.md": "0\n" });
      expect(await commit({ "note.md": "1\n" })).toEqual(["HEAD", ["commit"]]);
      expect(await git(B, "show", "HEAD:note.md")).toBe("1\n");
      expect(await commit({ "note.md": "1\n" })).toEqual([null, ["commit", "add", "diff"]]);
      expect(await commit({ "new.md": "1\n", "note.md": "2\n" })).toEqual(["HEAD", ["add", "commit"]]);
      writeFileSync(join(B, "by-hand.md"), "0\n"); // on disk, but not in git
      expect(await commit({ "by-hand.md": "1\n", "note.md": "3\n" })).toEqual(["HEAD", ["commit", "add", "diff", "commit"]]);
      expect(await git(B, "show", "--name-only", "--format=", "HEAD")).toBe("by-hand.md\nnote.md\n");
      expect(await git(B, "status", "--porcelain")).toBe("");
    } finally {
      spawned.mockRestore();
    }
  });

  step("the user's git identity signs without a question; where it is missing or half, VixTab's own does, and one that is set later is taken by the next command", async () => {
    const { P, B } = await at(), config = join(root, "own.gitconfig");
    let n = 0;
    /** Who has signed the commit of a command with this git config, and the git commands of it. */
    const by = async (user: string) => {
      const s = startsOf(join(root, `identity-${++n}.jsonl`));
      writeFileSync(config, user);
      const r = await sh([process.execPath, cli, "ticket", "ask", "T-001", `${n}?`], P, { ...s.env, GIT_CONFIG_GLOBAL: config });
      expect([r.code, r.err]).toEqual([0, ""]);
      return [(await git(B, "log", "-1", "--format=%an <%ae>, %cn <%ce>")).trim(), s.read().map((x) => x.cmd.find((a) => /^(add|commit|diff|config)$/.test(a))).filter(Boolean).join(" ")];
    };
    const ours = "VixTab <vixtab@localhost>", user = "[user]\n\tname = U\n\temail = u@example.invalid\n", half = "U <vixtab@localhost>";
    expect(await by(user)).toEqual(["U <u@example.invalid>, U <u@example.invalid>", "commit"]);
    expect(await by("")).toEqual([`${ours}, ${ours}`, "commit config commit"]); // the first commit fails
    expect(await by("")).toEqual([`${ours}, ${ours}`, "config commit"]); // known from then on
    expect(await by("[user]\n\tname = U\n")).toEqual([`${half}, ${half}`, "config commit"]);
    expect(await by(user)).toEqual(["U <u@example.invalid>, U <u@example.invalid>", "config commit"]);
    expect(await by(user)).toEqual(["U <u@example.invalid>, U <u@example.invalid>", "commit"]);
    expect(await by("[user]\n\temail = u@example.invalid\n")).toEqual(["VixTab <u@example.invalid>, VixTab <u@example.invalid>", "commit config commit"]);
    expect(await git(B, "status", "--porcelain")).toBe("");
  });

  step("status --json reports the private board, and no legacy warning is printed", async () => {
    const { P } = await at();
    const r = await vt(P, "status", "--json", "--offline");
    const board = printed(r).board;
    expect(board).toMatchObject({ state: "ok", kind: "private", total: 2, open: 2 });
    expect(r.err).not.toContain("Warning");
    expect((await vt(P, "ticket", "list")).err).not.toContain("Warning");
  });
});

describe("legacy board on main", () => {
  const c = { prefix: "T-", digits: 3, branch: "main" } as any;
  const made = once(() =>
    project("legacy", {
      "vixtab.config.json": JSON.stringify({ board: "tickets", branch: "main" }),
      "tickets/README.md": addRow(boardReadme(c), { id: "T-001", file: "T-001-old.md", title: "Old", after: [] }),
      "tickets/T-001-old.md": renderTicket("T-001", "Old", { area: "x.md" }),
    }),
  );
  const step = inOrder();

  step("nothing is merged while its config is away", async () => {
    const P = await made(), file = join(P, "vixtab.config.json");
    renameSync(file, `${file}.away`);
    const r = await vt(P, "ticket", "merge", "T-001");
    renameSync(`${file}.away`, file);
    expect([r.code, r.err]).toEqual([2, expect.stringContaining("vixtab.config.json is missing")]);
  });

  step("reads and writes go to main as before, with the warning once per command", async () => {
    const P = await made();
    const r = await vt(P, "ticket", "list", "--json");
    expect(r.code).toBe(0);
    expect(printed(r).map((t: any) => t.id)).toEqual(["T-001"]);
    expect(r.err.match(/this board is on origin\/main, published with your code: vixtab board migrate/g)?.length).toBe(1);
    const n = await vt(P, "ticket", "new", "Second");
    expect(n.out).toMatch(/^id=T-002 file=tickets\/T-002-second\.md$/m);
    expect(n.err.match(/Warning: this board is on origin\/main/g)?.length).toBe(1);
    await git(P, "fetch", "-q", "origin");
    expect(await git(P, "log", "-1", "--format=%s", "origin/main")).toBe("tickets: add Second\n");
    expect((await vt(P, "ticket", "show", "T-002")).out).toContain("# T-002: Second");
    expect(existsSync(`${P}.vixtab/board`)).toBe(false);
  });

  step("status and doctor say it; init does not create a private board next to it", async () => {
    const P = await made();
    const s = await vt(P, "status", "--json", "--offline");
    expect(printed(s).board).toMatchObject({ state: "ok", kind: "legacy", path: "tickets/README.md", total: 2 });
    expect(printed(s).board.warning).toContain("vixtab board migrate");
    expect(s.err).not.toContain("Warning");
    const d = printed(await vt(P, "doctor", "--json")).find((x: any) => x.name === "board");
    expect(d).toMatchObject({ status: "WARN", fix: "vixtab board migrate" });
    const i = await vt(P, "init");
    expect(i.out).toContain("Already initialized: this board is on origin/main");
    expect(existsSync(`${P}.vixtab/board`)).toBe(false);
  });
});

describe("config location", () => {
  concurrent("<home>/vixtab.config.json is read when the repository has none; the repository's own wins", async () => {
    const P = await project("config");
    const home = `${P}.vixtab`;
    // From here on synchronous: no other test runs while this process's environment lacks VIXTAB_HOME and VIXTAB_REPO.
    const saved = { home: process.env.VIXTAB_HOME, repo: process.env.VIXTAB_REPO };
    delete process.env.VIXTAB_HOME;
    delete process.env.VIXTAB_REPO;
    try {
      expect(loadConfig(P).configFile).toBeNull();
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "vixtab.config.json"), JSON.stringify({ test: "from-home", home: "elsewhere" }));
      const h = loadConfig(P);
      expect(h.configFile?.endsWith("project.vixtab/vixtab.config.json")).toBe(true);
      expect(h.test).toBe("from-home");
      expect(h.home.endsWith("/project.vixtab")).toBe(true); // a config found in the home cannot move it
      writeFileSync(join(P, "vixtab.config.json"), JSON.stringify({ test: "from-repo" }));
      expect(loadConfig(P).test).toBe("from-repo");
    } finally {
      if (saved.home !== undefined) process.env.VIXTAB_HOME = saved.home;
      if (saved.repo !== undefined) process.env.VIXTAB_REPO = saved.repo;
    }
  });
});

describe("board migrate", () => {
  // An older protocol text above the table (it said the board is on main).
  let readme = addRow("# Tickets\n\nStatus cells are written on main.\n", { id: "T-001", file: "T-001-busy.md", title: "Busy", after: [] });
  readme = addRow(readme, { id: "T-002", file: "T-002-later.md", title: "Later", after: ["T-001"] }).replace(
    /(\[T-001\].*\| )☐ TODO( \|)/,
    "$1⏳ DOING (s1)$2",
  );
  const config = JSON.stringify({ board: "tickets", branch: "main", test: "bun test" }) + "\n";
  const made = once(() =>
    project("migrate", {
      "vixtab.config.json": config,
      "tickets/README.md": readme,
      "tickets/T-001-busy.md": renderTicket("T-001", "Busy", { area: "a.md" }),
      "tickets/T-002-later.md": renderTicket("T-002", "Later", { after: ["T-001"] }),
      "tickets/HANDOVER.md": "state\n",
      "src/app.ts": "export {};\n",
    }),
  );
  const at = async () => {
    const P = await made(), home = `${P}.vixtab`;
    return { P, home, B: join(home, "board") };
  };
  const mainFiles = async (P: string) => (await git(P, "fetch", "-q", "origin"), (await git(P, "ls-tree", "-r", "--name-only", "origin/main")).trim().split("\n"));
  const step = inOrder();

  step("refused while a ticket is in flight; --dry-run lists the plan and changes nothing", async () => {
    const { P, home, B } = await at();
    const r = await vt(P, "board", "migrate");
    expect(r.code).toBe(5);
    expect(r.err).toContain("Not migrated: T-001 (⏳ DOING (s1)) is in flight");
    expect(r.err).toContain("--force");
    expect((await vt(P, "ticket", "release", "T-001")).code).toBe(0); // a legacy write: one more commit on main
    const before = await git(P, "rev-parse", "origin/main");
    const d = await vt(P, "board", "migrate", "--dry-run");
    expect(d.code).toBe(0);
    expect(d.out).toContain("Dry run: nothing is changed.");
    expect(d.out).toMatch(/Would import 4 file\(s\) from origin\/main at [0-9a-f]{12} into the private board/);
    expect(d.out).toContain("tickets/T-002-later.md");
    expect(d.out).toContain('Would commit "Move the VixTab board out of the repository" on origin/main, removing tickets/ (4 file(s)) and vixtab.config.json');
    expect(d.out).toContain("remain in the git history of origin");
    expect(existsSync(B) || existsSync(join(home, "vixtab.config.json"))).toBe(false);
    await git(P, "fetch", "-q", "origin");
    expect(await git(P, "rev-parse", "origin/main")).toBe(before);
  });

  step("moves the board into <home>/board and removes it from main in one commit", async () => {
    const { P, home, B } = await at();
    const released = (await git(P, "rev-parse", "origin/main")).trim();
    const r = await vt(P, "board", "migrate");
    expect(r.code).toBe(0);
    expect(r.err).toBe("");
    expect(r.out).toContain("Removed tickets/ (4 file(s)) and vixtab.config.json from origin/main");
    expect(r.out).toContain("Rewriting that history is your own decision");
    // The private board: every file, the import commit (verbatim), then the current protocol text above the same table.
    expect((await git(B, "log", "--format=%an %s")).trim().split("\n")).toEqual([
      "Somebody tickets: protocol text for the private board",
      `Somebody import from origin/main at ${released.slice(0, 12)}`,
    ]);
    expect((await git(B, "ls-files")).trim().split("\n").sort()).toEqual(["HANDOVER.md", "README.md", "T-001-busy.md", "T-002-later.md", "TEMPLATE.md"]);
    expect(await git(B, "show", `HEAD~1:README.md`)).toBe(await git(P, "show", `${released}:tickets/README.md`));
    const now = readFileSync(join(B, "README.md"), "utf8");
    expect(now).toContain("The board is private to this machine");
    expect(now).toMatch(/\[T-001\].*☐ TODO/);
    expect(readFileSync(join(home, "vixtab.config.json"), "utf8")).toBe(config);
    // Main: one commit on top, which only deletes the board and the config.
    expect(await mainFiles(P)).toEqual(["README.md", "src/app.ts"]);
    expect(await git(P, "log", "--format=%s", `${released}..origin/main`)).toBe("Move the VixTab board out of the repository\n");
    expect((await git(P, "diff", "--name-status", released, "origin/main")).trim().split("\n").every((l) => l.startsWith("D\t"))).toBe(true);
  });

  step("a second run has nothing to migrate; every command uses the private board without the warning", async () => {
    const { P, B } = await at();
    const again = await vt(P, "board", "migrate");
    expect(again.code).toBe(0);
    expect(again.out).toContain("Nothing to migrate: the board is private");
    await git(P, "pull", "-q", "--ff-only");
    expect(existsSync(join(P, "tickets"))).toBe(false);
    const list = await vt(P, "ticket", "list", "--json");
    expect(list.err).toBe("");
    expect(printed(list).map((t: any) => t.id)).toEqual(["T-001", "T-002"]);
    expect((await vt(P, "ticket", "new", "Third")).out).toMatch(/^id=T-003 file=.*T-003-third\.md$/m);
    expect(await git(B, "log", "-1", "--format=%s")).toBe("tickets: add Third\n");
    expect(printed(await vt(P, "status", "--json", "--offline")).board).toMatchObject({ kind: "private", total: 3 });
    expect(await mainFiles(P)).toEqual(["README.md", "src/app.ts"]);
  });

  step("board path and board write", async () => {
    const { P, B } = await at();
    // TEMP can be an 8.3 short path (CI runners: C:\Users\RUNNER~1\…), while the CLI prints the long form it gets from git.
    const real = (p: string) => realpathSync.native(p).replace(/\\/g, "/");
    expect(real((await vt(P, "board", "path")).out.trim())).toBe(real(B));
    writeFileSync(join(root, "handover.md"), "next: T-003\n");
    const w = await vt(P, "board", "write", "HANDOVER.md", "--file", join(root, "handover.md"));
    expect(w.code).toBe(0);
    expect(readFileSync(join(B, "HANDOVER.md"), "utf8")).toBe("next: T-003\n");
    expect(await git(B, "log", "-1", "--format=%s")).toBe("tickets: write HANDOVER.md\n");
    expect((await vt(P, "board", "write", "HANDOVER.md", "--file", join(root, "handover.md"))).out).toContain("unchanged");
    const stdin = await sh([process.execPath, cli, "board", "write", "notes/plan.md", "--file", "-"], P, {}, Buffer.from("plan\n"));
    expect(stdin.code).toBe(0);
    expect(readFileSync(join(B, "notes", "plan.md"), "utf8")).toBe("plan\n");
    for (const bad of ["README.md", "T-001-busy.md", "../x.md", ".git/config"]) expect((await vt(P, "board", "write", bad, "--file", join(root, "handover.md"))).code).toBe(2);
    expect(await git(B, "status", "--porcelain")).toBe("");
  });
});

describe("board migrate --keep-on-main, then without it", () => {
  const c = { prefix: "T-", digits: 3, branch: "main" } as any;

  concurrent("keeps the old copy on main; a later run removes it while it is still what was imported", async () => {
    const P = await project("migrate-keep", {
      "vixtab.config.json": JSON.stringify({ branch: "main" }),
      "tickets/README.md": addRow(boardReadme(c), { id: "T-001", file: "T-001-old.md", title: "Old", after: [] }),
      "tickets/T-001-old.md": renderTicket("T-001", "Old", {}),
    });
    const B = join(`${P}.vixtab`, "board");
    const k = await vt(P, "board", "migrate", "--keep-on-main");
    expect(k.code).toBe(0);
    expect(k.out).toContain("Kept tickets/ (2 file(s)) and vixtab.config.json on origin/main (--keep-on-main)");
    expect(existsSync(join(B, "T-001-old.md"))).toBe(true);
    await git(P, "fetch", "-q", "origin");
    expect(await git(P, "log", "--format=%s", "origin/main")).toBe("initial\n");
    expect((await vt(P, "ticket", "list")).err).toBe(""); // the private board wins: no warning
    expect((await vt(P, "board", "migrate", "--keep-on-main")).out).toContain("kept (--keep-on-main)");
    const r = await vt(P, "board", "migrate");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Removed tickets/ (2 file(s)) and vixtab.config.json from origin/main");
    expect((await git(B, "log", "--format=%s")).split("\n").filter((s) => s.startsWith("import from")).length).toBe(1); // not imported twice
    await git(P, "fetch", "-q", "origin");
    expect(await git(P, "ls-tree", "-r", "--name-only", "origin/main")).toBe("README.md\n");
  });
});

describe("ids and branches from an outside system", () => {
  const made = once(() => project("outside"));
  const at = async () => {
    const P = await made(), home = `${P}.vixtab`;
    return { P, home, B: join(home, "board") };
  };
  /** A branch on origin only (no local branch, no remote-tracking ref here) with one commit on top of `base`; returns its sha. */
  const remoteOnly = async (P: string, branch: string, base: string, file: string) => {
    await git(P, "checkout", "-q", "-b", branch, base);
    writeFileSync(join(P, file), `${file}\n`);
    await git(P, "add", file);
    await git(P, "commit", "-q", "-m", `work on ${branch}`);
    const sha = (await git(P, "rev-parse", "HEAD")).trim();
    await git(P, "push", "-q", "origin", branch);
    await git(P, "checkout", "-q", "main");
    await git(P, "branch", "-q", "-D", branch);
    await git(P, "update-ref", "-d", `refs/remotes/origin/${branch}`);
    return sha;
  };
  const step = inOrder();

  step("new --id keeps the id; the same id again exits 5; the own numbering goes on", async () => {
    const { P, B } = await at();
    expect((await vt(P, "init")).code).toBe(0);
    expect((await vt(P, "ticket", "new", "First")).out).toMatch(/^id=T-001 /m);
    const n = await vt(P, "ticket", "new", "Job twelve", "--id", "JOB-12");
    expect(n.code).toBe(0);
    expect(n.out).toMatch(/^id=JOB-12 file=.*JOB-12-job-twelve\.md$/m);
    expect(readFileSync(join(B, "JOB-12-job-twelve.md"), "utf8")).toStartWith("# JOB-12: Job twelve\n");
    const again = await vt(P, "ticket", "new", "Again", "--id", "JOB-12");
    expect(again.code).toBe(5);
    expect(again.err).toContain("JOB-12 already exists");
    expect((await vt(P, "ticket", "new", "Bad", "--id", "job-12")).code).toBe(2);
    expect((await vt(P, "ticket", "new", "Second", "--after", "JOB-12")).out).toMatch(/^id=T-002 /m);
    const list = printed(await vt(P, "ticket", "list", "--json"));
    expect(list.map((t: any) => [t.id, t.after])).toEqual([["T-001", []], ["JOB-12", []], ["T-002", ["JOB-12"]]]);
    expect((await vt(P, "ticket", "list")).out).toMatch(/^JOB-12 +☐ TODO +— +Job twelve$/m);
    expect((await vt(P, "ticket", "show", "JOB-12")).out).toContain("# JOB-12: Job twelve");
  });

  step("claim --branch --from: the worktree is on that branch from that ref; merge, done and release use the branch", async () => {
    const { P, home, B } = await at();
    const dev = await remoteOnly(P, "dev", "main", "dev.txt");
    const r = await vt(P, "ticket", "claim", "JOB-12", "--as", "runner", "--branch", "job/abc-12", "--from", "origin/dev");
    expect(r.code).toBe(0);
    expect(r.out).toContain("(branch job/abc-12, from origin/dev)");
    const W = join(home, "wt-JOB-12");
    expect((await git(W, "symbolic-ref", "--short", "HEAD")).trim()).toBe("job/abc-12");
    expect((await git(W, "rev-parse", "HEAD")).trim()).toBe(dev);
    expect(JSON.parse(readFileSync(join(home, "locks", "tickets", "JOB-12", "claim.json"), "utf8")).branch).toBe("job/abc-12");
    expect(readFileSync(join(B, "JOB-12-job-twelve.md"), "utf8")).toContain("branch `job/abc-12`");
    expect(readFileSync(join(W, ".vixtab.env"), "utf8")).toContain('VIXTAB_TICKET="JOB-12"');
    expect(printed(await vt(P, "ticket", "list", "--json"))[1]).toMatchObject({ id: "JOB-12", status: "⏳ DOING (runner)", holder: "runner" });
    const moved = await vt(P, "ticket", "claim", "JOB-12", "--takeover", "--branch", "other");
    expect(moved.code).toBe(2);
    expect(moved.err).toContain("is on branch job/abc-12");

    writeFileSync(join(W, "job.txt"), "job\n");
    await git(W, "add", "job.txt");
    await git(W, "commit", "-q", "-m", "job work");
    expect((await vt(P, "ticket", "merge", "JOB-12", "--", "git", "--version")).code).toBe(0);
    await git(P, "fetch", "-q", "origin");
    expect((await git(P, "log", "--format=%s", "origin/main")).trim().split("\n")).toEqual(["job work", "work on dev", "initial"]);
    const tf = join(B, "JOB-12-job-twelve.md");
    writeFileSync(tf, readFileSync(tf, "utf8").replace("_(the session that works on this ticket fills this in: commits, tests run, notes)_", "Done."));
    const d = await vt(P, "ticket", "done", "JOB-12");
    expect(d.code).toBe(0);
    expect(d.out).toContain("Removed worktree and branch job/abc-12.");
    expect(existsSync(W)).toBe(false);
    expect(await git(P, "branch", "--list", "job/abc-12")).toBe("");
    expect(printed(await vt(P, "ticket", "list", "--json"))[1].status).toBe("✅ DONE (runner)");
  });

  step("a branch the remote already has: the worktree continues it; own ids keep vixtab/<id> from main", async () => {
    const { P, home } = await at();
    const old = await remoteOnly(P, "job/old-7", "main", "old.txt");
    expect((await vt(P, "ticket", "new", "Job seven", "--id", "JOB-7")).code).toBe(0);
    const r = await vt(P, "ticket", "claim", "JOB-7", "--branch", "job/old-7", "--from", "origin/main");
    expect(r.code).toBe(0);
    expect(r.out).toContain("(branch job/old-7, from origin/job/old-7)");
    expect((await git(join(home, "wt-JOB-7"), "rev-parse", "HEAD")).trim()).toBe(old);
    for (const bad of [["--branch", "main"], ["--branch", "a..b"], ["--from", "no-such-ref"]]) {
      const x = await vt(P, "ticket", "claim", "T-001", ...bad);
      expect(x.code).toBe(2);
      expect(existsSync(join(home, "locks", "tickets", "T-001"))).toBe(false); // nothing stays locked
    }
    const own = await vt(P, "ticket", "claim", "T-001");
    expect(own.code).toBe(0);
    expect(own.out).toContain("(branch vixtab/T-001, from origin/main)");
    expect((await vt(P, "ticket", "overlap")).out).toMatch(/^T-001: 0 file\(s\)\nJOB-7: 1 file\(s\)$/m);
    expect((await vt(P, "ticket", "release", "T-001")).out).toContain("Removed worktree and branch vixtab/T-001.");
    expect((await vt(P, "ticket", "release", "JOB-7")).out).toContain("has unmerged work — kept");
    // The kept worktree is continued with --takeover, on its own branch (its claim, and the record of the branch, are gone).
    expect((await vt(P, "ticket", "claim", "JOB-7")).code).toBe(5);
    expect(existsSync(join(home, "locks", "tickets", "JOB-7"))).toBe(false);
    const again = await vt(P, "ticket", "claim", "JOB-7", "--takeover", "--as", "next");
    expect(again.code).toBe(0);
    expect(again.out).toContain("Took over JOB-7 for next.");
    expect(again.out).toContain("(branch job/old-7)");
    const claim = () => JSON.parse(readFileSync(join(home, "locks", "tickets", "JOB-7", "claim.json"), "utf8")), held = claim();
    expect([held.session, held.branch]).toEqual(["next", "job/old-7"]);
    // A takeover that fails leaves the claim with whoever had it.
    await git(P, "worktree", "remove", "--force", join(home, "wt-JOB-7"));
    expect((await vt(P, "ticket", "claim", "JOB-7", "--takeover", "--as", "third", "--branch", "job/new-7", "--from", "no-such-ref")).code).toBe(2);
    expect(claim()).toEqual(held);
    // …and does not take it from a third one that has taken over meanwhile: here while the command asks the remote.
    const third = JSON.stringify({ ...held, session: "meanwhile" }), its = join(home, "locks", "tickets", "JOB-7", "claim.json").replace(/\\/g, "/");
    await git(P, "config", "remote.origin.uploadpack", `f() { printf '%s' '${third}' > '${its}'; git-upload-pack "$@"; }; f`);
    expect((await vt(P, "ticket", "claim", "JOB-7", "--takeover", "--as", "third", "--branch", "job/new-7", "--from", "no-such-ref")).code).toBe(2);
    await git(P, "config", "--unset", "remote.origin.uploadpack");
    expect(claim()).toEqual(JSON.parse(third));
  });
});
