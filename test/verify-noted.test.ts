// What the verification of main has noted before the end of its round is for the merges on that commit. Everybody else hears of it once, when the end of a round has listed it, also when the one that
// noted it was killed; and a round comes to that end whatever is red in a run that a merge has asked for.
import { expect } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { waitPass } from "../src/commands/wait.ts";
import { loadConfig } from "../src/core/config.ts";
import { Locks } from "../src/core/locks.ts";
import { type RedTest, updateVerify } from "../src/core/verifystate.ts";
import { concurrent } from "./e2e.ts";
import { type Project, handRepo, verified } from "./handrepo.ts";
import { NAMED, cfg, early, files, heldThere, leaves, mark, merge, saysOwn, src, stateOf, waitsOf } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-noted-", { VIXTAB_VERIFY: "1" });
const conf = { ...cfg(NAMED, { gateWorktree: false }), heavy: { slots: 2, mem: "512M" } }, X = "test/x.test.ts";
const locks = (p: Project) => new Locks(join(p.H, "locks")), reds = (p: Project) => stateOf(p).red.map((r: any) => [r.unit, r.apart ?? false, r.why, r.sha]);

concurrent("a round that is killed after it has noted a red: that was told to nobody, and the next one lists it with its commit, once", async () => {
  const p = await project("killed", conf, { ...files, ...heldThere("n", "y", "z") });
  /** What an orchestrator that waits for ticket `id` is told of main at this look. */
  const told = (id: string) => waitPass(loadConfig(p.P), [{ id, pid: 0 }], "orchestrator", { rebase: false }).filter((l) => l.startsWith("main-red"));
  await verified(p);
  const free = locks(p).tryTake("verify", "no verification runs before this is given back")!;
  const [sha] = await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2) }, "m leaves x"]);
  const t = await p.worked({ "src/m.ts": `${leaves("x")}\n`, "src/x.ts": src(4) });
  expect(await merge(p, t.id)).toMatch(saysOwn("x")); // its verification is asked for that
  rmSync(join(p.dir, "runs.log.waits"), { force: true });
  for (const u of ["n", "y", "z"]) mark(p, `hold-v-${u}`);
  free();
  const run = p.watched("verify");
  await p.until("it is in its suite", () => stateOf(p).said === sha && waitsOf(p) !== "");
  expect([early(p), stateOf(p).red, stateOf(p).ask.map((a: any) => a.tried)]).toEqual([[[sha, X, true]], [], [sha]]);
  expect((await p.vt(p.P, "verify", "status")).out).toMatch(/red: test\/x\.test\.ts .*found just now/);
  expect((await p.vt(p.P, "status")).out).not.toContain(X);
  expect(told(t.id)).toEqual([]);
  process.kill(locks(p).held("verify")[0].owner.pid, "SIGKILL");
  await run.end;
  for (const u of ["n", "y", "z"]) rmSync(join(p.dir, `runs.log.hold-v-${u}`));
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  expect([reds(p), early(p), stateOf(p).ask, stateOf(p).judged]).toEqual([[[X, true, "commit", sha]], [], [], sha]);
  expect([told(t.id), p.events("main-red").length]).toEqual([[expect.stringContaining(sha.slice(0, 10))], 1]);
});

concurrent("a file is red by itself on main in a run that a merge has asked for before: the round names the commit", async () => {
  const p = await project("plain", conf, files);
  await verified(p);
  const free = locks(p).tryTake("verify", "no verification runs before this is given back")!;
  const t = await p.worked({ "src/x.ts": src(3), "src/m.ts": leaves("x") });
  expect(await merge(p, t.id)).toMatch(saysOwn("x"));
  const [sha] = await p.past([{ "src/x.ts": src(2, "bad") }, "breaks x"]);
  free();
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  expect([reds(p), stateOf(p).judged, p.events("main-red").length]).toEqual([[[X, false, "commit", sha]], sha, 1]);
});

concurrent("a test that is red only together with others in 2 runs is 1 line of the lists that people read", async () => {
  const p = await project("twice", conf, files), c = loadConfig(p.P), sha = await p.mainHead(), at = new Date().toISOString();
  const red = (...of: string[]): RedTest => ({ step: "unit", unit: X, tests: ["x is alone"], beside: [{ step: "unit", parts: [[of]] }], apart: true, at, seen: sha, why: "no-base" });
  await updateVerify(c, (s) => void (s.rounds++, (s.judged = sha), s.red.push(red("test/m.test.ts", X), red("test/n.test.ts", X))));
  const lines = (out: string) => out.split("\n").filter((l) => l.includes(X));
  const once = [expect.stringContaining("and so in 1 other run")];
  expect(lines((await p.vt(p.P, "verify", "status")).out)).toEqual(once);
  expect(lines((await p.vt(p.P, "doctor")).out)).toEqual(once);
});
