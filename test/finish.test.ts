// ticket finish (the runner's merge after a headless session) and headless.merge = runner, through the CLI in throwaway
// repositories with a local bare remote.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-finish-"));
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

const sh = (cmd: string[], cwd: string, extra: Record<string, string> = {}) => {
  const r = Bun.spawnSync(cmd, { cwd, env: { ...env, ...extra }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = (cwd: string, ...a: string[]) => {
  const r = sh(["git", ...a], cwd);
  if (r.code !== 0) throw new Error(`git ${a.join(" ")}: ${r.err}`);
  return r.out;
};
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
const vtEnv = (extra: Record<string, string>, cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd, extra);

/** <dir>/origin.git (bare) + <dir>/project with one commit on main, initialized with a private board. */
function project(name: string): string {
  const dir = join(root, name), P = join(dir, "project");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "project");
  git(P, "checkout", "-q", "-B", "main");
  git(P, "config", "user.name", "Test");
  git(P, "config", "user.email", "test@example.invalid");
  writeFileSync(join(P, "README.md"), "# Demo\n");
  writeFileSync(join(P, "shared.txt"), "one\n");
  git(P, "add", "-A");
  git(P, "commit", "-q", "-m", "initial");
  git(P, "push", "-q", "-u", "origin", "main");
  expect(vt(P, "init").code).toBe(0);
  return P;
}

describe("ticket finish", () => {
  const P = project("finish"), H = `${P}.vixtab`;
  const origin = join(root, "finish", "origin.git");
  const remoteHead = (ref: string) => sh(["git", "rev-parse", "-q", "--verify", ref], origin).out.trim();
  const ticketText = (id: string) => {
    const f = readdirSync(join(H, "board")).find((x) => x.startsWith(`${id}-`))!;
    return { file: join(H, "board", f), text: readFileSync(join(H, "board", f), "utf8") };
  };
  const answer = (id: string) => {
    const t = ticketText(id);
    writeFileSync(t.file, t.text.replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
  };
  /** A ticket claimed by a "headless session" that committed `file` and wrote its Answer. */
  const worked = (id: string, title: string, file: string, text: string) => {
    expect(vt(P, "ticket", "new", title).code).toBe(0);
    expect(vt(P, "ticket", "claim", id, "--as", `S-${id}`).code).toBe(0);
    const W = join(H, `wt-${id}`);
    writeFileSync(join(W, file), text);
    git(W, "add", file);
    git(W, "commit", "-q", "-m", `change ${file}`);
    answer(id);
    return W;
  };
  /** Someone else's commit on main, so that a rebase gives the ticket's commits new SHAs. */
  const otherCommitOnMain = (file: string, text: string) => {
    git(P, "pull", "-q", "--ff-only", "origin", "main");
    writeFileSync(join(P, file), text);
    git(P, "add", file);
    git(P, "commit", "-q", "-m", `main: ${file}`);
    git(P, "push", "-q", "origin", "main");
  };
  const parse = (out: string) => {
    const lines = out.trim().split("\n");
    expect(lines.length).toBe(1); // --json: stdout is the JSON alone (test output and progress go to stderr)
    return JSON.parse(lines[0]);
  };

  test("green: merged onto main, ✅ DONE, worktree removed; --json lists the commits with their SHAs after the rebase", () => {
    const W = worked("T-001", "Green", "a.txt", "a\nb\n");
    const before = git(W, "rev-parse", "HEAD").trim();
    otherCommitOnMain("m1.txt", "m1\n");
    const r = vt(P, "ticket", "finish", "T-001", "--json", "--", "git", "--version");
    expect(r.code).toBe(0);
    expect(r.err).toContain("git version"); // the test command's output, on stderr
    const j = parse(r.out);
    const main = remoteHead("refs/heads/main");
    expect([j.result, j.id, j.branch]).toEqual(["merged", "T-001", "vixtab/T-001"]);
    expect(j.commits).toEqual([{ sha: main, title: "change a.txt", files: ["a.txt"], added: 2, deleted: 0 }]);
    expect(main).not.toBe(before);
    expect(existsSync(W)).toBe(false);
    expect(ticketText("T-001").text).toContain("✅ DONE");
    expect(ticketText("T-001").text).toContain("Done by T-001.");
    expect(remoteHead("refs/heads/vixtab/T-001")).toBe(""); // merged: no branch left on the remote
  }, 120_000);

  test("red tests: the branch is pushed for a look, main is unchanged, the ticket stays open (exit 3)", () => {
    const W = worked("T-002", "Red", "b.txt", "b\n");
    const main = remoteHead("refs/heads/main");
    const r = vt(P, "ticket", "finish", "T-002", "--json", "--", "git", "no-such-command");
    expect(r.code).toBe(3);
    const j = parse(r.out);
    expect([j.result, j.branch, j.branch_pushed]).toEqual(["tests-failed", "vixtab/T-002", true]);
    expect(j.message).toMatch(/^Tests failed \(exit \d+\)/);
    expect(remoteHead("refs/heads/main")).toBe(main);
    const head = git(W, "rev-parse", "HEAD").trim();
    expect(remoteHead("refs/heads/vixtab/T-002")).toBe(head);
    expect(j.commits.map((x: any) => [x.sha, x.title, x.files])).toEqual([[head, "change b.txt", ["b.txt"]]]);
    expect(existsSync(W)).toBe(true);
    expect(ticketText("T-002").text).toContain("⏳ DOING");
    // Red again after main moved: the rebase gives new SHAs, and the new tip replaces the pushed one (its changes are in it).
    otherCommitOnMain("m2.txt", "m2\n");
    const red2 = vt(P, "ticket", "finish", "T-002", "--json", "--", "git", "no-such-command");
    expect(red2.code).toBe(3);
    expect(parse(red2.out).branch_pushed).toBe(true);
    const rebased = git(W, "rev-parse", "HEAD").trim();
    expect(rebased).not.toBe(head);
    expect(remoteHead("refs/heads/vixtab/T-002")).toBe(rebased);
    // A commit on the remote branch that the worktree lacks is never replaced: reported, still exit 3.
    const other = join(root, "finish", "other");
    git(join(root, "finish"), "clone", "-q", "-b", "vixtab/T-002", "origin.git", "other");
    git(other, "-c", "user.name=O", "-c", "user.email=o@example.invalid", "commit", "-q", "--allow-empty", "-m", "someone else's");
    git(other, "push", "-q", "origin", "vixtab/T-002");
    const theirs = remoteHead("refs/heads/vixtab/T-002");
    writeFileSync(join(W, "b2.txt"), "x\n");
    git(W, "add", "b2.txt");
    git(W, "commit", "-q", "-m", "more b");
    const red3 = vt(P, "ticket", "finish", "T-002", "--json", "--", "git", "no-such-command");
    expect(red3.code).toBe(3);
    expect(parse(red3.out)).toMatchObject({ branch_pushed: false, message: expect.stringMatching(/not replaced/) });
    expect(remoteHead("refs/heads/vixtab/T-002")).toBe(theirs);
    // A fix, then finish again: main gets the work.
    writeFileSync(join(W, "b.txt"), "b fixed\n");
    git(W, "commit", "-q", "-am", "fix b");
    const again = vt(P, "ticket", "finish", "T-002", "--json", "--", "git", "--version");
    expect(again.code).toBe(0);
    expect(parse(again.out).commits.map((x: any) => x.title)).toEqual(["change b.txt", "more b", "fix b"]);
    git(P, "fetch", "-q", "origin");
    expect(git(P, "show", "origin/main:b.txt")).toBe("b fixed\n");
    expect(existsSync(W)).toBe(false);
  }, 120_000);

  test("rebase conflict: exit 4, the worktree is kept mid-rebase, main unchanged; finish again reports it again", () => {
    const W = worked("T-003", "Conflict", "shared.txt", "ticket's line\n");
    otherCommitOnMain("shared.txt", "main's line\n");
    const main = remoteHead("refs/heads/main");
    const r = vt(P, "ticket", "finish", "T-003", "--json", "--", "git", "--version");
    expect(r.code).toBe(4);
    const j = parse(r.out);
    expect([j.result, j.branch]).toEqual(["conflict", "vixtab/T-003"]);
    expect(j.commits.map((x: any) => [x.title, x.files])).toEqual([["change shared.txt", ["shared.txt"]]]);
    expect(remoteHead("refs/heads/main")).toBe(main);
    expect(remoteHead("refs/heads/vixtab/T-003")).toBe("");
    expect(existsSync(W)).toBe(true);
    expect(git(W, "status")).toMatch(/rebase in progress|You are currently rebasing/);
    const r2 = vt(P, "ticket", "finish", "T-003", "--json");
    expect(r2.code).toBe(4);
    expect(parse(r2.out).message).toMatch(/a rebase is still in progress/);
    // A fixing session resolves it; finish merges.
    writeFileSync(join(W, "shared.txt"), "main's line\nticket's line\n");
    git(W, "add", "shared.txt");
    expect(sh(["git", "rebase", "--continue"], W, { GIT_EDITOR: "true" }).code).toBe(0);
    expect(vt(P, "ticket", "finish", "T-003").code).toBe(0);
    expect(existsSync(W)).toBe(false);
  }, 120_000);

  test("--push-branch: the branch goes to the remote, main is untouched, then done", () => {
    const W = worked("T-004", "Push only", "d.txt", "d\n");
    const head = git(W, "rev-parse", "HEAD").trim();
    const main = remoteHead("refs/heads/main");
    const r = vt(P, "ticket", "finish", "T-004", "--push-branch", "--json", "--", "git", "--version");
    expect(r.code).toBe(0);
    const j = parse(r.out);
    expect([j.result, j.branch]).toEqual(["pushed", "vixtab/T-004"]);
    expect(j.commits).toEqual([{ sha: head, title: "change d.txt", files: ["d.txt"], added: 1, deleted: 0 }]);
    expect(remoteHead("refs/heads/vixtab/T-004")).toBe(head);
    expect(remoteHead("refs/heads/main")).toBe(main);
    expect(existsSync(W)).toBe(false);
    expect(ticketText("T-004").text).toMatch(/✅ DONE.*branch `vixtab\/T-004` pushed, not merged/);
  }, 120_000);

  test("refuses to start without an Answer or with uncommitted changes (exit 2, nothing pushed); --json says error", () => {
    expect(vt(P, "ticket", "new", "Unfinished").code).toBe(0);
    expect(vt(P, "ticket", "claim", "T-005", "--as", "S5").code).toBe(0);
    const W = join(H, "wt-T-005");
    writeFileSync(join(W, "e.txt"), "e\n");
    git(W, "add", "e.txt");
    git(W, "commit", "-q", "-m", "add e");
    const r = vt(P, "ticket", "finish", "T-005", "--json");
    expect(r.code).toBe(2);
    expect(parse(r.out)).toMatchObject({ result: "error", id: "T-005", message: expect.stringMatching(/Answer/) });
    answer("T-005");
    writeFileSync(join(W, "README.md"), "# changed, not committed\n");
    expect(vt(P, "ticket", "finish", "T-005").code).toBe(2);
    expect(remoteHead("refs/heads/vixtab/T-005")).toBe("");
    git(W, "checkout", "--", "README.md");
    expect(vt(P, "ticket", "finish", "T-005", "--push-branch").code).toBe(0);
  }, 120_000);

  test("events: failed (step finish) then pushed for red tests; merged then done for green", () => {
    const ev = sh([process.execPath, cli, "events", "--json"], P).out.trim().split("\n").map((l) => JSON.parse(l));
    const of = (id: string) => ev.filter((e) => e.id === id).map((e) => e.type + (e.step ? `:${e.step}` : ""));
    expect(of("T-001")).toEqual(["claimed", "merged", "done"]);
    expect(of("T-002")).toEqual(["claimed", "failed:finish", "pushed", "failed:finish", "pushed", "failed:finish", "merged", "done"]);
    expect(of("T-004")).toEqual(["claimed", "pushed", "done"]);
    expect(ev.find((e) => e.id === "T-004" && e.type === "pushed")).toMatchObject({ branch: "vixtab/T-004", pushed_to: "origin/vixtab/T-004" });
  });
});

describe('"headless": { "merge": "runner" }', () => {
  const P = project("runner"), H = `${P}.vixtab`;
  const cfg = join(H, "vixtab.config.json");
  const raw = existsSync(cfg) ? JSON.parse(readFileSync(cfg, "utf8")) : {};
  writeFileSync(cfg, JSON.stringify({ ...raw, headless: { ...(raw.headless ?? {}), merge: "runner" } }, null, 2));
  const headless = { VIXTAB_HEADLESS: "1" };

  test("a headless session's claim says the runner merges; its merge and done are refused (exit 2); finish works", () => {
    expect(vt(P, "ticket", "new", "Runner").code).toBe(0);
    const claim = vtEnv(headless, P, "ticket", "claim", "T-001", "--as", "H1");
    expect(claim.code).toBe(0);
    expect(claim.out).toMatch(/merge {4}: by the runner/);
    expect(claim.out).not.toContain("vixtab ticket merge");
    const W = join(H, "wt-T-001");
    writeFileSync(join(W, "r.txt"), "r\n");
    git(W, "add", "r.txt");
    git(W, "commit", "-q", "-m", "add r");
    const tf = readdirSync(join(H, "board")).find((x) => x.startsWith("T-001-"))!;
    writeFileSync(join(H, "board", tf), readFileSync(join(H, "board", tf), "utf8").replace(ANSWER_PLACEHOLDER, "Runner test."));
    for (const step of ["merge", "done"]) {
      const r = vtEnv(headless, P, "ticket", step, "T-001");
      expect(r.code).toBe(2);
      expect(r.err).toContain("left to the runner");
    }
    // The runner's finish merges.
    expect(vt(P, "ticket", "finish", "T-001", "--", "git", "--version").code).toBe(0);
    git(P, "fetch", "-q", "origin");
    expect(git(P, "show", "origin/main:r.txt")).toBe("r\n");
    expect(existsSync(W)).toBe(false);
    // A tab session (no VIXTAB_HEADLESS) is not affected.
    expect(vt(P, "ticket", "new", "Tab").code).toBe(0);
    const tab = vt(P, "ticket", "claim", "T-002", "--as", "tab");
    expect(tab.out).toContain("vixtab ticket merge T-002");
    expect(tab.out).not.toContain("by the runner");
    expect(vt(P, "ticket", "release", "T-002").code).toBe(0);
  }, 120_000);

  test("headless.merge accepts only session or runner", () => {
    const r = vtEnv({ VIXTAB_HEADLESS_MERGE: "nobody" }, P, "ticket", "list");
    expect(r.code).toBe(2);
    expect(r.err).toContain("headless.merge must be session or runner");
  });
});
