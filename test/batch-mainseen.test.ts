// What the merge worker has seen red on main itself, only together with other files, counts for every ticket after that, also while the verification of main is in the middle of a round that has noted
// the same of 1 commit: no merge makes that run once more to find out. End to end.
import { expect } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { concurrent } from "./e2e.ts";
import { handRepo, verified } from "./handrepo.ts";
import { NAMED, behind, cfg, early, files, heldThere, leaves, mark, merge, src, stateOf } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-mainseen-", { VIXTAB_VERIFY: "1" });

concurrent("a red together that main has: the first ticket has the worker ask main, the next one does not, though main has moved on", async () => {
  const p = await project("seen", { ...cfg(NAMED), heavy: { slots: 2, mem: "512M" } }, { ...files, ...heldThere("n", "y", "z") }), held = ["n", "y", "z"], together: number[] = [];
  await verified(p);
  for (const u of held) mark(p, `hold-v-${u}`); // the round is not over before the last ticket is in
  await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2) }, "m leaves x"]);
  for (const i of [1, 2]) {
    const t = await p.worked({ "src/x.ts": src(9 + i), "src/m.ts": `${leaves("x")}${"\n".repeat(i)}` });
    p.runs();
    expect(await merge(p, t.id)).toBe("in");
    together.push(behind(p.runs(), "wt-merge", "m", "x"));
    if (i === 2) break;
    await p.until("its verification has noted it", () => early(p).length > 0);
    await p.past([{ "notes.txt": "more\n" }, "moves on"]);
  }
  expect([together[0] > 0, together[1]]).toEqual([true, 0]);
  expect([stateOf(p).rounds, stateOf(p).red]).toEqual([1, []]);
  for (const u of held) rmSync(join(p.dir, `runs.log.hold-v-${u}`));
  await p.vt(p.P, "verify");
  expect(stateOf(p).red.map((r: any) => [r.unit, r.apart])).toEqual([["test/x.test.ts", true]]);
});
