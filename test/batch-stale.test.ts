// A build that is green somewhere is no build where the tests run: its output there may be an older one's, half of one or gone, and what a step needs
// runs there before it (neededHere in src/core/testcache.ts). What a step without files makes, and the setup: batch-fresh.test.ts. On checkrepo.ts.
import { expect } from "bun:test";
import { app, back, bad, check, compile, files, fresh, merged, next, none, said, slow, src, tickets, together, uses, where, whole } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { STEPS, handRepo, verified } from "./handrepo.ts";

const { project } = handRepo("vixtab-batchstale-");

// The build is green in the ticket's own worktree, and its output is not where the tests run: that of an older build is, or none.
const app_ = { ...files, "test/app.test.ts": app };
concurrent("a session's build is green and its tests are red, handed over all the same: tested on its own build, not on the last batch's", async () => {
  const p = await project("stale", { tests: { steps: [compile, uses], testFiles: [] } }, app_), ts = await tickets(p, src("a"), src("b"));
  await together(p, ts);
  const [x] = await tickets(p, src("z", bad)), t = await p.vt(x.W, "test");
  expect([t.code !== 0, where(p, "build").slice(-1)]).toEqual([true, [`wt-${x.id}`]]);
  await p.ok("ticket", "hand-over", x.id);
  await p.idle();
  expect([merged(p), p.returned(x.id)?.files, where(p, "build")[0], await fresh(p, whole)]).toEqual([ts.map((k) => k.id), ["test/app.test.ts"], "wt-merge", 0]);
  expect(p.log()).toContain('build to run (unit does not say what it builds on ("after": [] = nothing))');
});

concurrent("the same with merge.final, a plain command", async () => {
  const p = await project("stalefinal", { tests: { steps: [compile, { ...STEPS.steps[0], files: "test/a.test.ts" }], testFiles: [] }, merge: { final: check("final", "app") } }, files), ts = await tickets(p, src("a"), src("b"));
  await together(p, ts);
  const [x] = await tickets(p, src("z", bad));
  expect((await p.vt(x.W, "test")).code).toBe(0);
  await p.ok("ticket", "hand-over", x.id);
  await p.idle();
  expect([merged(p), p.returned(x.id)?.code, await fresh(p, `${compile.run} && ${check("final", "app")}`)]).toEqual([ts.map((k) => k.id), 5, 0]);
  expect(p.log()).toContain("build to run (merge.final does not say what it builds on");
});

concurrent("the tests time out in wt-merge, where the build was green: in the ticket's own worktree, with an older build of its session, it runs again", async () => {
  const p = await project("older", { tests: { steps: [compile, { name: "unit", run: check("unit", "stuck") }] }, merge: { final: check("final", "app") } }, files);
  await verified(p);
  const [x] = await tickets(p, src("z"));
  expect((await p.vt(x.W, "test")).code).toBe(0);
  await p.change(x.W, { "src/z.ts": "export const v =  -1;\n" }, x.id); // 2 spaces: only what is built says that it is negative
  p.runs();
  slow(p);
  await p.ok("ticket", "hand-over", x.id, "--test-timeout", "15s");
  await p.idle();
  const rs = p.runs().map((r) => `${r.unit} ${r.in}`);
  expect([rs, merged(p), p.returned(x.id)?.code]).toEqual([["build wt-merge", "unit wt-merge", `build wt-${x.id}`, `unit wt-${x.id}`, `final wt-${x.id}`], [], 5]);
  expect(await fresh(p, `${compile.run} && ${check("final", "app")}`)).toBe(0);
});

concurrent("a ticket changes only a test, and the build's output was cleaned: it is built, and the ticket is merged", async () => {
  const p = await project("cleaned", { tests: { steps: [compile, uses], testFiles: [] }, merge: { gateKeep: [] } }, app_), ts = await tickets(p, src("a"), src("b"), ["test/app.test.ts", `${app}// more\n`]), [a, b, t] = ts.map((k) => k.id);
  await together(p, ts.slice(0, 2));
  p.runs();
  await p.ok("ticket", "merge", t);
  expect([p.runs().map((r) => `${r.unit} ${r.in}`), merged(p), back(p, ts), await said(p), await fresh(p, whole)]).toEqual([["build wt-merge", "app wt-merge"], [a, b, t], none(ts), [], 0]);
});

concurrent("a ticket mends the type check that main has red, another one breaks a test: the check runs before that test while its ticket is looked for, and hides nothing", async () => {
  const p = await project("types", { tests: { steps: [{ name: "types", run: check("types") }, STEPS.steps[0]] } }, { ...files, "src/z.ts": bad });
  const ts = await tickets(p, src("b", "export const v = 0;\n"), src("z"), src("c")), [x, z, c] = ts.map((t) => t.id);
  await together(p, ts);
  expect([merged(p), p.returned(x)?.message]).toEqual([[z, c], expect.stringMatching(/test\/b\.test\.ts .* — red with T-001, green without it/)]);
  expect(p.log()).toContain("types: red here (exit 5); what was asked for runs all the same");
});

concurrent("a build that takes longer than the time limit goes on from where it was the next time", async () => {
  const p = await project("grows", { tests: undefined, test: check("check", "grows"), setup: "mkdir -p node_modules" }, files), ts = await tickets(p, src("a"), src("b"), src("c"), src("d")), [a, b, c, d] = ts.map((t) => t.id);
  await together(p, ts.slice(0, 2), "--test-timeout", "15s");
  expect(where(p, "check")).toEqual([`wt-merge ${a} ${b}`, `wt-${a}`, `wt-${b}`]);
  next(p, 0);
  await together(p, ts.slice(2), "--test-timeout", "15s");
  expect([where(p, "check"), merged(p), await said(p)]).toEqual([[`wt-merge ${c} ${d}`], [a, b, c, d], []]);
});
