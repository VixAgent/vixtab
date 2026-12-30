// What VixTab remembers saves a run or says what to ask; it never decides about a red: a build of which only the record is left, a build that is red once
// while the verification looks for a commit, and what was noted of an earlier commit of main (a red that only the verification's worktree has: batch-onlythere).
// End to end, on checkrepo.ts; where something is pushed, main is tested in a fresh clone at the end.
import { describe, expect } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, bad, compile, files, fresh, merged, src, tickets, uses, verifiedRed, where, whole } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { handRepo, verified } from "./handrepo.ts";
import { ends, past, recordsOn, redOf, verify } from "./recordsrepo.ts";

const { project } = handRepo("vixtab-batchrecords-"), start = recordsOn(project);

describe("a build of which only the record is left", () => {
  concurrent("a session deletes the build's folder: it is built again, in a test run and at the hand-over", async () => {
    const p = await project("deleted", { tests: { steps: [compile, uses], testFiles: [] } }, { ...files, "test/app.test.ts": app });
    const { id, W } = await p.worked({ "src/a.ts": "export const v = 2;\n" }), test = async () => (await p.vt(W, "test")).code;
    /** The test file has to run again; what its build depends on is as it was. */
    const again = (n: number) => p.change(W, { "test/app.test.ts": `${app}// ${n}\n` }, id);
    const gone = () => rmSync(join(W, "target"), { recursive: true });
    expect(await test()).toBe(0);
    gone();
    await again(1);
    // At once when a look at what it made is quick against the build (made.test.ts); else once it was red.
    expect([(await test()) && (await test()), existsSync(join(W, "target/app"))]).toEqual([0, true]);
    gone();
    await again(2);
    if ((await p.vt(p.P, "ticket", "hand-over", id)).code) await p.ok("ticket", "hand-over", id);
    await p.idle();
    expect([merged(p), await fresh(p, whole)]).toEqual([[id], 0]);
  });
});

describe("the verification of main", () => {
  concurrent("the build of the guilty commit is red once, by chance: that commit is named all the same", async () => {
    // Red once, only on a commit that has a bad source file and no later.txt.
    const once = 'if is compiles && has "= -" && [ ! -e later.txt ] && [ -e "$log.once" ]; then rm "$log.once"; exit 3; fi\n', build = 'if is compiles && has "does not build"';
    const p = await project("chance", { tests: { steps: [compile, uses], testFiles: [] } }, { ...files, "check.sh": files["check.sh"].replace(build, () => once + build), "test/app.test.ts": app });
    await verified(p);
    const guilty = await past(p, { "src/b.ts": bad }, "breaks the app");
    await past(p, { "later.txt": "1\n" }, "has nothing to do with it");
    writeFileSync(join(p.dir, "runs.log.once"), "");
    expect(await verify(p)).toBe(1);
    expect([existsSync(join(p.dir, "runs.log.once")), redOf(p).map((r) => [r.unit, r.why, r.sha, r.over])]).toEqual([false, [["test/app.test.ts", "commit", guilty, undefined]]]);
  });
});

