// Batches in a clean checkout when the tests name their files: one that is red there is asked by itself, on main and in a ticket's own worktree, and says whether
// the ticket, main or the checkout makes it red (src/core/batch.ts). End to end, on checkrepo.ts. Commands that name none: batch-checkout.
import { describe, expect } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Locks } from "../src/core/locks.ts";
import { MERGE_LOCK } from "../src/core/maingit.ts";
import { HOUR, back, bad, files, local, merged, next, none, said, src, tickets, together, where } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { area, handRepo } from "./handrepo.ts";

const { git, project } = handRepo("vixtab-batchfiles-");

describe("tests that name their files", () => {
  concurrent("one of main's needs a file git ignores: it is asked in a ticket's own worktree, nobody comes back", async () => {
    const p = await project("unit", {}, { ...files, "test/l.test.ts": local }), ts = await tickets(p, src("a"), src("b"));
    await together(p, ts);
    expect([merged(p), back(p, ts)]).toEqual([ts.map((t) => t.id), none(ts)]);
    expect((await p.ok("status", "--offline")).out).toMatch(/test\/l\.test\.ts \("l is positive"\) is red in a clean checkout, green in the own worktree of T-001; .*; the checkout lacks local\.txt/);
    expect(p.events("merged").map((e) => e.batch.length)).toEqual([1, 1]);
  });

  concurrent("a ticket adds one that needs a file git ignores: it comes back with that, the others are merged", async () => {
    const p = await project("adds", { merge: { heavy: false } }, files), ts = await tickets(p, src("a"), ["test/l.test.ts", local], src("b"));
    p.hold("a"); // not all: the hand-over runs the new test
    // --full: it was green in its own worktree on the same inputs, and would not run again.
    for (const [i, t] of ts.entries()) {
      await p.ok("ticket", "hand-over", t.id, "--full");
      if (!i) await p.running("a");
    }
    p.go("a");
    await p.idle();
    expect(merged(p)).toEqual([ts[0], ts[2]].map((t) => t.id));
    expect(p.returned(ts[1].id)!.message).toMatch(/test\/l\.test\.ts: green in its own worktree, red in a clean checkout, so it needs something that git ignores: commit it, or let "setup" create it \(the checkout lacks local\.txt\)/);
    expect((await git(ts[1].W, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(`vixtab/${ts[1].id}`);
  });

  concurrent("the project's first one needs a file git ignores, so that nothing has been green in a clean checkout: the checkout's, nobody comes back", async () => {
    const p = await project("first", { verify: false }, Object.fromEntries(Object.entries(files).filter(([f]) => !/^(src|test)\//.test(f))));
    const ts = await tickets(p, src("a"), ["test/l.test.ts", local], src("b")), free = new Locks(join(p.H, "locks")).tryTake(MERGE_LOCK)!; // the first has nothing to run and waits for its push
    await p.ok("ticket", "hand-over", ts[0].id, "--full");
    await p.until("the first is built", () => p.log().includes("== T-001 on "));
    for (const t of ts.slice(1)) await p.ok("ticket", "hand-over", t.id, "--full");
    free();
    await p.idle();
    expect([merged(p), back(p, ts)]).toEqual([ts.map((t) => t.id), none(ts)]);
    expect((await p.ok("status", "--offline")).out).toMatch(/test\/l\.test\.ts \("l is positive"\) is red in a clean checkout, green in the own worktree of T-002; /);
  });

  concurrent("the worker is killed while it asks in a ticket's own worktree: the next one asks again, and the worktree is back on its branch", async () => {
    // Red without local.txt once src/l.ts is negative; waits in that ticket's own worktree only. A hand-over leaves it to the batch.
    const waits = area("l").replace(/^const v = (.*);$/m, 'const v = existsSync("local.txt") ? 1 : $1;').replace(/^await /m, 'await waitWhile(() => process.cwd().endsWith("wt-T-002") && existsSync(process.env.RUNS_LOG! + ".asked"), 50);\nawait ');
    const p = await project("killed", {}, { ...files, "src/l.ts": "export const v = 1;\n", "test/l.test.ts": waits }), ts = await tickets(p, src("a"), src("l", bad), src("b")), asked = join(p.dir, "runs.log.asked"), [, l] = ts;
    p.hold("a");
    for (const [i, t] of ts.entries()) {
      await p.ok("ticket", "hand-over", t.id);
      if (!i) await p.running("a");
    }
    writeFileSync(asked, "");
    p.go("a");
    const at = async () => (await git(l.W, "rev-parse", "--abbrev-ref", "HEAD")).trim();
    await p.running("l", `wt-${l.id}`);
    expect(await at()).toBe("HEAD");
    process.kill(p.worker(), "SIGKILL");
    await p.until("the worker is gone", () => !p.worker());
    rmSync(asked);
    await p.ok("ticket", "list");
    await p.idle();
    expect([merged(p), await at()]).toEqual([[ts[0].id, ts[2].id], `vixtab/${l.id}`]);
    expect(p.returned(l.id)!.message).toContain("green in its own worktree, red in a clean checkout");
  });

  concurrent("one is red on main in a ticket's own worktree too: main is, it stops nobody", async () => {
    const p = await project("main", {}, { ...files, "src/e.ts": bad }), ts = await tickets(p, src("b"), src("c"));
    await together(p, ts);
    expect(p.log()).toMatch(/test\/e\.test\.ts \("e is positive"\): red on main [0-9a-f]{10} in T-001's own worktree too/);
    expect([merged(p), back(p, ts), p.events("merged")[0].batch]).toEqual([ts.map((t) => t.id), none(ts), ts.map((t) => t.id)]);
  });

  concurrent("one hangs in wt-merge until the time is up: nothing of main runs there, each ticket in its own worktree", async () => {
    const hangs = local.replace(/^await /m, 'await waitWhile(() => process.cwd().endsWith("wt-merge"), 50);\nawait ');
    const p = await project("hangs", { merge: { testTimeout: "20s" } }, { ...files, "test/l.test.ts": hangs }), ts = await tickets(p, src("a"), src("b")), [a, b] = ts.map((t) => t.id);
    await together(p, ts);
    expect([where(p, "l"), merged(p), back(p, ts)]).toEqual([[`wt-merge ${a} ${b}`, `wt-${a}`], [a, b], none(ts)]);
    next(p, HOUR);
    expect(await said(p)).toEqual([expect.stringMatching(/Tests timed out after 20 ?s.* in a clean checkout, green in the own worktree of T-001, T-002; /)]);
  });
});
