// What is known of a red run (src/core/redrun.ts) holds: whatever happens between 2 hand-overs, a ticket that makes a test red only together with others does not
// get in, and one that does not is not sent back for it. End to end, with a green main, which is tested in a fresh clone at the end; what main has: batch-redrun-main.
import { describe, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { back, tickets, together } from "./checkrepo.ts";
import { cli, concurrent } from "./e2e.ts";
import { STEPS, handRepo } from "./handrepo.ts";
import { CAP, CAPS } from "./hoard.ts";
import { NAMED, PLAIN, cfg, files, green, kept, leaves, mark, merge, says, src } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-redrun-");

describe("a guilty ticket does not get in", () => {
  concurrent("withdrawn while the red test runs alone, then handed over again", async () => {
    const p = await project("killed", cfg(NAMED), files), [t] = await tickets(p, ["src/m.ts", leaves("x")]);
    p.hold("alone");
    const child = Bun.spawn([process.execPath, cli, "ticket", "merge", t.id], { cwd: p.P, env: p.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await p.until("x runs alone", () => existsSync(join(p.dir, "runs.log")) && readFileSync(join(p.dir, "runs.log"), "utf8").split("\n").filter((l) => l.includes('"unit":"x"')).length > 1);
    child.kill(); // the test's own child
    await child.exited;
    await p.idle();
    p.go("alone");
    expect(kept(p)).toEqual([{ tickets: [t.id], red: ["x"] }]);
    expect(await merge(p, t.id)).toMatch(says(t.id, "x"));
    await green(p, []);
  });

  concurrent("2 known runs in 1 batch, red in different files: each ticket comes back for its own, a third one gets in", async () => {
    const p = await project("two-files", cfg(NAMED), files);
    await p.once("verify", () => p.ok("verify"));
    const [a, b, c] = await tickets(p, ["src/m.ts", leaves("x")], ["src/n.ts", leaves("y")], ["src/z.ts", src(3)]);
    await p.change(a.W, { "src/x.ts": src(2) }, "x too");
    await p.change(b.W, { "src/y.ts": src(2) }, "y too");
    expect(await merge(p, a.id)).toMatch(says(a.id, "x"));
    expect(await merge(p, b.id)).toMatch(says(b.id, "y"));
    await together(p, [a, b, c], { alone: true });
    expect(back(p, [a, b, c])).toEqual([expect.stringMatching(says(a.id, "x")), expect.stringMatching(says(b.id, "y")), undefined]);
    await green(p, [c.id]);
    expect(await merge(p, b.id)).toMatch(says(b.id, "y"));
  });

  concurrent("2 known runs in 1 batch, red in the same file: both come back", async () => {
    const p = await project("one-file", cfg(NAMED), files);
    await p.once("verify", () => p.ok("verify"));
    const [a, b] = await tickets(p, ["src/m.ts", leaves("x")], ["src/n.ts", leaves("x")]);
    await p.change(a.W, { "src/x.ts": src(2) }, "x too");
    await p.change(b.W, { "src/x.ts": src(2) }, "x too");
    for (const t of [a, b]) expect(await merge(p, t.id)).toMatch(says(t.id, "x"));
    await together(p, [a, b], { alone: true });
    expect(back(p, [a, b])).toEqual([a, b].map((t) => expect.stringMatching(says(t.id, "x"))));
    await green(p, []);
  });

  concurrent("the ticket that hid it goes back for a file outside of the known run: what was green with both is made again without it", async () => {
    const p = await project("hidden", cfg(NAMED), files);
    await p.once("verify", () => p.ok("verify"));
    const [a, b] = await tickets(p, ["src/m.ts", leaves("x")], ["src/x.ts", src(2, "robust")]);
    await p.change(a.W, { "src/x.ts": src(1, "x too") }, "x too");
    await p.change(b.W, { "src/z.ts": src(2, "bad") }, "and breaks z");
    expect(await merge(p, a.id)).toMatch(says(a.id, "x"));
    await p.change(a.W, { "src/x.ts": src(1) }, "x as it was");
    await together(p, [a, b], { alone: true });
    expect(back(p, [a, b])).toEqual([expect.stringMatching(says(a.id, "x")), expect.stringMatching(says(b.id, "z", false))]);
    await green(p, []);
  });

  for (const again of [true, false])
    concurrent(`what it leaves something in, and for whom, are due${again ? "; it has a known run of other files, which takes none of them out of the run of what is due" : ""}`, async () => {
      const p = await project(`due-${again}`, cfg(NAMED), files);
      await p.once("verify", () => p.ok("verify"));
      const [t] = await tickets(p, ["src/m.ts", leaves("x")]);
      if (again) {
        await p.change(t.W, { "src/x.ts": src(2) }, "x too");
        expect(await merge(p, t.id)).toMatch(says(t.id, "x"));
      }
      await p.change(t.W, { "src/m.ts": leaves("y"), "src/x.ts": src(1), "src/y.ts": src(2) }, "y instead");
      expect(await merge(p, t.id)).toMatch(says(t.id, "y"));
      await green(p, []);
    });

  concurrent("the file is red once by chance on main alone as well: it is not main's", async () => {
    const p = await project("chance-on-main", cfg(NAMED), files), [t] = await tickets(p, ["src/m.ts", leaves("x")]);
    mark(p, "chance-x", 4); // after the run, alone, and the run again
    expect(await merge(p, t.id)).toMatch(says(t.id, "x"));
    await green(p, []);
  });

  concurrent("no report names a test: also at the 2nd hand-over", async () => {
    const p = await project("no-report", cfg(PLAIN), files), [t] = await tickets(p, ["src/m.ts", leaves("x")]), whose = new RegExp(`test/x\\.test\\.ts.* — red with ${t.id}, green without it`);
    for (let k = 0; k < 2; k++) expect(await merge(p, t.id)).toMatch(whose);
    await green(p, []);
  });

  concurrent("the file that leaves something is red itself, and only that is mended", async () => {
    const p = await project("half", cfg(NAMED), files), [t] = await tickets(p, ["src/m.ts", src(2, "leaves:x bad")]);
    expect(await merge(p, t.id)).toMatch(says(t.id, "m", false));
    await p.change(t.W, { "src/m.ts": leaves("x") }, "half mended");
    expect(await merge(p, t.id)).toMatch(says(t.id, "x"));
    await green(p, []);
  });

  concurrent("at the 2nd hand-over another file of that run is red", async () => {
    const p = await project("another", cfg(NAMED), files), [t] = await tickets(p, ["src/m.ts", leaves("x")]);
    expect(await merge(p, t.id)).toMatch(says(t.id, "x"));
    await p.change(t.W, { "src/m.ts": leaves("y") }, "leaves another thing");
    expect(await merge(p, t.id)).toMatch(says(t.id, "y"));
    await green(p, []);
  });
});

describe("a ticket that is not to blame is not sent back for it", () => {
  concurrent("mended, and the known run is red once by chance: it is flaky at a later hand-over as well", async () => {
    const p = await project("chance", cfg(NAMED), files), [t] = await tickets(p, ["src/m.ts", leaves("x")]);
    expect(await merge(p, t.id)).toMatch(says(t.id, "x"));
    await p.change(t.W, { "src/m.ts": src(3) }, "mended");
    mark(p, "once-x");
    expect(await merge(p, t.id)).toBe("in");
    expect([kept(p), (await p.ok("flaky")).out]).toEqual([[], expect.stringContaining("x is alone")]);
    await green(p, [t.id]);
  });

  concurrent("another file is red once by chance while the run is made with the good ticket only", async () => {
    const p = await project("chance-of-one", cfg(NAMED), files), [a, b] = await tickets(p, ["src/n.ts", src(3)], ["src/m.ts", leaves("x")]);
    mark(p, "solo-y");
    await together(p, [a, b], { alone: true });
    expect(back(p, [a, b])).toEqual([undefined, expect.stringMatching(says(b.id, "x"))]);
    await green(p, [a.id]);
  });

  concurrent("another file is red by itself with the first ticket, and mended by the second one: the third one comes back for what it leaves", async () => {
    const z = files["test/z.test.ts"].replace("deps: src/z.ts", "deps: src/z.ts src/mend.ts").replace('src.includes("bad")', '(src.includes("bad") && !readFileSync("src/mend.ts", "utf8").includes("mends"))');
    const p = await project("mended-by", cfg(NAMED), { ...files, "src/mend.ts": src(1), "test/z.test.ts": z }), [a, b, c] = await tickets(p, ["src/z.ts", src(3, "bad")], ["src/mend.ts", src(2, "mends")], ["src/m.ts", leaves("x")]);
    await together(p, [a, b, c], { alone: true });
    expect(back(p, [a, b, c])).toEqual([undefined, undefined, expect.stringMatching(says(c.id, "x"))]);
    await green(p, [a.id, b.id]);
  });

  const steps = [["one", "test/{m,x}.test.ts"], ["two", "test/z.test.ts"]].map(([name, of]) => ({ ...STEPS.steps[0], name, group: "g", files: of }));
  const slow = files["test/z.test.ts"].replace("test(", "await Bun.sleep(3000);\ntest(");
  concurrent("a flaky test stops the run before it gets to one that is red by itself: the ticket comes back for that one", async () => {
    const p = await project("stopped", { ...cfg(NAMED), tests: { steps, testFiles: [] } }, { ...files, "test/z.test.ts": slow }), [t] = await tickets(p, ["src/z.ts", src(1, "bad")]);
    mark(p, "once-x");
    expect(await merge(p, t.id)).toMatch(says(t.id, "z", false));
    expect((await p.ok("flaky")).out).toContain("x is alone");
    await green(p, []);
  });

  concurrent("a runner without a report that ends a red run with 255 has come to its end: the ticket with which it is red is told", async () => {
    const p = await project("own-code", cfg({ ...PLAIN, run: "bun test {files} || exit 255" }), files), [a, b] = await tickets(p, ["src/a.ts", src(2)], ["src/z.ts", src(1, "bad")]);
    await together(p, [a, b], { alone: true });
    expect(back(p, [a, b])).toEqual([undefined, expect.stringMatching(new RegExp(`exit 255.*test/z\\.test\\.ts — red with ${b.id}, green without it`))]);
    await green(p, [a.id]);
  });
});

describe("a run that does not finish says nothing of a test", () => {
  // The run once more of a flaky test, and the known run of a ticket that is mended: each ends too early once, and the ticket gets in the next time.
  const LIMIT = { testTimeout: "12s" }, MEMORY = { mem: CAP }, ENDS = [["runs into the time limit", LIMIT, "stuck-z", /timed out after 12s/], ["runs out of memory", MEMORY, "hoard-z", /did not finish: out of memory/]] as const;
  for (const [how, merges, what, said] of ENDS.filter(([, m]) => m !== MEMORY || CAPS)) {
    concurrent(`the same run once more ${how}`, async () => {
      const p = await project(`again-${what}`, cfg(NAMED, merges), files), [t] = await tickets(p, ["src/m.ts", src(5)]);
      mark(p, "once-x");
      mark(p, what, 2);
      const r = await merge(p, t.id);
      expect(r).toMatch(said);
      expect(r).not.toContain("red with");
      expect(await merge(p, t.id)).toBe("in");
      await green(p, [t.id]);
    });

    concurrent(`the known run of a ticket that came back because of it ${how}, as it would on main now: that does not clear it`, async () => {
      const p = await project(`known-${what}`, cfg(NAMED, merges), files), [t] = await tickets(p, ["src/m.ts", leaves("x")]);
      expect(await merge(p, t.id)).toMatch(says(t.id, "x"));
      p.runs(); // the log starts anew
      mark(p, what, "1 2");
      const r = await merge(p, t.id);
      expect(r).toMatch(said);
      expect(r).toContain(`: the run in which test/x.test.ts was red before with ${t.id}; only that run, made to its end, clears it`);
      expect(p.runs().filter((x) => x.unit === "z").length).toBe(1);
      mark(p, what);
      await p.change(t.W, { "src/m.ts": src(3) }, "mended");
      expect(await merge(p, t.id)).toBe("in");
      await green(p, [t.id]);
    });
  }

  concurrent("the known run finishes on main and not with the ticket: that is remembered, should it not finish on main either the next time", async () => {
    const p = await project("ends-with", cfg(NAMED, LIMIT), files), [t] = await tickets(p, ["src/m.ts", src(2, "ends-with:x")]);
    expect(await merge(p, t.id)).toContain("exit 139");
    expect(await merge(p, t.id)).toMatch(/exit 139\): the run in which .* were red before, which finishes on main/);
    p.runs();
    mark(p, "stuck-z", 1); // main's: with the ticket nobody gets to z
    expect(await merge(p, t.id)).toMatch(new RegExp(`exit 139\\): the run in which .* were red before with ${t.id}; only that run, made to its end, clears it`));
    await green(p, []);
  });

  concurrent("a file of the ticket ends the runner of all of them: that ticket comes back, the other one gets in", async () => {
    const p = await project("ends", cfg(NAMED), files), [a, b] = await tickets(p, ["src/z.ts", src(1, "ends:139")], ["src/a.ts", src(2)]);
    await together(p, [a, b], { alone: true });
    expect(back(p, [a, b])).toEqual([expect.stringContaining("exit 139"), undefined]);
    await green(p, [b.id]);
  });
});
