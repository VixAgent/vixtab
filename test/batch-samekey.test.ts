// Main is red in a step that names no test, and tickets that change none of its inputs (src/core/redkey.ts, blame in src/core/batch.ts; a ticket that changes one
// of them: batch-excuse; what counts as the same inputs, row by row: redkey). They get to main, now and on every later commit of it, without a question to main, and
// what runs after that step says of a ticket what it always says. End to end, on checkrepo.ts; each test ends with main tested in a fresh clone.
import { expect } from "bun:test";
import { app, back, bad, check, compile, files, fresh, merged, src, tickets, together, two, uses, verifiedRed, whole } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { type Project, handRepo } from "./handrepo.ts";

const { project, git } = handRepo("vixtab-batchsamekey-"), BROKEN = "// does not build\n";
/** The build reads src/z.ts only; test/app.test.ts reads all of src, and is red without what the build makes. notes.txt is read by nobody. */
const build = { ...compile, inputs: ["src/z.ts", "check.sh"] }, all = { ...files, "src/z.ts": BROKEN, "test/app.test.ts": app };
const notes = (text: string): [string, string] => ["notes.txt", `${text}\n`];
const red = async (name: string, merge: object, steps: object[] = [build, uses]) => {
  const p = await project(name, { tests: { steps, testFiles: [] }, merge }, all);
  await verifiedRed(p);
  return p;
};
const merge = async (p: Project, id: string) => {
  const r = await p.vt(p.P, "ticket", "merge", id);
  return r.code ? r.out + r.err : "in";
};
const PLACES = [["a batch", { gateWorktree: true }], ['"gateWorktree": false', { gateWorktree: false }]] as const;
/** The tickets handed over together in the first of these places, one after the other in the second: "in", or why it came back. */
const ends = async (p: Project, ts: { id: string; W: string }[], batch: boolean) => {
  if (!batch) return Array.fromAsync(ts, (t) => merge(p, t.id));
  await together(p, ts, { alone: true });
  return back(p, ts).map((m) => m ?? "in");
};
const hid = (what: string) => new RegExp(`Tests failed \\(exit 1\\): ${what}; main was red in step build at [0-9a-f]{10}, which hid ${what}: hand over again when main is green, or mend it in this ticket`);

for (const [i, [at, how]] of PLACES.entries()) {
  concurrent(`${at}: of 4 steps, each said to build on all before it, the first is red on main: a ticket for each of the others gets in, one that breaks its step does not`, async () => {
    const one = (x: string) => ({ name: x, run: `! grep -q -e "= -" src/${x}.ts`, inputs: [`src/${x}.ts`] }), steps = ["b", "c", "d"].map(one);
    const p = await red(`steps${i}`, how, [build, ...steps]), ts = await tickets(p, src("b"), src("c"), src("d"));
    expect([await ends(p, ts, !i), merged(p)]).toEqual([["in", "in", "in"], ts.map((t) => t.id)]);
    expect(p.log()).toMatch(/build: step build is red on main at [0-9a-f]{10} on the same inputs, .* — not by this ticket, so it stops nothing here/);
    await git(p.P, "pull", "-q", "origin", "main");
    const next = await tickets(p, src("d", bad), src("b", "export const v = 3;\n"));
    // The batch asks main, where that step is green after the red build. Nothing is asked in a ticket's own worktree: all that is known is which step hid it on main.
    const why = i ? hid("step d") : new RegExp(`Tests failed \\(exit 1\\): step d — red with ${next[0].id}, green without it, on main [0-9a-f]{10} `);
    expect([await ends(p, next, !i), await fresh(p, steps.map((s) => s.run).join(" && "))]).toEqual([[expect.stringMatching(why), "in"], 0]);
  });

  concurrent(`${at}: a test that needs the red build is main's for a ticket that changes nothing it reads, now and after the next push; one that does comes back, and gets in once main is mended`, async () => {
    const p = await red(`below${i}`, how), ts = await tickets(p, notes("2"), src("c"), ["other.txt", two], src("z")), [free, reads, later, mends] = ts;
    expect([(await p.vt(free.W, "test")).code, (await p.vt(reads.W, "test")).code]).toEqual([0, 1]);
    expect([await ends(p, [free, reads], !i), p.log().includes("asked in the gate worktree")]).toEqual([["in", expect.stringMatching(hid("test/app.test.ts"))], false]);
    expect([await merge(p, later.id), await merge(p, mends.id), await merge(p, reads.id), await fresh(p, whole)]).toEqual(["in", "in", "in", 0]);
  });
}

concurrent("main changes what the red build reads, and it stays red: main is asked once, for all that wait and come later", async () => {
  const p = await red("moved", {}), ts = await tickets(p, notes("2"), ["other.txt", two], src("z")), [a, b, mends] = ts.map((t) => t.id);
  await p.change(p.P, { "src/z.ts": `${BROKEN}// nor now\n` }, "past VixTab");
  await git(p.P, "push", "-q", "origin", "HEAD:main");
  const asked = async (id: string) => [await merge(p, id), p.log().split("\n").filter((l) => l.includes("asked in the gate worktree"))];
  expect([await asked(a), await asked(b)]).toEqual([["in", [expect.stringMatching(/step build red in the same way$/)]], ["in", []]]);
  await git(p.P, "pull", "-q", "origin", "main");
  const mend = await p.worked({ "src/z.ts": two });
  expect([await merge(p, mends) !== "in", await merge(p, mend.id), merged(p), await fresh(p, whole)]).toEqual([true, "in", [a, b, mend.id], 0]);
});

concurrent("merge.final after a step that is red on main: green, the ticket gets in; red, it comes back and says so", async () => {
  const p = await red("final", { gateWorktree: false, final: { run: check("final", "local") } }, [build]), [good, breaks] = (await tickets(p, notes("2"), src("c", bad))).map((t) => t.id);
  p.runs();
  expect([await merge(p, good), p.runs().map((r) => r.unit)]).toEqual(["in", ["build", "final"]]);
  expect([await merge(p, breaks), merged(p)]).toEqual([expect.stringContaining('Tests failed (merge.final, exit 5); it builds on step build, which is red on main ("after": [] on it = it needs nothing): hand over again when main is green, or mend it in this ticket'), [good]]);
});
