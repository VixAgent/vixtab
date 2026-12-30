// Machine-readable events (<home>/events.jsonl): seq from several processes, rotation, reading across it, and the ticket
// commands that write them, through the CLI in throwaway repositories.
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import { EVENTS_MAX_BYTES, EVENT_LINE_MAX, EventTail, emitEvent, eventsFile, oldEventsFile, readEvents } from "../src/core/events.ts";
import { gitWith } from "./git.ts";
import { LIMIT, STILL_MS } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-events-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cli = join(import.meta.dir, "..", "src", "cli.ts");
const eventsTs = join(import.meta.dir, "..", "src", "core", "events.ts");
writeFileSync(join(root, "empty.gitconfig"), "");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_PREFS: join(root, "prefs", "config.json"),
  VIXTAB_MERGE_HEAVY: "0", // merges start their tests without a heavy slot of the machine (merge-heavy.test.ts tests those)
};
for (const k of ["VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE"]) delete env[k];

const sh = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const git = gitWith({ env });
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
const home = () => {
  const h = mkdtempSync(join(root, "home-"));
  return { home: h, locks: join(h, "locks") };
};
/** `n` events as JSON lines with seq from..from+n-1, padded so the lines add up to about `bytes`. */
const filler = (from: number, bytes: number) => {
  const pad = "x".repeat(900), lines: string[] = [];
  for (let seq = from, size = 0; size < bytes; seq++) {
    const l = JSON.stringify({ seq, at: "2026-01-01T00:00:00Z", type: "exit", id: `F-${seq}`, pad }) + "\n";
    lines.push(l);
    size += l.length;
  }
  return lines.join("");
};

