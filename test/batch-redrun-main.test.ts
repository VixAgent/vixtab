// Runs that are red only together (src/core/redrun.ts) while main is red itself, or is verified: what main has stops nobody and hides nothing. End to end.
import { describe, expect } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { updateVerify } from "../src/core/verifystate.ts";
import { back, merged, tickets, together } from "./checkrepo.ts";
import { concurrent as beside } from "./e2e.ts";
import { type Project, STEPS, handRepo } from "./handrepo.ts";
import { NAMED, PLAIN, TOGETHER, behind, cfg, commands, counted, files, green, kept, leaver, leaves, mark, merge, says, saysOwn, src, stateOf } from "./redrunrepo.ts";

const { project, git } = handRepo("vixtab-redrunmain-", { VIXTAB_VERIFY: "1" });
/** A commit on main past VixTab. */
const push = async (p: Project, changes: Record<string, string>, title: string) => {
  await p.change(p.P, changes, title);
  await git(p.P, "push", "-q", "origin", "HEAD:main");
  return p.mainHead();
};
const verify = async (p: Project) => {
  const r = await p.vt(p.P, "verify");
  verified.getStore()?.push(() => `vixtab verify: exit ${r.code}\n${r.out}${r.err}the state now: ${existsSync(join(p.H, "verify/state.json")) ? JSON.stringify(stateOf(p)) : "none"}`);
  return r.code;
};
/** What the verifications of a case said, printed when it fails: the exit code alone does not tell a red from a verification that could not be made. */
const verified = new AsyncLocalStorage<(() => string)[]>();
const concurrent = (name: string, fn: () => Promise<void>) =>
  beside(name, () => verified.run([], () => fn().catch((e) => {
    for (const said of verified.getStore()!) console.error(`${name}:\n${said()}`);
    throw e;
  })));

