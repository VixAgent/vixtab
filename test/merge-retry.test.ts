// ticket merge with merge.retry (src/core/retry.ts): a pre run red only on a timeout under load runs that file again, pushes,
// and says so (the line before and after, the timings, the merged event's retried, flaky.jsonl, no green record); a
// whole-tree test command retries only with merge.retry.whole. Through the CLI, in throwaway repositories, with
// VIXTAB_RETRY_CPU standing in for the machine's CPU.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lightChecks } from "../src/commands/doctor.ts";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { loadConfig } from "../src/core/config.ts";
import { readEvents } from "../src/core/events.ts";
import { readFlaky, recordFlaky } from "../src/core/retry.ts";
import { TestStore } from "../src/core/testcache.ts";

import { cleanUp } from "./e2e.ts";
import { gitWith } from "./git.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-mergeretry-"));
afterAll(() => cleanUp(root), 60_000);
const cli = join(import.meta.dir, "..", "src", "cli.ts");
writeFileSync(join(root, "empty.gitconfig"), "");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  VIXTAB_VERIFY: "0", // no verification of main in the background
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"),
  VIXTAB_MERGE_HEAVY: "0",
  VIXTAB_RETRY_CPU: "95",
};
for (const k of [
  "VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_HEADLESS", "VIXTAB_HEADLESS_MERGE",
  "VIXTAB_PHASE", "VIXTAB_BASE", "VIXTAB_CHANGED_FILES", "VIXTAB_MERGE_TEST_TIMEOUT", "VIXTAB_HEAVY_SLOT", "VIXTAB_TEST_BATCH_CHARS",
])
  delete env[k];

type Out = { code: number; out: string; err: string };
const sh = (cmd: string[], cwd: string): Out => {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode ?? -1, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = gitWith({ env });
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
const slash = (p: string) => p.replace(/\\/g, "/");

// Per file: TIMEOUT_ONCE times out the first time only (state next to the log), TIMEOUT always. A JUnit report like bun's
// with --report; bun-like lines and a summary on stdout.
const runner = join(root, "runner.ts");
writeFileSync(
  runner,
  `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
const log = args.shift();
let report = null;
if (args[0] === "--report") { report = args[1]; args.splice(0, 2); }
appendFileSync(log, JSON.stringify({ files: args.map((f) => f.replace(/^\\.\\//, "")), phase: process.env.VIXTAB_PHASE ?? null }) + "\\n");
const files = args.length ? args : ["test/a.test.ts", "test/b.test.ts"];
const cases = files.map((f) => {
  const text = readFileSync(f, "utf8"), seen = join(dirname(log), f.replace(/[\\\\/.]/g, "_"));
  const kind = text.includes("TIMEOUT_ONCE") ? (existsSync(seen) ? "ok" : "timeout") : text.includes("TIMEOUT") ? "timeout" : "ok";
  if (text.includes("TIMEOUT_ONCE")) writeFileSync(seen, "1");
  if (kind === "timeout") console.log("(fail) slow [5200.00ms]\\n  ^ this test timed out after 5000ms.");
  return [f.replace(/^\\.\\//, ""), kind];
});
const failed = cases.filter(([, k]) => k !== "ok").length;
console.log(" " + (cases.length - failed) + " pass\\n " + failed + " fail");
if (report) writeFileSync(report, "<testsuites>" + cases.map(([f, k]) => '<testsuite name="' + f + '" file="' + f + '"><testcase name="slow" file="' + f + '" time="' + (k === "timeout" ? "5.2" : "0.01") + '">' + (k === "timeout" ? '<failure type="TimeoutError" message="test timed out"/>' : "") + "</testcase></testsuite>").join("") + "</testsuites>");
process.exit(failed ? 1 : 0);
`,
);

function project(name: string, files: Record<string, string>, config: (log: string) => Record<string, unknown>) {
  const dir = join(root, name), P = join(dir, "project"), H = `${P}.vixtab`, log = join(dir, "runs.log");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "project");
  git(P, "checkout", "-q", "-B", "main");
  git(P, "config", "user.name", "Test");
  git(P, "config", "user.email", "test@example.invalid");
  for (const [p, t] of Object.entries(files)) {
    mkdirSync(join(P, p, ".."), { recursive: true });
    writeFileSync(join(P, p), t);
  }
  git(P, "add", "-A");
  git(P, "commit", "-q", "-m", "initial");
  git(P, "push", "-q", "-u", "origin", "main");
  expect(vt(P, "init").code).toBe(0);
  const cfgFile = join(H, "vixtab.config.json"), base = JSON.parse(readFileSync(cfgFile, "utf8"));
  writeFileSync(cfgFile, JSON.stringify({ ...base, heavy: { slots: 4, mem: "512M" }, ...config(log) }));
  /** T-001 claimed, with `changes` committed and its Answer written. */
  const worked = (changes: Record<string, string>) => {
    const id = "T-001";
    expect(vt(P, "ticket", "new", "Work").code).toBe(0);
    expect(vt(P, "ticket", "claim", id, "--as", "S-1").code).toBe(0);
    const W = join(H, `wt-${id}`);
    for (const [f, t] of Object.entries(changes)) {
      writeFileSync(join(W, f), t);
      git(W, "add", f);
    }
    git(W, "commit", "-q", "-m", "work");
    const board = join(H, "board"), tf = join(board, readdirSync(board).find((x) => x.startsWith(`${id}-`))!);
    writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, "Done."));
    return { id, W };
  };
  const runs = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const event = (type: string) => readEvents(H).find((e) => e.type === type) as Record<string, any> | undefined;
  return { P, H, worked, runs, event, mainHead: () => git(join(dir, "origin.git"), "rev-parse", "main").trim() };
}

