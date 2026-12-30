// A command that names no test, red in the clean checkout: that says nothing about a ticket or the checkout, whatever the command looks at; each ticket's
// own worktree decides (Round.asWhole in src/core/batch.ts). The turns of the merge worker.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Repeats } from "../src/core/batch.ts";
import { back, bad, cheap, check, files, flaky, merged, next, none, said, src, tickets, together, two, where } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { handRepo } from "./handrepo.ts";

const { project } = handRepo("vixtab-batchwhose-");

describe("red in wt-merge", () => {
  // What the command looks at is not the same there or on main: none of the runs that it takes to find out are made.
  for (const [is, what] of [["changed", "the changed files that the merge names"], ["diff", "git diff against the commit of main"]])
    concurrent(`${what}: both are merged from their own worktrees, main is not asked`, async () => {
      const p = await project(`looks-${is}`, { tests: undefined, test: check("check", is) }, files), ts = await tickets(p, src("a"), src("b")), [a, b] = ts.map((t) => t.id);
      await together(p, ts);
      expect([where(p, "check"), merged(p), back(p, ts)]).toEqual([[`wt-merge ${a} ${b}`, `wt-${a}`, `wt-${b}`], [a, b], none(ts)]);
      expect(await said(p)).toEqual([expect.stringContaining("green in the own worktree of T-001, T-002")]);
    });

  concurrent("a value of .vixtab.env that is the ticket's own, in a worktree that holds nothing which wt-merge lacks: merged from there", async () => {
    const p = await project("db", { tests: undefined, test: check("check", "db"), env: { DB: "db_{ticket}" } }, files), change = (x: string, text = two) => p.worked({ [`src/${x}.ts`]: text });
    const ts = [await change("a"), await change("b")], c = await change("c", `// needs db\n${two}`), [a, b] = ts.map((t) => t.id);
    await together(p, ts);
    cheap(p);
    const m = await p.vt(p.P, "ticket", "merge", c.id);
    expect([m.code, merged(p), where(p, "check")]).toEqual([0, [a, b, c.id], [`wt-merge ${a} ${b}`, "wt-merge", `wt-${c.id}`]]);
  });

  concurrent("a new test file that main has not: the ticket whose file is red comes back, and that explains it", async () => {
    const p = await project("new", { tests: undefined, test: check("check", "new") }, files), ts = await tickets(p, ["test/a.check", "ok\n"], ["test/b.check", "no\n"]), [a, b] = ts.map((t) => t.id);
    await together(p, ts);
    expect([where(p, "check"), merged(p), p.returned(b)?.code, await said(p)]).toEqual([[`wt-merge ${a} ${b}`, `wt-${a}`, `wt-${b}`], [a], 8, []]);
  });

  concurrent("two that are red only together: the first is merged, the second comes back", async () => {
    const p = await project("apart", { tests: undefined, test: check("check", "apart") }, files), ts = await tickets(p, src("a"), src("b")), [a, b] = ts.map((t) => t.id);
    await together(p, ts);
    expect([merged(p), p.returned(b)?.code, await said(p)]).toEqual([[a], 5, []]);
  });

  concurrent("a single ticket, where batches have been green: red in its own worktree too, it comes back; green there, it is merged, and main lacking its new test file is no reason to give up the batches", async () => {
    const p = await project("single", { tests: undefined, test: check("check", "once", "new") }, files), ts = await tickets(p, src("a"), src("b"), src("c", bad), ["test/d.check", "ok\n"], src("e")), [a, b, c, d, e] = ts.map((t) => t.id);
    await together(p, ts.slice(0, 2));
    expect(where(p, "check")).toEqual([`wt-merge ${a} ${b}`]);
    cheap(p);
    expect([(await p.vt(p.P, "ticket", "merge", c)).code, await said(p)]).toEqual([5, []]);
    const runs = [where(p, "check")];
    flaky(p);
    await p.ok("ticket", "merge", d);
    runs.push(where(p, "check"));
    const why = await said(p);
    next(p, 0);
    await p.ok("ticket", "merge", e);
    expect([...runs, where(p, "check")]).toEqual([["wt-merge", `wt-${c}`], ["wt-merge", `wt-${d}`], ["wt-merge"]]);
    expect([merged(p), why]).toEqual([[a, b, d, e], [expect.stringMatching(/Tests failed \(exit 7\) in a clean checkout, green in the own worktree of T-004; /)]]);
  });

  concurrent("--full: its own run is one, whatever was green before", async () => {
    const p = await project("full", { tests: undefined, test: check("check", "local") }, files), ts = await tickets(p, src("a"), src("b")), [a, b] = ts.map((t) => t.id);
    expect((await p.vt(ts[0].W, "test")).code).toBe(0);
    rmSync(join(ts[0].W, "local.txt")); // git ignores it: the same inputs
    await together(p, ts, "--full");
    expect([where(p, "check"), merged(p), p.returned(a)?.code]).toEqual([[`wt-${a}`, `wt-merge ${a} ${b}`, `wt-${a}`, `wt-${b}`], [b], 6]);
  });

  concurrent("its session goes on in its worktree meanwhile: it comes back to be merged again, and nobody knows more", async () => {
    const p = await project("edited", { tests: undefined, test: check("check", "local") }, files), [a, b] = await tickets(p, src("a"), src("b"));
    p.hold("check");
    const all = together(p, [a, b]);
    await p.running("check");
    writeFileSync(join(b.W, "notes.txt"), "more\n");
    p.go("check");
    await all;
    expect([merged(p), p.returned(b.id)?.message, await said(p)]).toEqual([[a.id], expect.stringContaining("NOT pushed to main: merge it again"), []]);
  });
});

