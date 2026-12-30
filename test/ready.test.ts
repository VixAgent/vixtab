// A project whose preparation was copied (ready.ts) is what the CLI makes: the same files and git data, its own paths, and the merge worker takes it.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alive } from "../src/core/proc.ts";
import { concurrent } from "./e2e.ts";
import { FILES, type Project, handRepo, unitsOf, verified } from "./handrepo.ts";
import { read, ready } from "./ready.ts";
import { WAIT } from "./temp.ts";
import { until } from "./wait.ts";

// Nothing here is copied from another file or run, and each test has steps of its own.
const { root, git, project, did } = handRepo("vixtab-ready-", { READY_TEST: "1" }, false), other = handRepo("vixtab-ready-", { READY_TEST: "2" }, false);
const two = "export const v = 2;\n";

/**
 * The files of a project with their text; what differs from one time to the next is a sign: its folder, commits, times, pids, durations. Of a file that a
 * copy does not bring as it is (a log, git's index) the name; not what the machine shares, a record of what runs now, git's objects and examples.
 */
function looks(p: Project): Record<string, string> {
  const out: Record<string, string> = {}, names = [p.dir.replaceAll("\\", "/"), p.dir.replaceAll("/", "\\"), JSON.stringify(p.dir.replaceAll("/", "\\")).slice(1, -1)];
  for (const e of readdirSync(p.dir, { withFileTypes: true, recursive: true })) {
    const f = join(e.parentPath, e.name), name = f.slice(p.dir.length + 1).replaceAll("\\", "/");
    if (!e.isFile() || /\/objects\/|\/hooks\/.*\.sample$|^machine-locks\/|^runs\.log|^project\.vixtab\/progress\//.test(name)) continue;
    if (/\/index$|\/logs\/|\/(COMMIT_EDITMSG|FETCH_HEAD|ORIG_HEAD)$/.test(name)) {
      out[name] = "(is there)";
      continue;
    }
    let text = readFileSync(f, "utf8");
    for (const n of names) text = text.replaceAll(n, () => "<dir>");
    out[name.replace(/[0-9a-f]{64}/g, "<key>")] = text.replace(/\b[0-9a-f]{40}\b|\b[0-9a-f]{64}\b/g, "<sha>").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<time>").replace(/\b\d+(\.\d+)?(?=m?s\b)|(?<=[mM]s":\s*)[\d.]+|\b\d{13}\b|(?<="(pid|cpu|load|took)":\s*)[\d.]+/g, "<n>");
  }
  return out;
}

/** The files beside the projects: a copy brings nothing there. */
const beside = (known: string[]) => readdirSync(root, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(root.length + 1).replaceAll("\\", "/")).filter((f) => !known.some((k) => f.startsWith(`${k}/`))).map((f) => f.replace(/[0-9a-f]{16,}/g, "<key>")).sort();

