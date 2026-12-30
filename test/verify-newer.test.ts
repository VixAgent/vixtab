// What a newer commit of main has said of a run stands, whatever the round of an older one finds after that; and what the older one has noted is no more than a reason to ask the newer one,
// which is red there only when it is so as everywhere: not by chance, 1 time. A ticket that breaks again what the newer one has mended stays out. End to end.
import { expect } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { concurrent } from "./e2e.ts";
import { type Project, handRepo, verified } from "./handrepo.ts";
import { NAMED, TOGETHER, busy, cfg, early, files, heldThere, leaves, mark, merge, saysOwn, src, stateOf, waitsOf } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-newer-", { VIXTAB_VERIFY: "1" });
const conf = { ...cfg(NAMED, { gateWorktree: false }), heavy: { slots: 2, mem: "512M" } }, X = "test/x.test.ts";
const go = (p: Project, u: string) => rmSync(join(p.dir, `runs.log.hold-v-${u}`), { force: true });

concurrent("green on the newer commit, in the middle of the older one's suite, whose end finds that run red only then: it is not listed", async () => {
  // Its suite is that run: all files in 1 command.
  const p = await project("answered", conf, { ...files, ...heldThere("z") }, TOGETHER);
  await p.ok("test");
  await verified(p);
  rmSync(join(p.dir, "runs.log.waits"), { force: true });
  mark(p, "hold-v-z");
  const [older] = await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2), "src/y.ts": src(2) }, "m leaves x"]), v = p.watched("verify");
  await p.until("that run is at its last file", () => waitsOf(p) !== "");
  const [newer] = await p.past([{ "src/x.ts": src(3, "robust") }, "mends x"]);
  const t = await p.worked({ "src/m.ts": `${leaves("x")}\n`, ...Object.fromEntries(["n", "x", "y", "z"].map((u) => [`src/${u}.ts`, src(4)])) });
  expect(await merge(p, t.id)).toMatch(saysOwn("x")); // main is asked about it
  go(p, "z");
  const free = await busy(p, "the round of the older commit is over", () => stateOf(p).judged === older); // that of the newer one has to wait
  expect(stateOf(p)).toMatchObject({ red: [], closed: [{ unit: X, apart: true, sha: older, fixed: newer }] });
  expect(p.events("main-red")).toEqual([]);
  const r = await p.vt(p.P, "ticket", "merge", "--no-heavy", t.id);
  expect([r.code, r.out + r.err]).toEqual([1, expect.stringMatching(saysOwn("x"))]);
  free();
  await v.end;
  expect(stateOf(p).verified.sha).toBe(newer);
});

concurrent("red by chance, 1 time, on the newer commit, in a run that is noted as red of the older one", async () => {
  const p = await project("chance", conf, { ...files, ...heldThere("n", "z") });
  await verified(p);
  rmSync(join(p.dir, "runs.log.waits"), { force: true });
  mark(p, "hold-v-n"), mark(p, "hold-v-z");
  const [older] = await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2), "src/y.ts": src(2) }, "m leaves x"]), t = await p.worked({ "notes.txt": "more\n" });
  expect(await merge(p, t.id)).toMatch(saysOwn("x"));
  await p.until("the older commit has said it, its suite is held", () => stateOf(p).said === older && waitsOf(p) !== "");
  const [newer] = await p.past([{ "src/x.ts": src(3, "robust") }, "mends x"]), u = await p.worked({ "src/x.ts": src(4), "src/m.ts": `${leaves("x")}\n`, "src/y.ts": src(4) }), end = merge(p, u.id);
  await p.until("it waits for what the newer one says", () => p.log().includes(`${u.id} waits in its place`));
  const ran = readFileSync(p.own.RUNS_LOG, "utf8").split("\n").filter((l) => l.includes('"unit":"x"') && l.includes('"in":"wt-verify"')).length;
  mark(p, "chance-x", `wt-verify ${ran + 1}`);
  go(p, waitsOf(p).at(-1)!);
  expect(await end).toMatch(saysOwn("x"));
  expect([stateOf(p).said, early(p)]).toEqual([newer, [[older, X, true]]]);
  go(p, "n"), go(p, "z");
  await p.idle();
});
