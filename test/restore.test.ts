// session restore: after VS Code or the machine restarted, the tabs are there again but their Claude processes are not. Which conversation of a label was
// used last; what is closed and opened, and what is left alone; that VixTab says so where it cannot tell.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { type OpenDeps, type OpenOptions, type WindowIO, chooseWindow, inWork, openMany, openOne, restoreOne, without } from "../src/commands/session.ts";
import { projectDir, transcriptPath, type SessionEntry } from "../src/core/claude.ts";
import type { Config } from "../src/core/config.ts";
import { type Conversation, conversationsOf, runningAs, titleOf, usedLast } from "../src/core/conversations.ts";
import { readEvents } from "../src/core/events.ts";
import { handoverDir } from "../src/core/handover.ts";
import { runDir } from "../src/core/headless-runs.ts";
import type { TabEvent } from "../src/core/tabs.ts";
import { VixError } from "../src/core/util.ts";
import { gitWith } from "./git.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-restore-"));
const saved = { VIXTAB_MACHINE_LOCKS: process.env.VIXTAB_MACHINE_LOCKS, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
beforeAll(() => void Object.assign(process.env, { VIXTAB_MACHINE_LOCKS: join(root, "machine-locks"), CLAUDE_CONFIG_DIR: join(root, "claude") }));
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  try { rmSync(root, { recursive: true, force: true }); } catch { /* a file still open on Windows: tmp is cleaned later */ }
});

const config = (): Config => {
  const home = mkdtempSync(join(root, "home-"));
  return {
    repo: home, home, locks: join(home, "locks"), prefix: "T-", digits: 3, sessionPrefix: "TS", board: "tickets", remote: "origin", branch: "main",
    sessions: { max: 0, minFreeRamMB: 0, maxRam: null, maxSwapMB: 0, maxCommit: 1, maxCpu: 1, reserveMB: 1024 },
    tabs: { mode: "auto", inWindowMax: null, columnsMax: 3, perWindowMax: null }, headless: { max: 2 },
  } as unknown as Config;
};
const opts = (c: Config, o: Partial<OpenOptions> = {}): OpenOptions => ({
  cwd: c.repo, model: undefined, focus: false, here: false, trust: false, gate: true, waitMs: 10_000, gateWaitMs: 0, gatePollMs: 50, timings: false, say: () => {}, ...o,
});
const MIN = 60_000, now = Date.now();
const iso = (t: number) => new Date(t).toISOString();
const titleLine = (title: string) => JSON.stringify({ type: "custom-title", customTitle: title });
/** A transcript: a prompt and an answer at `at`, then the title, as Claude Code leaves it after a turn. `mtime`: when it was written to last. */
function talk(cwd: string, title: string, at: number, o: { id?: string; model?: string; more?: string[]; mtime?: number } = {}): string {
  const id = o.id ?? crypto.randomUUID(), file = transcriptPath(cwd, id);
  mkdirSync(projectDir(cwd), { recursive: true });
  const lines = [titleLine(title), JSON.stringify({ type: "user", timestamp: iso(at - 1000) }), JSON.stringify({ type: "assistant", timestamp: iso(at), message: { model: o.model ?? "claude-opus-5-6" } })];
  writeFileSync(file, [...lines, ...(o.more ?? []), titleLine(title), '{"type":"last-prompt"}'].join("\n") + "\n");
  if (o.mtime) utimesSync(file, o.mtime / 1000, o.mtime / 1000);
  return id;
}

