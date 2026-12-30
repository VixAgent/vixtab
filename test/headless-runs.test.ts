// Headless runs (session open --headless) with a fake `claude` (VIXTAB_CLAUDE_BIN): the run's files, the gate and
// headless.max, --max-minutes, session close by the recorded pid, the exit event of vixtab wait; resumes (session resume,
// ticket answer, claim --takeover) and the one wait and resume after the usage limit. No tokens.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HeadlessDeps, type OpenOptions, headlessGate, headlessPrompt, lastSessionHeadless, openHeadless, resumeHeadless, resumePrompt } from "../src/commands/session.ts";
import type { Config } from "../src/core/config.ts";
import { type Run, exitEvents, initSessionId, lastResult, markAsked, readRun, runDir, runNumbers, runOf, stopRun, usageStop } from "../src/core/headless-runs.ts";
import { alive } from "../src/core/proc.ts";
import { type TabEvent, buildOverview, formatOverview } from "../src/core/tabs.ts";
import { type Usage, waitBelowLimit } from "../src/core/usage.ts";
import { IS_WIN, VixError, sleep } from "../src/core/util.ts";
import { gitWith } from "./git.ts";
import { ASK, CAPS, CAP_MB, GOES_ON, HOARD, usedUp } from "./hoard.ts";
import { LIMIT, until } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-headless-runs-"));
const started: number[] = [];
afterAll(async () => {
  // Runs a failed test left running: stopped through their group, like session close does.
  for (const d of readdirSync(root).filter((x) => /^p\d+$|^cli\d*$/.test(x))) {
    const hl = join(d.startsWith("cli") ? join(root, d, "project.vixtab") : join(root, d), "headless");
    for (const name of existsSync(hl) ? readdirSync(hl) : [])
      for (const k of runNumbers(join(hl, name))) {
        const run = readRun(join(hl, name, String(k)));
        if (run?.alive) await stopRun(run, 10_000);
      }
  }
  for (const p of started) {
    try {
      process.kill(p, "SIGKILL");
    } catch {}
  }
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {} // Windows: a process that is still exiting holds a file
});