describe("a guilty ticket does not get in", () => {
  concurrent("main is verified while its first run goes on", async () => {
    const p = await project("learned", cfg(NAMED), { ...files, "src/y.ts": src(1, "bad") }, { VIXTAB_VERIFY: "0" }), [t] = await tickets(p, ["src/m.ts", leaves("x")]);
    p.hold("beside");
    const m = merge(p, t.id);
    await p.running("x");
    const sha = await p.mainHead();
    await updateVerify(loadConfig(p.P), (s) => void (s.rounds++, (s.judged = sha), s.red.push({ step: "unit", unit: "test/y.test.ts", tests: ["y is alone"], at: new Date().toISOString(), seen: sha, on: { sha, tests: ["y is alone"] }, why: "no-base" })));
    p.go("beside");
    expect(await m).toMatch(says(t.id, "x"));
    expect(merged(p)).toEqual([]);
  });

  concurrent("main has by now what was red in its known run, and it leaves something for another file", async () => {
    const p = await project("all-mains", cfg(NAMED), files), [t] = await tickets(p, ["src/m.ts", leaves("x")]);
    expect(await merge(p, t.id)).toMatch(says(t.id, "x"));
    await push(p, { "src/x.ts": src(2, "bad") }, "breaks x");
    expect(await verify(p)).toBe(1);
    await p.change(t.W, { "src/m.ts": leaves("y") }, "leaves another thing");
    expect(await merge(p, t.id)).toMatch(says(t.id, "y"));
    expect(merged(p)).toEqual([]);
  });

  concurrent("main has the test red by itself, a ticket mends that, another one leaves something for it", async () => {
    const p = await project("hidden-by-main", cfg(NAMED), { ...files, "src/x.ts": src(1, "bad") }, { VIXTAB_VERIFY: "0" }), [a, b] = await tickets(p, ["src/x.ts", src(2)], ["src/m.ts", leaves("x")]);
    await together(p, [a, b], { alone: true });
    expect(back(p, [a, b])).toEqual([undefined, expect.stringMatching(says(b.id, "x"))]);
    await green(p, [a.id]);
  });

  concurrent("no report names a test: it mends the file that main has red, which still leaves something", async () => {
    const m = leaver("m").replace("deps: src/m.ts", "deps: src/m.ts src/mbad.ts").replace('src.includes("bad")', 'readFileSync("src/mbad.ts", "utf8").includes("bad") && !src.includes("mended")');
    const p = await project("mends-main", cfg(PLAIN), { ...files, "src/mbad.ts": src(1), "test/m.test.ts": m }), [t] = await tickets(p, ["src/m.ts", leaves("x")]);
    expect(await merge(p, t.id)).toContain(`red with ${t.id}, green without it`);
    await push(p, { "src/mbad.ts": src(2, "bad") }, "breaks m");
    expect(await verify(p)).toBe(1);
    await p.change(t.W, { "src/m.ts": src(2, "leaves:x mended") }, "mends main, still leaves");
    expect(await merge(p, t.id)).toMatch(/test\/m\.test\.ts, .*test\/x\.test\.ts.* NOT pushed/);
    expect(merged(p)).toEqual([]);
  });

  concurrent("in an own worktree: the verification makes its run, which does not finish; that is no red of main, nor is main verified, and it is asked of another commit again", async () => {
    const p = await project("asked", cfg(NAMED, { gateWorktree: false }), files), [t, u] = await tickets(p, ["src/m.ts", leaves("x")], ["src/n.ts", leaves("y")]), sha = await p.mainHead();
    await p.change(u.W, { "src/y.ts": src(2) }, "y too");
    mark(p, "dies-v-n"); // in that run only: its suite has each file by itself
    expect(await merge(p, t.id)).toMatch(saysOwn("x"));
    expect(await verify(p)).toBe(1);
    expect(stateOf(p)).toMatchObject({ red: [], verified: null, error: { sha, text: expect.stringContaining("a run of 5 files that was red in a merge could not be made to its end") }, ask: [{ seen: sha, cut: sha, begun: true }] });
    expect(await merge(p, t.id)).toMatch(saysOwn("x"));
    p.runs();
    mark(p, "dies-z", `wt-${t.id} 1`); // with the ticket it does not finish either: that does not clear it
    expect(await merge(p, t.id)).toMatch(new RegExp(`exit 139\\): the run in which .* before with ${t.id}; only that run, made to its end, clears it`));
    mark(p, "dies-z");
    expect(await merge(p, u.id)).toMatch(saysOwn("y"));
    await green(p, []);
  });
});

