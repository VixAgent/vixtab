// A batch of the merge worker: what goes on main together, who is left out and why, and who made a test red.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBatch, findCulprits } from "../src/core/batchbuild.ts";
import type { Config } from "../src/core/config.ts";
import { emitEvent } from "../src/core/events.ts";
import type { HandOver } from "../src/core/handover.ts";
import { gitWith } from "./git.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-batch-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function repo(files: Record<string, string>) {
  const D = join(root, `p${++n}`), home = `${D}.vixtab`;
  mkdirSync(D, { recursive: true });
  const git = (...a: string[]) => gitWith()(D, ...a).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.invalid");
  const commit = (changes: Record<string, string>, message: string) => {
    for (const [f, t] of Object.entries(changes)) writeFileSync(join(D, f), t);
    git("add", "-A");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const base = commit(files, "initial");
  /** A ticket's commit on the first commit of main. */
  const ticket = (id: string, changes: Record<string, string>): HandOver => {
    git("checkout", "-q", "--detach", base);
    return { v: 1, id, branch: id, worktree: "", head: commit(changes, id), since: 0, at: "", how: { command: null, timeoutSec: 0, heavy: true, full: false, inside: null }, waiter: null };
  };
  const onMain = (changes: Record<string, string>, message: string) => {
    git("checkout", "-q", "main");
    return commit(changes, message);
  };
  return { D, git, base, ticket, onMain, c: { home, repo: D, locks: join(home, "locks") } as Config };
}
const ids = (xs: { h: HandOver }[]) => xs.map((x) => x.h.id);

