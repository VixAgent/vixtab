// A test is green only on what this tree's build makes: in every order of the steps ("fail-fast"), and when only 1 step is asked for (failFastOrder and
// neededHere in src/core/testcache.ts). End to end, on checkrepo.ts. Each test ends with main tested in a fresh clone.
import { describe, expect } from "bun:test";
import { app, back, bad, compile, files, fresh, merged, src, tickets, together, uses, where, whole } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { handRepo } from "./handrepo.ts";

const { project } = handRepo("vixtab-batchorder-");
const order = "fail-fast", all = { ...files, "test/app.test.ts": app };
const itsOwn = expect.stringContaining("test/app.test.ts");

describe('"order": "fail-fast", the build is due and the tests were red before', () => {
  concurrent("a ticket that breaks a test comes back: the tests do not run on the build of the batch before", async () => {
    const p = await project("breaks", { tests: { steps: [compile, uses], order, testFiles: [] } }, all), ts = await tickets(p, src("a"), src("b"), src("x", bad), src("y", bad)), [a, b, x, y] = ts;
    await together(p, [a, b]);
    expect((await p.vt(x.W, "test")).code).not.toBe(0); // in its session: the tests are what fails most often
    await p.ok("ticket", "hand-over", y.id);
    await p.idle();
    expect([merged(p), back(p, [y]), await fresh(p, whole)]).toEqual([[a.id, b.id], [itsOwn], 0]);
  });

  concurrent("after a ticket that came back, the next good ones get to main: they are not tested on its build", async () => {
    const p = await project("next", { tests: { steps: [compile, uses], order, testFiles: [] } }, all), ts = await tickets(p, src("a"), src("x", bad), src("c"), src("d")), [a, x, c, d] = ts;
    await together(p, [a, x]);
    expect([merged(p), back(p, [a, x])]).toEqual([[a.id], [undefined, itsOwn]]);
    await together(p, [c, d]);
    expect([merged(p), back(p, [c, d]), await fresh(p, whole)]).toEqual([[a.id, c.id, d.id], [undefined, undefined], 0]);
  });
});

concurrent("vixtab test --step unit after a change that breaks a test: red, as the build runs first, and the ticket comes back", async () => {
  const p = await project("picked", { tests: { steps: [compile, uses], testFiles: [] } }, all), [a, x] = await tickets(p, src("a"), src("b"));
  await p.ok("ticket", "merge", a.id);
  expect((await p.vt(x.W, "test")).code).toBe(0);
  await p.change(x.W, { "src/b.ts": bad }, x.id);
  const r = await p.vt(x.W, "test", "--step", "unit");
  expect([r.code !== 0, r.out.split("\n").filter((l) => l.startsWith("build runs first"))]).toEqual([true, ['build runs first: unit builds on it ("after" of unit says what it builds on, [] = nothing)']]);
  await p.ok("ticket", "hand-over", x.id);
  await p.idle();
  expect([merged(p), back(p, [x]), await fresh(p, whole)]).toEqual([[a.id], [itsOwn], 0]);
});

concurrent('"gateWorktree": true: a build that the quick tests have made in the ticket\'s worktree does not count in wt-merge', async () => {
  const quick = `import { expect, test } from "bun:test";\nimport { v } from "../src/b.ts";\ntest("b is a number", () => expect(v).toBeNumber());\n`;
  const p = await project("quick", { tests: { steps: [compile, { ...uses, files: ["test/app.test.ts", "test/quick.test.ts"] }], testFiles: [] }, merge: { gateWorktree: true } }, { ...all, "test/quick.test.ts": quick });
  const [a] = await tickets(p, src("a"));
  await p.ok("ticket", "merge", a.id);
  const [x, c] = await tickets(p, src("b", bad), src("c")); // of this main: the batch is the tree that was built in its worktree
  const out = (await p.ok("ticket", "hand-over", x.id)).out;
  await p.idle();
  expect([out.includes("Quick tests: "), where(p, "build").includes(`wt-${x.id}`), back(p, [x]), merged(p)]).toEqual([true, true, [itsOwn], [a.id]]);
  await p.ok("ticket", "merge", c.id);
  expect([merged(p), await fresh(p, whole)]).toEqual([[a.id, c.id], 0]);
});
