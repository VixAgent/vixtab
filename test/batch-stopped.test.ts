// A run that is made to judge reds, and a red of main in it (src/core/redrun.ts): it comes first, and would stop the steps beside it and after it. What it cut off
// is no red of a ticket, nor is it green. End to end.
import { describe, expect } from "bun:test";
import { merged, tickets } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { STEPS, handRepo } from "./handrepo.ts";
import { NAMED, TOGETHER, cfg, files, kept, leaves, mark, merge, says, src, stateOf } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-stopped-", { VIXTAB_VERIFY: "0" });
/** Step "one" has m and x, step "two" z, which main has red. */
const step = (name: string, of: string, more: object = {}) => ({ ...STEPS.steps[0], name, files: of, ...more }), ONE = "test/{m,x}.test.ts", TWO = "test/z.test.ts";
const GROUP = [step("one", ONE, { group: "g" }), step("two", TWO, { group: "g" })], ROW = [step("two", TWO), step("one", ONE)];
/** In a run z is red after 3 s; m, from its 2nd run on, goes on for a while after that (no longer than 15 s where z does not run). */
const slowly = {
  "test/z.test.ts": files["test/z.test.ts"].replace("test(", 'await Bun.sleep(3000);\nappendFileSync(log + ".z-ended", "z");\ntest('),
  "test/m.test.ts": files["test/m.test.ts"].replace("test(", `const ended = () => (existsSync(log + ".z-ended") ? readFileSync(log + ".z-ended", "utf8").length : 0), was = ended(), to = Date.now() + 15_000;
if (readFileSync(log, "utf8").split("\\n").filter((l) => l.includes('"unit":"m"')).length > 1) {
  while (ended() === was && Date.now() < to) await Bun.sleep(50);
  await Bun.sleep(3000);
}
test(`),
};
const mainRed = { ...files, ...slowly, "src/z.ts": src(1, "bad") };
const conf = (steps: object[], more: object = {}) => ({ ...cfg(NAMED, more), tests: { steps, testFiles: [] } });

describe("the same run once more, and main is red in it", () => {
  for (const [name, steps] of [["beside it", GROUP], ["before it", ROW]] as const)
    concurrent(`a test is red once by chance, and what main has red runs ${name}: the ticket gets in`, async () => {
      const p = await project(`green-${steps.length}-${steps[0].name}`, conf([...steps]), mainRed), [t] = await tickets(p, ["src/m.ts", src(5)]);
      mark(p, "once-x");
      expect(await merge(p, t.id)).toBe("in");
      expect([merged(p), (await p.ok("flaky")).out]).toEqual([[t.id], expect.stringContaining("x is alone")]);
    });

  concurrent("a test is red once by chance after a build that main has red, on which it builds: the ticket gets in", async () => {
    const build = { name: "build", run: "! grep -q bad src/z.ts", inputs: ["src/z.ts"] };
    const p = await project("build", conf([build, step("one", ONE)]), { ...files, "src/z.ts": src(1, "bad") }), [t] = await tickets(p, ["src/x.ts", src(5)]);
    mark(p, "once-x");
    expect(await merge(p, t.id)).toBe("in");
    expect([merged(p), (await p.ok("flaky")).out]).toEqual([[t.id], expect.stringContaining("test/x.test.ts")]);
  });

  concurrent("a test is red by what the ticket leaves for it: the ticket comes back for that test, and for no other one", async () => {
    const p = await project("red", conf(GROUP), mainRed), [t] = await tickets(p, ["src/m.ts", leaves("x")]), said = await merge(p, t.id);
    expect(said).toMatch(says(t.id, "x"));
    expect(said).not.toMatch(/test\/[mz]\.test\.ts[^;]* — red with/);
    expect(kept(p)).toEqual([{ tickets: [t.id], red: expect.arrayContaining(["x"]) }]);
    expect(kept(p)[0].red).not.toContain("m");
    expect(merged(p)).toEqual([]);
  });
});

describe("a run that does not finish names what did not end in it", () => {
  // Step "one" has y, which hangs, or ends its runner, with the ticket; beside it x is red once by chance, and z on main.
  for (const [how, does, said] of [["hangs", "await Bun.sleep(60_000)", "timed out after 15s"], ["dies", "process.exit(139)", "failed (exit N)"]] as const) // 139, or 1 when z was red before that
    concurrent(`a test of the ticket ${how}: each message names it, though the run is made for other ones`, async () => {
      const p = await project(`names-${how}`, conf([step("one", "test/y.test.ts", { group: "g" }), step("two", "test/{x,z}.test.ts", { group: "g" })], { testTimeout: "15s" }), {
        ...files, "src/z.ts": src(1, "bad"),
        // In its first run it waits for the red beside it.
        "test/y.test.ts": files["test/y.test.ts"].replace("await waitWhile", `if (src.includes("does")) { if (readFileSync(log, "utf8").split("\\n").filter((l) => l.includes('"unit":"y"')).length < 2) await Bun.sleep(60_000); ${does}; }\nawait waitWhile`),
      }), [t] = await tickets(p, ["src/y.ts", src(2, "does")]);
      mark(p, "once-x");
      const all = [await merge(p, t.id), await merge(p, t.id)].map((s) => s.split("\n").filter((l) => l.includes("NOT pushed")).join("\n"));
      expect(all).toEqual([0, 1].map(() => expect.stringMatching(new RegExp(`Tests ${said.replace(/[()]/g, "\\$&").replace("N", "(1|139)")}: .*; test/y\\.test\\.ts did not end — NOT pushed`))));
    });
});

describe("the verification of main", () => {
  concurrent("it makes a run that a merge asked for, and another red of main comes first in it: what is red only together there is found all the same", async () => {
    // On main x is red beside m, in the verification's worktree; its suite runs each of them by itself.
    const x = files["test/x.test.ts"].replace("expect(", '(expect as any)((g.other && at === "wt-verify") || ');
    const p = await project("verify", conf(GROUP, { gateWorktree: false }), { ...mainRed, "test/x.test.ts": x }, { VIXTAB_VERIFY: "1" }), [t] = await tickets(p, ["src/m.ts", leaves("x")]);
    expect(await merge(p, t.id)).toMatch(/; test\/x\.test\.ts red only together with other files of its run: /);
    expect((await p.vt(p.P, "verify")).code).toBe(1);
    const { red, ask } = stateOf(p);
    expect(red.map((r: any) => [r.unit, r.apart ?? false]).sort()).toEqual([["test/x.test.ts", true], ["test/z.test.ts", false]]);
    expect(ask ?? []).toEqual([]);
  });

  concurrent("its time limit cuts off a run: that says nothing of the files in it, so one that is red once by chance afterwards is flaky, and the other one is not", async () => {
    const p = await project("limit", cfg({ ...NAMED, files: ONE }, { testTimeout: "12s" }), files, TOGETHER);
    await p.ok("test"); // with their times known both are in 1 run of the verification
    p.runs(); // the log starts anew
    mark(p, "stuck-x", 1);
    mark(p, "chance-x", 2);
    const r = await p.vt(p.P, "verify"), text = r.out + r.err, flaky = (await p.ok("flaky")).out;
    expect([r.code, stateOf(p).red, text]).toEqual([0, [], expect.stringContaining("test/m.test.ts: no answer from a run that did not finish, then green alone on the same commit")]);
    expect([flaky.includes("x is alone"), flaky.includes("m is there")]).toEqual([true, false]);
  });
});