describe("a copied project", () => {
  concurrent("is the one that the CLI makes, with its own paths; a changed board or a moved main is not copied over", async () => {
    /** The second ticket has the text of the first one in another file: that is 1 object for git. */
    const second = { "src/b.ts": two, "docs/new.md": "new\n" };
    const make = async (name: string, first: Record<string, string> = { "src/a.ts": two }) => {
      const p = await project(name);
      await verified(p);
      return { p, ts: [await p.worked(first), await p.worked(second)] };
    };
    const real = await make("real"), made = did.made;
    expect([made, did.copied]).toEqual([6, 0]); // clone, repo, init, verify, 2 tickets
    await make("between");
    expect([did.made, did.copied]).toEqual([made + 2, 5]); // clone is part of repo; the worktrees of the 2 tickets are what the claim made before
    const copy = await make("copy");
    expect([did.made, did.copied]).toEqual([made + 2, 12]);
    const apart = await make("apart", { "src/a.ts": "export const v = 3;\n" });
    expect([did.made, did.copied]).toEqual([made + 3, 18]); // the second ticket is copied whatever the first one is
    expect(looks(copy.p)).toEqual(looks(real.p));
    expect(beside(["real", "between", "copy", "apart"])).toEqual(["claude/skills/vixtab-orchestrate/SKILL.md", "claude/skills/vixtab-ticket/SKILL.md", "test.gitconfig"]); // the skills are init's: no test on these projects asks for them
    for (const { p, ts } of [real, copy, apart]) {
      expect(p.events("claimed").map((e) => [e.seq, e.id, e.worktree.replaceAll("\\", "/")])).toEqual(ts.map((t, i) => [i + 1, t.id, t.W.replaceAll("\\", "/")]));
      for (const d of [p.P, join(p.H, "board"), p.origin, ...ts.map((t) => t.W)]) {
        expect(await git(d, "fsck", "--no-dangling", "--no-progress")).toBe("");
        if (d !== p.origin) expect((await git(d, "status", "--porcelain")).split("\n").filter((l) => l && !l.includes("board") && !/ T-00\d-/.test(l))).toEqual([]);
      }
    }
    const said = async ({ p }: typeof real) => [await git(p.P, "config", "--local", "-l"), await git(p.P, "worktree", "list"), await git(join(p.H, "board"), "log", "--format=%s"), (await p.ok("ticket", "list")).out, (await p.ok("worktree", "list")).out]
      .map((t) => t.replaceAll(p.dir.replaceAll("\\", "/"), () => "<dir>").replaceAll(p.dir.replaceAll("/", "\\"), () => "<dir>").replace(/\b[0-9a-f]{7,40}\b/g, "<sha>").replace(/ +/g, " "));
    expect(await said(copy)).toEqual(await said(real));

    // The merge worker works in it, on what the copied verification has recorded.
    await copy.p.ok("ticket", "hand-over", copy.ts[0].id);
    await copy.p.idle();
    expect([unitsOf(copy.p.runs()), copy.p.returned(copy.ts[0].id), (await copy.p.status())[copy.ts[0].id]]).toEqual([["a"], null, "✅ DONE"]);
    // Its board is another one now: the next ticket is made for real, on the new main.
    const next = await copy.p.worked({ "src/c.ts": two });
    expect([did.made, did.copied, existsSync(join(next.W, "src/a.ts")) && readFileSync(join(next.W, "src/a.ts"), "utf8")]).toEqual([made + 4, 18, two]);
  });

  concurrent("another config of what a ticket gets, other files, a step that fails: not the copy of another one", async () => {
    const p = await other.project("env", { env: { DB: "db_{ticket}" } }, { ...FILES, "more.txt": "more\n" });
    const t = await p.worked({ "src/a.ts": two });
    expect([readFileSync(join(t.W, ".vixtab.env"), "utf8").includes('DB="db_T-001"'), readFileSync(join(t.W, "more.txt"), "utf8")]).toEqual([true, "more\n"]);
    let runs = 0;
    const fails = () => p.once("fails", async () => {
      writeFileSync(join(p.dir, "left.txt"), String(++runs));
      throw new Error("red");
    });
    await expect(fails()).rejects.toThrow("red");
    await expect(fails()).rejects.toThrow("red");
    expect([runs, other.did]).toEqual([2, { made: 4, copied: 0 }]); // clone, repo, init, ticket
  });

  concurrent("a step that another process does not get done, or was making when it was killed: made here", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vixtab-held-")), key = `${process.pid} ${Date.now()}`, maker = join(dir, "maker.ts"); // steps of this run only
    writeFileSync(maker, `import { writeFileSync } from "node:fs";
import { ready } from ${JSON.stringify(join(import.meta.dir, "ready.ts"))};
${WAIT}
const { step } = ready("held");
for (const x of ["1", "2"]) void step(x, "there-" + x, { key: ${JSON.stringify(key)} }, async () => {
  writeFileSync("making-" + x, "");
  await waitWhile(() => true);
});
`);
    const child = Bun.spawn([process.execPath, maker], { cwd: dir, env: { ...process.env }, stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    await until("the other process makes both steps", () => ["1", "2"].every((x) => existsSync(join(dir, `making-${x}`))), { pids: () => [child.pid] });
    const step = async (x: string, patience: number) => {
      const here = ready("held", true, patience), at = join(dir, `here-${x}`);
      await here.step(x, at, { key }, async () => writeFileSync(join(at, "x"), x));
      return here.did;
    };
    expect([await step("1", 500), alive(child.pid)]).toEqual([{ made: 1, copied: 0 }, true]);
    child.kill();
    await child.exited;
    expect(await step("2", Number.POSITIVE_INFINITY)).toEqual({ made: 1, copied: 0 });
    rmSync(dir, { recursive: true, force: true });
  });
});

test("what a project writes itself while a step is made in it is not brought to another one", async () => {
  const { step } = ready("lines", false), log = "project.vixtab/events.jsonl", dirs = ["a", "b"].map((d) => join(root, "lines", d)), line = (seq: number, id: string) => `{"seq":${seq},"id":"${id}"}\n`;
  for (const [i, dir] of dirs.entries()) {
    mkdirSync(join(dir, "project.vixtab"), { recursive: true });
    writeFileSync(join(dir, log), i ? line(1, "T-008") : "");
    await step("ticket", dir, { key: 1, lines: (l) => l.includes('"T-002"') }, async () => writeFileSync(join(dir, log), line(1, "T-001") + line(2, "T-002") + line(3, "T-001")));
  }
  expect(dirs.map((d) => readFileSync(join(d, log), "utf8"))).toEqual([line(1, "T-001") + line(2, "T-002") + line(3, "T-001"), line(1, "T-008") + line(2, "T-002")]);
});

test("a project is read while something in it is removed: what is gone is left out, any other error is one, and a lock of the test cache is no part of it", () => {
  const dir = mkdtempSync(join(tmpdir(), "vixtab-goes-")), cache = join(dir, "project.vixtab/test-cache");
  mkdirSync(join(dir, "goes/below"), { recursive: true });
  mkdirSync(join(cache, "prune.lock"), { recursive: true });
  for (const f of ["goes/below/x", "gone.txt", "stays.txt", "project.vixtab/test-cache/prune.lock/owner.json", "project.vixtab/test-cache/k.json"]) writeFileSync(join(dir, f), f);
  /** The folder that is listed first loses 2 of its entries right after. */
  let code = "";
  const list = (at: string) => {
    if (code && at !== dir) throw Object.assign(new Error(code), { code });
    const es = readdirSync(at, { withFileTypes: true });
    if (at === dir && !code) for (const f of ["goes", "gone.txt"]) rmSync(join(dir, f), { recursive: true });
    return es;
  };
  const { files, dirs } = read(dir, list);
  expect([[...files.keys()].sort(), dirs]).toEqual([["project.vixtab/test-cache/k.json", "stays.txt"], ["project.vixtab", "project.vixtab/test-cache"]]);
  code = "EACCES";
  expect(() => read(dir, list)).toThrow("EACCES");
  rmSync(dir, { recursive: true });
  expect(() => read(dir)).toThrow("ENOENT"); // the project itself is there
});