describe("what was noted of an earlier commit of main", () => {
  const good = "export const v = 1;\n", BATCH = "together in a batch", OWN = "alone in its own worktree", NEVER = `${OWN}, "gateWorktree": false`;
  for (const [i, [at, merge]] of ([[BATCH, {}], [OWN, {}], [NEVER, { gateWorktree: false }]] as const).entries())
    concurrent(`${at}: main was mended past VixTab and not verified since; the ticket that breaks the same test again comes back`, async () => {
      const p = await start(`mended${i}`, { "src/a.ts": bad }, merge);
      await verifiedRed(p);
      await past(p, { "src/a.ts": good }, "mends it");
      const ts = await tickets(p, src("a", bad), src("c"));
      p.runs();
      expect([await ends(p, ts, at === BATCH), await fresh(p, "bun test test/t.test.ts")]).toEqual([[ts[1].id], 0]);
      const said = p.events("failed").find((e) => e.id === ts[0].id)!.message, once = /was red in the same way on main [0-9a-f]{10}, and nobody has looked on [0-9a-f]{10} yet: hand over again once main is verified/;
      expect([at, once.test(said)]).toEqual([at, at === NEVER]);
    });

  concurrent("1 of 2 red tests was mended, and main verified since: the ticket that breaks that one again comes back, one that changes neither gets in", async () => {
    const p = await start("half", { "src/a.ts": bad, "src/b.ts": bad }, { gateWorktree: true });
    await verifiedRed(p);
    await past(p, { "src/b.ts": good }, "mends one");
    expect(await verify(p)).toBe(1);
    expect(redOf(p).map((r) => [r.tests, r.on?.tests])).toEqual([[["a is good", "b is good"], ["a is good"]]]);
    const ts = await tickets(p, src("b", bad), src("c"));
    expect([await ends(p, ts), p.events("main-red").length]).toEqual([[ts[1].id], 1]);
  });

  concurrent(`${NEVER}: main is verified while the ticket is tested, and red in the same way: the ticket is tested once more, and gets in`, async () => {
    // 2 slots: the ticket holds one while main is verified.
    const p = await start("meanwhile", { "src/a.ts": bad }, { gateWorktree: false }, { heavy: { slots: 2, mem: "512M" } });
    await verifiedRed(p);
    await past(p, { "notes.txt": "2\n" }, "something else");
    const [x] = await tickets(p, src("c"));
    p.runs();
    p.hold("t");
    const merge = p.vt(p.P, "ticket", "merge", x.id);
    await p.running("t", `wt-${x.id}`);
    expect(await verify(p)).toBe(1);
    p.go("t");
    const { code, out, err } = await merge;
    expect([code, code ? out + err : "", merged(p), where(p, "t").filter((w) => w === `wt-${x.id}`).length]).toEqual([0, "", [x.id], 2]);
  });

  // Red in wt-verify only (RedTest.passes) is what is red there on the very commit that passed elsewhere, and nothing else: that excuses nobody.
  concurrent("a test is broken, mended by a ticket, and broken in the same way again past VixTab: the second commit is named, and tickets that change nothing of it get in", async () => {
    const p = await start("twice", {});
    await verified(p);
    const first = await past(p, { "src/a.ts": bad }, "breaks it");
    expect(await verify(p)).toBe(1);
    expect(redOf(p).map((r) => r.sha)).toEqual([first]);
    await past(p, { "notes.txt": "between\n" }, "something else"); // red too: halving goes past the mended commit, to the first one
    const [mends] = await tickets(p, src("a"));
    expect((await p.vt(mends.W, "test")).code).toBe(0);
    p.runs();
    await p.ok("ticket", "merge", mends.id);
    expect(where(p, "t")).toEqual([]); // green from the session's run: no run says that it passes on the commit of main
    const mended = await p.mainHead(), second = await past(p, { "src/a.ts": bad }, "breaks it again");
    expect(await verify(p)).toBe(1);
    expect(redOf(p).map((r) => [r.why, r.sha, r.good, r.passes])).toEqual([["commit", second, mended, undefined]]);
    const ts = await tickets(p, src("b"), src("c"));
    expect(await ends(p, ts)).toEqual([mends.id, ...ts.map((x) => x.id)]);
  });

  // What it costs while main stays red: the runs of the red file for each merge.
  concurrent(`${BATCH}, main stays red: it is asked once, then the batch that was pushed says what main is`, async () => {
    const p = await start("cost0", { "src/a.ts": bad });
    await verifiedRed(p);
    const cost: string[][] = [];
    p.runs();
    for (const [n, pair] of [["b", "c"], ["d", "e"]].entries()) {
      const ts = await tickets(p, ...pair.map((x) => src(x)));
      expect((await ends(p, ts, true, ...(n ? [{ alone: true } as const] : []))).length).toBe(2 * (n + 1));
      cost.push(where(p, "t"));
    }
    expect(cost).toEqual([["wt-merge T-001 T-002"], ["wt-merge T-003 T-004"]]);
    // Past VixTab, and still red: nothing that the test reads has changed, so nobody has to ask; one of its files has, and main is asked.
    for (const [n, [change, runs]] of ([[{ "notes.txt": "2\n" }, 1], [{ "src/a.ts": `${bad}// still\n` }, 3]] as const).entries()) {
      await past(p, change, "something else");
      const [x] = await tickets(p, ["notes.txt", `${n + 3}\n`]);
      expect((await ends(p, [x])).length).toBe(5 + n);
      expect(where(p, "t")).toEqual(Array(runs).fill("wt-merge"));
    }
  });
  for (const [i, [at, merge]] of ([[OWN, {}], [NEVER, { gateWorktree: false }]] as const).entries())
    concurrent(`${at}, main stays red: ${i ? "each ticket waits for the verification of the last one's push" : "main is asked in wt-merge, once for each push"}`, async () => {
      const p = await start(`cost${i + 1}`, { "src/a.ts": bad }, merge), cost: string[][] = [];
      await verifiedRed(p);
      p.runs();
      for (const [n, x] of ["b", "c"].entries()) {
        const [t] = await tickets(p, src(x)), own = `wt-${t.id}`;
        if (i && n) {
          expect((await p.vt(p.P, "ticket", "merge", t.id)).err).toContain("hand over again once main is verified");
          expect(await verify(p)).toBe(1);
          p.runs();
        }
        expect((await ends(p, [t])).length).toBe(n + 1);
        cost.push(where(p, "t").map((w) => (w === own ? "own" : w)));
      }
      expect(cost).toEqual(i ? [["own"], ["own"]] : [["own"], ["own", "wt-merge", "own"]]);
    });
});
