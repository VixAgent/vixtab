// How many git and bash processes each command starts (starts.ts), for one small project: exactly these, so that a needless one is noticed when it
// comes, and one that is no longer needed is taken off the list. On Windows each costs about as much as the work it does.
import { expect } from "bun:test";
import { join } from "node:path";
import { gitStart, know } from "../src/core/gitstart.ts";
import { shellCommand } from "../src/core/run.ts";
import { concurrent } from "./e2e.ts";
import { FILES, handRepo } from "./handrepo.ts";
import { type Start, program, startsOf } from "./starts.ts";

const { root, project } = handRepo("vixtab-starts-");
const OF = ["package.json", "src/a.ts", "test/a.test.ts", "src/b.ts", "test/b.test.ts"];

/** "3 git fetch, 1 bash, 2 tests": git, bash, and the runs of the tests themselves (what puts them in a memory cap differs by system). Not a program asked for its version. */
const said = (starts: Start[]) => {
  const by = Map.groupBy(starts.map((s) => (s.cmd.some((x) => x.includes("bun test ")) ? "tests" : program(s))).filter((x) => /^(git .*|bash|tests)$/.test(x)), (x) => x);
  return [...by].map(([x, all]) => `${all.length} ${x}`).sort((a, b) => a.slice(2).localeCompare(b.slice(2))).join(", ");
};

concurrent("the processes of each command", async () => {
  const p = await project("p", {}, Object.fromEntries(OF.map((f) => [f, FILES[f]])));
  let n = 0;
  // On Windows the first command after an update of git asks once what is behind its launchers (gitstart.ts): that is not what every command starts.
  know(shellCommand("")), gitStart([], process.env);
  const of = async (what: () => Promise<unknown>) => {
    const s = startsOf(join(root, `starts-${++n}.jsonl`));
    Object.assign(p.own, s.env);
    await what();
    for (const v of Object.keys(s.env)) delete (p.own as Record<string, string>)[v];
    return said(s.read());
  };
  const W = join(p.H, "wt-T-001"), got: Record<string, string> = {};
  got.new = await of(() => p.ok("ticket", "new", "Work"));
  got.claim = await of(() => p.ok("ticket", "claim", "T-001", "--as", "S"));
  got.verify = await of(() => p.ok("verify"));
  await p.change(W, { "src/a.ts": "export const v = 2;\n" }, "T-001"), p.answer("T-001");
  got.test = await of(() => p.vt(W, "test"));
  got["test again"] = await of(() => p.vt(W, "test"));
  got.merge = await of(() => p.ok("ticket", "merge", "T-001"));
  got.done = await of(() => p.ok("ticket", "done", "T-001"));
  got.status = await of(() => p.ok("status", "--offline"));
  await p.ok("ticket", "new", "More"), await p.ok("ticket", "claim", "T-002", "--as", "S");
  await p.change(join(p.H, "wt-T-002"), { "src/b.ts": "export const v = 2;\n" }, "T-002"), p.answer("T-002");
  got["hand-over"] = await of(async () => (await p.ok("ticket", "hand-over", "T-002"), await p.idle()));
  expect(got).toEqual({
    new: "1 git add, 1 git commit",
    claim: "1 git commit, 1 git fetch, 1 git worktree",
    verify: "1 bash, 1 git diff, 3 git fetch, 2 git log, 5 git ls-files, 2 git worktree, 2 tests",
    test: "1 bash, 3 git ls-files, 1 tests",
    "test again": "1 bash, 1 git ls-files",
    // The command and the worker that it starts, which merges the ticket alone. Its tests were green just before, so none runs.
    merge: "1 bash, 1 git checkout, 1 git clean, 2 git diff, 2 git fetch, 2 git log, 1 git ls-files, 1 git push, 1 git rebase, 1 git status, 2 git update-ref, 2 git worktree",
    done: "1 git branch, 1 git commit, 1 git fetch, 1 git status, 1 git worktree",
    status: "1 git rev-list",
    // The command and the worker again, which runs the tests, marks the ticket done and removes its worktree.
    "hand-over": "2 bash, 1 git branch, 2 git checkout, 2 git clean, 2 git commit, 4 git diff, 3 git fetch, 1 git log, 3 git ls-files, 1 git merge-base, 1 git merge-tree, 1 git push, 1 git rebase, 3 git status, 2 git update-ref, 1 git worktree, 1 tests",
  });
});