describe("the conversation that was used last", () => {
  const con = (id: string, born: number, used: number, talks = true): Conversation => ({ id, title: "TS-T-001", born, used, model: null, talks });
  const last = (...all: Conversation[]) => usedLast(all).map((x) => x.id).sort().join(" ");
  test("is told by when it began and when it was used; two used side by side are both named", () => {
    const cases: [string, string, Conversation[]][] = [
      ["1 conversation", "a", [con("a", 0, 10)]],
      ["opened anew after the first ended", "b", [con("a", 0, 10), con("b", 20, 30)]],
      ["a chain of 3, in any order", "c", [con("c", 40, 50), con("a", 0, 10), con("b", 20, 30)]],
      ["a fork that holds the same messages and nothing new", "b", [con("a", 0, 10), con("b", 20, 10)]],
      ["a copy without the error that ended the first (another account)", "b", [con("a", 0, 12), con("b", 20, 10)]],
      ["both used after the second began", "a b", [con("a", 0, 40), con("b", 20, 30)]],
      ["the newer one was used last, the older one meanwhile too", "a b", [con("a", 0, 30), con("b", 20, 40)]],
      ["a newer one that replaces both", "c", [con("a", 0, 40), con("b", 20, 30), con("c", 50, 60)]],
      ["a folder that was copied: every file is younger than its messages, the later message counts", "b", [con("a", 100, 10), con("b", 101, 30)]],
      ["the same folder, copied in another order", "b", [con("a", 101, 10), con("b", 100, 30)]],
      ["one without a message does not count", "a", [con("a", 0, 10), con("b", 20, 0, false)]],
      ["none", "", [con("b", 20, 0, false)]],
    ];
    expect(cases.map(([what, , all]) => [what, last(...all)])).toEqual(cases.map(([what, want]) => [what, want]));
  });

  test("is read from the end of the transcripts: title, last message, the model of the last real answer", () => {
    const cwd = join(root, "reads"), error = JSON.stringify({ type: "assistant", timestamp: iso(now - MIN), message: { model: "<synthetic>" } });
    const long = JSON.stringify({ type: "progress", text: '{"type":"custom-title","customTitle":"not this"} '.repeat(20_000) }); // longer than a piece that is read
    const a = talk(cwd, "TS-T-001", now - 5 * MIN, { model: "claude-sonnet-5-6", more: [error] });
    const b = talk(cwd, "TS-T-001 (fork)", now - 4 * MIN, { more: [long] });
    talk(cwd, "TS-T-0011", now), talk(cwd, "TS-T-002", now);
    const empty = crypto.randomUUID();
    writeFileSync(transcriptPath(cwd, empty), titleLine("TS-T-001") + "\n");
    const all = conversationsOf("TS-T-001", cwd, null), by = (id: string) => all.find((x) => x.id === id);
    expect(all.map((x) => x.id).sort()).toEqual([a, b, empty].sort());
    expect(by(a)).toMatchObject({ used: now - MIN, model: "claude-sonnet-5-6", talks: true });
    expect(by(b)).toMatchObject({ title: "TS-T-001 (fork)", used: now - 4 * MIN, model: "claude-opus-5-6", talks: true });
    expect(by(empty)).toMatchObject({ used: 0, talks: false });
    expect(by(a)!.born).toBeGreaterThan(now - MIN); // when its file was made, not when its first message was
    // Renamed since: the title that was given last counts.
    const c = talk(cwd, "TS-T-003", now, { more: [titleLine("notes")] });
    writeFileSync(transcriptPath(cwd, c), readFileSync(transcriptPath(cwd, c), "utf8") + titleLine("other") + "\n");
    expect(titleOf(transcriptPath(cwd, c))).toBe("other");
    expect(titleOf(join(root, "nothing.jsonl"))).toBeNull();
    // What was not written to since VixTab opened a tab of that label is older than that tab's own conversation, which counts however old it is.
    const old = talk(cwd, "TS-T-004", now - 90 * MIN, { mtime: now - 80 * MIN }), own = talk(cwd, "TS-T-004", now - 70 * MIN, { mtime: now - 65 * MIN });
    expect(conversationsOf("TS-T-004", cwd, { at: now - 60 * MIN, sessionId: own }).map((x) => x.id)).toEqual([own]);
    expect(conversationsOf("TS-T-004", cwd, null).map((x) => x.id).sort()).toEqual([old, own].sort());
    expect(conversationsOf("TS-T-001", join(root, "never"), null)).toEqual([]);
  });

  test("a session runs under a label by its name, by its id, or by the title of its transcript; a number that another program has now is no session", () => {
    const c = config(), titled = talk(c.repo, "TS-T-001", now), other = crypto.randomUUID();
    const e = (o: Partial<SessionEntry>): SessionEntry => ({ pid: process.pid, sessionId: other, cwd: c.repo, name: "home-4b", ...o });
    const runs = (o: Partial<SessionEntry>, ids?: string[]) => runningAs(c, "TS-T-001", [e(o)], ids).length;
    expect([runs({}), runs({ name: "TS-T-001 (fork)" }), runs({}, [other]), runs({ sessionId: titled })]).toEqual([0, 1, 1, 1]);
    expect(runs({ name: "TS-T-001", cwd: join(root, "another-project") })).toBe(0);
    expect(runs({ name: "TS-T-001", pid: 0x7ffffff0 })).toBe(0);
    expect(runs({ name: "TS-T-001", startedAt: Date.now() })).toBe(1);
    expect(runs({ name: "TS-T-001", startedAt: now - 7 * 24 * 60 * MIN })).toBe(0); // this process started long after that session did
  });
});