const FILES = { "test/a.test.ts": "// ok\n", "test/b.test.ts": "// ok\n" };

describe("ticket merge with merge.retry", () => {
  test("(a) a pre run red only on a timeout under load: that file again, passes, pushed; timings, event, flaky.jsonl, no green record", () => {
    const p = project("a", FILES, (log) => ({
      tests: { steps: [{ name: "unit", run: `bun ${slash(runner)} '${slash(log)}' --report {report} {files}`, files: "test/**/*.test.ts" }] },
    }));
    const { id } = p.worked({ "test/a.test.ts": "// TIMEOUT_ONCE\n" });
    const before = p.mainHead();
    const r = vt(p.P, "ticket", "merge", id);
    expect([r.code, r.code ? r.out + r.err : ""]).toEqual([0, ""]);
    expect(p.mainHead()).not.toBe(before);
    expect(p.runs().map((x) => [x.files, x.phase])).toEqual([[["test/a.test.ts", "test/b.test.ts"], "pre"], [["test/a.test.ts"], "pre"]]);
    expect(r.out).toContain("unit: 1 test(s) timed out under load (cpu 95 % avg; 5.2 s) — retrying the 1 file(s) once: test/a.test.ts");
    expect(r.out).toContain('unit: passed on retry — test/a.test.ts "slow"');
    expect(r.out).toMatch(/merge timings: wait-batch \S+ tests-pre \S+ \(2\/2 run, retry \S+: 1 file, timeouts under load\)/);
    expect(readFileSync(join(p.H, "logs", "merge.log"), "utf8")).toContain("tests-retry: started");
    const merged = p.event("merged")!;
    expect(merged.retried).toEqual([{ phase: "pre", step: "unit", file: "test/a.test.ts", test: "slow", limitMs: null, tookMs: 5200, cpuAvg: 95, slowdown: null, signal: "cpu", result: "passed" }]);
    expect(vt(p.P, "events").out).toMatch(/ merged T-001 .*retried=1\(passed\)/);
    expect(readFlaky(p.H).map((l) => [l.ticket, l.phase, l.file, l.result])).toEqual([["T-001", "pre", "test/a.test.ts", "passed"]]);
    expect(new TestStore(join(p.H, "test-cache")).list().map((x) => x.unit)).not.toContain("test/a.test.ts");
  }, LIMIT);

  test("(e) the whole-tree test command: no retry by default; with merge.retry.whole the command runs again and the merge pushes", () => {
    const p = project("e", FILES, (log) => ({ test: `bun ${slash(runner)} '${slash(log)}'` }));
    const { id, W } = p.worked({ "test/a.test.ts": "// TIMEOUT_ONCE\n" });
    const r = vt(p.P, "ticket", "merge", id);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/tests: no retry — red under load \(cpu 95 % avg\), but without a report VixTab cannot tell timeouts from other failures/);
    expect(p.event("failed")?.retried).toBeUndefined();
    // The same ticket with merge.retry.whole: its first run times out again (a fresh state), then passes on the retry.
    rmSync(join(root, "e", "test_a_test_ts"), { force: true });
    const cfgFile = join(p.H, "vixtab.config.json");
    writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(readFileSync(cfgFile, "utf8")), merge: { retry: { whole: true } } }));
    const r2 = vt(p.P, "ticket", "merge", id);
    expect([r2.code, r2.code ? r2.out + r2.err : ""]).toEqual([0, ""]);
    expect(r2.out).toContain("tests: 1 test(s) timed out under load (cpu 95 % avg; 5.2 s > 5.0 s limit) — retrying the whole command once");
    expect(r2.out).toMatch(/merge timings: wait-batch \S+ tests-pre \S+ \(retry \S+: whole command, timeouts under load\)/);
    expect(p.event("merged")!.retried.map((x: { test: string; result: string }) => [x.test, x.result])).toEqual([["slow", "passed"]]);
    expect(existsSync(W)).toBe(true);
  }, LIMIT);

  test("(f) vixtab doctor warns about a test case retried 3 times in 7 days", () => {
    const p = project("f", FILES, () => ({}));
    const rec = { phase: "pre", step: "unit", file: "test/remote.test.ts", test: "repo add, list, remove", limitMs: 5000, tookMs: 5200, cpuAvg: 94, slowdown: null, signal: "cpu", result: "passed" as const };
    for (const t of ["T-001", "T-002", "T-003", "T-004"]) recordFlaky(p.H, t, [rec]);
    const c = loadConfig(p.P);
    expect(lightChecks(c, false).filter((x) => x.name === "flaky")).toEqual([
      {
        status: "WARN", name: "flaky", fix: "vixtab flaky lists every retried test",
        detail: 'test/remote.test.ts "repo add, list, remove" needed 4 retries in 7 days (timeouts under load) — raise its limit or make it faster',
      },
    ]);
  }, LIMIT);
});