describe("in an own worktree, a ticket with which its run does not finish: main clears it only when that run was begun there and does not finish either", () => {
  const ENDS = /exit 139\): the run in which .* were red before —/;
  concurrent("the verification cannot set up", async () => {
    const setup = 'case "$PWD" in *wt-verify*) test ! -e "$RUNS_LOG.nosetup";; esac';
    const p = await project("no-setup", { ...cfg(NAMED, { gateWorktree: false }), setup }, files), [t] = await tickets(p, ["src/m.ts", src(2, "ends-with:x")]), sha = await p.mainHead();
    mark(p, "nosetup");
    expect(await merge(p, t.id)).toContain("exit 139");
    expect(await merge(p, t.id)).toMatch(ENDS);
    expect(await verify(p)).toBe(1);
    expect(stateOf(p).ask).toEqual([expect.objectContaining({ seen: sha, cut: sha })]);
    expect(stateOf(p).ask[0].begun).toBeUndefined();
    expect(await merge(p, t.id)).toMatch(ENDS);
    rmSync(join(p.dir, "runs.log.nosetup"));
    expect(await verify(p)).toBe(0); // asked of the same commit again
    expect(await merge(p, t.id)).toMatch(ENDS);
    await green(p, []);
  });

  concurrent("it is green there, and another asked run does not finish", async () => {
    const p = await project("one-of-two", cfg(NAMED, { gateWorktree: false }), files);
    expect(await verify(p)).toBe(0);
    const [t, u] = await tickets(p, ["src/m.ts", src(2, "ends-with:x")], ["src/n.ts", leaves("z")]);
    await p.change(t.W, { "src/x.ts": src(2) }, "x too");
    await p.change(u.W, { "src/z.ts": src(2) }, "z too");
    mark(p, "dies-v-z");
    expect(await merge(p, u.id)).toMatch(saysOwn("z"));
    expect(await merge(p, t.id)).toContain("exit 139");
    expect(await merge(p, t.id)).toMatch(ENDS);
    expect(await verify(p)).toBe(1);
    expect(stateOf(p)).toMatchObject({ ask: [{ reds: [{ unit: "test/z.test.ts" }], begun: true }], answered: { runs: [expect.any(String)] } });
    const said = (await p.ok("verify", "status")).out; // all its files were green before, one by one
    expect(said).toContain("not finished on");
    expect(said).not.toMatch(/^main [0-9a-f]{10}: verified/m);
    expect(await merge(p, t.id)).toMatch(ENDS);
    await green(p, []);
  });

  concurrent("it does not finish there either", async () => {
    const p = await project("ends-in-own", cfg(NAMED, { gateWorktree: false }), { ...files, "src/m.ts": src(2, "ends-with:x") }), [t] = await tickets(p, ["src/a.ts", src(2)]);
    expect(await merge(p, t.id)).toContain("exit 139");
    expect(await merge(p, t.id)).toMatch(ENDS);
    expect(await verify(p)).toBe(1);
    expect(stateOf(p).ask).toEqual([expect.objectContaining({ begun: true })]);
    expect(await merge(p, t.id)).toBe("in");
    expect([await verify(p), stateOf(p).ask]).toEqual([0, []]); // on main, it waits for that run no more
  });
});

