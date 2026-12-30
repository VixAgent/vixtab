// Main moves on while its verification answers what a merge has asked, or asks for something new each time: the ticket keeps its place, and the suite gets on. End to end.
import { expect } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Locks } from "../src/core/locks.ts";
import { TestStore } from "../src/core/testcache.ts";
import { concurrent } from "./e2e.ts";
import { handRepo, verified } from "./handrepo.ts";
import { NAMED, cfg, files, heldThere, leaves, mark, merge, saysOwn, src, stateOf, waitsOf } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-moves-", { VIXTAB_VERIFY: "1" });
const conf = { ...cfg(NAMED, { gateWorktree: false }), heavy: { slots: 2, mem: "512M" } };

concurrent("while the older commit still makes the run that a ticket waits for: it is asked of the newer one too", async () => {
  const p = await project("answer", conf, { ...files, ...heldThere("x") });
  await verified(p);
  rmSync(join(p.dir, "runs.log.waits"), { force: true });
  await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(4) }, "m leaves x"]);
  const [t, u] = [await p.worked({ "src/x.ts": src(2), "src/m.ts": `${leaves("x")}\n` }), await p.worked({ "src/x.ts": src(3), "src/m.ts": `${leaves("x")}\n\n` })];
  mark(p, "hold-v-x");
  const free = new Locks(join(p.H, "locks")).tryTake("verify", "no verification runs before this is given back")!;
  expect(await merge(p, t.id)).toMatch(saysOwn("x")); // nothing is known of main yet
  const end = merge(p, u.id);
  await p.until("the 2nd one waits", () => p.log().includes(`${u.id} waits in its place`));
  free();
  await p.until("the run is at x", () => waitsOf(p) !== "");
  const [newer] = await p.past([{ "notes.txt": "more\n" }, "moves on"]);
  await p.until("that is asked of what main is now", () => stateOf(p).ask.some((a: any) => a.seen === newer));
  rmSync(join(p.dir, "runs.log.hold-v-x"));
  expect(await end).toBe("in");
  expect([p.events("failed").map((e) => e.id), p.events("merged").map((e) => e.id)]).toEqual([[t.id], [u.id]]);
});

concurrent("a long file of the suite stops for a question once, not for the next one: that is answered after it; and the suite goes on on its own commit, whose red the newer one has mended", async () => {
  const p = await project("long", conf, { ...files, "src/x.ts": src(2, "bad"), ...heldThere("z") });
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  expect(stateOf(p).red.map((r: any) => r.unit)).toEqual(["test/x.test.ts"]);
  // From now on z is taken for one of 10 minutes: it has more left than done whenever a merge asks.
  const store = new TestStore(join(p.H, "test-cache")), { key } = store.getLast("unit", "test/z.test.ts")!;
  store.put(key, { ...store.peek(key)!, ms: 600_000 });
  // Both run x, which is red on main; each moves main.
  const ts = [await p.worked({ "test/x.test.ts": `${files["test/x.test.ts"]}// 1\n` }), await p.worked({ "src/x.ts": src(3, "bad") })];
  rmSync(join(p.dir, "runs.log.waits"));
  mark(p, "hold-v-z");
  const [older] = await p.past([{ "src/y.ts": src(2, "bad") }, "breaks y"]), v = p.watched("verify");
  await p.until("z runs in the suite", () => waitsOf(p) !== "");
  await p.past([{ "src/y.ts": src(3) }, "mends y"]);
  expect(await merge(p, ts[0].id)).toBe("in");
  const end = merge(p, ts[1].id);
  await p.until("the next one asks", () => p.log().includes(`${ts[1].id} waits in its place`));
  // Would z stop for it, x would run there soon.
  const asked = () => readFileSync(p.own.RUNS_LOG, "utf8").split("\n").filter((l) => l.includes('"unit":"x"') && l.includes('"in":"wt-verify"')).length, before = asked();
  for (const end = Date.now() + 5000; Date.now() < end && asked() === before; ) await Bun.sleep(50);
  expect([asked() - before, waitsOf(p), stateOf(p).judged === older]).toEqual([0, "zz", false]);
  rmSync(join(p.dir, "runs.log.hold-v-z"));
  expect(await end).toBe("in");
  expect((await v.end).code).toBe(1);
  expect(p.events("main-red").map((e) => [e.test, e.commit])).toContainEqual(["test/y.test.ts", older]);
});
