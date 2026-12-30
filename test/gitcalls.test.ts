// The counter of git processes (gitcalls.ts).
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TESTER, gitWith } from "./git.ts";
import { gitCalls, subcommand } from "./gitcalls.ts";

test("the calls of a command under its name, git's own among them, with how each ended", () => {
  const root = mkdtempSync(join(tmpdir(), "vixtab-gitcalls-")), dir = join(root, "calls"), P = join(root, "p");
  for (const d of [dir, P]) mkdirSync(d);
  const { env, read } = gitCalls(dir), as = (by: string) => gitWith({ set: TESTER, env: { ...process.env, ...env(by) } });
  as("prepare")(P, "init", "-q", "-b", "main");
  writeFileSync(join(P, "a.txt"), "a\n");
  as("prepare")(P, "add", "a.txt");
  as("prepare")(P, "commit", "-q", "-m", "a");
  as("look/again")(P, "-C", ".", "rev-parse", "HEAD");
  expect(() => as("look/again")(P, "rev-parse", "--verify", "-q", "nothing")).toThrow("exit 1");
  as("copy")(root, "clone", "-q", "--no-local", P, "q");
  const calls = read(), of = (by: string, inner = false) => calls.filter((c) => c.by === by && c.inner === inner).map((c) => [subcommand(c), c.code]);
  expect(of("prepare")).toEqual([["init", 0], ["add", 0], ["commit", 0]]);
  expect(of("look again")).toEqual([["rev-parse", 0], ["rev-parse", 1]]);
  expect([of("copy"), of("copy", true).map((c) => c[0])]).toEqual([[["clone", 0]], expect.arrayContaining(["upload-pack"])]);
  expect(calls.every((c) => c.ms !== null && c.ms > 0)).toBe(true);
});