describe("a ticket that is not to blame is not sent back for it", () => {
  concurrent("mended, while main is red in that file by itself", async () => {
    const p = await project("mended", cfg(NAMED), files), [t, u] = await tickets(p, ["src/m.ts", leaves("x")], ["src/a.ts", src(2)]);
    expect(await merge(p, t.id)).toMatch(says(t.id, "x"));
    await push(p, { "src/x.ts": src(2, "bad") }, "breaks x");
    expect(await verify(p)).toBe(1);
    await p.change(t.W, { "src/m.ts": src(3) }, "mended");
    expect([await merge(p, u.id), await merge(p, t.id)]).toEqual(["in", "in"]);
  });

  concurrent("main has a file that ends the runner of all of them: a ticket waits until the verification says so, and gets in; one that breaks another file does not", async () => {
    const p = await project("ends", cfg(NAMED), { ...files, "src/z.ts": src(1, "ends:1") }), [t, guilty] = await tickets(p, ["src/m.ts", src(2)], ["src/y.ts", src(2, "bad")]);
    expect(await merge(p, t.id)).toBe("in");
    expect(p.log()).toContain(`${t.id} waits in its place`);
    expect(await merge(p, guilty.id)).toMatch(says(guilty.id, "y", false));
    expect(await verify(p)).toBe(1);
    expect(await merge(p, guilty.id)).toMatch(says(guilty.id, "y", false));
  });

  const steps = [["one", "test/{m,x}.test.ts"], ["two", "test/z.test.ts"]].map(([name, of]) => ({ ...STEPS.steps[0], name, group: "g", files: of }));
  concurrent("a flaky test stops the run before it gets to one that main has red by itself", async () => {
    const slow = files["test/z.test.ts"].replace("test(", "await Bun.sleep(3000);\ntest(");
    const p = await project("stopped", { ...cfg(NAMED), tests: { steps, testFiles: [] } }, { ...files, "test/z.test.ts": slow, "src/z.ts": src(1, "bad") }, { VIXTAB_VERIFY: "0" }), [t] = await tickets(p, ["src/m.ts", src(5)]);
    mark(p, "once-x");
    expect(await merge(p, t.id)).toBe("in");
    expect((await p.ok("flaky")).out).toContain("x is alone");
  });

  for (const [name, run] of [["", PLAIN.run], [", and its runner ends a red run with 255", `${PLAIN.run} || exit 255`]])
    concurrent(`without a report main has it${name}: a ticket waits until the verification says so, and both get in; one that breaks a file does not`, async () => {
      const p = await project(`plain-main${name && "-255"}`, cfg({ ...PLAIN, run }), { ...files, "src/m.ts": leaves("x") }), [t, u, guilty] = await tickets(p, ["src/a.ts", src(2)], ["src/b.ts", src(2)], ["src/y.ts", src(2, "bad")]);
      expect(await merge(p, t.id)).toBe("in");
      expect(p.log()).toContain(`${t.id} waits in its place`);
      expect(await merge(p, u.id)).toBe("in");
      expect(await merge(p, guilty.id)).toMatch(says(guilty.id, "y", false));
      expect(await verify(p)).toBe(1);
      expect(await merge(p, guilty.id)).toMatch(says(guilty.id, "y", false));
    });

  concurrent("the known run does not finish on main either", async () => {
    const p = await project("ends-together", cfg(NAMED), { ...files, "src/m.ts": src(2, "ends-with:x") }), [t] = await tickets(p, ["src/a.ts", src(2)]);
    expect(await merge(p, t.id)).toContain("exit 139");
    expect(kept(p)).toEqual([{ tickets: [t.id], red: ["m", "n", "x", "y", "z"] }]);
    await verify(p); // each file by itself is green
    expect(await merge(p, t.id)).toBe("in");
    expect(p.log()).toMatch(/the run in which .* were red before does not finish on main [0-9a-f]{10} either/);
    expect(await verify(p)).toBe(1);
    const listed = async () => (await p.ok("verify", "status")).out.split("\n").filter((l) => l.includes("not finished"));
    expect(await listed()).toEqual([expect.stringMatching(/^ {2}not finished on [0-9a-f]{10}: the run of 5 files in which test\/m\.test\.ts, .* were red in a merge$/)]);
    await git(p.P, "fetch", "-q", "origin");
    await git(p.P, "reset", "-q", "--hard", "origin/main");
    await push(p, { "src/a.ts": src(3) }, "another commit");
    expect([await verify(p), await listed()]).toEqual([0, []]); // nobody waits for it
  });

  concurrent("a known run ends too early with the batch and with each half of it: it is made on main once, and the ticket that ends it comes back", async () => {
    const p = await project("once-on-main", cfg(NAMED), files), [t, u] = await tickets(p, ["src/m.ts", src(2, "ends-with:x")], ["src/a.ts", src(2)]);
    expect(await merge(p, t.id)).toContain("exit 139");
    p.runs();
    await together(p, [t, u], { alone: true });
    expect(counted(p.runs(), "wt-merge")).toBe("m3 n3 x3 y1 z1"); // with both, on main, with T: only main gets to y and z
    expect(back(p, [t, u])).toEqual([expect.stringMatching(/exit 139\): the run in which .* were red before, which finishes on main/), undefined]);
  });
});