/** A window (100) of the project. `tabs`: how many of its tabs have the label; what it is told and what is logged, in order. */
function fakes(c: Config, o: { tabs?: number; windows?: number[]; ours?: boolean; missing?: string[]; live?: Partial<SessionEntry>[]; liveLater?: Partial<SessionEntry>[]; history?: TabEvent[] } = {}) {
  const did: string[] = [], logged: TabEvent[] = [], entry = (e: Partial<SessionEntry>): SessionEntry => ({ pid: process.pid, sessionId: crypto.randomUUID(), cwd: c.repo, entrypoint: "claude-vscode", ...e });
  let tabs = o.tabs ?? 1, live = (o.live ?? []).map(entry);
  const d: OpenDeps = {
    holders: async () => o.windows ?? (tabs ? [100] : []),
    choose: async (_c, _cwd, _here, _only, leaving) => (did.push(`choose${leaving ? ` leaving ${leaving}` : ""}`), { win: 200, stack: true, max: 6 }),
    create: async () => { throw new Error("a restore creates no session"); },
    send: async (action, a, _ms, win) => {
      did.push(`${action} ${a.session ?? a.label} in ${win}`);
      if (action === "close") return tabs === 1 ? (tabs--, { closed: true, matches: 1 }) : { closed: false, matches: tabs };
      live.push(entry({ sessionId: String(a.session), name: String(a.label) }));
      return { column: 2, labeled: true };
    },
    registry: () => live,
    gate: async () => {
      did.push("gate");
      if (o.liveLater) live = o.liveLater.map(entry);
      return { line: "test-gate", missing: o.missing ?? [] };
    },
    log: (e) => logged.push(e), inWindow: () => true, history: () => o.history ?? [], ofProject: () => o.ours ?? true,
  };
  return { d, did, logged };
}
const failed = async (p: Promise<unknown>) => {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(VixError);
  return { code: e.code as number, message: e.message as string };
};
const printed = async <T,>(f: () => Promise<T>) => {
  const out: string[] = [], err: string[] = [], { log, error } = console;
  Object.assign(console, { log: (s: string) => out.push(s), error: (s: string) => err.push(s) });
  try {
    return { r: await f(), out, err };
  } finally {
    Object.assign(console, { log, error });
  }
};

