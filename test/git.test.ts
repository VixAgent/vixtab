// What the tests' git says when it fails (git.ts): how it ended and after how long, also when it was stopped and wrote nothing.
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { gitError, gitWith } from "./git.ts";

test("the exit code, the time and git's own words; its output when it is green, with the settings and the environment given", () => {
  expect(() => gitWith()(tmpdir(), "no-such-command")).toThrow(/^git no-such-command: exit 1 after \d+ ms: git: 'no-such-command' is not a git command/);
  const git = gitWith({ set: ["user.name=Somebody"], env: () => ({ ...process.env, GIT_AUTHOR_EMAIL: "x@example.invalid" }) });
  expect(git(tmpdir(), "config", "user.name")).toBe("Somebody\n");
  expect(git(tmpdir(), "var", "GIT_AUTHOR_IDENT")).toStartWith("Somebody <x@example.invalid>");
});

test("stopped from outside: that, instead of an empty message", () => {
  expect(gitError(["status"], { code: null, signal: "SIGTERM", ms: 5, err: "" }).message).toBe("git status: stopped by SIGTERM after 5 ms: (nothing on stderr)");
  expect(gitError(["status"], { code: 143, ms: 5, err: "" }).message).toBe("git status: exit 143 after 5 ms: (nothing on stderr)");
});
