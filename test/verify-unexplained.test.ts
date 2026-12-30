// The verification of main: a red test that no commit broke, as the world outside changed, only the verification's worktree lacks something, or it is flaky.
import { describe, expect } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { concurrent } from "./e2e.ts";
import { FILES, ran, verified, verifyRepo } from "./verifyrepo.ts";

const { git, project } = verifyRepo("vixtab-verifyunexplained-");

describe("a red test no commit broke", () => {
  concurrent("red on the last commit it passed on too: reported without a commit, nothing learned; green again once it passes", async () => {
    const p = await project("outside", {
      ...FILES,
      "test/a.test.ts": `${ran("a")}import { expect, test } from "bun:test";\nimport { existsSync } from "node:fs";\ntest("the world is fine", () => expect(existsSync(process.env.OUTSIDE!)).toBe(false));\n`,
    });
    const good = await p.mainHead();
    await verified(p);
    const next = await p.pushed({ "notes.txt": "n\n" }, "No ticket");
    writeFileSync(p.own.OUTSIDE, "changed\n");
    expect((await p.vt(p.P, "verify")).code).toBe(1);
    expect(p.state().red).toEqual([expect.objectContaining({ unit: "test/a.test.ts", why: "no-commit", good, seen: next })]);
    expect(p.learned()).toEqual([]);
    expect(p.events("main-red")).toEqual([expect.objectContaining({ id: "main", why: "no-commit" })]);
    expect((await p.vt(p.P, "status")).out).toContain(`and on ${good.slice(0, 10)}, where it passed before: no commit broke it`);
    // Asked again, still red: known, not reported twice.
    expect((await p.vt(p.P, "verify")).code).toBe(1);
    expect(p.events("main-red")).toHaveLength(1);
    rmSync(p.own.OUTSIDE);
    await verified(p);
    expect(p.events("main-green")).toHaveLength(1);
    expect(p.state()).toMatchObject({ red: [], verified: { sha: next } });
  });

  concurrent("red in the verification's worktree only, as a merge that passes it shows: said so, reported once, and a merge that fails it is stopped", async () => {
    const p = await project("only-there", {
      ...FILES, ".gitignore": "local.env\n",
      "test/a.test.ts": `${ran("a")}import { expect, test } from "bun:test";\nimport { existsSync } from "node:fs";\ntest("has its settings", () => expect(existsSync("local.env")).toBe(true));\n`,
    });
    expect((await p.vt(p.P, "verify")).code).toBe(1);
    expect(p.state().red).toEqual([expect.objectContaining({ unit: "test/a.test.ts", why: "no-base" })]);
    const one = await p.worked({ "notes.txt": "1\n" }), two = await p.worked({ "notes.txt": "2\n" });
    writeFileSync(join(one.W, "local.env"), "x\n");
    const r = await p.vt(p.P, "ticket", "merge", one.id), sha = await p.mainHead();
    expect([r.code, r.code ? r.out + r.err : ""]).toEqual([0, ""]);
    expect(p.state().red[0]).toMatchObject({ passed: sha, lacks: ["local.env"] });
    expect(p.state().red[0].passes).toBeUndefined(); // the verification has not run it on that commit yet
    expect((await p.vt(p.P, "verify")).out).toContain(`passed in the merge of ${sha.slice(0, 10)}: it is red only in wt-verify, which lacks files git does not hold: local.env (have`);
    expect([p.events("main-red").length, p.events("main-green").length]).toEqual([1, 0]);
    rmSync(join(p.H, "test-cache"), { recursive: true, force: true }); // the second one tests by itself
    await git(two.W, "fetch", "-q", "origin", "main");
    await git(two.W, "reset", "-q", "--soft", "origin/main");
    await git(two.W, "commit", "-q", "-m", "two");
    expect((await p.vt(p.P, "ticket", "merge", two.id)).err).toContain("Tests failed");
  });

  concurrent("red once, green alone: a flaky test, not a red main", async () => {
    const p = await project("flaky", {
      ...FILES,
      "test/a.test.ts": `${ran("a")}import { expect, test } from "bun:test";\nimport { existsSync, writeFileSync } from "node:fs";\ntest("second time lucky", () => {\n  const seen = existsSync(process.env.OUTSIDE!);\n  writeFileSync(process.env.OUTSIDE!, "1");\n  expect(seen).toBe(true);\n});\n`,
    });
    expect((await verified(p)).out).toContain("flaky (vixtab flaky)");
    expect(p.state().red).toEqual([]);
    expect((await p.vt(p.P, "flaky")).out).toContain("second time lucky");
  });
});
