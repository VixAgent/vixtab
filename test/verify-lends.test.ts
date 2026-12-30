// A question about a newer commit of main is answered in the middle of an older one's round, by a round of its own that has the slot, the worktree and the progress record of the older one
// meanwhile (answerOn in verify.ts). Here in the search for a commit: the progress says what runs, and the search gives its slot to others after that as it did before. For the suite: verify-moves. End to end.
import { expect } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { heavyWaiters } from "../src/core/heavy.ts";
import { Locks } from "../src/core/locks.ts";
import { readProgress } from "../src/core/progress.ts";
import { TestStore } from "../src/core/testcache.ts";
import { concurrent } from "./e2e.ts";
import { handRepo, verified } from "./handrepo.ts";
import { COUNTED, NAMED, cfg, files, mark, merge, src, waitsOf } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-lends-", { VIXTAB_VERIFY: "1" });
const setup = 'case "$PWD" in *wt-verify*) while [ -e "$RUNS_LOG.hold-setup" ]; do sleep 0.1; done;; esac';

concurrent("a question in the middle of the search for a commit: what waits for the slot meanwhile is not what the progress goes on to say, and the ticket has the slot when it needs it again", async () => {
  const p = await project("search", { ...cfg(NAMED, { gateWorktree: false }), setup, heavy: { slots: 1, mem: "512M" } }, { ...files, ...COUNTED });
  await verified(p);
  await p.past([{ "src/y.ts": src(2, "bad") }, "breaks y"]);
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  // z is taken for a file of 10 minutes: the search for its commit is a long one, which gives way for as long, and at once.
  const store = new TestStore(join(p.H, "test-cache")), { key } = store.getLast("unit", "test/z.test.ts")!;
  store.put(key, { ...store.peek(key)!, ms: 600_000 });
  mark(p, "let", 6); // y twice, and the 4 others: then z alone, in the search
  await p.past([{ "src/z.ts": src(2, "bad") }, "breaks z"], [{ "notes.txt": "1\n" }, "moves on"]);
  const v = p.watched("verify", "--background"), ran = (n: number) => p.until(`file ${n} runs in the verification`, () => waitsOf(p).length === n), phase = () => readProgress(p.H).find((r) => r.kind === "verify")?.phase;
  await ran(7);
  await p.past([{ "src/y.ts": src(3, "bad"), "src/z.ts": src(3) }, "mends z, not y"]);
  const t = await p.worked({ "src/n.ts": src(2) }), end = merge(p, t.id);
  await p.until("the ticket waits for what main says", () => p.log().includes(`${t.id} waits in its place`));
  await ran(8); // z once more: it has stopped for the ticket
  mark(p, "hold-setup");
  mark(p, "let", 8);
  await p.until("the newer commit is set up", () => phase() === "setup");
  const other = p.vt(p.P, "heavy", "--", "true");
  await p.until("another run is in the line for the slot", () => heavyWaiters(new Locks(p.own.VIXTAB_MACHINE_LOCKS)).length > 0);
  rmSync(join(p.dir, "runs.log.hold-setup"));
  expect((await other).code).toBe(0);
  await ran(9);
  expect(phase()).toBe("tests-verify");
  mark(p, "let", 10); // y twice, and that is the answer; then the search goes on, and is held at z
  await p.until("the ticket is in", () => p.events("merged").length > 0);
  expect([await end, phase()]).toEqual(["in", "tests-find"]);
  mark(p, "let", 99);
  await v.end;
});
