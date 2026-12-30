// A file on a session's disk that git ignores there and another commit has as its own: git overwrites or deletes it without a word when that commit comes into
// the worktree, by a checkout, a rebase or a reset. The merge worker and the commands stop before that and name the file (ignoredInTheWay in src/core/ticketwt.ts).
import { afterAll, describe, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ignoredInTheWay } from "../src/core/ticketwt.ts";
import { IS_WIN } from "../src/core/util.ts";
import { back, bad, files, merged, tickets, together, two } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { TESTER, gitWith } from "./git.ts";
import { type Project, STEPS, handRepo } from "./handrepo.ts";
import { hold } from "./hold.ts";
import { test } from "./quiet.ts";

const { project, git } = handRepo("vixtab-batchign-"), NEVER = { merge: { gateWorktree: false } }, GATE = { merge: { gateWorktree: true } }, mine = "the session's\n";
const cfg = { ...files, "local.cfg": "main's\n" };
const branch = async (W: string) => (await git(W, "rev-parse", "--abbrev-ref", "HEAD")).trim(), text = (W: string, f: string) => (existsSync(join(W, f)) ? readFileSync(join(W, f), "utf8") : null);
/** A ticket that takes `file` out of git, and has git ignore it; its session's own stays on disk, unless `own` is null. */
const takesOut = async (p: Project, file: string, own: string | null, more: Record<string, string> = {}) => {
  const t = await p.worked({ ".gitignore": `${files[".gitignore"]}${file}\n`, ...more });
  await p.change(t.W, { [file]: null }, t.id);
  if (own !== null) writeFileSync(join(t.W, file), own);
  return t;
};
/** The session does what the message says: the file away, a rebase, the file back. */
const rebased = async (W: string, file: string) => {
  rmSync(join(W, file));
  await git(W, "fetch", "-q", "origin", "main");
  await git(W, "rebase", "-q", "origin/main");
  writeFileSync(join(W, file), mine);
};

