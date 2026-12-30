// The records of what was handed over to the merge worker (src/core/handover.ts): the commit is pinned, a ticket can be taken
// back or handed over anew until the worker has announced its push and not after, and a decision about an older commit does
// not count for a newer one.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/core/config.ts";
import {
  type HandOver, type Outcome, allReturned, announcePush, clearPush, decide, handOver, handoverDir, keepCommits, leftThere, madeText, pending, pinOf, readHandOver, readOutcome, readPush, returnedOf,
  testedAt, thisProcess, withdraw, workWaits,
} from "../src/core/handover.ts";
import { gitWith } from "./git.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-handover-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const inRepo = gitWith({ set: ["user.name=T", "user.email=t@example.invalid"] }), git = (cwd: string, ...a: string[]) => inRepo(cwd, ...a).trim();

let n = 0, c: Config, shas: string[];
beforeEach(() => {
  const repo = join(root, `p${++n}`), home = `${repo}.vixtab`;
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  shas = [1, 2, 3].map((i) => {
    git(repo, "commit", "-q", "--allow-empty", "-m", `commit ${i}`);
    return git(repo, "rev-parse", "HEAD");
  });
  c = { repo, home, locks: join(home, "locks") } as Config;
});

const how = { command: null, timeoutSec: 0, heavy: true, full: false, inside: null };
const give = async (id: string, head: string, waiter: HandOver["waiter"] = null) =>
  (await handOver(c, { id, branch: `vixtab/${id}`, worktree: `${c.home}/wt-${id}`, head, how, waiter })) as HandOver;
/** A process of this machine that has ended. */
const dead = () => {
  const p = Bun.spawnSync([process.execPath, "-e", ""]);
  return { pid: p.pid, host: hostname(), started: 1 };
};
const note = (hs: HandOver[]) => ({ from: shas[0], to: shas[2], tickets: hs.map((h) => ({ id: h.id, head: h.head, start: shas[0], end: shas[2] })) });

