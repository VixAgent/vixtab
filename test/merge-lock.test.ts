// The "merge-main" lock: granted in arrival order across processes, an older CLI that only polls still kept out; ticket done
// on a private board does not wait for it, on a legacy board it still goes through it. Through the CLI, in throwaway repositories.
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ANSWER_PLACEHOLDER, addRow, boardReadme, renderTicket } from "../src/core/board.ts";
import { Locks } from "../src/core/locks.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-mergelock-"));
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

type Out = { code: number; out: string; err: string };
const sh = (cmd: string[], cwd: string): Out => {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = (cwd: string, ...a: string[]) => {
  const r = sh(["git", ...a], cwd);
  if (r.code !== 0) throw new Error(`git ${a.join(" ")}: ${r.err}`);
  return r.out;
};
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
/** The CLI in the background. */
function vtLater(cwd: string, ...a: string[]) {
  const p = Bun.spawn([process.execPath, cli, ...a], { cwd, env, stdout: "pipe", stderr: "pipe" });
  let exited = false;
  const result: Promise<Out> = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => {
    exited = true;
    return { code, out, err };
  });
  return { result, exited: () => exited, kill: () => p.kill() };
}
/** Wait until `ok()` holds, up to `ms`. */
async function until(ok: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (ok()) return true;
  return ok();
}

/** <dir>/origin.git (bare) + <dir>/project with one commit on main, and `files` in that commit. */
function project(name: string, files: Record<string, string> = {}): string {
  const dir = join(root, name), P = join(dir, "project");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "project");
  git(P, "checkout", "-q", "-B", "main");
  git(P, "config", "user.name", "Test");
  git(P, "config", "user.email", "test@example.invalid");
  for (const [p, t] of Object.entries({ "README.md": "# Demo\n", ...files })) {
    mkdirSync(join(P, p, ".."), { recursive: true });
    writeFileSync(join(P, p), t);
  }
  git(P, "add", "-A");
  git(P, "commit", "-q", "-m", "initial");
  git(P, "push", "-q", "-u", "origin", "main");
  return P;
}

