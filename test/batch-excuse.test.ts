// Who gets to main while main is red: only a ticket whose red has the same name there, that of the tests, or of the file when no report names any and it was
// alone in its run (sameRed in src/core/testcache.ts, blame in src/core/batch.ts), or no name and the same inputs (src/core/redkey.ts, batch-samekey). Any other red is the ticket's, in every place where tickets are tested, and its message
// says what main was. The one that mends main gets in, as its own run is green. End to end, on checkrepo.ts; each test ends with main tested in a fresh clone.
// The rows, and how to add one: excuses.ts. What the functions say of every row: excuse.test.ts.
import { describe, expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { back, bad, compile, flakyTests, fresh, merged, src, tickets, together, uses } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { KINDS, type Place, all } from "./excuses.ts";
import { handRepo } from "./handrepo.ts";

const { project, git } = handRepo("vixtab-batchexcuse-");
/** Where the tickets are tested; seen: main has been verified before each ticket, as nothing of main is asked in a ticket's own worktree. */
const PLACES: Record<Place, { at: string; merge: object; seen?: true }> = {
  batch: { at: "together in a batch", merge: {} },
  gate: { at: "alone in wt-merge", merge: { gateWorktree: true } },
  own: { at: "alone in its own worktree", merge: { gateWorktree: false }, seen: true },
};
const said = (text: string) => /Tests (?:failed \(exit \d+\): )?(.*?) — NOT pushed to main/.exec(text)?.[1] ?? text;

for (const [i, k] of KINDS.entries())
  describe(`red on main: ${k.red}`, () => {
    for (const place of k.at) {
      const { at, merge, seen = k.seen } = PLACES[place], batch = place === "batch", limit = k.limitSec ? { testTimeout: `${k.limitSec}s` } : {};
      const { same: gets, other: others } = seen || !k.gets.unlisted ? k.gets : { same: k.gets.unlisted, other: k.gets.unlisted };
      concurrent(`${at}: a ticket that is red in the same way ${gets === "in" ? "gets in" : "comes back"}, one that is red in another way comes back, the one that mends main gets in`, async () => {
        const p = await project(`kind${i}-${place}`, { tests: { steps: k.steps, testFiles: [] }, merge: { ...merge, ...limit, ...k.merge } }, { ...all, [k.main[0]]: k.main[1] });
        if (seen) expect((await p.vt(p.P, "verify")).code).toBe(1);
        const [same, other, mends] = await tickets(p, src("c"), k.other, k.mends);
        const alone = async (id: string) => {
          const r = await p.vt(p.P, "ticket", "merge", id);
          return r.code ? r.out + r.err : "in";
        };
        if (batch) await together(p, [same, other]);
        const got = batch ? back(p, [same, other]).map((m) => m ?? "in") : [await alone(same.id)];
        if (!batch) {
          if (seen && gets === "in") expect((await p.vt(p.P, "verify")).code).toBe(1); // main has moved: seen on that commit too
          got.push(await alone(other.id));
        }
        expect(got.map(said)).toEqual([gets === "in" ? "in" : expect.stringMatching(gets), expect.stringMatching(others)]);
        await p.ok("ticket", "merge", mends.id);
        // Nothing is flaky: what was red only beside another one is not that.
        expect([merged(p), flakyTests(p), await fresh(p, k.whole)]).toEqual([[...(gets === "in" ? [same.id] : []), mends.id], [], 0]);
      });
    }
  });

concurrent("a ticket that changes the lockfile and breaks a test comes back: main's build was red, is mended, and is red with that ticket's packages only", async () => {
  const setup = "mkdir -p deps && cp bun.lock deps/x", build = { name: "build", run: `cmp bun.lock deps/x && ${compile.run}`, inputs: [...compile.inputs, "bun.lock"] };
  const p = await project("lockfile", { setup, tests: { steps: [build, uses], testFiles: [] } }, { ...all, "bun.lock": "1\n", "src/z.ts": "// does not build\n" });
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  await p.change(p.P, Object.fromEntries([src("z")]), "past VixTab");
  await git(p.P, "push", "-q", "origin", "HEAD:main");
  const [x, c] = await tickets(p, ["bun.lock", "2\n"], src("c"));
  await p.change(x.W, Object.fromEntries([src("b", bad)]), x.id);
  for (const [t, v] of [[x, "2\n"], [c, "1\n"]] as const) mkdirSync(join(t.W, "deps")), writeFileSync(join(t.W, "deps/x"), v);
  const r = await p.vt(p.P, "ticket", "merge", x.id);
  expect([r.code !== 0, said(r.out + r.err)]).toEqual([true, expect.stringMatching(/^test\/app\.test\.ts/)]);
  await p.ok("ticket", "merge", c.id);
  expect([merged(p), await fresh(p, `${build.run} && bun test test/app.test.ts`, setup)]).toEqual([[c.id], 0]);
});