describe("hand-over records", () => {
  test("an outcome takes the ticket's refs with it, all but one that git cannot delete", async () => {
    const a = await give("T-001", shas[0]), refs = () => git(c.repo, "for-each-ref", "--format=%(refname)", "refs/vixtab/").split("\n").filter(Boolean);
    await give("T-002", shas[1]);
    for (const r of ["tested/T-001", "made/T-001/one", "made/T-001/two"]) git(c.repo, "update-ref", `refs/vixtab/${r}`, shas[2]);
    writeFileSync(join(c.repo, ".git", "refs", "vixtab", "tested", "T-001.lock"), ""); // a git that was killed left it
    expect(await decide(c, a, { v: 1, id: "T-001", head: shas[0], at: "", result: "merged", start: shas[0], end: shas[2], batch: ["T-001"], said: [] })).toBe(true);
    expect(refs()).toEqual([pinOf("T-002"), "refs/vixtab/tested/T-001"]);
  });

  test("the commit put in a ticket's own worktree is noted without a process, once the ref of an older vixtab is gone; what is committed on it there is kept; the outcome takes the note", async () => {
    const W = `${c.home}/wt-T-001`, at = (cwd: string) => git(cwd, "rev-parse", "HEAD"), cfg = { ...c, remote: "origin", branch: "main" } as Config;
    git(c.repo, "worktree", "add", "-q", "--detach", W, shas[1]);
    const h = await give("T-001", shas[0]), t = { id: "T-001", head: shas[0], worktree: W }, there = () => leftThere(cfg, t);
    expect(there()).toBe(false); // nothing is known of it
    git(c.repo, "update-ref", "refs/vixtab/tested/T-001", shas[1]);
    expect(there()).toBe(true); // a worker of an older vixtab was killed here
    const spawned = spyOn(Bun, "spawnSync");
    testedAt(cfg, "T-001", shas[2]);
    expect([there(), spawned.mock.calls.length]).toEqual([false, 1]); // the older one's ref goes
    testedAt(cfg, "T-001", shas[0]), testedAt(cfg, "T-001", shas[2]);
    expect(spawned.mock.calls.length).toBe(1);
    spawned.mockRestore();
    git(W, "checkout", "-q", "--detach", shas[2]);
    expect(there()).toBe(true);
    git(c.repo, "update-ref", "refs/remotes/origin/main", shas[0]);
    keepCommits(cfg, t);
    expect(madeText(cfg, "T-001")).toBe("");
    writeFileSync(join(W, "meanwhile"), "1\n"), git(W, "add", "meanwhile"), git(W, "commit", "-q", "-m", "meanwhile");
    keepCommits(cfg, t);
    expect(madeText(cfg, "T-001")).toContain(`git cherry-pick ${shas[2].slice(0, 12)}..${at(W).slice(0, 12)}`);
    expect(await decide(c, h, { v: 1, id: "T-001", head: shas[0], at: "", result: "merged", start: shas[0], end: shas[2], batch: ["T-001"], said: [] })).toBe(true);
    expect([readdirSync(handoverDir(c)), git(c.repo, "for-each-ref", "refs/vixtab/")]).toEqual([["T-001.result.json"], ""]);
  });

  test("a note that says nothing, one that an older vixtab has overtaken, one of a commit that is gone", async () => {
    const W = `${c.home}/wt-T-001`, cfg = { ...c, remote: "origin", branch: "main" } as Config, t = { id: "T-001", head: shas[0], worktree: W }, note = join(handoverDir(c), "T-001.tested");
    git(c.repo, "update-ref", "refs/remotes/origin/main", shas[0]), git(c.repo, "worktree", "add", "-q", "--detach", W, shas[1]);
    const ref = () => git(c.repo, "for-each-ref", "--format=%(objectname)", "refs/vixtab/tested/");
    testedAt(cfg, "T-001", shas[1]);
    for (const damaged of ["\0".repeat(40), "", "no commit"]) {
      writeFileSync(note, damaged);
      expect([damaged, leftThere(cfg, t)]).toEqual([damaged, false]);
      keepCommits(cfg, t);
      git(c.repo, "update-ref", "refs/vixtab/tested/T-001", shas[1]);
      expect([damaged, leftThere(cfg, t)]).toEqual([damaged, true]);
      git(c.repo, "update-ref", "-d", "refs/vixtab/tested/T-001");
    }

    testedAt(cfg, "T-001", shas[1]); // killed; an older one goes on, and is killed too
    git(W, "checkout", "-q", "--detach", shas[2]), git(c.repo, "update-ref", "refs/vixtab/tested/T-001", shas[2]);
    expect(leftThere(cfg, t)).toBe(true);
    git(W, "checkout", "-q", "--detach", shas[1]); // or it was killed before it had put its own there
    expect(leftThere(cfg, t)).toBe(true);
    testedAt(cfg, "T-001", shas[1]); // this one again: its note is the last word from now on
    expect([ref(), leftThere(cfg, t)]).toEqual(["", true]);

    testedAt(cfg, "T-001", "1".repeat(40)); // a commit that git has cleaned up
    writeFileSync(join(W, "meanwhile"), "1\n"), git(W, "add", "meanwhile"), git(W, "commit", "-q", "-m", "meanwhile");
    expect(leftThere(cfg, t)).toBe(false);
    keepCommits(cfg, t);
    expect(madeText(cfg, "T-001")).toContain("git cherry-pick ");
  });

  test("in the order handed over; the commit is pinned whatever its branch does; handed over anew it keeps its place", async () => {
    expect(workWaits(c)).toBe(false);
    const a = await give("T-002", shas[0]);
    await Bun.sleep(5);
    await give("T-001", shas[1]);
    expect(pending(c).map((h) => h.id)).toEqual(["T-002", "T-001"]);
    expect(git(c.repo, "rev-parse", pinOf("T-002"))).toBe(shas[0]);
    await Bun.sleep(5);
    const again = await give("T-002", shas[2]);
    expect(again.since).toBe(a.since);
    expect(pending(c).map((h) => [h.id, h.head])).toEqual([["T-002", shas[2]], ["T-001", shas[1]]]);
    expect(git(c.repo, "rev-parse", pinOf("T-002"))).toBe(shas[2]);
    expect(workWaits(c)).toBe(true);
  });

  test("one whose ticket merge no longer runs is not pending; one that is waited for by a live process is", async () => {
    await give("T-001", shas[0], dead());
    await give("T-002", shas[0], thisProcess());
    expect(pending(c).map((h) => h.id)).toEqual(["T-002"]);
  });

  test("taken back before the push is announced: the worker is told, nothing is announced; after it: too late", async () => {
    const a = await give("T-001", shas[0]), b = await give("T-002", shas[1]);
    expect(await withdraw(c, "T-001")).toBe("withdrawn");
    expect(await withdraw(c, "T-001")).toBe("none");
    expect(() => git(c.repo, "rev-parse", "--verify", pinOf("T-001"))).toThrow();
    expect((await announcePush(c, note([a, b]), [a, b])).map((h) => h.id)).toEqual(["T-001"]);
    expect(readPush(c)).toBeNull();

    expect(await announcePush(c, note([b]), [b])).toEqual([]);
    expect(readPush(c)?.tickets.map((t) => t.id)).toEqual(["T-002"]);
    expect(await withdraw(c, "T-002")).toBe("pushing");
    expect(await handOver(c, { ...b, head: shas[2] })).toBe(false);
    expect(readHandOver(c, "T-002")?.head).toBe(shas[1]);
  });

  test("handed over anew, or its waiting merge stopped, since the batch was built: not announced", async () => {
    const a = await give("T-001", shas[0]), b = await give("T-002", shas[0], thisProcess());
    await give("T-001", shas[1]);
    writeFileSync(join(handoverDir(c), "T-002.json"), JSON.stringify({ ...b, waiter: dead() }));
    expect((await announcePush(c, note([a, b]), [a, b])).map((h) => h.id)).toEqual(["T-001", "T-002"]);
  });

  test("a decision about the commit handed over ends the hand-over; one about an older commit does not count", async () => {
    const a = await give("T-001", shas[0]);
    const red: Outcome = { v: 1, id: "T-001", head: shas[0], at: "2026-01-01T00:00:00Z", result: "returned", reason: "tests-failed", code: 1, message: "red", files: ["test/a.test.ts"] };
    await give("T-001", shas[1]);
    expect(await decide(c, a, red)).toBe(false);
    expect(returnedOf(c, "T-001")).toBeNull();
    expect(pending(c)).toHaveLength(1);

    const newer = readHandOver(c, "T-001")!;
    expect(await decide(c, newer, { ...red, head: shas[1] })).toBe(true);
    expect(pending(c)).toHaveLength(0);
    expect(allReturned(c).map((r) => [r.id, r.reason])).toEqual([["T-001", "tests-failed"]]);
    // Taken up again: handed over anew, or withdrawn by a claim or a release.
    await give("T-001", shas[2]);
    expect(readOutcome(c, "T-001")).toBeNull();
  });

  test("a push note alone is work for a worker, until it is cleared", async () => {
    const a = await give("T-001", shas[0]);
    await announcePush(c, note([a]), [a]);
    await decide(c, a, { v: 1, id: "T-001", head: shas[0], at: "", result: "merged", start: shas[0], end: shas[2], batch: ["T-001"], said: [] });
    expect(pending(c)).toHaveLength(0);
    expect(workWaits(c)).toBe(true);
    // Its session has it back already: it can be handed over anew, and taken back.
    expect((await give("T-001", shas[1])).head).toBe(shas[1]);
    expect(await withdraw(c, "T-001")).toBe("withdrawn");
    await clearPush(c);
    expect(workWaits(c)).toBe(false);
    expect(existsSync(join(handoverDir(c), "push.json"))).toBe(false);
  });
});