describe("a restore", () => {
  const opened = (c: Config, sessionId: string, at = now - 60 * MIN): TabEvent => ({ ev: "open", at, label: "TS-T-001", sessionId, pid: 1, cwd: c.repo, window: 100, model: null });

  test("closes the tab without a process once the gate is open and a place is found, then opens the conversation that was used last: no new session, no turn", async () => {
    const c = config(), first = talk(c.repo, "TS-T-001", now - 30 * MIN);
    await Bun.sleep(20); // the copy's file is made later
    const copy = talk(c.repo, "TS-T-001", now - 30 * MIN, { model: "claude-sonnet-5-6" });
    const f = fakes(c, { history: [opened(c, first)] });
    const out = await restoreOne(c, "T-001", opts(c), f.d);
    expect(f.did).toEqual(["gate", "choose leaving 100", "close TS-T-001 in 100", `open ${copy} in 200`]);
    expect(out).toEqual([expect.stringMatching(new RegExp(`^session=${copy} name=TS-T-001 pid=${process.pid} label=TS-T-001 .* window=200 stacked model=claude-sonnet-5-6$`))]);
    expect(f.logged.map((e) => [e.ev, "sessionId" in e && e.sessionId])).toEqual([["close", first], ["open", copy]]);
    expect(readEvents(c.home)).toEqual([expect.objectContaining({ type: "session_started", id: "T-001", session_id: copy, resumed: "restore" })]);
  });

  test("without a tab only opens it", async () => {
    const c = config(), id = talk(c.repo, "TS-T-001 (fork)", now), f = fakes(c, { tabs: 0 });
    await restoreOne(c, "T-001", opts(c), f.d);
    expect(f.did).toEqual(["gate", "choose", `open ${id} in 200`]);
  });

  test("leaves a session that runs alone, wherever it does and whatever its id; its line says what it has now", async () => {
    const c = config(), first = talk(c.repo, "TS-T-001", now - 30 * MIN);
    // The 2nd one is a fork that has not written its transcript yet.
    for (const live of [{ sessionId: first }, { name: "TS-T-001 (fork)" }, { sessionId: first, entrypoint: "cli" }]) {
      const f = fakes(c, { live: [live] }), out = await restoreOne(c, "T-001", opts(c), f.d);
      expect(out).toEqual([expect.stringMatching(new RegExp(`^session=\\S+ name=TS-T-001.* pid=${process.pid} label=TS-T-001 .* existing=yes$`))]);
      if (live.name) expect(out[0]).toContain(" name=TS-T-001 (fork) pid=");
      expect(f.did).toEqual([]);
    }
  });

  test("a session that runs on an older conversation is named with the one used last, and left", async () => {
    const c = config(), older = talk(c.repo, "TS-T-001", now - 30 * MIN), newer = talk(c.repo, "TS-T-001", now);
    const f = fakes(c, { live: [{ sessionId: older }] }), { r, out } = await printed(() => failed(restoreOne(c, "T-001", opts(c), f.d)));
    expect(r.code).toBe(5);
    expect(r.message).toMatch(new RegExp(`runs on an older conversation \\(session=${older}\\); the one that was used last is session=${newer} .*session close T-001 ${process.pid}\\), then vixtab session restore T-001`));
    expect([out.length, f.did]).toEqual([1, []]);
  });

  test("two conversations used side by side are named, and none is opened; --session says which", async () => {
    const c = config(), a = talk(c.repo, "TS-T-001", Date.now() + MIN), b = talk(c.repo, "TS-T-001", Date.now() + 2 * MIN), f = fakes(c);
    const r = await failed(restoreOne(c, "T-001", opts(c), f.d));
    expect([r.code, r.message.includes(a), r.message.includes(b), r.message.endsWith("vixtab session restore T-001 --session <id>")]).toEqual([5, true, true, true]);
    expect(f.did).toEqual([]);
    expect((await failed(restoreOne(c, "T-001", opts(c), f.d, crypto.randomUUID()))).code).toBe(2);
    await restoreOne(c, "T-001", opts(c), f.d, a);
    expect(f.did.at(-1)).toBe(`open ${a} in 200`);
  });

  test("nothing to resume: it says what helps", async () => {
    const c = config(), none = await failed(restoreOne(c, "T-001", opts(c), fakes(c, { tabs: 0 }).d));
    expect([none.code, none.message]).toEqual([1, 'NOT RESTORED: no conversation is labeled "TS-T-001" on this machine. What helps: vixtab session open T-001, and tell it: Continue ticket T-001 with the vixtab-ticket skill (claim with --takeover)']);
    mkdirSync(projectDir(c.repo), { recursive: true });
    writeFileSync(transcriptPath(c.repo, crypto.randomUUID()), titleLine("TS-T-001") + "\n");
    const f = fakes(c), empty = await failed(restoreOne(c, "T-001", opts(c), f.d));
    expect([empty.code, f.did]).toEqual([1, []]);
    expect(empty.message).toMatch(/it holds no message, and its tab would show an empty one\. What helps: vixtab session close T-001, then vixtab session open T-001, /);
    const h = config(), id = talk(h.repo, "TS-T-001", now), dir = join(runDir(h, "T-001"), "1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.json"), JSON.stringify({ name: "T-001", label: "TS-T-001", cwd: h.repo, at: now, host: hostname(), sessionId: id }));
    writeFileSync(join(dir, "exit"), JSON.stringify({ code: 0, reason: "exited", at: now }));
    expect(await failed(restoreOne(h, "T-001", opts(h), fakes(h, { tabs: 0 }).d))).toEqual({ code: 1, message: "NOT RESTORED: the last session of T-001 ran headless: vixtab session resume T-001" });
  });

  test("closes nothing when the gate is closed, when several tabs have the label, or when the session started meanwhile", async () => {
    const c = config(), id = talk(c.repo, "TS-T-001", now);
    const cases: [string, Parameters<typeof fakes>[1], number, RegExp, string[]][] = [
      ["the gate is closed", { missing: ["CPU 95% > 85%"] }, 6, /CPU 95%/, ["gate"]],
      ["tabs in 2 windows", { windows: [100, 300] }, 5, /several tabs are labeled "TS-T-001" \(windows 100, 300\)/, []],
      ["2 tabs in 1 window", { tabs: 2 }, 5, /several tabs are labeled "TS-T-001" \(2 in window 100\)/, ["gate", "choose leaving 100", "close TS-T-001 in 100"]],
      ["started while it waited for the gate", { liveLater: [{ sessionId: id }] }, 5, new RegExp(`has started meanwhile \\(session=${id} pid=${process.pid}\\)`), ["gate", "choose leaving 100"]],
      ["the tab is another project's", { ours: false }, 5, /in another project/, []],
    ];
    for (const [what, o, code, message, did] of cases) {
      const f = fakes(c, o), r = await failed(restoreOne(c, "T-001", opts(c), f.d));
      expect([what, r.code, r.message, f.did]).toEqual([what, code, expect.stringMatching(message), did]);
      expect(f.logged).toEqual([]);
    }
  });

  test("session open of a label whose tab has no process names it; with a process it does not", async () => {
    const c = config(), id = talk(c.repo, "TS-T-001", now);
    const dead = await failed(openOne(c, "T-001", opts(c), fakes(c, { history: [opened(c, id), { ev: "gone", at: now, label: "TS-T-001", sessionId: id, status: null }] }).d));
    expect([dead.code, dead.message]).toEqual([5, expect.stringMatching(/already open \(window 100\), but no Claude process runs for it .*: vixtab session restore T-001 brings its conversation back$/)]);
    // The conversation in the tab has another id than the one it was opened with.
    const { r, out } = await printed(() => failed(openOne(c, "T-001", opts(c), fakes(c, { live: [{ name: "TS-T-001" }], history: [opened(c, id)] }).d)));
    expect([r.code, r.message, out]).toEqual([5, 'a Claude tab labeled "TS-T-001" is already open (window 100)', [expect.stringMatching(/ existing=yes$/)]]);
  });

  test("of several: a line for each, what was opened, what runs and what was not", async () => {
    const c = config();
    talk(c.repo, "TS-T-001", now), talk(c.repo, "TS-T-002", now);
    const f = fakes(c, { tabs: 0, live: [{ name: "TS-T-002" }] });
    const { r, out, err } = await printed(() => openMany(c, ["T-001", "T-002", "T-003"], opts(c), 1, (cc, n, o) => restoreOne(cc, n, o, f.d)));
    expect([r, out.length, out.at(-1)]).toEqual([1, 3, "batch: opened=T-001 running=T-002 not_opened=T-003"]);
    expect(err).toEqual([expect.stringMatching(/^T-003 \(exit 1\): NOT RESTORED: no conversation/)]);
  });
});

