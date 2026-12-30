// Red in the verification's worktree only, as that lacks what git ignores: said once with the reason, held against no ticket, and what else becomes red or
// flaky beside it is told apart (RedTest.passes in src/core/verifystate.ts). End to end, on checkrepo.ts.
import { describe, expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app, bad, compile, files, src, tickets, uses, verifiedRed } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { type Project, handRepo, verified } from "./handrepo.ts";
import { ends, past, recordsOn, redOf, t, verify } from "./recordsrepo.ts";

const { project } = handRepo("vixtab-batchonlythere-"), start = recordsOn(project);

describe("a build and the tests on it", () => {
  /** What the merges and the verifications say, one after the other: twice a ticket that has what git ignores, then main verified. */
  const news = async (p: Project) => {
    const all: string[][] = [], said = async (run: () => Promise<unknown>) => {
      const from = p.events("merged").concat(p.events("main-red"), p.events("main-green")).reduce((n, e) => Math.max(n, e.seq), 0);
      await run();
      all.push(["main-red", "main-green"].flatMap((type) => p.events(type)).filter((e) => e.seq > from).map((e) => `${e.type.slice(5)} ${e.test || e.step}`).sort());
    };
    for (const x of ["a", "b"]) {
      const [t] = await tickets(p, src(x));
      await said(() => p.ok("ticket", "merge", t.id));
      await said(async () => expect(await verify(p)).toBe(1));
    }
    return all;
  };
  const needs = "// needs local\nexport const v = 1;\n", steps = { tests: { steps: [compile, uses], testFiles: [] } }, code = { ...files, "test/app.test.ts": app };
  concurrent("a commit makes the build red in its worktree only: said, taken back by a merge, said with the reason, and then nothing more while it stays so", async () => {
    const p = await project("only-there", steps, code);
    await verified(p);
    const sha = await past(p, { "src/e.ts": needs }, "needs what git ignores");
    expect(await verify(p)).toBe(1);
    // The test itself is green on the build of the commit before, which is kept there: nothing is said of it.
    expect(await news(p)).toEqual([["green build"], ["red build"], [], []]);
    expect(redOf(p).map((r) => [r.unit || r.step, r.sha, r.passes === undefined])).toEqual([["build", sha, false]]);
    expect((await p.ok("verify", "status")).out).toContain("it is red only in wt-verify, which lacks files git does not hold: local.txt");
    // Something changes: it is green there.
    await past(p, { "src/e.ts": "export const v = 1;\n" }, "needs it no more");
    expect([await verify(p), redOf(p), p.events("main-green").length]).toEqual([0, [], 2]);
  });
  concurrent("the same, and no commit did it: it is not said again at each verification", async () => {
    const p = await project("ever", steps, { ...code, "src/e.ts": needs });
    expect(await verify(p)).toBe(1);
    expect(await news(p)).toEqual([["green test/app.test.ts"], ["red test/app.test.ts"], [], []]);
  });
});

describe("1 test of a file", () => {
  concurrent("a test needs a file git ignores, and another one of the same file breaks: that one is main's, the first stays red in the verification's worktree only", async () => {
    const needs = `${t}test("has its settings", () => expect(existsSync("local.txt")).toBe(true));\n`, only = ["has its settings"];
    const p = await start("besides", { "test/t.test.ts": needs }, { gateWorktree: false });
    await verifiedRed(p);
    const [one] = await tickets(p, src("b"));
    await p.ok("ticket", "merge", one.id);
    const passed = await p.mainHead(), said = () => redOf(p).map((r) => [r.tests, r.sha, r.passes]);
    expect(await verify(p)).toBe(1);
    expect(said()).toEqual([[only, undefined, passed]]);
    const breaks = await past(p, { "src/a.ts": bad }, "breaks another one");
    expect(await verify(p)).toBe(1);
    expect(said()).toEqual([[["a is good"], breaks, undefined]]);
    expect([await verify(p), said()]).toEqual([1, [[["a is good"], breaks, undefined]]]); // nothing new: nothing else is said
    const [good] = await tickets(p, src("c"));
    expect(await ends(p, [good])).toEqual([one.id, good.id]);
    // It is mended: what is left is red there only, as before.
    await past(p, { "src/a.ts": "export const v = 1;\n" }, "mends it");
    expect(await verify(p)).toBe(1);
    expect(redOf(p).map((r) => [r.tests, r.passes])).toEqual([[only, passed]]);
  });

  concurrent("red in the verification's worktree only, green in wt-merge: that stays known after a merge that passes it, and a ticket that really breaks the test comes back", async () => {
    const says = 'expect(existsSync("local.txt") && !(existsSync("src/e.ts") && readFileSync("src/e.ts", "utf8").includes("= -"))).toBe(true)';
    const p = await start("kept", { "test/t.test.ts": `${t}test("has its settings", () => ${says});\n` }, { gateWorktree: true, gateKeep: ["local.txt"] });
    await verifiedRed(p);
    const ids: string[] = [], merge = async (x: string) => {
      const [k] = await tickets(p, src(x));
      await p.ok("ticket", "merge", k.id);
      ids.push(k.id);
      return p.mainHead();
    };
    await merge("a"); // red there as well so far
    writeFileSync(join(p.H, "wt-merge/local.txt"), "x\n");
    for (const x of ["b", "c"]) {
      const passed = await merge(x);
      expect([await verify(p), redOf(p)]).toEqual([0, []]); // it has just run on this commit in a clean checkout
      await past(p, { "notes.txt": `${x}\n` }, "something else");
      expect([await verify(p), redOf(p).map((r) => [r.tests, r.passes])]).toEqual([1, [[["has its settings"], passed]]]);
    }
    const [breaks] = await tickets(p, src("e", bad));
    expect(await ends(p, [breaks])).toEqual(ids);
  });

  concurrent("a test needs a file git ignores, and another one of the same file is flaky: the first stays listed", async () => {
    // Its turns in the verification: red twice on the newest commit, green on the one that the merge passed, red and then green on the one between, green on the newest.
    const flaky = `import { writeFileSync } from "node:fs";
const at = process.env.RUNS_LOG + ".turns", turns = existsSync(at) ? readFileSync(at, "utf8") : "";
if (turns) writeFileSync(at, turns.slice(1));
test("now and then", () => expect(turns[0]).not.toBe("r"));
`;
    const p = await start("turns", { "test/t.test.ts": `${t}test("has its settings", () => expect(existsSync("local.txt")).toBe(true));\n${flaky}` }, { gateWorktree: false });
    await verifiedRed(p);
    const [one] = await tickets(p, src("b"));
    await p.ok("ticket", "merge", one.id);
    const passed = await p.mainHead(), listed = [[["has its settings"], passed]], said = () => redOf(p).map((r) => [r.tests, r.passes]);
    for (const n of [1, 2]) await past(p, { "notes.txt": `${n}\n` }, `something else ${n}`);
    writeFileSync(join(p.dir, "runs.log.turns"), "rrggrgg");
    expect([await verify(p), said(), readFileSync(join(p.dir, "runs.log.turns"), "utf8")]).toEqual([1, listed, ""]);
    expect(readFileSync(join(p.H, "flaky.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).test)).toEqual(["now and then"]);
    expect([await verify(p), said()]).toEqual([1, listed]);
  });
});
