// What the tests of the records share (batch-records, batch-onlythere): a test file with 1 test for each source file, commits on main past VixTab, and what the
// verification has listed (on checkrepo.ts).
import type { handRepo, Project } from "./handrepo.ts";
import { STEPS } from "./handrepo.ts";
import { readVerify } from "../src/core/verifystate.ts";
import { files, merged, together } from "./checkrepo.ts";
import { WAIT } from "./temp.ts";

export const redOf = (p: Project) => readVerify({ home: p.H }).red;
/** A commit on main that no merge brought there. */
export const past = async (p: Project, changes: Record<string, string>, title: string) => (await p.past([changes, title]))[0];
export const verify = async (p: Project) => (await p.vt(p.P, "verify")).code;

/** test/t.test.ts: 1 test for each source file; held in a ticket's own worktree. */
export const t = `// vixtab-test-deps: src/**
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { expect, test } from "bun:test";
appendFileSync(process.env.RUNS_LOG!, JSON.stringify({ unit: "t", phase: process.env.VIXTAB_PHASE ?? null, train: (process.env.VIXTAB_TRAIN ?? "").split("\\n").filter(Boolean), in: process.cwd().replace(/.*[\\\\/]/, "") }) + "\\n");
${WAIT}
await waitWhile(() => /wt-T-\\d+$/.test(process.cwd()) && existsSync(process.env.RUNS_LOG + ".hold-t"), 50);
for (const x of ["a", "b", "c", "d"]) test(x + " is good", () => expect(readFileSync("src/" + x + ".ts", "utf8").includes("= -")).toBe(false));
`;
const T = { name: "unit", run: STEPS.steps[0].run, files: "test/t.test.ts" };
/** A project whose tests are that file; `main`: files that are special there. */
export const recordsOn = (project: ReturnType<typeof handRepo>["project"]) => (name: string, main: Record<string, string>, merge = {}, more = {}) =>
  project(name, { tests: { steps: [T], testFiles: [] }, merge, ...more }, { ...files, "test/t.test.ts": t, ...main });
/** The tickets merged one after the other, or together; which are on main. */
export const ends = async (p: Project, ts: { id: string; W: string }[], batch = false, ...how: { alone: true }[]) => {
  if (batch) await together(p, ts, ...how);
  else for (const x of ts) await p.vt(p.P, "ticket", "merge", x.id);
  return merged(p);
};