test("the place of the tab that goes is free for the one that comes: no new window for a restart that left all of them full", async () => {
  const c = config(), opened: number[] = [];
  const io: WindowIO = {
    base: () => ({ win: 100, pinned: false }), openTicketWindow: async () => (opened.push(900), 900),
    windows: () => [100, 200].map((pid) => ({ pid, folders: [c.repo], version: "1", at: "", kind: pid === 100 ? "main" : "tickets" })),
    tabs: async () => ({ n: 6, max: 6, layout: null }),
  };
  expect(await chooseWindow(c, c.repo, false, without(io, 200))).toEqual({ win: 200, stack: true, max: 6 });
  expect(opened).toEqual([]);
  expect((await chooseWindow(c, c.repo, false, io)).win).toBe(900);
});

const board = (c: Pick<Config, "home">, rows: [string, string][]) => {
  mkdirSync(join(c.home, "board"), { recursive: true });
  writeFileSync(join(c.home, "board", "README.md"), ["| Ticket | Title | After | Status |", "| --- | --- | --- | --- |", ...rows.map(([id, st]) => `| [${id}](${id}-x.md) | x | — | ${st} |`)].join("\n") + "\n");
};
test("without names: the tickets in work, those with a question and those that came back; not one handed over", () => {
  const c = config();
  board(c, [["T-001", "✅ DONE (a)"], ["T-002", "⏳ DOING (b)"], ["T-003", "❓ ASK (c)"], ["T-004", "☐ TODO"], ["T-005", "⏳ HANDED OVER (d)"], ["T-006", "⏳ RETURNED (e)"]]);
  mkdirSync(handoverDir(c), { recursive: true });
  writeFileSync(join(handoverDir(c), "T-005.json"), JSON.stringify({ v: 1, id: "T-005" }));
  expect(inWork(c)).toEqual(["T-002", "T-003", "T-006"]);
});

