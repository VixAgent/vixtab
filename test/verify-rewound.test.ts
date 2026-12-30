// Main is set back to an earlier commit, by force: what was said of a commit that it has no more is not later than what it is now. End to end.
import { expect } from "bun:test";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { Locks } from "../src/core/locks.ts";
import { entryOf, updateVerify } from "../src/core/verifystate.ts";
import { cli, concurrent } from "./e2e.ts";
import { type Project, handRepo, verified } from "./handrepo.ts";
import { NAMED, cfg, files, leaves, merge, saysOwn, src, stateOf } from "./redrunrepo.ts";

const { git, project } = handRepo("vixtab-rewound-", { VIXTAB_VERIFY: "1" });
const conf = { ...cfg(NAMED, { gateWorktree: false }), heavy: { slots: 2, mem: "512M" } };
const back = async (p: Project, sha: string) => {
  await git(p.P, "reset", "-q", "--hard", sha);
  await git(p.P, "push", "-q", "--force", "origin", `${sha}:refs/heads/main`);
  await git(p.P, "fetch", "-q", "origin", "main");
};

concurrent("while a question about the later commit is open: the verification answers it, and ends", async () => {
  const p = await project("asked", conf, files);
  await verified(p);
  const free = new Locks(join(p.H, "locks")).tryTake("verify", "no verification runs before this is given back")!;
  const [sha] = await p.past([{ "notes.txt": "one\n" }, "one"], [{ "notes.txt": "two\n" }, "two"]);
  const t = await p.worked({ "src/x.ts": src(3), "src/m.ts": leaves("x") });
  expect(await merge(p, t.id)).toMatch(saysOwn("x"));
  expect(stateOf(p).ask).toHaveLength(1);
  await back(p, sha);
  free();
  const v = Bun.spawn([process.execPath, cli, "verify", "--background"], { cwd: p.P, env: p.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await p.until("it is over", () => stateOf(p).verified?.sha === sha && v.exitCode !== null).finally(() => v.kill());
  expect(stateOf(p).ask).toEqual([]);
});

concurrent("to one on which a test is red that the later commit had mended: that is listed again", async () => {
  const p = await project("mended", conf, files);
  await verified(p);
  const [sha] = await p.past([{ "src/x.ts": src(2, "bad") }, "breaks x"]);
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  await p.past([{ "src/x.ts": src(3) }, "mends x"]);
  expect((await p.vt(p.P, "verify")).code).toBe(0);
  await back(p, sha);
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  expect(stateOf(p)).toMatchObject({ judged: sha, red: [{ unit: "test/x.test.ts" }] });
});

concurrent("a round of the later commit has noted that it mends a listed red: main has it again, and a ticket is not sent back for it", async () => {
  const p = await project("noted", conf, files);
  await verified(p);
  const x = { step: "unit", unit: "test/x.test.ts" };
  const [red, sha, mends] = await p.past([{ "src/x.ts": src(2, "bad") }, "breaks x"], [{ "notes.txt": "one\n" }, "a note"], [{ "src/x.ts": src(3) }, "mends x"]);
  await updateVerify(loadConfig(p.P), (s) => {
    s.rounds++;
    s.judged = red;
    s.red.push({ ...x, tests: ["x is alone"], at: new Date().toISOString(), seen: red, why: "commit", sha: red });
    s.early = [{ sha: mends, red: [], green: [entryOf(x)] }];
  });
  await back(p, sha);
  // It changes what x reads, so that only main itself can say whether that red is still there.
  const t = await p.worked({ "src/x.ts": src(4, "bad") });
  expect(await merge(p, t.id)).toBe("in");
  expect(p.events("failed")).toEqual([]);
});