describe("a file is red by itself with a ticket, which hides what is left for it: no merge makes a run more, the verification makes that run once", () => {
  /** The verification of main has 1 red, only together with others, and names this ticket's commit. */
  const names = async (p: Project, id: string) => {
    expect(await verify(p)).toBe(1);
    expect(stateOf(p).red).toEqual([expect.objectContaining({ unit: "test/x.test.ts", apart: true, why: "commit", ticket: id })]);
    expect([stateOf(p).ask, (await p.ok("verify", "status")).out]).toEqual([[], expect.stringContaining("red only together with other files of its run: ")]);
  };
  concurrent("another ticket of its batch breaks that file", async () => {
    const p = await project("hidden-by-other", cfg(NAMED), files);
    await p.once("verify", () => p.ok("verify"));
    const [a, b, c] = await tickets(p, ["src/m.ts", leaves("x")], ["src/x.ts", src(2, "bad")], ["src/a.ts", src(2)]);
    p.runs();
    await together(p, [a, b, c], { alone: true });
    expect(back(p, [a, b, c])).toEqual([undefined, expect.stringMatching(says(b.id, "x", false)), undefined]);
    expect(counted(p.runs(), "wt-merge")).toBe("m1 x3"); // the run, x alone with all, x with the first one; what goes on is green already
    await names(p, a.id);
  });

  concurrent("it breaks that file itself, and mends only that", async () => {
    const p = await project("hidden-by-itself", cfg(NAMED), files);
    await p.once("verify", () => p.ok("verify"));
    const [t] = await tickets(p, ["src/m.ts", leaves("x")]);
    await p.change(t.W, { "src/x.ts": src(2, "bad") }, "breaks x");
    p.runs();
    expect(await merge(p, t.id)).toMatch(says(t.id, "x", false));
    expect(counted(p.runs(), "wt-merge")).toBe("m1 x2");
    expect([kept(p), kept(p, "hid")]).toEqual([[], [{ tickets: [t.id], red: ["x"] }]]);
    await p.change(t.W, { "src/x.ts": src(3) }, "mends x");
    expect(await merge(p, t.id)).toBe("in");
    expect(counted(p.runs(), "wt-merge")).toBe("x1"); // what is mended, and nothing else
    await names(p, t.id);
  });

  // x runs behind m in 1 command, and never in 2: in the run that is asked for, as the suite has each file by itself; or in the suite, when that has them together, m
  // before x, which is the same question. Whether 5 s are enough for all of them is up to the machine, so the 2nd case holds for either.
  for (const [how, set, suite] of [
    ["", {}, "apart"],
    [", also when the verification has them in 1 command anyway", TOGETHER, "together"],
  ] as const)
    concurrent(`in an own worktree, nothing is left for it${how}`, async () => {
      const p = await project(`hides-nothing-${suite}`, cfg(NAMED, { gateWorktree: false }), files, set);
      await p.once("verify", () => p.ok("verify"));
      const [t] = await tickets(p, ["src/m.ts", src(2)]);
      await p.change(t.W, { "src/x.ts": src(2, "bad") }, "breaks x");
      expect(await merge(p, t.id)).toContain("test/x.test.ts");
      await p.change(t.W, { "src/x.ts": src(3) }, "mends x");
      p.runs();
      expect(await merge(p, t.id)).toBe("in");
      expect(await verify(p)).toBe(0);
      const runs = p.runs();
      expect(behind(runs, "wt-verify", "m", "x")).toBe(1);
      if (suite === "apart") expect(commands(runs, "wt-verify")).toEqual(["m", "m x", "n", "x", "y", "z"]);
      else expect(counted(runs, "wt-verify")).toMatch(/^m([12]) n1 x\1 y1 z1$/); // the suite, and at most that run
      expect([kept(p, "hid"), stateOf(p).ask]).toEqual([[], []]);
      await green(p, [t.id]);
    });
});

concurrent("the commit that is named brings what is left behind, not a red of another file that it mends", async () => {
  const p = await project("named", cfg(NAMED, { gateWorktree: false }), files);
  await p.ok("verify");
  await push(p, { "src/z.ts": src(2, "bad") }, "breaks z");
  await push(p, { "src/a.ts": src(3) }, "nothing");
  await push(p, { "src/a.ts": src(4) }, "nothing");
  const sha = await push(p, { "src/z.ts": src(3), "src/m.ts": leaves("x"), "src/x.ts": src(2), "src/n.ts": src(2), "src/y.ts": src(2) }, "mends z, leaves something for x");
  const [t] = await tickets(p, ["src/m.ts", leaves("x").replace("2;", "7;")]);
  await p.change(t.W, { "src/x.ts": src(7), "src/z.ts": src(7) }, "touches x and z too");
  expect(await merge(p, t.id)).toMatch(saysOwn("x"));
  expect(await verify(p)).toBe(1);
  expect(stateOf(p).red).toEqual([expect.objectContaining({ unit: "test/x.test.ts", apart: true, why: "commit", sha })]);
});
