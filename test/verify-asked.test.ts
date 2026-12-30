// The verification of main makes a run that a merge asked for, as something was red in it (askVerify). What is red there counts, whatever the verification's own suite could say of
// that file, and main is verified only when each such run has its answer. End to end.
import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { verifyLog } from "../src/core/verifystate.ts";
import { tickets } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { STEPS, handRepo, verified as onceVerified } from "./handrepo.ts";
import { COUNTED, NAMED, TOGETHER, cfg, files, leaves, mark, merge, src, stateOf, waitsOf } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-asked-", { VIXTAB_VERIFY: "1" });
const step = (name: string, of: string) => ({ ...STEPS.steps[0], name, files: of }), ONE = "test/{m,x}.test.ts", TWO = "test/z.test.ts";
const conf = (steps: object[], more: object = {}) => ({ ...cfg(NAMED, more), tests: { steps, testFiles: [] } });
/**
 * x is red beside m in the verification's worktree, and a merge has asked for their run. That starts the verification in the background: `marks`, what happens in it, are
 * there before the merge, and are about that worktree only. setup: the project's; what main has red by then is listed.
 */
const asked = async (name: string, steps: object[], marks: Record<string, string>, more: object = {}, own: Record<string, string> = {}, vars: Record<string, string> = {}, setup?: string) => {
  const x = files["test/x.test.ts"].replace("expect(", '(expect as any)((g.other && at === "wt-verify") || ');
  const p = await project(name, { ...conf(steps, { gateWorktree: false, ...more }), ...(setup ? { setup } : {}) }, { ...files, "test/x.test.ts": x, ...own }, vars);
  if (vars === TOGETHER) await p.ok("test"); // with known times the suite has both in 1 run
  if (setup) expect((await p.vt(p.P, "verify")).code).toBe(1);
  const [t] = await tickets(p, ["src/m.ts", leaves("x")]);
  await p.change(t.W, { "src/x.ts": src(2) }, "x too");
  for (const [name, text] of Object.entries(marks)) mark(p, name, text);
  expect(await merge(p, t.id)).toMatch(/red only together with other files of its run: /);
  return p;
};
/** What the verification says of main's newest commit: the one that runs, or has run, on it already (--wait); there is never a 2nd one. */
const verified = async (p: Awaited<ReturnType<typeof asked>>) => {
  const { code } = await p.vt(p.P, "verify", "--wait", await p.mainHead()), s = stateOf(p);
  return { code, red: s.red.map((r: any) => [r.unit || r.step, r.apart ?? false]).sort(), verified: !!s.verified, asked: s.ask?.length ?? 0 };
};
const X = ["test/x.test.ts", true];
/** In the verification's worktree the setups with the numbers in the mark "no-setup" fail. */
const SETUP = 'case "$PWD" in *wt-verify*) if [ -e "$RUNS_LOG.no-setup" ]; then echo >> "$RUNS_LOG.setups"; case "$(cat "$RUNS_LOG.no-setup")" in *" $(( $(wc -l < "$RUNS_LOG.setups") )) "*) exit 1;; esac; fi;; esac; mkdir -p gen && echo 1 > gen/x';

concurrent("a file that did not end in its suite is red in a run that a merge asked for: main is red", async () => {
  // m runs in the run that is asked for, twice, before the suite.
  const p = await asked("cut", [step("one", ONE)], { "stuck-m": "wt-verify 3" }, { testTimeout: "15s" }, {}, TOGETHER);
  expect(await verified(p)).toEqual({ code: 1, red: [X], verified: false, asked: 0 });
});

concurrent("a file that its suite ran after a build that was red once is red in a run that a merge asked for: main is red", async () => {
  const build = { name: "build", run: 'case "$PWD" in *wt-verify*) [ ! -e "$RUNS_LOG.no-build" ] || { rm "$RUNS_LOG.no-build"; exit 1; };; esac', inputs: ["package.json"] };
  const p = await asked("below", [build, step("one", ONE)], { "no-build": "" });
  expect(await verified(p)).toEqual({ code: 1, red: [X], verified: false, asked: 0 });
});

concurrent("a run that a merge asked for is red, and does not finish when it is made again, while something else is red: it is asked of the next commit", async () => {
  // x runs in the run that is asked for, alone, and in that run once more, before the suite.
  const p = await asked("unjudged", [step("one", ONE), step("two", TWO)], { "dies-x": "wt-verify 3" }, {}, { "src/z.ts": src(1, "bad") });
  expect(await verified(p)).toEqual({ code: 1, red: [["test/z.test.ts", false]], verified: false, asked: 1 });
  await p.past([{ "src/z.ts": src(2) }, "mends z"]);
  expect(await verified(p)).toEqual({ code: 1, red: [X], verified: false, asked: 0 });
});

concurrent("a run that a merge asked for is red, and no setup works when the red file is to run again, while something else is red: that is said, and it is asked of the next commit", async () => {
  // It works for the commit, for z, which is listed, once more, and for that run. Then x has 2 tries, the 1st of which is made once more from nothing, and 2 at the end of the round.
  const p = await asked("no-setup", [step("one", ONE), step("two", TWO)], { "no-setup": " 4 5 6 7 8 " }, {}, { "src/z.ts": src(1, "bad") }, {}, SETUP);
  expect(await verified(p)).toEqual({ code: 1, red: [["test/z.test.ts", false]], verified: false, asked: 1 });
  expect(readFileSync(verifyLog({ home: p.H }), "utf8")).toContain("test/x.test.ts was red 1 time, and could not be run again\n");
  await p.past([{ "src/z.ts": src(2) }, "mends z"]);
  expect(await verified(p)).toEqual({ code: 1, red: [X], verified: false, asked: 0 });
});

concurrent("a run that a merge asks about a newer commit, while the round of an older one is in its last run, is still asked when that round is over", async () => {
  const p = await project("newer", { ...cfg(NAMED, { gateWorktree: false }), heavy: { slots: 2, mem: "512M" } }, { ...files, ...COUNTED });
  await onceVerified(p);
  await p.past([{ "src/m.ts": src(2), "src/x.ts": src(2) }, "nothing is wrong with it"]);
  mark(p, "let", 6);
  // Its own fault: that run is green on main, which says so of this commit.
  const [t1, t2] = await tickets(p, ["src/m.ts", leaves("x")], ["notes.txt", "innocent\n"]);
  await p.change(t1.W, { "src/x.ts": src(3) }, "x too");
  expect(await merge(p, t1.id)).toMatch(/red only together with other files of its run: /);
  // 5 files of the suite and the 2 of that run: the 7th is in the last run of the round.
  await p.until("the last run of the older commit", () => waitsOf(p).length === 7);
  const [newer] = await p.past([{ "src/m.ts": `${leaves("x")}\n`, "src/x.ts": src(4) }, "m leaves x"]);
  await Bun.sleep(1500); // more than half of what that run takes is over: it goes on to its end
  expect(await merge(p, t2.id)).toMatch(/x\.test\.ts/);
  mark(p, "let", 99);
  const { code } = await p.vt(p.P, "verify", "--wait", newer), s = stateOf(p);
  expect({ code, red: s.red.map((r: any) => [r.unit, r.apart ?? false]), verified: s.verified?.sha === newer }).toEqual({ code: 1, red: [X], verified: false });
});