// The fake claude: logs its arguments (argv.log next to it), prints stream-json lines (init with the session id it was given
// by --session-id or --resume, its arguments, VIXTAB_HEADLESS, the prompt it read on stdin), then sleeps and exits as the prompt
// says: SLEEP=<ms> EXIT=<code>; HOARD=1 takes all the memory it gets, ASKS=1 is refused some and goes on; CHILD=1 starts a child that sleeps; FAIL=1 writes to stderr and exits before any line; CRASH=1 (Windows) ends with an access violation;
// ASK=<id> asks a question on that ticket with the VixTab CLI (FAKE_VIXTAB) and ends; USAGE=<n>: this session stops at the
// usage limit in its next n runs (resumes included: the count is kept next to the fake).
const fakeDir = join(root, "fake");
mkdirSync(fakeDir, { recursive: true });
writeFileSync(
  join(fakeDir, "claude.ts"),
  `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const prompt = await Bun.stdin.text();
const num = (k, d) => Number(new RegExp(k + "=(\\\\d+)").exec(prompt)?.[1] ?? d);
const word = (k) => new RegExp(k + "=(\\\\S+)").exec(prompt)?.[1] ?? null;
const out = (o) => console.log(JSON.stringify(o));
if (num("FAIL", 0)) { console.error("fake claude: refused to start"); process.exit(num("EXIT", 1)); }
const at = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);
const sid = at("--resume") ?? at("--session-id") ?? "none";
appendFileSync(join(import.meta.dir, "argv.log"), JSON.stringify({ session: sid, args }) + "\\n");
out({ type: "system", subtype: "init", session_id: sid, model: at("--model") ?? "fake-default", args, cwd: process.cwd(), claudecode: process.env.CLAUDECODE ?? null, headless: process.env.VIXTAB_HEADLESS ?? null, prompt });
const left = join(import.meta.dir, "usage-" + sid);
if (word("USAGE")) writeFileSync(left, String(num("USAGE", 0)));
const n = existsSync(left) ? Number(readFileSync(left, "utf8")) : 0;
if (n > 0) {
  writeFileSync(left, String(n - 1));
  const text = "Claude AI usage limit reached|" + (Math.floor(Date.now() / 1000) - 5);
  out({ type: "assistant", message: { content: [{ type: "text", text }] }, error: "rate_limit" });
  out({ type: "result", subtype: "success", is_error: true, result: text, num_turns: 1 });
  process.exit(1);
}
if (word("ASK")) {
  const r = Bun.spawnSync([...JSON.parse(process.env.FAKE_VIXTAB), "ticket", "ask", word("ASK"), "Which soup?"], { stdout: "pipe", stderr: "pipe" });
  out({ type: "ask", code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() });
}
if (num("CHILD", 0)) {
  const c = Bun.spawn([process.execPath, "-e", "await Bun.sleep(120000)"], { stdio: ["ignore", "ignore", "ignore"] });
  out({ type: "child", pid: c.pid });
}
out({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
await Bun.sleep(num("SLEEP", 0));
if (num("CRASH", 0)) require("bun:ffi").dlopen("kernel32.dll", { ExitProcess: { args: ["u32"], returns: "void" } }).symbols.ExitProcess(0xc0000005);
if (num("HOARD", 0)) { ${HOARD} }
if (num("ASKS", 0)) { ${ASK} }
out({ type: "result", subtype: "success", is_error: false, num_turns: 1, duration_ms: 5, total_cost_usd: 0 });
process.exit(num("EXIT", 0));
`,
);
const fake = IS_WIN ? join(fakeDir, "claude.cmd") : join(fakeDir, "claude");
writeFileSync(fake, IS_WIN ? `@echo off\r\n"${process.execPath}" "%~dp0claude.ts" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/claude.ts" "$@"\n`);
if (!IS_WIN) chmodSync(fake, 0o755);
const bin = process.env.VIXTAB_CLAUDE_BIN;
process.env.VIXTAB_CLAUDE_BIN = fake;
afterAll(() => void (bin === undefined ? delete process.env.VIXTAB_CLAUDE_BIN : (process.env.VIXTAB_CLAUDE_BIN = bin))); // for the test files after this one in the same process
/** The fake's argument lists for one session id, in order. */
const argvOf = (sid: string): string[][] =>
  readFileSync(join(fakeDir, "argv.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.session === sid).map((x) => x.args);

let n = 0;
const config = (max = 2): Config => {
  const home = join(root, `p${++n}`);
  mkdirSync(home, { recursive: true });
  return {
    repo: home, home, locks: join(home, "locks"), prefix: "T-", digits: 3, sessionPrefix: "TS", board: "tickets", remote: "origin", branch: "main",
    sessions: { max: 0, minFreeRamMB: 0, maxRam: null, maxSwapMB: 0, maxCommit: 1, maxCpu: 1, reserveMB: 1024 },
    tabs: { mode: "auto", inWindowMax: null, columnsMax: 3, perWindowMax: null }, headless: { max },
  } as unknown as Config;
};
const opts = (c: Config, o: Partial<OpenOptions> = {}): OpenOptions => ({
  cwd: c.repo, model: undefined, focus: false, here: false, trust: false, gate: true, waitMs: 10_000, gateWaitMs: 0, gatePollMs: 50, timings: false,
  say: () => {}, ...o,
});
const deps = (missing: string[] = []): HeadlessDeps => ({ gate: async () => ({ line: "test-gate", missing }), holders: async () => [], startWaitMs: 20_000 });
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return 0;
  } catch (e) {
    if (e instanceof VixError) return e.code;
    throw e;
  }
};
/** Wait until the last run of `name` has ended (and is run `run` or later). */
async function ended(c: Config, name: string, run = 1): Promise<Run> {
  await until(`run ${name} has ended`, () => ((r) => !!r && !r.alive && r.run >= run)(runOf(c, name)));
  return runOf(c, name)!;
}
/** Run `run` of `name` once its exit is written. */
async function exited(c: Config, name: string, run: number): Promise<Run> {
  const now = () => readRun(join(runDir(c, name), String(run)));
  await until(`run ${run} of ${name} has ended`, () => ((r) => !!r?.exit && !r.alive)(now()));
  return now()!;
}
const lines = (f: string) => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
/** The events of `name` once one of them is `ok`: the supervisor writes a run's `exit` file first, then its `exit` event, so a run that shows as
 *  exited may not have its event yet. */
async function eventsOnce(home: string, name: string, ok: (e: Record<string, any>) => boolean): Promise<Record<string, any>[]> {
  let ev: Record<string, any>[] = [];
  await until(`the event of ${name}`, () => {
    try {
      ev = lines(join(home, "events.jsonl")).filter((e) => e.id === name);
    } catch {} // not written yet, or a line being written
    return ev.some(ok);
  });
  return ev;
}
const streamOf = (c: Config, name: string, run?: number) => lines(join(run ? join(runDir(c, name), String(run)) : runOf(c, name)!.dir, "stream.jsonl"));
const track = (r: Run | null) => r?.pid && started.push(r.pid);
/** Lines a call prints with console.log, and its exit code. */
async function printed(p: () => Promise<unknown>): Promise<{ code: number; out: string[] }> {
  const out: string[] = [], log = console.log;
  console.log = (s: string) => out.push(s);
  try {
    return { code: await code(p()), out };
  } finally {
    console.log = log;
  }
}

