// A fetch of VixTab leaves FETCH_HEAD to the `git pull` that may run in the same repository at that moment (fetching in src/core/run.ts).
import { afterAll, expect } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetching, git as run, gitRemoteOk } from "../src/core/run.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-fetchhead-")), git = gitWith({ set: TESTER });
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("it brings the ref up to date and writes no FETCH_HEAD", () => {
  const [origin, a, b] = ["origin.git", "a", "b"].map((d) => join(root, d));
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "init", "-q", "-b", "main", a);
  git(a, "remote", "add", "origin", origin);
  const commit = (n: string) => (git(a, "commit", "-q", "--allow-empty", "-m", n), git(a, "push", "-q", "origin", "main"), git(a, "rev-parse", "HEAD").trim());
  commit("1");
  git(root, "clone", "-q", origin, b);
  const at = () => git(b, "rev-parse", "origin/main").trim(), noted = () => existsSync(join(b, ".git", "FETCH_HEAD"));
  let sha = commit("2");
  expect([run(b, "fetch", "-q", "origin", "main").code, at(), noted()]).toEqual([0, sha, false]);
  sha = commit("3");
  gitRemoteOk(b, ["fetch", "-q", "origin", "main"]);
  expect([at(), noted()]).toEqual([sha, false]);
  expect(run(b, "fetch", "-q", "nowhere", "main").code).toBe(128);
});

test("a git that does not know the option is asked 1 time, and fetches as before", () => {
  const said: string[] = [], old = (args: string[]) => (said.push(args.join(" ")), { code: args.includes("--no-write-fetch-head") ? 129 : 0, out: "", err: "" });
  expect([fetching(old, ["-q", "origin"]).code, fetching(old, ["-q", "origin"]).code]).toEqual([0, 0]);
  expect(said).toEqual(["fetch --no-write-fetch-head -q origin", "fetch -q origin", "fetch -q origin"]);
});
