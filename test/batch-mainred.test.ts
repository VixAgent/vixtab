// Main's build is red, and batches with a ticket that mends it: whatever is known of main, and whatever comes first or joins, that one gets to main and one
// that breaks a test comes back (redBelow in src/core/testcache.ts, blame in src/core/batch.ts; each kind of red by itself: batch-excuse). End to end, on
// checkrepo.ts. Each test ends with main tested in a fresh clone.
import { describe, expect } from "bun:test";
import { back, bad, fresh, mainRed as mainRedOf, merged, src, tickets, together, where, whole } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { handRepo } from "./handrepo.ts";

const mainRed = mainRedOf(handRepo("vixtab-batchmainred-"));
const breaks = src("b", bad), mends = src("z"), good = src("c");
const mainWas = expect.stringMatching(/main was red in step build at [0-9a-f]{10}(, which hid test\/app\.test\.ts)?: hand over again when main is green, or mend it in this ticket/);

describe("main does not build; one ticket breaks a test, one mends the build, one is good", () => {
  for (const [at, name, o] of [
    ["1", "it did before, and the verification has seen it", { before: true, seen: true }],
    ["2", "never verified, and nobody has seen it yet", {}],
  ] as const)
    concurrent(`${name}: the first comes back, the other two get to main`, async () => {
      const p = await mainRed(`first${at}`, o), ts = await tickets(p, breaks, mends, good), [, z, c] = ts.map((t) => t.id);
      await together(p, ts, ...("before" in o ? [{ alone: true } as const] : []));
      expect([merged(p), back(p, ts), await fresh(p, whole)]).toEqual([[z, c], [mainWas, undefined, undefined], 0]);
    });

  for (const [name, o] of [["seen", { before: true, seen: true }], ["not seen", { before: true }]] as const)
    concurrent(`the good one is the first, ${name}: it is not blamed for what an older build left`, async () => {
      const p = await mainRed(`good${"seen" in o}`, o), ts = await tickets(p, good, breaks, mends), [c, x, z] = ts.map((t) => t.id);
      await together(p, ts, { alone: true });
      const [forGood] = back(p, ts);
      if (forGood) expect(forGood).toEqual(mainWas); // tried before the one that mends main
      expect([merged(p).filter((id) => id !== c), back(p, ts).slice(1), await fresh(p, whole)]).toEqual([[z], [expect.any(String), undefined], 0]);
      if (forGood) await p.ok("ticket", "merge", c);
      expect([merged(p).includes(x), merged(p).includes(c), await fresh(p, whole)]).toEqual([false, true, 0]);
    });

  concurrent('"gateWorktree": true: the batch is halved there, no own worktree is used', async () => {
    const p = await mainRed("trusted", { merge: { gateWorktree: true } }), ts = await tickets(p, breaks, mends, good), [, z, c] = ts.map((t) => t.id);
    await together(p, ts, { alone: true });
    expect([merged(p), back(p, ts), await fresh(p, whole)]).toEqual([[z, c], [mainWas, undefined, undefined], 0]);
    expect(where(p, "app").filter((w) => !w.startsWith("wt-merge"))).toEqual([]);
  });

  concurrent("others keep joining: the one that mends it is in 1 batch only, then it is on main before them", async () => {
    const p = await mainRed("busy", { before: true }), ts = await tickets(p, breaks, mends, good, src("d"), src("e")), [x, z, ...others] = ts.map((t) => t.id);
    const joins = [`${x}, ${z}: next in their own worktrees`, `RETURNED ${x}`, `(${z})`].map((sign, i) => p.until(sign, () => p.log().includes(sign)).then(() => p.ok("ticket", "hand-over", others[i])));
    await together(p, ts.slice(0, 2), { alone: true });
    await Promise.all(joins);
    await p.idle();
    const batches = p.log().split("\n").filter((l) => l.startsWith("== Batch of") && l.includes(z));
    expect([new Set(batches).size, p.events("merged").map((e) => e.id)[0], merged(p), back(p, ts.slice(0, 1)), await fresh(p, whole)]).toEqual([1, z, [z, ...others], [mainWas], 0]);
  });
});