describe("append and read", () => {
  test("seq grows by 1; --since returns only later events; long fields are cut to one line of at most 16 KB", () => {
    const h = home();
    expect(readEvents(h.home)).toEqual([]);
    for (const id of ["T-001", "T-002", "T-003"]) expect(emitEvent(h, "claimed", id, { session: "S", seq: 99, at: "never" })?.seq).toBeGreaterThan(0);
    const all = readEvents(h.home);
    expect(all.map((e) => [e.seq, e.type, e.id, e.session])).toEqual([[1, "claimed", "T-001", "S"], [2, "claimed", "T-002", "S"], [3, "claimed", "T-003", "S"]]);
    expect(all[0].at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(readEvents(h.home, 1).map((e) => e.seq)).toEqual([2, 3]);
    expect(readEvents(h.home, 3)).toEqual([]);
    const big = emitEvent(h, "ask", "T-001", { text: "q".repeat(40_000) })!;
    const lines = readFileSync(eventsFile(h.home), "utf8").trimEnd().split("\n");
    expect(lines.length).toBe(4);
    expect(lines.every((l) => Buffer.byteLength(l) <= EVENT_LINE_MAX)).toBe(true);
    const last = JSON.parse(lines[3]);
    expect([last.seq, last.truncated, last.text.length]).toEqual([big.seq, true, 1001]);
  });

  test("a torn last line (a writer killed mid-write) is skipped, and the next seq follows the last whole event", () => {
    const h = home();
    emitEvent(h, "claimed", "T-001");
    appendFileSync(eventsFile(h.home), '{"seq":2,"at":"'); // no newline: the next event must not be glued to it
    expect(emitEvent(h, "done", "T-001")?.seq).toBe(2);
    expect(emitEvent(h, "released", "T-001")?.seq).toBe(3);
    expect(readEvents(h.home).map((e) => [e.seq, e.type])).toEqual([[1, "claimed"], [2, "done"], [3, "released"]]);
    expect(readFileSync(eventsFile(h.home), "utf8").split("\n").length).toBe(5); // 3 events, the torn line, the final newline
  });

  test("2 processes appending at once: valid JSON lines, unique seq 1…n", async () => {
    const h = home();
    const writer = join(root, "writer.ts");
    writeFileSync(
      writer,
      `import { emitEvent } from ${JSON.stringify(pathToFileURL(eventsTs).href)};\n` +
        `const [h, tag, n] = process.argv.slice(2);\n` +
        `for (let i = 0; i < Number(n); i++) if (!emitEvent({ home: h, locks: h + "/locks" }, "exit", tag + "-" + i, { code: i })) process.exit(1);\n`,
    );
    const ps = ["A", "B"].map((tag) => Bun.spawn([process.execPath, writer, h.home, tag, "60"], { stdout: "pipe", stderr: "pipe", env }));
    const codes = await Promise.all(ps.map((p) => p.exited));
    expect(codes).toEqual([0, 0]);
    const lines = readFileSync(eventsFile(h.home), "utf8").trimEnd().split("\n");
    expect(lines.length).toBe(120);
    const ev = lines.map((l) => JSON.parse(l));
    expect(ev.map((e) => e.seq)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
    for (const tag of ["A", "B"]) expect(ev.filter((e) => e.id.startsWith(`${tag}-`)).map((e) => e.code)).toEqual(Array.from({ length: 60 }, (_, i) => i));
  }, LIMIT);
});

describe("rotation at 10 MB", () => {
  test("the full file becomes events.1.jsonl; seq goes on; --since and a follower read across both files", () => {
    const h = home();
    writeFileSync(eventsFile(h.home), filler(1, EVENTS_MAX_BYTES));
    const n = readEvents(h.home).length;
    const follower = new EventTail(h.home, n - 1);
    expect(follower.poll().map((e) => e.seq)).toEqual([n]);
    expect(emitEvent(h, "claimed", "T-001")?.seq).toBe(n + 1);
    expect(existsSync(oldEventsFile(h.home))).toBe(true);
    expect(readFileSync(eventsFile(h.home), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l).seq)).toEqual([n + 1]);
    expect(readEvents(h.home, n - 2).map((e) => e.seq)).toEqual([n - 1, n, n + 1]);
    expect(follower.poll().map((e) => e.seq)).toEqual([n + 1]);
    // Rotated again between two polls: the follower reads the rest of the old file, then the new one.
    appendFileSync(eventsFile(h.home), filler(n + 2, EVENTS_MAX_BYTES));
    const m = readEvents(h.home, n).length + n + 1;
    expect(emitEvent(h, "done", "T-001")?.seq).toBe(m);
    const got = follower.poll().map((e) => e.seq);
    expect([got[0], got.at(-1), got.length]).toEqual([n + 2, m, m - n - 1]);
    // Only 1 old file is kept.
    expect(readEvents(h.home)[0].seq).toBe(n + 1);
  }, LIMIT);
});

/** <dir>/origin.git (bare) + <dir>/project with one commit on main, initialized with a private board. */
function project(name: string): string {
  const dir = join(root, name), P = join(dir, "project");
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(dir, "clone", "-q", "origin.git", "project");
  git(P, "checkout", "-q", "-B", "main");
  git(P, "config", "user.name", "Test");
  git(P, "config", "user.email", "test@example.invalid");
  writeFileSync(join(P, "README.md"), "# Demo\n");
  git(P, "add", "-A");
  git(P, "commit", "-q", "-m", "initial");
  git(P, "push", "-q", "-u", "origin", "main");
  expect(vt(P, "init").code).toBe(0);
  return P;
}

describe("ticket commands", () => {
  const P = project("cycle"), H = `${P}.vixtab`;
  const json = (...a: string[]) => vt(P, "events", "--json", ...a).out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

  test("claim → merge → done writes 3 lines in order; merged lists the commit as it is on main", () => {
    expect(vt(P, "ticket", "new", "First").code).toBe(0);
    expect(vt(P, "ticket", "claim", "T-001", "--as", "S1").code).toBe(0);
    const W = join(H, "wt-T-001");
    writeFileSync(join(W, "a.txt"), "a\n");
    git(W, "add", "a.txt");
    git(W, "commit", "-q", "-m", "add a");
    const m = vt(P, "ticket", "merge", "T-001", "--", "git", "--version");
    expect(m.code).toBe(0);
    const tf = join(H, "board", "T-001-first.md");
    writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, "Done: a.txt."));
    const d = vt(P, "ticket", "done", "T-001");
    expect(d.code).toBe(0);
    const ev = json();
    expect(ev.map((e) => [e.seq, e.type, e.id])).toEqual([[1, "claimed", "T-001"], [2, "merged", "T-001"], [3, "done", "T-001"]]);
    expect([ev[0].session, ev[0].branch, ev[0].takeover]).toEqual(["S1", "vixtab/T-001", false]);
    const head = git(P, "rev-parse", "origin/main").trim();
    expect(ev[1].commits).toEqual([{ sha: head, title: "add a" }]);
    expect([ev[1].branch, ev[1].pushed_to]).toEqual(["vixtab/T-001", "origin/main"]);
    expect(ev[2].session).toBe("S1");
    expect(json("--since", "1").map((e) => e.seq)).toEqual([2, 3]);
    const human = vt(P, "events", "--since", "1").out.trim().split("\n");
    expect(human[0]).toMatch(new RegExp(`^2 \\S+ merged T-001 branch=vixtab/T-001 commits=${head.slice(0, 10)} pushed_to=origin/main handed_over=\\w{40} batch=T-001 timings=pre:\\d+,waitLock:\\d+,push:\\d+,total:\\d+ cache=pre:1/1$`));
  }, LIMIT);

  test("ask, answer, red tests (failed) and release", () => {
    expect(vt(P, "ticket", "new", "Second").code).toBe(0);
    expect(vt(P, "ticket", "claim", "T-002", "--as", "S2").code).toBe(0);
    expect(vt(P, "ticket", "ask", "T-002", "Stock or water?").code).toBe(0);
    expect(vt(P, "ticket", "answer", "T-002", "Stock.").code).toBe(0);
    const W = join(H, "wt-T-002");
    writeFileSync(join(W, "b.txt"), "b\n");
    git(W, "add", "b.txt");
    git(W, "commit", "-q", "-m", "add b");
    expect(vt(P, "ticket", "merge", "T-002", "--", "git", "no-such-command").code).not.toBe(0);
    expect(vt(P, "ticket", "release", "T-002", "--reason", "stopped").code).toBe(0);
    const ev = json("--since", "3");
    expect(ev.map((e) => [e.seq, e.type, e.question ?? e.reason ?? null])).toEqual([
      [4, "claimed", null], [5, "ask", 1], [6, "answered", 1], [7, "failed", "tests-failed"], [8, "released", "stopped"],
    ]);
    expect(ev[1].text).toBe("Stock or water?");
    expect([ev[3].step, ev[3].message]).toEqual(["merge", expect.stringMatching(/^Tests failed \(exit \d+\)/)]);
    expect(ev[4].worktree_kept).toBe(true);
  }, LIMIT);

  test("--follow prints a new event as soon as it is there", async () => {
    const p = Bun.spawn([process.execPath, cli, "events", "--follow", "--json", "--since", "7"], { cwd: P, env, stdout: "pipe", stderr: "pipe" });
    const reader = p.stdout.getReader(), dec = new TextDecoder();
    let text = "", pending: ReturnType<typeof reader.read> | null = null;
    const until = async (re: RegExp, ms = STILL_MS) => {
      const end = Date.now() + ms;
      while (!re.test(text)) {
        const left = end - Date.now();
        if (left <= 0) return false;
        pending ??= reader.read(); // one read at a time: a read left behind by a timeout keeps its chunk for the next call
        const r = await Promise.race([pending, Bun.sleep(left).then(() => null)]);
        if (!r) continue;
        pending = null;
        if (r.done) return re.test(text);
        text += dec.decode(r.value, { stream: true });
      }
      return true;
    };
    try {
      expect(await until(/"seq":8,/)).toBe(true);
      const t = Date.now();
      expect(emitEvent({ home: H, locks: join(H, "locks") }, "exit", "T-002", { code: 0 })?.seq).toBe(9);
      expect(await until(/"seq":9,"at":"[^"]+","type":"exit","id":"T-002","code":0\}/)).toBe(true);
      expect(Date.now() - t).toBeLessThan(20_000); // it looks every second or so: far from that, also on a busy machine
      expect(text.trim().split("\n").map((l) => JSON.parse(l).seq)).toEqual([8, 9]);
    } finally {
      p.kill();
      await p.exited;
    }
  }, LIMIT);
});