test("the command, with a window whose tabs have no process: open and wait name it, 1 restore brings the tickets back, a 2nd finds them running", async () => {
  // This test process plays the window's extension host, children of it the Claude processes of its tabs.
  const cache = join(root, "cache"), claude = process.env.CLAUDE_CONFIG_DIR!, repo = join(root, "project"), home = join(root, "project.vixtab");
  for (const d of [join(cache, "windows"), join(cache, "window-tabs"), join(cache, "commands"), join(claude, "sessions"), repo]) mkdirSync(d, { recursive: true });
  gitWith()(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "vixtab.config.json"), JSON.stringify({ sessionPrefix: "TS" }));
  board({ home }, [["T-001", "⏳ DOING (b)"], ["T-002", "❓ ASK (c)"], ["T-003", "✅ DONE (a)"]]);
  const at = iso(Date.now()), did: string[] = [], kids: Bun.Subprocess[] = [];
  let labels = ["orchestrator", "TS-T-001", "TS-T-002 (fork)"];
  const publish = () => writeFileSync(join(cache, "window-tabs", `${process.pid}.json`), JSON.stringify({ pid: process.pid, at, beat: Date.now(), maxTabs: 6, claude: labels.length, labels, layout: [{ column: 1, active: true, tabs: labels.map((label) => ({ label, claude: true, active: false })) }] }));
  writeFileSync(join(cache, "windows", `${process.pid}.json`), JSON.stringify({ pid: process.pid, folders: [repo], version: "test", at, kind: "main" }));
  publish();
  const one = talk(repo, "TS-T-001", now - 30 * MIN), two = talk(repo, "TS-T-002 (fork)", now - 20 * MIN);
  const opened = (label: string, sessionId: string, at: number, pid: number) => JSON.stringify({ ev: "open", at, label, sessionId, pid, cwd: repo, window: 1, model: null }) + "\n";
  // The process of T-002 had, a week ago, the number that this one has now.
  writeFileSync(join(cache, "tabs.jsonl"), opened("TS-T-001", one, now - 60 * MIN, 0x7ffffff0) + opened("TS-T-002", two, now - 7 * 24 * 60 * MIN, process.pid));
  const answer = (f: string) => {
    const file = join(cache, "commands", f), a = JSON.parse(readFileSync(file, "utf8"));
    rmSync(file);
    did.push(`${a.action} ${a.session ?? a.label}`);
    if (a.action === "close") labels = labels.filter((l) => !l.startsWith(a.label));
    else {
      const title = titleOf(transcriptPath(repo, a.session))!, p = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 600000)"], { stdio: ["ignore", "ignore", "ignore"] });
      kids.push(p), labels.push(title);
      writeFileSync(join(claude, "sessions", `${p.pid}.json`), JSON.stringify({ pid: p.pid, sessionId: a.session, cwd: repo, entrypoint: "claude-vscode", name: title, startedAt: Date.now() }));
    }
    publish();
    writeFileSync(file.replace(".cmd.json", ".result.json"), JSON.stringify({ ok: true, closed: true, matches: 1, column: 1, labeled: true }));
  };
  const window = setInterval(() => readdirSync(join(cache, "commands")).filter((f) => f.endsWith(".cmd.json")).forEach(answer), 50);
  const env: Record<string, string | undefined> = { ...process.env, VIXTAB_CACHE_DIR: cache, VIXTAB_ORCHESTRATOR_WINDOW: String(process.pid), VIXTAB_CLAUDE_BIN: join(root, "no-claude") };
  for (const k of ["VIXTAB_EXT_HOST_PID", "VIXTAB_HOME", "VIXTAB_HEADLESS"]) delete env[k];
  const vt = async (...argv: string[]) => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), ...argv], { cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    return { code: await p.exited, out: out.trim().split(/\r?\n/), err };
  };
  try {
    const open = await vt("session", "open", "T-001", "--no-gate");
    expect([open.code, open.err]).toEqual([5, expect.stringContaining("vixtab session restore T-001 brings its conversation back")]);
    expect((await vt("wait", "--no-rebase", "T-001:2147483632")).out).toEqual(["gone T-001 its conversation is still there: vixtab session restore T-001"]);
    expect((await vt("wait", "--no-rebase", `T-002:${process.pid}`)).out).toContain("gone T-002 its conversation is still there: vixtab session restore T-002");
    expect(did).toEqual([]);

    const r = await vt("session", "restore", "--no-gate");
    expect([r.code, r.err]).toEqual([0, ""]);
    expect(r.out).toHaveLength(3);
    for (const [id, name] of [[one, "TS-T-001"], [two, "TS-T-002 \\(fork\\)"]]) expect(r.out).toContainEqual(expect.stringMatching(new RegExp(`^session=${id} name=${name} pid=\\d+ label=TS-T-00\\d .* window=${process.pid} model=claude-opus-5-6$`)));
    expect(r.out.at(-1)).toBe("batch: opened=T-001,T-002 not_opened=");
    expect([...did].sort()).toEqual(["close TS-T-001", "close TS-T-002", `open ${one}`, `open ${two}`].sort());
    expect(did.indexOf("close TS-T-001")).toBeLessThan(did.indexOf(`open ${one}`));

    const again = await vt("session", "restore");
    expect([again.code, again.out.at(-1), again.out.filter((l) => l.endsWith(" existing=yes")).length]).toEqual([0, "batch: opened= running=T-001,T-002 not_opened=", 2]);
    expect(did).toHaveLength(4);
  } finally {
    clearInterval(window);
    for (const k of kids) k.kill();
    await Promise.all(kids.map((k) => k.exited));
  }
  expect(existsSync(join(home, "headless"))).toBe(false);
}, LIMIT);