describe("headless runs", () => {
  test("a fake claude runs headless: pid, session_id, stream.jsonl and exit are written, and the exit event follows", async () => {
    const c = config();
    const out = await openHeadless(c, "alpha", opts(c, { prompt: "hello EXIT=0", model: "fake-model", maxTurns: 3, permissionMode: "acceptEdits" }), deps());
    expect(out[0]).toMatch(/^session=[0-9a-f-]{36} name=alpha pid=\d+ label=TS-alpha mode=headless model=fake-model run=1 dir=\S+/);
    const r = await ended(c, "alpha");
    expect([r.exit?.code, r.exit?.reason, r.exit?.result?.subtype, r.state, r.run]).toEqual([0, "exited", "success", "exited 0", 1]);
    expect(r.dir).toBe(join(runDir(c, "alpha"), "1"));
    for (const f of ["run.json", "prompt.txt", "pid", "session_id", "stream.jsonl", "stderr.log", "exit"]) expect(existsSync(join(r.dir, f))).toBe(true);
    expect(out[0]).toContain(`session=${r.sessionId} `);
    expect(out[0]).toContain(` pid=${r.pid} `);
    const init = streamOf(c, "alpha")[0];
    expect(init.args.slice(0, 5)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--session-id"]);
    expect(init.args.join(" ")).toContain("-n TS-alpha --model fake-model --max-turns 3 --permission-mode acceptEdits");
    expect(init.prompt.trim()).toBe("hello EXIT=0"); // not a ticket: --prompt alone, on stdin
    expect(init.claudecode).toBeNull(); // the caller's Claude session variables are not passed on
    expect(init.headless).toBe("1"); // VIXTAB_HEADLESS=1: the vixtab-ticket skill knows nobody watches
    expect(exitEvents(c, ["alpha", "beta"]).map((e) => e.line)).toEqual(["exit alpha 0"]);
    // A new run of the same name is run 2, in its own folder; run 1 stays; its exit is a new event.
    const out2 = await openHeadless(c, "alpha", opts(c, { prompt: "EXIT=4" }), deps());
    expect(out2[0]).toContain(" run=2 dir=");
    const again = await ended(c, "alpha", 2);
    expect([again.exit?.code, again.run, again.meta.why]).toEqual([4, 2, "open"]);
    expect(runNumbers(runDir(c, "alpha"))).toEqual([1, 2]);
    expect(exitEvents(c, ["alpha"])[0].key).not.toBe(`exit alpha 0 @${r.exit!.at}`);
  }, LIMIT);

  test.skipIf(!CAPS)("a red run that came up against headless.mem says so, with the cap and its peak: out-of-memory without a result, exited with one; nothing of one that did not", async () => {
    const c = config();
    c.headless.memMB = CAP_MB;
    await openHeadless(c, "hoards", opts(c, { prompt: "HOARD=1" }), deps());
    const r = await ended(c, "hoards"), said = expect.stringMatching(usedUp("headless.mem in vixtab.config.json"));
    expect([r.exit?.code !== 0, r.exit?.reason, r.exit?.memory, r.state, exitEvents(c, ["hoards"]).map((e) => e.line)]).toEqual([true, "out-of-memory", said, "out-of-memory", [`exit hoards ${r.exit?.code} out-of-memory`]]);
    expect(await eventsOnce(c.home, "hoards", (e) => e.type === "exit")).toContainEqual(expect.objectContaining({ type: "exit", reason: "out-of-memory", memory: said }));
    for (const [name, prompt, memory] of [["red", "EXIT=1", undefined], ...(GOES_ON ? [["asks", "ASKS=1 EXIT=1", said] as const] : [])] as const) {
      await openHeadless(c, name, opts(c, { prompt }), deps());
      const x = await ended(c, name);
      expect([x.exit?.code, x.exit?.reason, x.exit?.memory, exitEvents(c, [name]).map((e) => e.line)]).toEqual([1, "exited", memory, [`exit ${name} 1`]]);
    }
  }, LIMIT);

  test.skipIf(!IS_WIN)("a claude that crashed: 139, and supervisor.log names the crash", async () => {
    const c = config();
    await openHeadless(c, "crash", opts(c, { prompt: "CRASH=1" }), deps());
    expect((await ended(c, "crash")).exit).toEqual(expect.objectContaining({ code: 139, reason: "exited" }));
    expect(readFileSync(join(runOf(c, "crash")!.dir, "supervisor.log"), "utf8").trim()).toMatch(/^vixtab: \S+ ended with 0xC0000005 \(.+\): exit 139$/);
  }, LIMIT);

  test("a second run of a name that is alive exits 5 (with its line, existing=yes); a run that fails at once exits 3", async () => {
    const c = config();
    await openHeadless(c, "beta", opts(c, { prompt: "SLEEP=60000" }), deps());
    track(runOf(c, "beta"));
    const p = await printed(() => openHeadless(c, "beta", opts(c, { prompt: "x" }), deps()));
    expect(p).toEqual({ code: 5, out: [expect.stringMatching(/^session=\S+ name=beta pid=\d+ .* existing=yes$/)] });
    expect((await stopRun(runOf(c, "beta")!))?.reason).toBe("closed");
    expect(exitEvents(c, ["beta"]).map((e) => e.line)).toEqual([expect.stringMatching(/^exit beta -?\d+ closed$/)]);
    const e = await openHeadless(c, "gamma", opts(c, { prompt: "FAIL=1 EXIT=7" }), deps()).catch((x) => x);
    expect([e.code, /ended at once \(exited 7;/.test(e.message), /fake claude: refused to start/.test(e.message)]).toEqual([3, true, true]);
    expect(await code(openHeadless(c, "delta", opts(c), deps()))).toBe(2); // neither a ticket nor --prompt
  }, LIMIT);

  test("the gate: headless.max runs alive refuse the next one (exit 6); the tabs' gate applies too", async () => {
    const c = config(1);
    await openHeadless(c, "one", opts(c, { prompt: "SLEEP=60000" }), deps());
    track(runOf(c, "one"));
    const e = await openHeadless(c, "two", opts(c, { prompt: "x" }), deps()).catch((x) => x);
    expect([e.code, /headless runs 1 ≥ max 1/.test(e.message)]).toEqual([6, true]);
    expect((await headlessGate(c, "TS-one", deps().gate)).missing).toEqual([]); // a label does not count against itself
    const u = await openHeadless(config(), "three", opts(c, { prompt: "x" }), deps(["usage: 5-hour session 97% ≥ 96%"])).catch((x) => x);
    expect([u.code, /usage: 5-hour session/.test(u.message)]).toEqual([6, true]);
    await stopRun(runOf(c, "one")!);
    expect(await code(openHeadless(c, "two", opts(c, { prompt: "EXIT=0" }), deps()))).toBe(0); // room again
    await ended(c, "two");
  }, LIMIT);

  test("--max-minutes stops a run that sleeps", async () => {
    const c = config();
    const t = Date.now();
    // 6 s: the run must report its session before the limit stops it, and a loaded machine starts the fake claude slowly.
    await openHeadless(c, "slow", opts(c, { prompt: "SLEEP=60000", maxMinutes: 0.1 }), deps());
    track(runOf(c, "slow"));
    const r = await ended(c, "slow");
    expect([r.exit?.reason, r.state]).toEqual(["max-minutes", "stopped (max-minutes)"]);
    expect(alive(r.pid!)).toBe(false);
    expect(Date.now() - t).toBeLessThan(20_000);
  }, LIMIT);

  test("session close stops the recorded pid and what it started, and nothing else", async () => {
    const c = config();
    const other = Bun.spawn([fake], { stdin: new TextEncoder().encode("SLEEP=60000"), stdout: "ignore", stderr: "ignore" });
    started.push(other.pid);
    await openHeadless(c, "busy", opts(c, { prompt: "CHILD=1 SLEEP=60000" }), deps());
    const r = runOf(c, "busy")!;
    track(r);
    let child = 0;
    for (let i = 0; i < 100 && !child; i++, await sleep(100)) child = streamOf(c, "busy").find((l) => l.type === "child")?.pid ?? 0;
    started.push(child);
    expect([alive(r.pid!), alive(child)]).toEqual([true, true]);
    const end = await stopRun(r);
    expect(end?.reason).toBe("closed");
    expect([alive(r.pid!), alive(child), alive(other.pid)]).toEqual([false, false, true]);
    expect(readRun(r.dir)?.state).toBe("closed");
    other.kill();
  }, LIMIT);
});

describe("resume", () => {
  test("session resume: claude -p --resume <session id> as the next run, with the model and limits of the run it continues", async () => {
    const c = config();
    expect(await code(resumeHeadless(c, "rho", "go on", "resume", opts(c), deps()))).toBe(2); // no run yet
    await openHeadless(c, "rho", opts(c, { prompt: "SLEEP=60000", model: "fake-model", maxTurns: 5 }), deps());
    track(runOf(c, "rho"));
    const p = await printed(() => resumeHeadless(c, "rho", "go on", "resume", opts(c), deps()));
    expect([p.code, p.out[0]]).toEqual([5, expect.stringMatching(/ existing=yes$/)]); // alive: not resumed
    await stopRun(runOf(c, "rho")!);
    const first = runOf(c, "rho")!;
    const out = await resumeHeadless(c, "rho", "go on EXIT=0\n", "resume", opts(c), deps());
    expect(out[0]).toMatch(new RegExp(`^session=${first.sessionId} name=rho pid=\\d+ label=TS-rho mode=headless model=fake-model run=2 resumed=resume dir=\\S+$`));
    const r = await ended(c, "rho", 2);
    expect([r.run, r.exit?.code, r.meta.why, r.meta.resumes, r.sessionId]).toEqual([2, 0, "resume", first.sessionId, first.sessionId]);
    const init = streamOf(c, "rho", 2)[0];
    expect(init.args.slice(0, 5)).toEqual(["-p", "--resume", first.sessionId, "--output-format", "stream-json"]);
    expect(init.args).not.toContain("--session-id"); // the same session goes on
    expect(init.args.join(" ")).toContain("-n TS-rho --model fake-model --max-turns 5");
    expect([init.prompt, init.headless]).toEqual(["go on EXIT=0\n", "1"]);
    // The fake's argv log: the first run with --session-id, the resume with --resume, one session id.
    expect(argvOf(first.sessionId!).map((a) => a[1])).toEqual(["--output-format", "--resume"]);
  }, LIMIT);

  test("the usage limit: one wait and one resume by itself; stopping at the limit again is failed usage", async () => {
    // The supervisors read no login of this machine (the usage is unknown, claude's reset time has passed) and ask no window.
    const saved = { claude: process.env.CLAUDE_CONFIG_DIR, cache: process.env.VIXTAB_CACHE_DIR };
    process.env.CLAUDE_CONFIG_DIR = join(root, "claude-none");
    process.env.VIXTAB_CACHE_DIR = join(root, "cache");
    try {
      const c = config();
      await openHeadless(c, "u1", opts(c, { prompt: "USAGE=1", gate: false }), deps());
      const one = await exited(c, "u1", 1);
      expect([one.exit?.reason, one.exit?.resumedAs, one.exit?.usage, one.state]).toEqual(["usage", 2, expect.stringMatching(/^Claude AI usage limit reached\|\d+$/), "usage limit (resumed as run 2)"]);
      const two = await exited(c, "u1", 2);
      expect([two.exit?.reason, two.exit?.code, two.meta.why, two.meta.usageResumes, two.meta.resumes]).toEqual(["exited", 0, "usage", 1, one.sessionId]);
      expect(streamOf(c, "u1", 2)[0].args.slice(0, 3)).toEqual(["-p", "--resume", one.sessionId]);
      expect(streamOf(c, "u1", 2)[0].prompt).toMatch(/^You stopped at the Claude usage limit; it has reset now\./);
      const ev = await eventsOnce(c.home, "u1", (e) => e.type === "exit" && e.run === 2);
      expect(ev.map((e) => e.type), `the events of u1: ${JSON.stringify(ev)}`).toEqual(["session_started", "usage_wait", "session_started", "exit"]); // no exit for run 1
      expect(ev[2]).toMatchObject({ run: 2, resumed: "usage", session_id: one.sessionId });
      expect(exitEvents(c, ["u1"]).map((e) => e.line)).toEqual(["exit u1 0"]);

      await openHeadless(c, "u2", opts(c, { prompt: "USAGE=2", gate: false }), deps());
      const last = await exited(c, "u2", 2);
      expect([last.exit?.reason, last.exit?.code, last.state, !!last.exit?.usage]).toEqual(["failed", 1, "failed usage", true]);
      expect(exitEvents(c, ["u2"]).map((e) => e.line)).toEqual(["exit u2 1 failed usage"]);
      await sleep(1000);
      expect(runNumbers(runDir(c, "u2"))).toEqual([1, 2]); // resumed once only
      expect(lines(join(c.home, "events.jsonl")).filter((e) => e.id === "u2" && e.type === "usage_wait").length).toBe(1);
    } finally {
      for (const [k, v] of [["CLAUDE_CONFIG_DIR", saved.claude], ["VIXTAB_CACHE_DIR", saved.cache]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, LIMIT);
});

describe("pieces", () => {
  test("the init line's session id, the result line, the prompt of a ticket", () => {
    expect(initSessionId(`{"type":"system","subtype":"init","session_id":"s-1"}\n{"type":"assistant"}\n`)).toBe("s-1");
    expect(initSessionId(`{"type":"system","subtype":"init","sess`)).toBeNull();
    expect(lastResult(`{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":3}\n`)).toEqual({ subtype: "error_max_turns", isError: true, turns: 3, durationMs: undefined, costUsd: undefined });
    const c = config();
    const p = headlessPrompt(c, "T-001", "# T-001: Soup\n\nMake soup.\n", "Use stock.");
    expect(p).toMatch(/^Work on ticket T-001 with the vixtab-ticket skill \(board: .*\)\. You run headless[^\n]*\n\n# T-001: Soup\n\nMake soup\.\n\nUse stock\.\n$/);
  });

  test("a stop at the usage limit: from the result line, a rate_limit assistant line or stderr; never after a good end", () => {
    const j = (...o: object[]) => o.map((x) => JSON.stringify(x)).join("\n") + "\n";
    const old = j({ type: "assistant", message: { content: [{ type: "text", text: "x" }] } }, { type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached|1793234400" });
    expect(usageStop(old)).toEqual({ text: "Claude AI usage limit reached|1793234400", resetsAt: 1793234400000 });
    expect(usageStop(j({ type: "result", is_error: true, result: "5-hour limit reached ∙ resets 3pm" }))).toEqual({ text: "5-hour limit reached ∙ resets 3pm", resetsAt: null });
    const marked = j({ type: "assistant", error: "rate_limit", message: { content: [{ type: "text", text: "You've hit your limit · resets 9am" }] } }, { type: "result", is_error: true, result: "API error" });
    expect(usageStop(marked)?.text).toBe("You've hit your limit · resets 9am");
    // A good end whose text talks about the usage limit (a ticket about it) is not a stop, whatever stderr says.
    expect(usageStop(j({ type: "result", is_error: false, result: "I fixed the usage limit reached message" }), "usage limit reached")).toBeNull();
    expect(usageStop(j({ type: "result", is_error: true, result: "API Error: 500" }))).toBeNull();
    // An earlier conversation of the same stream does not count: only the last one.
    expect(usageStop(old + j({ type: "result", is_error: false, result: "done" }))).toBeNull();
    expect(usageStop("", "Error: Claude AI usage limit reached\n")?.text).toBe("Error: Claude AI usage limit reached");
    expect(usageStop("", "Error: something else\n")).toBeNull();
  });

  test("waitBelowLimit with a fake usage reading: sleeps to the reset, reads again, says why once", async () => {
    let t = Date.UTC(2026, 10, 26, 10, 0);
    const reset = t + 3_600_000;
    const reading = (percent: number): Usage => ({ at: t, account: "a", plan: "p", extra: null, limits: [{ kind: "session", label: "5-hour session", percent, resetsAt: reset }] });
    const readings = [reading(97), reading(12)], said: string[] = [], naps: number[] = [];
    const d = {
      now: () => t,
      sleep: async (ms: number) => {
        naps.push(ms);
        t += ms;
      },
      say: (l: string) => void said.push(l),
    };
    const line = await waitBelowLimit({ limit: 96, everyMs: 300_000, read: async () => readings.shift()!, ...d });
    expect(line).toMatch(/^below the limit \(96 %\): 5h 12 %/);
    expect(t).toBe(reset + 60_000); // a minute after the reset
    expect(said).toEqual([expect.stringMatching(/^waiting: 5-hour session 97 % ≥ 96 %/)]);
    expect(naps.every((ms) => ms <= 300_000)).toBe(true);
    // Unknown usage, but the reset claude reported has passed: done at once.
    const unknown = async (): Promise<Usage> => {
      throw new VixError("no login", 3);
    };
    expect(await waitBelowLimit({ limit: 96, everyMs: 300_000, read: unknown, seed: [t - 1000], ...d })).toMatch(/^below the limit: .* \(usage unknown now: no login\)$/);
    // A stop request ends the wait.
    let asks = 0;
    expect(await waitBelowLimit({ limit: 96, everyMs: 300_000, read: unknown, seed: [t + 3_600_000], stopped: () => ++asks > 3, ...d })).toBeNull();
  });

  test("the prompts of resumes; the last session is headless unless a tab with its label opened since", () => {
    const c = config();
    expect(resumePrompt(c, "T-001", "answer", { answer: "Tomato.", question: 2 })).toBe("The answer to your question #2 on ticket T-001 (vixtab ticket answer):\n\nTomato.\n\nContinue the ticket with the vixtab-ticket skill.\n");
    expect(resumePrompt(c, "T-001", "takeover", { worktree: "/w/wt-T-001" })).toMatch(/^The claim of ticket T-001 was taken over for you .* do not claim it again\. .* in its worktree \/w\/wt-T-001 /);
    expect(resumePrompt(c, "T-001", "resume")).toMatch(/^Continue ticket T-001 with the vixtab-ticket skill where you stopped\. Answers to your questions: vixtab ticket show T-001 --questions\.\n$/);
    expect(resumePrompt(c, "notes", "resume")).toBe("Continue where you stopped.\n");
    const dir = join(runDir(c, "T-001"), "1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.json"), JSON.stringify({ name: "T-001", label: "TS-T-001", at: 1000, host: "h", cwd: c.repo }));
    writeFileSync(join(dir, "exit"), JSON.stringify({ code: 0, reason: "exited", at: 2000 }));
    const tab = (label: string, at: number): TabEvent => ({ ev: "open", at, label, sessionId: `s-${label}-${at}`, pid: 1, cwd: c.repo, window: 1, model: null });
    expect(lastSessionHeadless(c, "T-001", [])?.run).toBe(1);
    expect(lastSessionHeadless(c, "T-001", [tab("TS-T-001", 500), tab("TS-T-002", 5000)])?.run).toBe(1); // older, or another label
    expect(lastSessionHeadless(c, "T-001", [tab("TS-T-001", 5000)])).toBeNull(); // a tab took the ticket over
    expect(lastSessionHeadless(c, "T-009", [])).toBeNull();
    // ticket ask inside the run marks it (ticket answer resumes only a run that asked); outside a headless run it does not.
    markAsked("T-001", 2, { VIXTAB_HEADLESS_RUN: dir });
    expect(readRun(dir)?.asked).toBeNull();
    markAsked("T-001", 2, { VIXTAB_HEADLESS: "1", VIXTAB_HEADLESS_RUN: dir });
    expect(readRun(dir)?.asked).toMatchObject({ id: "T-001", question: 2 });
  });

  test("tabs lists the headless runs", () => {
    const now = Date.now();
    const o = buildOverview({
      now, sessions: [], windows: [], windowOf: () => 0, events: [], project: () => ({ repo: null, name: "p", ticket: () => null }), gate: null, loads: null,
      headless: [
        { label: "TS-T-001", name: "T-001", pid: 42, sessionId: "s", model: "sonnet", startedAt: now - 60_000, cwd: "/p", alive: true, state: "running", endedAt: null, ticket: null },
        { label: "TS-T-002", name: "T-002", pid: 43, sessionId: "t", model: null, startedAt: now - 120_000, cwd: "/p", alive: false, state: "exited 0", endedAt: now, ticket: null },
      ],
    });
    expect(o.summary.text).toContain("1 headless");
    const text = formatOverview(o);
    expect(text).toContain("Headless runs of this project (1 running):");
    expect(text).toMatch(/TS-T-001\s+running 1m\s+pid 42/);
    expect(text).toMatch(/TS-T-002\s+exited 0 /);
  });
});

// Through the CLI, in a throwaway repository with a board: a ticket's run gets the ticket as its prompt, `vixtab wait` reports
// its end; a run that asks is resumed by ticket answer, session resume and claim --takeover.
describe("cli", () => {
  const cli = join(import.meta.dir, "..", "src", "cli.ts");
  writeFileSync(join(root, "empty.gitconfig"), "");
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1", CLAUDE_CONFIG_DIR: join(root, "claude"),
    VIXTAB_PREFS: join(root, "prefs", "config.json"), VIXTAB_CLAUDE_BIN: fake, VIXTAB_USAGE_LIMIT: "100", VIXTAB_CACHE_DIR: join(root, "cache-cli"),
    FAKE_VIXTAB: JSON.stringify([process.execPath, cli]),
  };
  delete env.VIXTAB_HOME;
  delete env.VIXTAB_REPO;
  delete env.VIXTAB_HEADLESS; // the tests may run inside a headless run
  const sh = (cmd: string[], cwd: string, more: Record<string, string> = {}) => {
    const r = Bun.spawnSync(cmd, { cwd, env: { ...env, ...more }, stdout: "pipe", stderr: "pipe" });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const git = gitWith({ env });
  const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
  /** A project with a remote and a board: <root>/<name>/project, its home project.vixtab beside it. */
  const project = (name: string) => {
    const dir = join(root, name), P = join(dir, "project");
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
    git(dir, "clone", "-q", "origin.git", "project");
    git(P, "checkout", "-q", "-B", "main");
    git(P, "config", "user.name", "Test");
    git(P, "config", "user.email", "test@example.invalid");
    writeFileSync(join(P, "README.md"), "# Demo\n");
    git(P, "add", "README.md");
    git(P, "commit", "-q", "-m", "initial");
    git(P, "push", "-q", "-u", "origin", "main");
    expect(vt(P, "init").code).toBe(0);
    return P;
  };
  /** Run `run` of T-001 in project P once it has ended. */
  const runEnded = async (P: string, run: number) => {
    const dir = join(`${P}.vixtab`, "headless", "T-001", String(run));
    for (let i = 0; i < 300; i++, await sleep(100)) {
      const r = readRun(dir);
      if (r?.exit && !r.alive) return r;
    }
    throw new Error(`run ${run} of T-001 did not end: ${readRun(dir)?.state ?? "none"}`);
  };
  const statusOf = (P: string) => /- \*\*Status:\*\* (\S+ \S+)/.exec(vt(P, "ticket", "show", "T-001").out)?.[1];

  test("session open --headless T-001, then wait prints exit T-001 0; list and count show the run", async () => {
    const P = project("cli");
    expect(vt(P, "ticket", "new", "Soup", "--model", "fake-sonnet").code).toBe(0);
    const o = vt(P, "session", "open", "T-001", "--headless", "--no-gate", "--prompt", "EXIT=0");
    expect(o.code).toBe(0);
    expect(o.out).toMatch(/^session=\S+ name=T-001 pid=\d+ label=PRO-T-001 mode=headless model=fake-sonnet run=1 dir=\S+$/m);
    const w = vt(P, "wait", "--no-rebase", "--every", "5", "T-001");
    expect([w.code, w.out.trim()]).toEqual([0, "exit T-001 0"]);
    const init = JSON.parse(readFileSync(join(`${P}.vixtab`, "headless", "T-001", "1", "stream.jsonl"), "utf8").split("\n")[0]);
    expect(init.prompt).toMatch(/^Work on ticket T-001 with the vixtab-ticket skill[\s\S]*# T-001: Soup[\s\S]*\n\nEXIT=0\n$/);
    // vixtab events: session_started (mode headless) and exit, in that order (wait reads the exit file, written just before).
    const events = await eventsOnce(`${P}.vixtab`, "T-001", (e) => e.type === "exit");
    expect(events.map((e) => [e.type, e.mode ?? e.code]), `the events of T-001: ${JSON.stringify(events)}`).toEqual([["session_started", "headless"], ["exit", 0]]);
    expect(events[1]).toMatchObject({ reason: "exited", label: "PRO-T-001", session_id: events[0].session_id });
    expect(vt(P, "session", "list").out).toMatch(/PRO-T-001 .* headless exited 0 run=1 model=fake-sonnet started=/);
    expect(vt(P, "session", "count").out).toMatch(/^headless runs: 0\/2$/m);
    expect(vt(P, "session", "open", "T-001", "--max-turns", "3").code).toBe(2); // --max-turns goes with --headless
  }, LIMIT);

  test("a run asks and exits (❓ ASK); ticket answer resumes it with --resume (⏳ DOING); session resume and claim --takeover too", async () => {
    const P = project("cli2");
    expect(vt(P, "ticket", "new", "Soup").code).toBe(0);
    expect(vt(P, "ticket", "claim", "T-001", "--as", "PRO-T-001").code).toBe(0); // what the session does first
    expect(vt(P, "session", "open", "T-001", "--headless", "--no-gate", "--prompt", "ASK=T-001").code).toBe(0);
    const one = await runEnded(P, 1);
    const asked = lines(join(one.dir, "stream.jsonl")).find((l) => l.type === "ask");
    expect([asked?.code, /question #1 recorded, status ❓ ASK\. You run headless: end your turn now/.test(asked?.out ?? "")]).toEqual([0, true]);
    expect(statusOf(P)).toBe("❓ ASK");

    const a = vt(P, "ticket", "answer", "T-001", "Tomato.");
    expect(a.code).toBe(0);
    expect(a.out).toContain("T-001: answer recorded, status ⏳ DOING.");
    expect(a.out).toMatch(new RegExp(`^session=${one.sessionId} name=T-001 pid=\\d+ label=PRO-T-001 mode=headless model=default run=2 resumed=answer dir=\\S+$`, "m"));
    expect(statusOf(P)).toBe("⏳ DOING");
    const two = await runEnded(P, 2);
    const init2 = lines(join(two.dir, "stream.jsonl"))[0];
    expect(init2.args.slice(0, 3)).toEqual(["-p", "--resume", one.sessionId]);
    expect(init2.prompt).toBe("The answer to your question #1 on ticket T-001 (vixtab ticket answer):\n\nTomato.\n\nContinue the ticket with the vixtab-ticket skill.\n");
    expect(argvOf(one.sessionId!).map((x) => x.slice(0, 2).join(" "))).toEqual(["-p --output-format", "-p --resume"]);
    // Run 2 did not ask: another answer is only recorded.
    const more = vt(P, "ticket", "answer", "T-001", "More salt.");
    expect([more.code, more.out.includes("session=")]).toEqual([0, false]);
    expect(runNumbers(join(`${P}.vixtab`, "headless", "T-001"))).toEqual([1, 2]);

    const r = vt(P, "session", "resume", "T-001", "--prompt", "EXIT=0");
    expect([r.code, /run=3 resumed=resume dir=/.test(r.out)]).toEqual([0, true]);
    expect(lines(join((await runEnded(P, 3)).dir, "stream.jsonl"))[0].prompt).toBe("EXIT=0\n");
    expect(vt(P, "session", "resume", "T-002").code).toBe(2); // never ran headless

    // claim --takeover with --as (a session that continues the ticket itself) or inside a headless run: the claim alone.
    const own = vt(P, "ticket", "claim", "T-001", "--takeover", "--as", "PRO-T-001b");
    expect([own.code, own.out.includes("session=")]).toEqual([0, false]);
    expect(sh([process.execPath, cli, "ticket", "claim", "T-001", "--takeover"], P, { VIXTAB_HEADLESS: "1" }).out).not.toContain("session=");
    const t = vt(P, "ticket", "claim", "T-001", "--takeover");
    expect(t.code).toBe(0);
    expect(t.out).toMatch(/^Took over T-001 for T-001\.$/m);
    expect(t.out).toMatch(/^  resume   : the ticket's last session was headless \(run 3, exited 0\)/m);
    expect(t.out).toMatch(/run=4 resumed=takeover dir=/);
    const four = await runEnded(P, 4);
    expect(lines(join(four.dir, "stream.jsonl"))[0].prompt).toMatch(/^The claim of ticket T-001 was taken over for you/);
    expect(runNumbers(join(`${P}.vixtab`, "headless", "T-001"))).toEqual([1, 2, 3, 4]);
  }, LIMIT);
});
