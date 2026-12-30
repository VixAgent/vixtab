// A red command that names no test, with several files in it: main is asked by that command, not by what its files were there each alone. End to end.
import { expect } from "bun:test";
import { back, together } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { handRepo, verified } from "./handrepo.ts";
import { NAMED, PLAIN, cfg, files, leaves, merge, src } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-command-", { VIXTAB_VERIFY: "1" });

concurrent("main has it too, and each of its files is green alone there: the ticket is not called guilty of it; the one that brings it is", async () => {
  // m and x both read what the 2nd ticket changes, so its run has the 2 of them.
  const all: Record<string, string> = { ...files };
  for (const u of ["m", "x"]) all[`test/${u}.test.ts`] = all[`test/${u}.test.ts`].replace(`src/${u}.ts`, `src/${u}.ts src/1.ts`);
  const p = await project("run", { ...cfg(PLAIN), heavy: { slots: 2, mem: "512M" } }, all);
  await verified(p);
  const red = { "src/m.ts": leaves("x"), "src/x.ts": src(2) }, [guilty, other] = [await p.worked(red), await p.worked({ "src/1.ts": src(1) })];
  expect(await merge(p, guilty.id)).toMatch(new RegExp(`test/m.test.ts, test/x.test.ts — red with ${guilty.id}, green without it`));
  await p.past([red, "m leaves x"]);
  expect((await p.vt(p.P, "verify")).code).toBe(0); // it runs each of them by itself, and nobody has asked for more
  // It may have to wait for the verification, or to come back until that has said it: that is not the matter here (verify-made).
  expect(await merge(p, other.id)).not.toMatch(/red with|green without/);
  expect(p.log()).toMatch(/with main alone: test\/m.test.ts red, test\/x.test.ts red/);
});

concurrent("what green records have said of main for a red that names its tests is no answer for a later one of the same run that names none", async () => {
  // Behind such an m, x ends their run at once: red, with no report that names a test.
  const all = { ...files, "test/x.test.ts": files["test/x.test.ts"].replace('if (g["ends-with:x"]) process.exit(139);', 'if (g["ends-with:x"]) process.exit(1);') }, ends = src(2, "ends-with:x");
  expect(all["test/x.test.ts"]).not.toBe(files["test/x.test.ts"]);
  const p = await project("records", { ...cfg(NAMED), heavy: { slots: 2, mem: "512M" } }, all);
  await verified(p); // m and x, each by itself
  await p.past([{ "src/m.ts": ends }, "m ends the runner of x"]);
  expect((await p.vt(p.P, "verify")).code).toBe(0);
  // Both change m and x, so the 2nd one is tested behind the 1st, by the same worker, on the same main.
  const [bad, other] = [await p.worked({ "src/m.ts": src(3, "bad"), "src/x.ts": src(3, "bad") }), await p.worked({ "src/m.ts": `${ends}\n`, "src/x.ts": src(4) })];
  await together(p, [bad, other], { alone: true });
  const [first, second] = back(p, [bad, other]);
  expect(first).toMatch(new RegExp(`red with ${bad.id}, green without it`));
  // As above, whether it has to come back until the verification has said it is not the matter.
  expect(second ?? "").not.toMatch(/red with|green without/);
  expect(p.log()).toMatch(/with main alone: test\/m.test.ts red, test\/x.test.ts red/);
});
