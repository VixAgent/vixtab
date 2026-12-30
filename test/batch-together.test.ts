// A test that is red beside other files of its run and green alone (blame in src/core/batch.ts, Round.together in src/core/verify.ts): flaky only when the same run,
// made once more, is green. Red again, the ticket that brought it comes back, at every hand-over until that run is green with it; when main has it, it stops nobody, and the
// verification lists the run. End to end; each test that ends with a merge has main tested in a fresh clone.
import { describe, expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { back, files as base, flakyTests, fresh, merged, tickets, together } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { type Project, STEPS, handRepo } from "./handrepo.ts";

const { project, git } = handRepo("vixtab-batchtogether-");
const NAMED = { ...STEPS.steps[0], files: "test/{m,x}.test.ts" }, PLAIN = { ...NAMED, run: "bun test {files}" };
const ran = (unit: string) => `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
appendFileSync(process.env.RUNS_LOG!, JSON.stringify({ unit: "${unit}", phase: process.env.VIXTAB_PHASE ?? null, train: (process.env.VIXTAB_TRAIN ?? "").split("\\n").filter(Boolean), in: process.cwd().replace(/.*[\\\\/]/, "") }) + "\\n");
`;
/** test/m.test.ts is green always; while src/m.ts says so it leaves something in the process, which makes test/x.test.ts red. That one is red on its first run too once `flaky` is there. */
const files = {
  ...base,
  "src/m.ts": "export const v = 1;\n",
  "src/x.ts": "export const v = 1;\n",
  "test/m.test.ts": `// vixtab-test-deps: src/m.ts\n${ran("m")}test("m is there", () => {\n  if (readFileSync("src/m.ts", "utf8").includes("leaves")) (globalThis as any).left = true;\n});\n`,
  "test/x.test.ts": `// vixtab-test-deps: src/x.ts\n${ran("x")}const once = process.env.RUNS_LOG! + ".once", first = existsSync(once) && readFileSync(once, "utf8") === "red";
if (first) writeFileSync(once, "green");
test("x is alone", () => expect((globalThis as any).left || first).toBeFalsy());\n`,
};
const LEAVES = "export const v = 2; // leaves\n", clean = (n: number) => `export const v = ${n};\n`, whole = "bun test test/m.test.ts test/x.test.ts";
const runs = (p: Project, unit: string) => p.runs().filter((r) => r.unit === unit).length;
const alone = async (p: Project, id: string) => {
  const r = await p.vt(p.P, "ticket", "merge", id);
  return r.code ? r.out + r.err : "in";
};
const SAYS = /test\/x\.test\.ts \("x is alone"\) — red with T-001, green without it, on main [0-9a-f]{10}; red only together with other files of its run: test\/m\.test\.ts, green alone — NOT pushed to main/;
const redOf = (p: Project) => JSON.parse(readFileSync(join(p.H, "verify/state.json"), "utf8"));

describe("a ticket leaves something behind that breaks another file of the run", () => {
  concurrent("it comes back, also at the 2nd hand-over and after its session saw everything green one by one; with the leftover gone it gets in", async () => {
    const p = await project("left", { tests: { steps: [NAMED], testFiles: [] }, merge: { gateWorktree: true } }, files);
    const [one] = await tickets(p, ["src/m.ts", LEAVES]);
    expect(await alone(p, one.id)).toMatch(SAYS);
    expect(runs(p, "x")).toBe(4); // the run, alone, the same run, that run on main
    // Its session: only the red one is due, which is green.
    expect((await p.vt(one.W, "test")).code).toBe(0);
    p.runs();
    expect(await alone(p, one.id)).toMatch(SAYS);
    expect(runs(p, "x")).toBe(4); // the run it was red in, alone, the same run, on main
    await p.change(one.W, { "src/m.ts": `${LEAVES}// and more\n` }, "not the reason");
    expect(await alone(p, one.id)).toMatch(SAYS);
    await p.change(one.W, { "src/m.ts": clean(3) }, "mended");
    p.runs();
    expect(await alone(p, one.id)).toBe("in");
    expect(p.runs().map((r) => r.unit)).toEqual(["m", "x"]); // the run it was red in, which has all that is due
    expect(flakyTests(p)).toEqual([]);
    expect([merged(p), existsSync(join(p.H, "handover", `${one.id}.together`)), await fresh(p, whole)]).toEqual([[one.id], false, 0]);
  });

  for (const [name, step, says] of [
    ["with a report", NAMED, SAYS],
    ["without a report", PLAIN, /test\/m\.test\.ts, test\/x\.test\.ts — red with T-001, green without it, on main [0-9a-f]{10}/],
  ] as const)
    concurrent(`in a batch, ${name}: that ticket comes back, the others get in`, async () => {
      const p = await project(`batch-${name.split(" ")[0]}`, { tests: { steps: [step], testFiles: [] } }, files);
      const ts = await tickets(p, ["src/m.ts", LEAVES], ["src/x.ts", clean(2)], ["src/a.ts", clean(2)]);
      await together(p, ts);
      expect([merged(p), back(p, ts)]).toEqual([ts.slice(1).map((t) => t.id), [expect.stringMatching(says), undefined, undefined]]);
      expect(await fresh(p, whole)).toBe(0);
    });

  concurrent("in its own worktree: it comes back at every hand-over too", async () => {
    const p = await project("own", { tests: { steps: [NAMED], testFiles: [] }, merge: { gateWorktree: false } }, files);
    const [one] = await tickets(p, ["src/m.ts", LEAVES]), own = /test\/x\.test\.ts \("x is alone"\); red only together with other files of its run: test\/m\.test\.ts, green alone — NOT pushed to main/;
    expect(await alone(p, one.id)).toMatch(own);
    expect(await alone(p, one.id)).toMatch(own);
    expect(merged(p)).toEqual([]);
  });
});

concurrent("a flaky test: red once, green alone and in the same run once more; the ticket gets in, and vixtab flaky names the test", async () => {
  const p = await project("flaky", { tests: { steps: [NAMED], testFiles: [] }, merge: { gateWorktree: true } }, files), [one] = await tickets(p, ["src/m.ts", clean(2)]);
  writeFileSync(join(p.dir, "runs.log.once"), "red");
  expect(await alone(p, one.id)).toBe("in");
  expect(runs(p, "x")).toBe(3); // the run, alone, the same run, which is what is pushed
  expect((await p.ok("flaky")).out).toContain("x is alone");
  expect([merged(p), await fresh(p, whole)]).toEqual([[one.id], 0]);
});

describe("main has it", () => {
  concurrent("in an own worktree the ticket comes back once: main is verified then with that run, which is listed, and it gets in", async () => {
    const p = await project("own-main", { tests: { steps: [NAMED], testFiles: [] }, merge: { gateWorktree: false } }, { ...files, "src/m.ts": LEAVES }, { VIXTAB_VERIFY: "1" }), [one] = await tickets(p, ["src/a.ts", clean(2)]);
    expect(await alone(p, one.id)).toMatch(/test\/x\.test\.ts \("x is alone"\); red only together with other files of its run: test\/m\.test\.ts, green alone/);
    expect((await p.vt(p.P, "verify")).code).toBe(1);
    expect(redOf(p).red).toEqual([expect.objectContaining({ unit: "test/x.test.ts", apart: true, seen: await p.mainHead() })]);
    expect(redOf(p).ask ?? []).toEqual([]);
    expect(await alone(p, one.id)).toBe("in");
  });

  concurrent("with a report: the same tests are red in that run on main, so it stops no ticket", async () => {
    const p = await project("main-named", { tests: { steps: [NAMED], testFiles: [] }, merge: { gateWorktree: true } }, { ...files, "src/m.ts": LEAVES }), [one] = await tickets(p, ["src/a.ts", clean(2)]);
    expect(await alone(p, one.id)).toBe("in");
    expect(p.log()).toContain("test/x.test.ts (\"x is alone\"): red on main");
    expect(flakyTests(p)).toEqual([]);
  });

  for (const [name, step, says] of [
    ["with a report", NAMED, /red: test\/x\.test\.ts \("x is alone"\) is red on [0-9a-f]{10}, red only together with other files of its run: test\/m\.test\.ts, green alone/],
    ["without a report", PLAIN, /red: test\/m\.test\.ts, test\/x\.test\.ts is red on [0-9a-f]{10}, red only together, each green alone/],
  ] as const)
    concurrent(`${name}: the verification lists the run, its commit is named; a ticket gets in meanwhile, the mended run closes it`, async () => {
      const p = await project(`verified-${name.split(" ")[0]}`, { tests: { steps: [step], testFiles: [] }, merge: { gateWorktree: true } }, files, { VIXTAB_HEAVY_POLL_MS: "5000" });
      await p.ok("verify"); // how long each takes is known from now on: the next one runs together what ends within a poll
      await p.change(p.P, { "src/m.ts": LEAVES }, "leaves it");
      await git(p.P, "push", "-q", "origin", "HEAD:main");
      const sha = await p.mainHead();
      expect((await p.vt(p.P, "verify")).code).toBe(1);
      const lines = (await p.ok("verify", "status")).out;
      expect(lines).toMatch(says);
      expect(redOf(p).red).toEqual([expect.objectContaining({ why: "commit", sha, apart: true })]);
      const [good, mends] = await tickets(p, ["src/x.ts", clean(2)], ["src/m.ts", clean(3)]);
      expect(await alone(p, good.id)).toBe("in");
      expect((await p.vt(p.P, "verify")).code).toBe(1); // it was green alone in that merge, which changes nothing
      expect(redOf(p).red).toEqual([expect.objectContaining({ sha, apart: true })]);
      expect(await alone(p, mends.id)).toBe("in");
      expect((await p.vt(p.P, "verify")).code).toBe(0);
      expect([redOf(p).red, await fresh(p, whole)]).toEqual([[], 0]);
    });
});
