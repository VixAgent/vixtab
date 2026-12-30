// What setup.ts gives every test.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { machineLocks } from "../src/core/heavy.ts";
import { judge } from "../src/core/resources.ts";
import { gitWith } from "./git.ts";

test("the gates of a project in a test are open on a machine that has nothing to spare, and its runs do not stand in line with the real ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "vixtab-gates-"));
  gitWith()(dir, "init", "-q");
  const { heavy, sessions } = loadConfig(dir), full = { at: Date.now(), freeMB: 100, swapMB: 500_000, commit: { used: 100_000, limit: 100_000 }, load: { cpu: 1, groups: null } };
  expect(judge(full, { ...heavy, minFreeMB: heavy.memMB + heavy.headroomMB, needCommitMB: heavy.memMB }, 0, 2).missing).toEqual([]);
  expect(judge(full, { ...sessions, minFreeMB: sessions.minFreeRamMB }).missing).toEqual([]);
  expect(machineLocks().dir.startsWith(process.env.TESTS_DIR!)).toBe(true);
});