describe("building a batch", () => {
  test("every ticket's commits on main in order, each knowing its own", () => {
    const r = repo({ a: "1\n", b: "1\n" });
    const hs = [r.ticket("T-001", { a: "2\n" }), r.ticket("T-002", { b: "2\n" }), r.ticket("T-003", { c: "new\n" })];
    const main = r.onMain({ d: "someone else\n" }, "moved");
    const b = buildBatch(r.c, r.D, main, hs);
    expect(ids(b.cars)).toEqual(["T-001", "T-002", "T-003"]);
    expect(b.cars.map((k) => k.start)).toEqual([main, b.cars[0].end, b.cars[1].end]);
    expect(b.end).toBe(b.cars[2].end);
    expect(r.git("log", "--reverse", "--format=%s", `${main}..${b.end}`).split("\n")).toEqual(["T-001", "T-002", "T-003"]);
    expect(b.cars.map((k) => r.git("diff", "--name-only", k.start, k.end))).toEqual(["a", "b", "c"]);
  }, LIMIT);

  test("a conflict with main names the commit and its ticket; one with a ticket before it names that one; the others go on", () => {
    const r = repo({ a: "1\n", b: "1\n", c: "1\n" });
    const hs = [r.ticket("T-001", { a: "mine\n" }), r.ticket("T-002", { b: "x\n" }), r.ticket("T-003", { b: "y\n" }), r.ticket("T-004", { c: "z\n" })];
    const main = r.onMain({ a: "theirs\n" }, "T-000 work");
    emitEvent(r.c, "merged", "T-000", { commits: [{ sha: main, title: "T-000 work" }] });
    const b = buildBatch(r.c, r.D, main, hs);
    expect(ids(b.cars)).toEqual(["T-002", "T-004"]);
    expect(b.conflicts.map((x) => [x.h.id, x.on, x.files, x.with.map((w) => w.ticket)])).toEqual([
      ["T-001", "main", ["a"], ["T-000"]],
      ["T-003", "batch", ["b"], ["T-002"]],
    ]);
    expect(b.conflicts[0].with[0].commit).toBe(main);
    expect(r.git("status", "--porcelain")).toBe("");
    expect(r.git("rev-parse", "HEAD")).toBe(b.end);
  }, LIMIT);

  test("a ticket that conflicts with main and with one before it is told about main", () => {
    const r = repo({ a: "1\n" });
    const first = r.ticket("T-001", { b: "x\n" }), second = r.ticket("T-002", { a: "mine\n", b: "y\n" });
    const b = buildBatch(r.c, r.D, r.onMain({ a: "theirs\n" }, "moved"), [first, second]);
    expect(b.conflicts.map((x) => [x.h.id, x.on, x.files])).toEqual([["T-002", "main", ["a"]]]);
  }, LIMIT);

  test("a rebase that git refuses for another reason than a conflict: git's own words, the others go on", () => {
    const r = repo({ a: "1\n" }), hs = [r.ticket("T-001", { a: "2\n" }), r.ticket("T-002", { b: "x\n" })], main = r.onMain({ c: "moved\n" }, "moved"), hook = join(r.D, ".git", "hooks", "pre-rebase");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\n[ -e .git/refused ] && exit 0\ntouch .git/refused\necho "not today" >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    const b = buildBatch(r.c, r.D, main, hs);
    expect([b.conflicts, ids(b.failed), ids(b.cars)]).toEqual([[], ["T-001"], ["T-002"]]);
    expect(b.failed[0].text).toMatch(/^git rebase of T-001 \([0-9a-f]{10}\) failed:\n(.*\n)*.*not today/);
    expect(r.git("diff", "--name-only", main, b.end)).toBe("b");
  }, LIMIT);

  test("a rebase that breaks off half way and cannot be undone, in the gate worktree: the next ticket starts without what it left", () => {
    const r = repo({ a: "1\n" }), hs = [r.ticket("T-001", { a: "2\n", left: "x\n" }), r.ticket("T-002", { b: "x\n" })], main = r.onMain({ c: "moved\n" }, "moved");
    const G = join(r.c.home, "wt-merge"), hook = join(r.D, ".git", "hooks", "post-checkout"), inG = (...a: string[]) => gitWith()(G, ...a).trim();
    r.git("worktree", "add", "-q", "--detach", G, main);
    mkdirSync(join(hook, ".."), { recursive: true });
    // Between the checkout of main and the first commit put on it, as a git that was killed leaves it.
    writeFileSync(hook, `#!/bin/sh\nd=$(git rev-parse --git-dir)\n[ -e "$d/broke" ] && exit 0\necho > "$d/broke"\necho > "$d/index.lock"\necho half > a\n`);
    chmodSync(hook, 0o755);
    const b = buildBatch(r.c, G, main, hs);
    expect([b.conflicts, ids(b.failed), ids(b.cars)]).toEqual([[], ["T-001"], ["T-002"]]);
    expect(b.failed[0].text).toStartWith("git rebase of T-001 ");
    expect([inG("status", "--porcelain"), inG("rev-parse", "HEAD"), inG("diff", "--name-only", main, b.end)]).toEqual(["", b.end, "b"]);
  }, LIMIT);

  test("a ticket already on main adds nothing", () => {
    const r = repo({ a: "1\n" }), h = r.ticket("T-001", { a: "2\n" });
    r.git("checkout", "-q", "main");
    r.git("merge", "-q", "--ff-only", h.head);
    const b = buildBatch(r.c, r.D, h.head, [h]);
    expect([b.cars[0].start, b.cars[0].end, b.end]).toEqual([h.head, h.head, h.head]);
  }, LIMIT);
});

describe("who made a test red", () => {
  /** Each unit is red from that many tickets on; the probes asked. */
  const world = (from: Record<string, number>) => {
    const asked: [number, string[]][] = [];
    return { asked, probe: async (k: number, us: string[]) => (asked.push([k, us]), new Set(us.filter((u) => k >= from[u]))) };
  };
  test("every place in a batch of up to 9 is found, main itself too, in no more probes than halving takes", async () => {
    for (let size = 1; size <= 9; size++) for (let guilty = 0; guilty <= size; guilty++) {
      const w = world({ a: guilty });
      expect((await findCulprits(size, ["a"], w.probe)).get("a"), `${guilty} of ${size}`).toBe(guilty);
      expect(w.asked.length, `${guilty} of ${size}`).toBeLessThanOrEqual(Math.ceil(Math.log2(size)) + 1);
    }
  }, LIMIT);
  test("several units with different culprits share the probes; one that is answered is not asked again", async () => {
    const w = world({ a: 2, b: 5, c: 0 }), got = await findCulprits(5, ["a", "b", "c"], w.probe);
    expect([...got]).toEqual([["a", 2], ["b", 5], ["c", 0]]);
    const seen = w.asked.flatMap(([k, us]) => us.map((u) => `${u}@${k}`));
    expect(new Set(seen).size).toBe(seen.length);
    expect(w.asked.length).toBeLessThan(seen.length);
  }, LIMIT);
});