describe("the worker's turns", () => {
  concurrent("of 2 that were red together the first is withdrawn while it runs alone, and a third waits: both others are merged", async () => {
    const p = await project("spin", { tests: undefined, test: check() }, files), [a, b, c] = await tickets(p, src("a", bad), src("b"), src("c"));
    p.hold("alone");
    const all = together(p, [a, b]);
    await p.until("they are red as a whole", () => p.log().includes("next in their own worktrees"));
    await p.running("check", `wt-${a.id}`);
    await p.ok("ticket", "hand-over", c.id);
    await p.ok("ticket", "claim", a.id, "--takeover", "--as", "S-new");
    p.go("alone");
    await all;
    expect([merged(p), back(p, [b, c]), await said(p)]).toEqual([[b.id, c.id], none([b, c]), []]);
  });

  concurrent("a session merges a ticket again that the worker tests in its worktree, or had there when it was killed: the worktree is given back first, nobody has to switch branches", async () => {
    const p = await project("again", { tests: undefined, test: check() }, files), ts = await tickets(p, src("a"), src("b"));
    for (const [i, t] of ts.entries()) {
      const at = `wt-${t.id}`;
      p.runs();
      p.hold("check");
      await p.ok("ticket", "hand-over", t.id);
      await p.running("check", at);
      if (i) {
        process.kill(p.worker(), "SIGKILL");
        await p.until("the worker is gone", () => !p.worker());
      }
      p.runs();
      const m = p.vt(p.P, "ticket", "merge", t.id);
      await p.running("check", at); // the run of the second time
      p.go("check");
      const { code, out, err } = await m;
      expect([code, code ? out + err : ""]).toEqual([0, ""]);
    }
    expect(merged(p)).toEqual(ts.map((t) => t.id));
  });

  test("a turn that comes 3 times in a row and does nothing is ended; one that did something, or another one in between, starts the count anew", () => {
    const r = new Repeats(), of = (...xs: [string, boolean][]) => xs.map(([turn, did]) => r.again(turn, did));
    expect(of(["a", false], ["a", false], ["a", false])).toEqual([false, false, true]);
    expect(of(["b", false], ["b", false], ["a", false], ["b", false], ["b", true], ["b", false], ["b", false])).toEqual(Array(7).fill(false));
    expect(of(["b", false])).toEqual([true]);
  });

  concurrent("a second ticket joins one that waits for a slot: they keep its place in the machine's line", async () => {
    const p = await project("line", { tests: undefined, test: check() }, files), [a, b] = await tickets(p, src("a"), src("b")), queue = join(p.dir, "machine-locks", "heavy.queue");
    const since = () => (existsSync(queue) ? readdirSync(queue).filter((f) => f.endsWith(".json")).map((f) => Number(f.split("-")[0])) : []);
    const free = await p.full();
    await p.ok("ticket", "hand-over", a.id);
    await p.until("the first is in line", () => since().length === 1);
    const was = since();
    await p.ok("ticket", "hand-over", b.id);
    await p.until("they are a batch in line", () => p.log().includes("== Batch of ") && since().length === 1);
    expect(since()).toEqual(was);
    free();
    await p.idle();
    expect(where(p, "check")).toEqual([`wt-merge ${a.id} ${b.id}`]);
  });
});