describe("a ticket takes a file out of git that its session goes on using", () => {
  concurrent("tested in its own worktree, and main has moved: it comes back before anything is touched; rebased by its session, it gets in, and the file is there", async () => {
    const p = await project("own", NEVER, cfg), t = await takesOut(p, "local.cfg", mine), said = /wt-T-001 has files that git ignores there and that main or a commit of the ticket holds \(local\.cfg\): .* run git rebase origin\/main .*NOT pushed to main/;
    await p.past([{ "notes.txt": "moved\n" }, "moves main"]);
    p.runs();
    const r = await p.vt(p.P, "ticket", "merge", t.id);
    expect([r.code, r.err, p.runs(), text(t.W, "local.cfg"), await branch(t.W)]).toEqual([1, expect.stringMatching(said), [], mine, `vixtab/${t.id}`]);
    await rebased(t.W, "local.cfg");
    await p.ok("ticket", "merge", t.id);
    expect([merged(p), text(t.W, "local.cfg"), await branch(t.W)]).toEqual([[t.id], mine, `vixtab/${t.id}`]);
  });

  concurrent("its tests make that file, and main moves while they run: that one is nobody's, so the ticket is tested again and gets in", async () => {
    const makes = { name: "makes", run: "echo made > local.cfg" }, p = await project("made", { ...NEVER, tests: { steps: [makes, ...STEPS.steps] } }, cfg), t = await takesOut(p, "local.cfg", null, { "src/b.ts": two });
    await p.past([{ "notes.txt": "moved\n" }, "moves main"]);
    p.hold("b");
    const end = p.vt(p.P, "ticket", "merge", t.id);
    await p.running("b");
    await p.past([{ "notes.txt": "again\n" }, "moves it again"]);
    p.go("b");
    const r = await end;
    expect([r.code ? r.out + r.err : "in", merged(p), p.log().match(/moved while the batch was tested/g)?.length]).toEqual(["in", [t.id], 1]);
  });

  concurrent("it conflicts with main: its worktree is not rebased over the file", async () => {
    const p = await project("conflict", GATE, cfg), t = await takesOut(p, "local.cfg", mine, { "src/a.ts": two });
    await p.past([{ "src/a.ts": "export const v = 3;\n" }, "changes the same"]);
    const r = await p.vt(p.P, "ticket", "hand-over", t.id);
    expect([r.code, r.err, text(t.W, "local.cfg"), await branch(t.W)]).toEqual([1, expect.stringContaining("(local.cfg)"), mine, `vixtab/${t.id}`]);
    rmSync(join(t.W, "local.cfg"));
    expect((await p.vt(p.P, "ticket", "hand-over", t.id)).code).toBe(4);
  });

  concurrent("main is to be asked in a ticket's own worktree: not in one where that would overwrite the file", async () => {
    const p = await project("asked", {}, { ...cfg, "src/e.ts": bad }), [a, b] = [await takesOut(p, "local.cfg", mine), ...(await tickets(p, ["src/c.ts", two]))];
    await together(p, [a, b]);
    expect(p.log()).toMatch(/test\/e\.test\.ts \("e is positive"\): red on main [0-9a-f]{10} in T-002's own worktree too/);
    expect([merged(p), back(p, [a, b])]).toEqual([[a.id, b.id], [undefined, undefined]]);
  });
});

concurrent("main has a file since that the ticket has git ignore: on main, the ticket's worktree stays as it is until the session's own is away", async () => {
  const p = await project("since", GATE), t = await p.worked({ ".gitignore": `${files[".gitignore"]}new.cfg\n` });
  writeFileSync(join(t.W, "new.cfg"), mine);
  await p.past([{ "new.cfg": "main's\n" }, "adds it"]);
  const r = await p.vt(p.P, "ticket", "merge", t.id);
  expect([r.code, r.out + r.err, merged(p), text(t.W, "new.cfg")]).toEqual([1, expect.stringMatching(/it is on main as handed over .*wt-T-001 has files that git ignores there and that main holds now \(new\.cfg\): move them away/), [t.id], mine]);
  rmSync(join(t.W, "new.cfg"));
  await p.ok("ticket", "merge", t.id);
  expect([text(t.W, "new.cfg"), (await git(t.W, "rev-parse", "HEAD")).trim()]).toEqual(["main's\n", await p.mainHead()]);
});

if (IS_WIN) concurrent("main is to be asked in a ticket's own worktree, where a program holds a source file open: git leaves it as it was, so nothing is asked there", async () => {
  const p = await project("held", {}, { ...files, "src/e.ts": bad }), ts = await tickets(p, ["src/b.ts", two], ["src/c.ts", two]), free = await hold(join(ts[0].W, "src/b.ts"));
  try {
    await together(p, ts);
  } finally {
    await free();
  }
  expect(p.log()).toMatch(/test\/e\.test\.ts \("e is positive"\): red on main [0-9a-f]{10} in T-002's own worktree too/);
});

describe("what is in the way of a commit", () => {
  const root = mkdtempSync(join(tmpdir(), "vixtab-ign-")), run = gitWith({ set: TESTER });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  /** A repository on a branch that ignores `ignore`; main has `there` beside it; `disk` is on disk then. */
  const repo = (ignore: string, there: Record<string, string>, disk: Record<string, string>, both: Record<string, string> = {}) => {
    const W = join(root, `r${++n}`), g = (...a: string[]) => run(W, ...a), put = (o: Record<string, string>) => {
      for (const [f, t] of Object.entries(o)) mkdirSync(dirname(join(W, f)), { recursive: true }), writeFileSync(join(W, f), t);
    };
    const commit = (o: Record<string, string>, title: string) => (put(o), g("add", "-f", "-A"), g("commit", "-q", "--allow-empty", "-m", title));
    mkdirSync(W);
    g("init", "-q", "-b", "main");
    commit({ "a.txt": "1\n", ...both }, "first");
    g("branch", "ticket");
    commit(there, "main's");
    g("checkout", "-q", "ticket");
    commit({ ".gitignore": ignore }, "ignores it");
    put(disk);
    return { W, g, put };
  };

  test("a file, a folder where main has a file, a file where main has a folder; not what git holds, nor what main has elsewhere", () => {
    const r = repo("*.cfg\ngen\nout\n", { "x.cfg": "", "sub/y.cfg": "", "z.cfg": "", gen: "", "out/deep/a": "", "b.txt": "" }, { "x.cfg": mine, "sub/y.cfg": mine, "other.cfg": mine, "gen/deep/1": mine, out: mine });
    expect(ignoredInTheWay(r.W, "main")).toEqual(["gen/", "out", "sub/y.cfg", "x.cfg"]);
  });

  test("a folder of files that git holds, or of none, is nobody's loss", () => {
    const r = repo("none\n", {}, {}, { "gen/a": "1\n" });
    r.g("checkout", "-q", "main");
    r.g("rm", "-q", "-r", "gen");
    r.put({ gen: "a file\n", empty: "a file\n" });
    r.g("add", "-A");
    r.g("commit", "-q", "-m", "a file in its place");
    r.g("checkout", "-q", "ticket");
    mkdirSync(join(r.W, "empty/deep"), { recursive: true });
    expect(ignoredInTheWay(r.W, "main")).toEqual([]);
  });

  test("main writes the name of a file with other letters big: git holds that one", () => {
    const r = repo("none\n", {}, {}, { "Read.me": "1\n" });
    r.g("checkout", "-q", "main");
    r.g("mv", "Read.me", "tmp");
    r.g("mv", "tmp", "read.me");
    r.g("commit", "-q", "-m", "writes it small");
    r.g("checkout", "-q", "ticket");
    expect([existsSync(join(r.W, "Read.me")), ignoredInTheWay(r.W, "main")]).toEqual([true, []]);
  });

  test("a file that 1 commit of the ticket adds and the next one takes out is there for a moment while they are put on main", () => {
    const r = repo("mid.cfg\n", { "b.txt": "" }, {});
    r.put({ "mid.cfg": "of the commit\n" });
    r.g("add", "-f", "mid.cfg");
    r.g("commit", "-q", "-m", "in");
    r.g("rm", "-q", "mid.cfg");
    r.g("commit", "-q", "-m", "out");
    r.put({ "mid.cfg": mine });
    expect([ignoredInTheWay(r.W, "main"), ignoredInTheWay(r.W, "main", "ticket")]).toEqual([[], ["mid.cfg"]]);
  });
});
