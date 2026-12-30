// ticket finish (the runner's merge after a headless session) and headless.merge = runner, through the CLI in throwaway
// repositories with a local bare remote, each test with a project of its own, side by side.
import { describe, expect } from "bun:test";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { cli, concurrent, e2e } from "./e2e.ts";

const { root, sh, git, vt, repo } = e2e("vixtab-finish-", {
  set: { VIXTAB_MERGE_HEAVY: "0" }, // merges start their tests without a heavy slot of the machine (merge-heavy.test.ts tests those)
});
const vtEnv = (extra: Record<string, string>, cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd, extra);

/** <dir>/origin.git (bare) + <dir>/project with one commit on main, initialized with a private board. */
async function project(name: string): Promise<string> {
  const P = await repo(join(root, name), { "README.md": "# Demo\n", "shared.txt": "one\n" });
  expect((await vt(P, "init")).code).toBe(0);
  return P;
}

describe("ticket finish", () => {
  /** A project of the test's own and its helpers. */
  const finishing = async (name: string) => {
    const dir = join(root, name), P = await project(name), H = `${P}.vixtab`;
    const origin = join(dir, "origin.git");
    const remoteHead = async (ref: string) => (await sh(["git", "rev-parse", "-q", "--verify", ref], origin)).out.trim();
    const ticketText = (id: string) => {
      const f = readdirSync(join(H, "board")).find((x) => x.startsWith(`${id}-`))!;
      return { file: join(H, "board", f), text: readFileSync(join(H, "board", f), "utf8") };
    };
    const answer = (id: string) => {
      const t = ticketText(id);
      writeFileSync(t.file, t.text.replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
    };
    /** A ticket claimed by a "headless session" that committed `file` and wrote its Answer. */
    const worked = async (id: string, title: string, file: string, text: string) => {
      expect((await vt(P, "ticket", "new", title, "--id", id)).code).toBe(0);
      expect((await vt(P, "ticket", "claim", id, "--as", `S-${id}`)).code).toBe(0);
      const W = join(H, `wt-${id}`);
      writeFileSync(join(W, file), text);
      await git(W, "add", file);
      await git(W, "commit", "-q", "-m", `change ${file}`);
      answer(id);
      return W;
    };
    /** Someone else's commit on main, so that a rebase gives the ticket's commits new SHAs. */
    const otherCommitOnMain = async (file: string, text: string) => {
      await git(P, "pull", "-q", "--ff-only", "origin", "main");
      writeFileSync(join(P, file), text);
      await git(P, "add", file);
      await git(P, "commit", "-q", "-m", `main: ${file}`);
      await git(P, "push", "-q", "origin", "main");
    };
    return { dir, P, H, remoteHead, ticketText, answer, worked, otherCommitOnMain };
  };
  const parse = (out: string) => {
    const lines = out.trim().split("\n");
    expect(lines.length).toBe(1); // --json: stdout is the JSON alone (test output and progress go to stderr)
    return JSON.parse(lines[0]);
  };
  // The projects whose events the last test reads, each once its test has ended.
  const ended: Record<"green" | "red" | "push", { P: string | null; done: Promise<void>; end: () => void }> = {} as any;
  for (const k of ["green", "red", "push"] as const) {
    let end!: () => void;
    ended[k] = { P: null, done: new Promise<void>((r) => (end = r)), end };
  }
  /** `fn` in the project `k`, which the events test then reads. */
  const recorded = (k: keyof typeof ended, fn: (p: Awaited<ReturnType<typeof finishing>>) => Promise<void>) => async () => {
    try {
      const p = await finishing(k);
      ended[k].P = p.P;
      await fn(p);
    } finally {
      ended[k].end();
    }
  };

  concurrent("green: merged onto main, ✅ DONE, worktree removed; --json lists the commits with their SHAs after the rebase", recorded("green", async (p) => {
    const W = await p.worked("T-001", "Green", "a.txt", "a\nb\n");
    const before = (await git(W, "rev-parse", "HEAD")).trim();
    await p.otherCommitOnMain("m1.txt", "m1\n");
    const r = await vt(p.P, "ticket", "finish", "T-001", "--json", "--", "git", "--version");
    expect(r.code).toBe(0);
    expect(readFileSync(join(p.H, "logs", "merge.log"), "utf8")).toContain("git version"); // the test command's output, in the worker's
    const j = parse(r.out);
    const main = await p.remoteHead("refs/heads/main");
    expect([j.result, j.id, j.branch]).toEqual(["merged", "T-001", "vixtab/T-001"]);
    expect(j.commits).toEqual([{ sha: main, title: "change a.txt", files: ["a.txt"], added: 2, deleted: 0 }]);
    expect(main).not.toBe(before);
    expect(existsSync(W)).toBe(false);
    expect(p.ticketText("T-001").text).toContain("✅ DONE");
    expect(p.ticketText("T-001").text).toContain("Done by T-001.");
    expect(await p.remoteHead("refs/heads/vixtab/T-001")).toBe(""); // merged: no branch left on the remote
  }));

  concurrent("red tests: the branch is pushed for a look, main is unchanged, the ticket stays open (exit 3)", recorded("red", async (p) => {
    const W = await p.worked("T-002", "Red", "b.txt", "b\n");
    const main = await p.remoteHead("refs/heads/main");
    const r = await vt(p.P, "ticket", "finish", "T-002", "--json", "--", "git", "no-such-command");
    expect(r.code).toBe(3);
    const j = parse(r.out);
    expect([j.result, j.branch, j.branch_pushed]).toEqual(["tests-failed", "vixtab/T-002", true]);
    expect(j.message).toMatch(/^Tests failed \(exit \d+\)/);
    expect(await p.remoteHead("refs/heads/main")).toBe(main);
    const head = (await git(W, "rev-parse", "HEAD")).trim();
    expect(await p.remoteHead("refs/heads/vixtab/T-002")).toBe(head);
    expect(j.commits.map((x: any) => [x.sha, x.title, x.files])).toEqual([[head, "change b.txt", ["b.txt"]]]);
    expect(existsSync(W)).toBe(true);
    expect(p.ticketText("T-002").text).toContain("⏳ DOING");
    // Red again after its session rebased it: new SHAs, and the new tip replaces the pushed one (its changes are in it).
    await p.otherCommitOnMain("m2.txt", "m2\n");
    await git(W, "fetch", "-q", "origin", "main");
    await git(W, "rebase", "-q", "origin/main");
    const red2 = await vt(p.P, "ticket", "finish", "T-002", "--json", "--", "git", "no-such-command");
    expect(red2.code).toBe(3);
    expect(parse(red2.out).branch_pushed).toBe(true);
    const rebased = (await git(W, "rev-parse", "HEAD")).trim();
    expect(rebased).not.toBe(head);
    expect(await p.remoteHead("refs/heads/vixtab/T-002")).toBe(rebased);
    // A commit on the remote branch that the worktree lacks is never replaced: reported, still exit 3.
    const other = join(p.dir, "other");
    await git(p.dir, "clone", "-q", "-b", "vixtab/T-002", "origin.git", "other");
    await git(other, "-c", "user.name=O", "-c", "user.email=o@example.invalid", "commit", "-q", "--allow-empty", "-m", "someone else's");
    await git(other, "push", "-q", "origin", "vixtab/T-002");
    const theirs = await p.remoteHead("refs/heads/vixtab/T-002");
    writeFileSync(join(W, "b2.txt"), "x\n");
    await git(W, "add", "b2.txt");
    await git(W, "commit", "-q", "-m", "more b");
    const red3 = await vt(p.P, "ticket", "finish", "T-002", "--json", "--", "git", "no-such-command");
    expect(red3.code).toBe(3);
    expect(parse(red3.out)).toMatchObject({ branch_pushed: false, message: expect.stringMatching(/not replaced/) });
    expect(await p.remoteHead("refs/heads/vixtab/T-002")).toBe(theirs);
    // A fix, then finish again: main gets the work.
    writeFileSync(join(W, "b.txt"), "b fixed\n");
    await git(W, "commit", "-q", "-am", "fix b");
    const again = await vt(p.P, "ticket", "finish", "T-002", "--json", "--", "git", "--version");
    expect(again.code).toBe(0);
    expect(parse(again.out).commits.map((x: any) => x.title)).toEqual(["change b.txt", "more b", "fix b"]);
    await git(p.P, "fetch", "-q", "origin");
    expect(await git(p.P, "show", "origin/main:b.txt")).toBe("b fixed\n");
    expect(existsSync(W)).toBe(false);
  }));

  concurrent("rebase conflict: exit 4, the worktree is kept mid-rebase, main unchanged; finish again reports it again", async () => {
    const p = await finishing("conflict");
    const W = await p.worked("T-003", "Conflict", "shared.txt", "ticket's line\n");
    await p.otherCommitOnMain("shared.txt", "main's line\n");
    const main = await p.remoteHead("refs/heads/main");
    const r = await vt(p.P, "ticket", "finish", "T-003", "--json", "--", "git", "--version");
    expect(r.code).toBe(4);
    const j = parse(r.out);
    expect([j.result, j.branch]).toEqual(["conflict", "vixtab/T-003"]);
    expect(j.commits.map((x: any) => [x.title, x.files])).toEqual([["change shared.txt", ["shared.txt"]]]);
    expect(await p.remoteHead("refs/heads/main")).toBe(main);
    expect(await p.remoteHead("refs/heads/vixtab/T-003")).toBe("");
    expect(existsSync(W)).toBe(true);
    expect(await git(W, "status")).toMatch(/rebase in progress|You are currently rebasing/);
    const r2 = await vt(p.P, "ticket", "finish", "T-003", "--json");
    expect(r2.code).toBe(4);
    expect(parse(r2.out).message).toMatch(/a rebase is still in progress/);
    // A fixing session resolves it; finish merges.
    writeFileSync(join(W, "shared.txt"), "main's line\nticket's line\n");
    await git(W, "add", "shared.txt");
    expect((await sh(["git", "rebase", "--continue"], W, { GIT_EDITOR: "true" })).code).toBe(0);
    expect((await vt(p.P, "ticket", "finish", "T-003")).code).toBe(0);
    expect(existsSync(W)).toBe(false);
  });

  concurrent("--push-branch: the branch goes to the remote, main is untouched, then done", recorded("push", async (p) => {
    const W = await p.worked("T-004", "Push only", "d.txt", "d\n");
    const head = (await git(W, "rev-parse", "HEAD")).trim();
    const main = await p.remoteHead("refs/heads/main");
    const r = await vt(p.P, "ticket", "finish", "T-004", "--push-branch", "--json", "--", "git", "--version");
    expect(r.code).toBe(0);
    const j = parse(r.out);
    expect([j.result, j.branch]).toEqual(["pushed", "vixtab/T-004"]);
    expect(j.commits).toEqual([{ sha: head, title: "change d.txt", files: ["d.txt"], added: 1, deleted: 0 }]);
    expect(await p.remoteHead("refs/heads/vixtab/T-004")).toBe(head);
    expect(await p.remoteHead("refs/heads/main")).toBe(main);
    expect(existsSync(W)).toBe(false);
    expect(p.ticketText("T-004").text).toMatch(/✅ DONE.*branch `vixtab\/T-004` pushed, not merged/);
  }));

  concurrent("refuses to start without an Answer or with uncommitted changes (exit 2, nothing pushed); --json says error", async () => {
    const p = await finishing("refuse");
    expect((await vt(p.P, "ticket", "new", "Unfinished", "--id", "T-005")).code).toBe(0);
    expect((await vt(p.P, "ticket", "claim", "T-005", "--as", "S5")).code).toBe(0);
    const W = join(p.H, "wt-T-005");
    writeFileSync(join(W, "e.txt"), "e\n");
    await git(W, "add", "e.txt");
    await git(W, "commit", "-q", "-m", "add e");
    const r = await vt(p.P, "ticket", "finish", "T-005", "--json");
    expect(r.code).toBe(2);
    expect(parse(r.out)).toMatchObject({ result: "error", id: "T-005", message: expect.stringMatching(/Answer/) });
    p.answer("T-005");
    writeFileSync(join(W, "README.md"), "# changed, not committed\n");
    expect((await vt(p.P, "ticket", "finish", "T-005")).code).toBe(2);
    expect(await p.remoteHead("refs/heads/vixtab/T-005")).toBe("");
    await git(W, "checkout", "--", "README.md");
    expect((await vt(p.P, "ticket", "finish", "T-005", "--push-branch")).code).toBe(0);
  });

  concurrent("events: failed (step merge) then pushed for red tests; merged then done for green", async () => {
    /** The events of `id`'s project (the one of the test that worked on it). */
    const events = async (k: keyof typeof ended) => (await sh([process.execPath, cli, "events", "--json"], ended[k].P!)).out.trim().split("\n").map((l) => JSON.parse(l));
    const ev = { "T-001": await events("green"), "T-002": await events("red"), "T-004": await events("push") };
    const of = (id: keyof typeof ev) => ev[id].filter((e) => e.id === id).map((e) => e.type + (e.step ? `:${e.step}` : ""));
    expect(of("T-001")).toEqual(["claimed", "merged", "done"]);
    expect(of("T-002")).toEqual(["claimed", "failed:merge", "pushed", "failed:merge", "pushed", "failed:merge", "merged", "done"]);
    expect(of("T-004")).toEqual(["claimed", "pushed", "done"]);
    expect(ev["T-004"].find((e) => e.id === "T-004" && e.type === "pushed")).toMatchObject({ branch: "vixtab/T-004", pushed_to: "origin/vixtab/T-004" });
  }, 600_000, () => Promise.all(Object.values(ended).map((e) => e.done)));
});

describe('"headless": { "merge": "runner" }', () => {
  /** A project whose headless sessions leave the merge to the runner. */
  const runnerProject = async (name: string) => {
    const P = await project(name), H = `${P}.vixtab`;
    const cfg = join(H, "vixtab.config.json");
    const raw = existsSync(cfg) ? JSON.parse(readFileSync(cfg, "utf8")) : {};
    writeFileSync(cfg, JSON.stringify({ ...raw, headless: { ...(raw.headless ?? {}), merge: "runner" } }, null, 2));
    return { P, H };
  };
  const headless = { VIXTAB_HEADLESS: "1" };

  concurrent("a headless session's claim says the runner merges; its merge and done are refused (exit 2); finish works", async () => {
    const { P, H } = await runnerProject("runner");
    expect((await vt(P, "ticket", "new", "Runner")).code).toBe(0);
    const claim = await vtEnv(headless, P, "ticket", "claim", "T-001", "--as", "H1");
    expect(claim.code).toBe(0);
    expect(claim.out).toMatch(/merge {4}: by the runner/);
    expect(claim.out).not.toContain("vixtab ticket merge");
    const W = join(H, "wt-T-001");
    writeFileSync(join(W, "r.txt"), "r\n");
    await git(W, "add", "r.txt");
    await git(W, "commit", "-q", "-m", "add r");
    const tf = readdirSync(join(H, "board")).find((x) => x.startsWith("T-001-"))!;
    writeFileSync(join(H, "board", tf), readFileSync(join(H, "board", tf), "utf8").replace(ANSWER_PLACEHOLDER, "Runner test."));
    for (const step of ["merge", "done"]) {
      const r = await vtEnv(headless, P, "ticket", step, "T-001");
      expect(r.code).toBe(2);
      expect(r.err).toContain("left to the runner");
    }
    // The runner's finish merges.
    expect((await vt(P, "ticket", "finish", "T-001", "--", "git", "--version")).code).toBe(0);
    await git(P, "fetch", "-q", "origin");
    expect(await git(P, "show", "origin/main:r.txt")).toBe("r\n");
    expect(existsSync(W)).toBe(false);
    // A tab session (no VIXTAB_HEADLESS) is not affected.
    expect((await vt(P, "ticket", "new", "Tab")).code).toBe(0);
    const tab = await vt(P, "ticket", "claim", "T-002", "--as", "tab");
    expect(tab.out).toContain("vixtab ticket merge T-002");
    expect(tab.out).not.toContain("by the runner");
    expect((await vt(P, "ticket", "release", "T-002")).code).toBe(0);
  });

  concurrent("headless.merge accepts only session or runner", async () => {
    const { P } = await runnerProject("runner-config");
    const r = await vtEnv({ VIXTAB_HEADLESS_MERGE: "nobody" }, P, "ticket", "list");
    expect(r.code).toBe(2);
    expect(r.err).toContain("headless.merge must be session or runner");
  });
});
