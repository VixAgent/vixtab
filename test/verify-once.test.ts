// The verification of main: a test that is red 1 time, by chance, and cannot be run a 2nd time then, as the setup of the clean checkout fails. That is no answer.
import { expect } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { concurrent } from "./e2e.ts";
import { FILES, ran, verified, verifyRepo } from "./verifyrepo.ts";

const { project } = verifyRepo("vixtab-verifyonce-");
const a = (n: number) => `export const a = ${n};\n`;
/** test/a: red while src/a.ts is negative; and in the verification's worktree the first time after the mark "chance", from when on no setup works, or so many do not as the mark says. */
const files = {
  ...FILES, ".gitignore": "gen/\n", "src/a.ts": a(1),
  "test/a.test.ts": `${ran("a")}import { expect, test } from "bun:test";
import { existsSync, renameSync } from "node:fs";
import { a } from "../src/a.ts";
const out = process.env.OUTSIDE!, chance = /wt-verify$/.test(process.cwd()) && existsSync(out + ".chance");
if (chance) renameSync(out + ".chance", out + ".no-setup");
test("a", () => expect(chance ? -1 : a).toBeGreaterThan(0));
`,
};
const config = { merge: { gateWorktree: false }, setup: 'f=$OUTSIDE.no-setup; if [ -e "$f" ]; then echo >> "$f.n"; [ "$(wc -l < "$f.n")" != "$(cat "$f")" ] || rm "$f"; exit 1; fi; mkdir -p gen && echo 1 > gen/x' };

concurrent("one that is listed stays as it was: a ticket that breaks it again, on the commit that has mended it, stays out", async () => {
  const p = await project("listed", files, config);
  await verified(p);
  const old = await p.pushed({ "src/a.ts": a(-1) }, "breaks a");
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  await p.pushed({ "src/a.ts": a(2) }, "mends a");
  writeFileSync(`${p.own.OUTSIDE}.chance`, "");
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  expect(p.state().red.map((r) => [r.unit, r.sha, r.on?.sha ?? r.seen])).toEqual([["test/a.test.ts", old, old]]);
  rmSync(`${p.own.OUTSIDE}.no-setup`);
  const t = await p.worked({ "src/a.ts": a(-2) }), r = await p.vt(p.P, "ticket", "merge", t.id);
  expect([r.code, r.out + r.err]).toEqual([1, expect.stringContaining("NOT pushed")]);
});

concurrent("when the setup works again it is run once more in the same round, and nothing has run before without one: it is green", async () => {
  const p = await project("again", { ...files, "test/b.test.ts": `${ran("b")}import { expect, test } from "bun:test";\nimport { existsSync } from "node:fs";\ntest("is set up", () => expect(existsSync("gen/x")).toBe(true));\n` }, config);
  await verified(p);
  await p.pushed({ "src/a.ts": a(-1) }, "breaks a");
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  await p.pushed({ "src/a.ts": a(2) }, "mends a");
  writeFileSync(`${p.own.OUTSIDE}.chance`, "3"); // on what the last one has made, from nothing, and once more
  p.runs();
  const { out } = await verified(p);
  expect(out).toContain("the setup failed (exit 1), twice");
  expect([existsSync(`${p.own.OUTSIDE}.no-setup`), p.runs().filter((x) => x === "a").length, out.match(/— flaky/g)?.length]).toEqual([false, 2, 1]); // a alone, and nothing else
  expect(p.events("main-green")).toHaveLength(1);
});

concurrent("one that is not listed is not listed for that: the commit is not verified, and says why", async () => {
  const p = await project("new", files, config);
  await verified(p);
  const sha = await p.pushed({ "notes.txt": "n\n" }, "No ticket");
  writeFileSync(`${p.own.OUTSIDE}.chance`, "");
  expect((await p.vt(p.P, "verify")).out).toContain("Not verified: test/a.test.ts was red 1 time, and could not be run again.");
  expect([p.state().red, p.state().error?.sha, p.events("main-red")]).toEqual([[], sha, []]);
  rmSync(`${p.own.OUTSIDE}.no-setup`);
  await verified(p);
});