describe("merge-main across processes", () => {
  test("queued takers get the lock in arrival order; a taker that only polls (an older CLI) is still kept out", async () => {
    const dir = join(root, "locks-order"), log = join(root, "order.log");
    const script = join(root, "taker.ts");
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs";
import { Locks } from ${JSON.stringify(pathToFileURL(join(import.meta.dir, "..", "src", "core", "locks.ts")).href)};
const [dir, who, mode, log] = process.argv.slice(2);
const L = new Locks(dir);
let release: (() => void) | null = null;
if (mode === "poll") while (!(release = L.tryTake("merge-main", who))) await Bun.sleep(20);
else release = await L.take("merge-main", 60_000, who, { queue: true });
appendFileSync(log, "in " + who + "\\n");
await Bun.sleep(200);
appendFileSync(log, "out " + who + "\\n");
release();
`,
    );
    writeFileSync(log, "");
    const L = new Locks(dir);
    const hold = L.tryTake("merge-main", "holder")!;
    const procs: ReturnType<typeof Bun.spawn>[] = [];
    const start = (who: string, mode: string) => procs.push(Bun.spawn([process.execPath, script, dir, who, mode, log], { env, stdout: "ignore", stderr: "pipe" }));
    start("poller", "poll");
    for (const [i, who] of ["A", "B", "C"].entries()) {
      start(who, "queue");
      expect(await until(() => L.waiters("merge-main").length === i + 1, 15_000)).toBe(true);
    }
    expect(L.waiters("merge-main").map((w) => w.note)).toEqual(["A", "B", "C"]);
    appendFileSync(log, "in holder\nout holder\n");
    hold();
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes).toEqual([0, 0, 0, 0]);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    // Never two holders at once: every "in" is followed by the same taker's "out".
    for (let i = 0; i < lines.length; i += 2) expect([lines[i], lines[i + 1]]).toEqual([lines[i], lines[i].replace("in ", "out ")]);
    expect(lines.filter((l) => l.startsWith("in ")).map((l) => l.slice(3)).filter((w) => w !== "poller" && w !== "holder")).toEqual(["A", "B", "C"]);
    expect(existsSync(join(dir, "merge-main.lock"))).toBe(false);
    expect(L.waiters("merge-main")).toEqual([]);
  }, 90_000);
});

describe("ticket done and the merge-main lock", () => {
  test("private board: done writes ✅ DONE while another process holds merge-main, without waiting for it", async () => {
    const P = project("private");
    expect(vt(P, "init").code).toBe(0);
    const H = `${P}.vixtab`;
    expect(vt(P, "ticket", "new", "Add one").code).toBe(0);
    expect(vt(P, "ticket", "claim", "T-001", "--as", "S-1").code).toBe(0);
    const W = join(H, "wt-T-001");
    writeFileSync(join(W, "one.txt"), "one\n");
    git(W, "add", "one.txt");
    git(W, "commit", "-q", "-m", "add one.txt");
    expect(vt(P, "ticket", "merge", "T-001").code).toBe(0);
    const f = join(H, "board", readdirSync(join(H, "board")).find((x) => x.startsWith("T-001-"))!);
    writeFileSync(f, readFileSync(f, "utf8").replace(ANSWER_PLACEHOLDER, "Added one.txt."));

    const L = new Locks(join(H, "locks"));
    const hold = L.tryTake("merge-main", "a long merge")!;
    try {
      const done = vtLater(P, "ticket", "done", "T-001");
      const finished = await until(done.exited, 30_000);
      if (!finished) done.kill();
      const r = await done.result;
      expect(finished).toBe(true);
      expect([r.code, r.err]).toEqual([0, expect.not.stringContaining("waiting for lock merge-main")]);
      expect(L.owner("merge-main")?.note).toBe("a long merge"); // still ours: done never took it
      expect(readFileSync(f, "utf8")).toMatch(/✅ DONE \(S-1\) — session \*\*S-1\*\* \(/);
      expect(readFileSync(f, "utf8")).toContain("Added one.txt.");
      expect(git(join(H, "board"), "status", "--porcelain")).toBe("");
      expect(existsSync(W)).toBe(false);
    } finally {
      hold();
    }
  }, 90_000);

  test("legacy board: done waits in line for merge-main, then pushes ✅ DONE with the code", async () => {
    const c = { prefix: "T-", digits: 3, branch: "main" } as any;
    const P = project("legacy", {
      "vixtab.config.json": JSON.stringify({ board: "tickets", branch: "main" }),
      "tickets/README.md": addRow(boardReadme(c), { id: "T-001", file: "T-001-old.md", title: "Old", after: [] }),
      "tickets/T-001-old.md": renderTicket("T-001", "Old", { area: "x.md" }),
    });
    const H = `${P}.vixtab`, origin = join(root, "legacy", "origin.git");
    expect(vt(P, "ticket", "claim", "T-001", "--as", "S-1").code).toBe(0);
    const W = join(H, "wt-T-001");
    writeFileSync(join(W, "x.md"), "x\n");
    const tf = join(W, "tickets", "T-001-old.md");
    writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, "Added x.md."));
    git(W, "add", "x.md", "tickets/T-001-old.md");
    git(W, "commit", "-q", "-m", "add x.md");
    expect(vt(P, "ticket", "merge", "T-001").code).toBe(0);

    const L = new Locks(join(H, "locks"));
    let hold: (() => void) | null = L.tryTake("merge-main", "a long merge")!;
    try {
      const done = vtLater(P, "ticket", "done", "T-001");
      expect(await until(() => L.waiters("merge-main").some((w) => w.note.startsWith("merge ")), 30_000)).toBe(true);
      await Bun.sleep(500);
      expect(done.exited()).toBe(false);
      hold();
      hold = null;
      const r = await done.result;
      expect(r.code).toBe(0);
      expect(git(origin, "show", "main:tickets/README.md")).toContain("✅ DONE (S-1)");
      expect(git(origin, "show", "main:tickets/T-001-old.md")).toContain("Added x.md.");
      expect(L.waiters("merge-main")).toEqual([]);
    } finally {
      hold?.();
    }
  }, 90_000);
});
