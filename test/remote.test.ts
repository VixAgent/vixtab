// vixtab remote: connection, watch, show, log and open against a local fake job source (docs/remote-protocol.md), through the
// CLI in throwaway repositories. remote open runs with a fake tab opener (no VS Code window is involved).
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { repoKey } from "../src/core/remote.ts";
import { finishText } from "../src/commands/remote.ts";
import { sampleTranscript } from "../src/core/transcript.ts";
import { samePath } from "../src/core/util.ts";
import { gitWith } from "./git.ts";
import { STAY } from "./temp.ts";
import { LIMIT, until } from "./wait.ts";

const IS_WIN = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "vixtab-remote-"));
const cli = join(import.meta.dir, "..", "src", "cli.ts");
writeFileSync(join(root, "empty.gitconfig"), "");
const prefs = join(root, "prefs"), cache = join(root, "cache");
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  GIT_CONFIG_GLOBAL: join(root, "empty.gitconfig"),
  VIXTAB_VERIFY: "0", // no verification of main in the background
  GIT_CONFIG_NOSYSTEM: "1",
  CLAUDE_CONFIG_DIR: join(root, "claude"),
  VIXTAB_PREFS: join(prefs, "config.json"),
  VIXTAB_MERGE_HEAVY: "0", // merges start their tests without a heavy slot of the machine (merge-heavy.test.ts tests those)
  VIXTAB_CACHE_DIR: cache,
  VIXTAB_REMOTE_TAB_GRACE_MS: "0",
  VIXTAB_REMOTE_TAB_EVERY_MS: "200",
  VIXTAB_REMOTE_TRANSCRIPT_POLL_MS: "100",
};
for (const k of ["VIXTAB_HOME", "VIXTAB_REPO", "VIXTAB_LOCKS", "VIXTAB_TICKET", "VIXTAB_WORKTREE", "VIXTAB_EXT_HOST_PID"]) delete env[k];

// ── The fake job source ────────────────────────────────────────────────────────────────────────────────────────────────────
const TOKEN = `tok-${Math.random().toString(36).slice(2)}-secret`;
const srv = {
  changes: [] as { seq: number; item: any }[],
  jobs: new Map<string, any>(),
  logs: new Map<string, any[]>(),
  events: [] as any[],
  /** Jobs offered to run on the developer's machine (jobs/next), in order; taken: accepted (opened) or declined. */
  offers: [] as any[],
  taken: new Set<string>(),
  requests: [] as { method: string; path: string; query: URLSearchParams }[],
  /** The runner's transcripts: not kept (404), or the gzip body after `pending` answers 202, with its SHA-256 (or `sha`). */
  transcript: { kept: false, pending: 0, body: new Uint8Array(), sha: null as string | null },
};
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    srv.requests.push({ method: req.method, path: u.pathname, query: u.searchParams });
    if (req.headers.get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ code: "unauthorized", message: "unknown token" }, { status: 401 });
    if (u.pathname === "/updates") {
      const after = Number(u.searchParams.get("after") ?? 0);
      const until = Date.now() + Math.min(Number(u.searchParams.get("wait") ?? 55), 1.2) * 1000; // held 1.2 s at most here
      for (;;) {
        const items = srv.changes.filter((c) => c.seq > after);
        if (items.length || Date.now() >= until) return Response.json({ cursor: String(items.at(-1)?.seq ?? after), items: items.map((c) => c.item), extra: "ignored" });
        await Bun.sleep(30);
      }
    }
    if (u.pathname === "/jobs/next") {
      const after = u.searchParams.get("after");
      const until = Date.now() + Math.min(Number(u.searchParams.get("wait") ?? 55), 1.2) * 1000;
      for (;;) {
        const from = after === null ? 0 : srv.offers.findIndex((j) => j.id === after) + 1;
        const job = srv.offers.slice(from).find((j) => !srv.taken.has(j.id)) ?? null;
        if (job || Date.now() >= until) return Response.json({ job, extra: "ignored" });
        await Bun.sleep(30);
      }
    }
    let m = /^\/jobs\/([^/]+)$/.exec(u.pathname);
    if (m) return srv.jobs.has(m[1]) ? Response.json(srv.jobs.get(m[1])) : Response.json({ code: "not_found", message: "no such job" }, { status: 404 });
    m = /^\/jobs\/([^/]+)\/log$/.exec(u.pathname);
    if (m) {
      if (!srv.jobs.has(m[1])) return Response.json({ code: "not_found", message: "no such job" }, { status: 404 });
      const after = Number(u.searchParams.get("after") ?? 0), all = srv.logs.get(m[1]) ?? [];
      const lines = all.filter((l) => l.n > after).slice(0, 500);
      return Response.json({ next: lines.at(-1)?.n ?? after, lines });
    }
    m = /^\/jobs\/([^/]+)\/sessions\/([^/]+)\/transcript$/.exec(u.pathname);
    if (m) {
      const t = srv.transcript;
      if (!srv.jobs.has(m[1]) || !t.kept) return Response.json({ code: "not_kept", message: "the runner no longer keeps this transcript" }, { status: 404 });
      if (req.method === "POST") return new Response(null, { status: 202 });
      if (t.pending > 0) {
        t.pending--;
        return new Response(null, { status: 202, headers: { "Retry-After": "1" } });
      }
      const sha = t.sha ?? new Bun.CryptoHasher("sha256").update(t.body).digest("hex");
      return new Response(t.body, { headers: { "Content-Type": "application/gzip", "X-Content-SHA256": sha } });
    }
    m = /^\/jobs\/([^/]+)\/events$/.exec(u.pathname);
    if (m && req.method === "POST") {
      if (!srv.jobs.has(m[1])) return Response.json({ code: "not_found", message: "no such job" }, { status: 404 });
      const ev = await req.json();
      srv.events.push({ id: m[1], ...ev });
      if (ev.type === "opened" || ev.type === "declined") srv.taken.add(m[1]);
      return new Response(null, { status: 204 });
    }
    return Response.json({ code: "not_found", message: "no such path" }, { status: 404 });
  },
});
const URL_ = `http://127.0.0.1:${server.port}`;
afterAll(() => {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
});
const iso = (minutesAgo = 0) => new Date(Date.now() - minutesAgo * 60_000).toISOString().replace(/\.\d+Z$/, "Z");
const change = (item: any) => srv.changes.push({ seq: srv.changes.length + 1, item });
const item = (j: any) => ({ id: j.id, title: j.title, state: j.state, result: j.result ?? null, reason: null, branch: j.branch ?? null, url: j.url, at: j.at ?? iso() });

// ── Processes (asynchronous: the fake server lives in this process and must keep answering) ───────────────────────────────
async function sh(cmd: string[], cwd: string, input?: string, extraEnv: Record<string, string> = {}) {
  const p = Bun.spawn(cmd, { cwd, env: { ...env, ...extraEnv }, stdin: input === undefined ? "ignore" : "pipe", stdout: "pipe", stderr: "pipe" });
  if (input !== undefined) {
    p.stdin!.write(input);
    p.stdin!.end();
  }
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}
const vt = (cwd: string, ...a: string[]) => sh([process.execPath, cli, ...a], cwd);
const git = gitWith({ env });
/** A running `remote watch`: its stdout lines as they come. */
function startWatch(...a: string[]) {
  const p = Bun.spawn([process.execPath, cli, "remote", "watch", ...a], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
  const lines: string[] = [];
  let err = "";
  (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of p.stdout) {
      buf += dec.decode(chunk);
      const parts = buf.split("\n");
      buf = parts.pop()!;
      lines.push(...parts.filter(Boolean));
    }
  })();
  (async () => (err = await new Response(p.stderr).text()))();
  return { p, lines, err: () => err, stop: async () => (p.kill(), await p.exited) };
}
const jobsCache = () => JSON.parse(readFileSync(join(cache, "remote", "jobs.json"), "utf8"));

// ── Repositories: a bare origin and a clone with the job's branch on the origin ───────────────────────────────────────────
const dir = join(root, "repos");
mkdirSync(dir, { recursive: true });
const origin = join(dir, "origin.git"), clone = join(dir, "app");
git(dir, "init", "-q", "--bare", "-b", "main", origin);
git(dir, "clone", "-q", origin, clone);
git(clone, "checkout", "-q", "-B", "main");
git(clone, "config", "user.name", "Test");
git(clone, "config", "user.email", "test@example.invalid");
writeFileSync(join(clone, "README.md"), "# App\n");
git(clone, "add", "README.md");
git(clone, "commit", "-q", "-m", "initial");
git(clone, "push", "-q", "-u", "origin", "main");
/** A commit on a new branch from main, pushed; the local branch is removed again. */
function pushBranch(branch: string, file: string): string {
  git(clone, "checkout", "-q", "-b", branch, "main");
  writeFileSync(join(clone, file), `${file}\n`);
  git(clone, "add", file);
  git(clone, "commit", "-q", "-m", `job work on ${file}`);
  const sha = git(clone, "rev-parse", "HEAD").trim();
  git(clone, "push", "-q", "origin", branch);
  git(clone, "checkout", "-q", "main");
  git(clone, "branch", "-q", "-D", branch);
  return sha;
}
const branchSha = pushBranch("job/abc-1", "one.txt");
// A merged job: its commit is on main, its branch is gone from the origin.
const mergedSha = pushBranch("job/abc-2", "two.txt");
git(clone, "push", "-q", "origin", `${mergedSha}:refs/heads/main`);
git(clone, "push", "-q", "origin", "--delete", "job/abc-2");
git(clone, "fetch", "-q", "--prune", "origin");
git(clone, "merge", "-q", "--ff-only", "origin/main");

// The job's repo.url is spelled differently from the clone's remote (file URL, no ".git"): matched all the same.
const repoUrl = pathToFileURL(origin).href.replace(/\.git$/, "") + "/";
const jobs = {
  one: {
    id: "JOB-1", title: "Add one.txt", state: "running", result: null as string | null, reason: null, url: `${URL_}/web/JOB-1`, repo: { url: repoUrl }, base: "main",
    branch: "job/abc-1", target: "main", commits: [{ sha: branchSha, title: "job work on one.txt", files: ["one.txt"], added: 1, deleted: 0 }], pr: null,
    tokens: { input: 1200, output: 340, cacheCreation: 50, cacheRead: 9000, turns: 7 }, startedAt: iso(30), finishedAt: null,
    summary: "Added one.txt with its name.", sessions: [{ id: "s1", role: "work", sessionId: "abc", model: "claude-sonnet-5-5", transcript: true }],
    decisions: [{ at: iso(20), text: "Kept the file at the root." }],
  },
  two: {
    id: "JOB-2", title: "Add two.txt", state: "done", result: "merged", reason: null, url: `${URL_}/web/JOB-2`, repo: { url: repoUrl }, base: "main",
    branch: "job/abc-2", target: "main", commits: [{ sha: mergedSha, title: "job work on two.txt", files: ["two.txt"], added: 1, deleted: 0 }],
    pr: { url: `${URL_}/web/pr/2`, number: 2 }, tokens: { input: 1, output: 2, cacheCreation: 3, cacheRead: 4, turns: 1 }, startedAt: iso(90),
    finishedAt: iso(60), summary: "Added two.txt.", sessions: [], decisions: [],
  },
};
srv.jobs.set("JOB-1", jobs.one);
srv.jobs.set("JOB-2", jobs.two);
srv.logs.set("JOB-1", Array.from({ length: 620 }, (_, i) => ({ n: i + 1, at: iso(), kind: i % 2 ? "tool" : "text", text: `line ${i + 1}` })));
change(item(jobs.one));
change(item(jobs.two));

describe("repository URLs", () => {
  test("https, ssh and scp forms, .git, a trailing slash, users and ports give the same key; a Windows path is a path", () => {
    const k = repoKey("https://github.com/Org/App.git");
    for (const u of ["git@github.com:Org/App.git", "ssh://git@github.com:22/org/app", "https://user:x@github.com/org/app/", "http://github.com/org/app"]) expect(repoKey(u)).toBe(k);
    expect(repoKey("https://github.com/org/other")).not.toBe(k);
    expect(repoKey("C:\\work\\origin.git")).toBe(repoKey("file:///C:/work/origin"));
    expect(repoKey("/srv/git/origin.git")).toBe(repoKey("file:///srv/git/origin/"));
  });
});

describe("connect, status, disconnect", () => {
  test("not connected: commands exit 2 with a hint; the URL must be https (or http to localhost)", async () => {
    const r = await vt(root, "remote", "show", "JOB-1");
    expect(r.code).toBe(2);
    expect(r.err).toContain("vixtab remote connect");
    expect((await vt(root, "remote", "connect", "http://jobs.example.com")).code).toBe(2);
    expect(JSON.parse((await vt(root, "remote", "status", "--json")).out).connected).toBe(false);
  }, LIMIT);

  test("a refused token exits 3 and stores nothing", async () => {
    const r = await sh([process.execPath, cli, "remote", "connect", URL_], root, "wrong-token\n");
    expect(r.code).toBe(3);
    expect(r.err).toContain("refused the token");
    expect(existsSync(join(prefs, "remote.json"))).toBe(false);
  }, LIMIT);

  test("connect checks the token with one updates call, stores it for the current user only, and never prints it", async () => {
    const before = srv.requests.length;
    const r = await sh([process.execPath, cli, "remote", "connect", URL_ + "/"], root, `${TOKEN}\n`);
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain(TOKEN);
    expect(r.out).toContain(`Connected to ${URL_}: 2 job(s)`);
    const calls = srv.requests.slice(before);
    expect(calls.map((x) => [x.path, x.query.get("wait"), x.query.has("after")])).toEqual([["/updates", "0", false]]);
    const file = join(prefs, "remote.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ url: URL_, token: TOKEN });
    if (IS_WIN) {
      const acl = Bun.spawnSync([join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), file]).stdout.toString();
      expect(acl.split(":(").length - 1).toBe(1); // one entry: the current user
      expect(acl).not.toContain("(I)"); // nothing inherited
    } else expect(statSync(file).mode & 0o777).toBe(0o600);
    const st = await vt(root, "remote", "status");
    expect(st.out).toContain(`connected : ${URL_}`);
    expect(st.out).toMatch(/^cursor +: 2$/m);
    expect(st.out).toContain("jobs      : 2 of the last 14 days");
    expect(st.out + st.err).not.toContain(TOKEN);
    const js = JSON.parse((await vt(root, "remote", "status", "--json")).out);
    expect(js).toMatchObject({ connected: true, url: URL_, cursor: "2", jobs: 2, watch: null });
    expect(JSON.stringify(js)).not.toContain(TOKEN);
  }, LIMIT);
});

describe("watch", () => {
  test("follows changes, resumes from the stored cursor after a restart (missed changes included), one per machine", async () => {
    const w1 = startWatch("--json");
    await until("the first watch to hold the lock", () => existsSync(join(cache, "remote", "watch.lock", "owner.json")));
    await until("the first long poll", () => srv.requests.some((x) => x.path === "/updates" && x.query.get("after") === "2" && x.query.get("wait") === "55"));
    const second = await vt(root, "remote", "watch");
    expect(second.code).toBe(5);
    expect(second.err).toContain(`pid ${w1.p.pid}`);

    change({ ...item(jobs.one), title: "Add one.txt (renamed)", extra: { unknown: true } });
    await until("the change on stdout", () => w1.lines.length === 1);
    const line = JSON.parse(w1.lines[0]);
    expect(line).toMatchObject({ id: "JOB-1", title: "Add one.txt (renamed)", state: "running", branch: "job/abc-1" });
    expect(line.extra).toBeUndefined();
    await until("the cache", () => jobsCache().cursor === "3");
    await w1.stop();
    expect(w1.err()).not.toContain(TOKEN);

    // While no watch runs: JOB-1 is done, and a change older than 14 days comes too (it is not kept).
    jobs.one.state = "done";
    jobs.one.result = "branch-pushed";
    change(item(jobs.one));
    change({ id: "JOB-0", title: "Old", state: "done", result: "merged", at: iso(20 * 24 * 60) });
    const mark = srv.requests.length;
    const w2 = startWatch();
    await until("the missed changes", () => w2.lines.length >= 2);
    expect(srv.requests.slice(mark).find((x) => x.path === "/updates")?.query.get("after")).toBe("3");
    expect(w2.lines[0]).toMatch(/ JOB-1 done \(branch-pushed\) \[job\/abc-1\] Add one\.txt$/);
    await until("the cache", () => jobsCache().cursor === "5");
    const c = jobsCache();
    expect(c.jobs.map((j: any) => [j.id, j.state])).toEqual([["JOB-1", "done"], ["JOB-2", "done"]]);
    expect(JSON.parse((await vt(root, "remote", "status", "--json")).out).watch.pid).toBe(w2.p.pid);
    await w2.stop();
  }, LIMIT);

  test("--parent: the watch stops once that process is gone and frees the lock for the next one", async () => {
    expect((await vt(root, "remote", "watch", "--parent", "abc")).code).toBe(2);
    const parent = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"], { stdout: "ignore", stderr: "ignore" });
    const w = startWatch("--json", "--parent", String(parent.pid));
    const lock = join(cache, "remote", "watch.lock", "owner.json");
    await until("the watch to hold the lock", () => existsSync(lock) && JSON.parse(readFileSync(lock, "utf8")).pid === w.p.pid);
    await Bun.sleep(600); // a few checks while the parent lives: it keeps running
    expect(w.p.exitCode).toBeNull();
    parent.kill();
    await parent.exited;
    await until("the watch ends", () => w.p.exitCode !== null);
    expect(w.p.exitCode).toBe(0);
    await until("its last words on stderr", () => w.err().includes(`the parent process ${parent.pid} is gone`));
    expect(existsSync(lock)).toBe(false);
  }, LIMIT);
});

describe("show and log", () => {
  test("show prints the job (--json as sent); another user's job is a clear 404 (exit 4)", async () => {
    const js = await vt(root, "remote", "show", "JOB-2", "--json");
    expect(js.code).toBe(0);
    expect(JSON.parse(js.out)).toEqual(jobs.two);
    const text = (await vt(root, "remote", "show", "JOB-1")).out;
    for (const s of ["# JOB-1: Add one.txt", "- **State:** done (branch-pushed)", "job work on one.txt", "transcript kept by the runner", "Kept the file at the root."]) expect(text).toContain(s);
    const other = await vt(root, "remote", "show", "JOB-9");
    expect(other.code).toBe(4);
    expect(other.err).toContain("job JOB-9 not found");
    expect(other.err).toContain("belongs to another user");
  }, LIMIT);

  test("log reads every page; --follow goes on while the job runs and stops when it has ended", async () => {
    const r = await vt(root, "remote", "log", "JOB-1");
    expect(r.code).toBe(0);
    const lines = r.out.trimEnd().split("\n");
    expect(lines.length).toBe(620);
    expect(lines[619]).toEndWith(" line 620");
    srv.jobs.set("JOB-3", { ...jobs.one, id: "JOB-3", state: "running" });
    srv.logs.set("JOB-3", [{ n: 1, at: iso(), kind: "text", text: "starting" }]);
    const f = sh([process.execPath, cli, "remote", "log", "JOB-3", "--follow", "--every", "0.2"], root);
    await Bun.sleep(1500);
    srv.logs.get("JOB-3")!.push({ n: 2, at: iso(), kind: "text", text: "finished" });
    srv.jobs.get("JOB-3")!.state = "done";
    const done = await f;
    expect(done.code).toBe(0);
    expect(done.out).toContain("starting");
    expect(done.out).toContain("finished");
    expect(done.err).toContain("(job JOB-3 is done");
  }, LIMIT);
});

describe("open", () => {
  const home = `${clone}.vixtab`;
  const driver = join(root, "open-driver.ts");
  const seen = join(root, "open-tab.json");
  const deadPid = 2147483644; // a tab whose CLI has gone (no process has this pid)
  writeFileSync(
    driver,
    `import { writeFileSync } from "node:fs";
import { remote } from ${JSON.stringify(pathToFileURL(join(import.meta.dir, "..", "src", "commands", "remote.ts")).href)};
import { VixError } from ${JSON.stringify(pathToFileURL(join(import.meta.dir, "..", "src", "core", "util.ts")).href)};
try {
  await remote(process.argv.slice(2), {
    openTab: async (c, name, o) => {
      writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ name, label: c.sessionPrefix + "-" + name, cwd: o.cwd, prompt: o.prompt, focus: o.focus, gate: o.gate, session: o.session ?? null }));
      return ["session=" + (o.session?.id ?? process.env.FAKE_TAB_SESSION ?? "11111111-2222-4333-8444-555555555555") + " name=x pid=" + (process.env.FAKE_TAB_PID ?? "${deadPid}") + " label=x auto_name= window=1 model=default"];
    },
  });
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(e instanceof VixError ? e.code : 1);
}
process.exit(process.exitCode ?? 0);
`,
  );
  const open = (...a: string[]) => sh([process.execPath, driver, "open", ...a], root);
  const drive = (extraEnv: Record<string, string>, ...a: string[]) => sh([process.execPath, driver, ...a], root, undefined, extraEnv);

  test("repo add, list, remove; no allowed clone is a hint to add one", async () => {
    const none = await open("JOB-1");
    expect(none.code).toBe(2);
    expect(none.err).toContain("vixtab remote repo add");
    mkdirSync(join(root, "plain"), { recursive: true });
    expect((await vt(root, "remote", "repo", "add", join(root, "plain"))).code).toBe(2);
    const add = await vt(root, "remote", "repo", "add", clone);
    expect(add.code).toBe(0);
    expect(add.out).toContain("Allowed ");
    expect((await vt(root, "remote", "repo", "add", clone)).out).toContain("already allowed");
    expect((await vt(root, "remote", "repo", "list")).out).toContain(origin);
    expect((await vt(root, "remote", "repo", "remove", join(root, "plain"))).code).toBe(2);
  }, LIMIT);

  test("open: the ticket, a worktree on the job branch, .vixtab-result.md outside git, the tab with the prompt, opened", async () => {
    const r = await open("JOB-1");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const W = join(home, "wt-JOB-1");
    expect(git(W, "symbolic-ref", "--short", "HEAD").trim()).toBe("job/abc-1");
    expect(git(W, "rev-parse", "HEAD").trim()).toBe(branchSha);
    expect(r.out).toMatch(/^worktree=.*wt-JOB-1 branch=job\/abc-1 result=.*\.vixtab-result\.md$/m);
    const result = readFileSync(join(W, ".vixtab-result.md"), "utf8");
    for (const s of ["# JOB-1: Add one.txt", "- **State:** done (branch-pushed)", "Added one.txt with its name.", "job work on one.txt", "## Last 50 log lines", "line 620"])
      expect(result).toContain(s);
    expect(result).not.toContain("line 570\n");
    expect(git(W, "status", "--porcelain")).toBe("");
    const tab = JSON.parse(readFileSync(seen, "utf8"));
    expect(tab).toMatchObject({ name: "JOB-1", label: "APP-JOB-1", focus: true, gate: true, session: null });
    expect(tab.prompt).toContain(".vixtab-result.md");
    expect(tab.prompt).toContain("wt-JOB-1");
    // The job's session has transcript: true, but the runner no longer keeps it (404): the result tab, with the reason.
    expect(r.out).toContain("transcript: not used — the job source has no transcript of session s1 of JOB-1 (HTTP 404");
    expect(r.out).toContain("the tab opens on .vixtab-result.md instead");
    expect(srv.events).toEqual([{ id: "JOB-1", type: "opened", at: expect.stringMatching(/Z$/) }]);
    const show = await vt(clone, "ticket", "show", "JOB-1");
    expect(show.out).toContain("# JOB-1: Add one.txt");
    expect(show.out).toContain(`${URL_}/web/JOB-1`);
    expect(show.out).toContain("⏳ DOING (APP-JOB-1)");
    // Again: the claimed worktree is used as it is.
    const again = await open("JOB-1", "--no-tab");
    expect(again.code).toBe(0);
    expect(again.out).toContain("is already claimed");
  }, LIMIT);

  test("a merged job: the worktree starts from its last commit (the branch is gone); --no-tab sends no event", async () => {
    const n = srv.events.length;
    const r = await open("JOB-2", "--no-tab");
    expect(r.code).toBe(0);
    const W = join(home, "wt-JOB-2");
    expect(git(W, "rev-parse", "HEAD").trim()).toBe(mergedSha);
    expect(git(W, "symbolic-ref", "--short", "HEAD").trim()).toBe("job/abc-2");
    expect(readFileSync(join(W, ".vixtab-result.md"), "utf8")).toContain("(no log lines)");
    expect(srv.events.length).toBe(n);
    expect((await open("JOB-9")).code).toBe(4);
  }, LIMIT);

  /** The transcripts imported into the clone's project folder (CLAUDE_CONFIG_DIR of the tests). */
  const imported = () => {
    const p = join(root, "claude", "projects");
    return existsSync(p) ? readdirSync(p).flatMap((d) => readdirSync(join(p, d)).filter((f) => f.endsWith(".jsonl")).map((f) => join(p, d, f))) : [];
  };
  const transcriptCalls = () => srv.requests.filter((x) => x.path === "/jobs/JOB-1/sessions/s1/transcript").map((x) => x.method);

  test("the job's own session: asked, 202 then 200, SHA-256 checked, imported for the clone, the tab opens on it", async () => {
    srv.transcript = { kept: true, pending: 1, body: Bun.gzipSync(new TextEncoder().encode(sampleTranscript())), sha: null };
    const calls = transcriptCalls().length;
    const r = await open("JOB-1");
    expect(r.code).toBe(0);
    expect(transcriptCalls().slice(calls)).toEqual(["POST", "GET", "GET"]);
    const m = /^transcript: session s1 of JOB-1 \(abc on the runner\) imported as session=([0-9a-f-]{36}), 9 lines; left out: .*session-owner/m.exec(r.out);
    expect(m).not.toBeNull();
    const id = m![1];
    const file = imported().find((f) => f.endsWith(`${id}.jsonl`))!;
    const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toEqual({ type: "custom-title", customTitle: "APP-JOB-1", sessionId: id });
    const cwds = lines.flatMap((l) => (l.cwd ? [l.cwd] : []));
    expect(cwds.length).toBe(7);
    for (const c of cwds) expect(samePath(c, clone)).toBe(true); // the clone: the tab's folder
    const tab = JSON.parse(readFileSync(seen, "utf8"));
    expect(tab.session).toEqual({ id, model: "claude-sonnet-5-5" });
    expect(tab.prompt).toContain("This session ran on another machine, in /srv/runner/jobs/app (job JOB-1)");
    expect(tab.prompt).toContain("wt-JOB-1");
    expect(tab.prompt).toContain("work only in that worktree");
    expect(r.out).toMatch(new RegExp(`^session=${id} `, "m"));
    expect(JSON.parse(readFileSync(join(cache, "remote", "tabs", "JOB-1.json"), "utf8")).sessionId).toBe(id);
  }, LIMIT);

  test("a transcript that does not match its SHA-256 is not imported: the tab opens on .vixtab-result.md, with the reason", async () => {
    srv.transcript = { ...srv.transcript, kept: true, pending: 0, sha: "0".repeat(64) };
    const n = imported().length;
    const r = await open("JOB-1", "--no-gate");
    expect(r.code).toBe(0);
    expect(r.out).toContain("transcript: not used — the transcript of session s1 does not match its SHA-256");
    expect(imported().length).toBe(n);
    const tab = JSON.parse(readFileSync(seen, "utf8"));
    expect(tab.session).toBeNull();
    expect(tab.gate).toBe(false); // --no-gate: the tab opens whatever the resource gate says
    expect(tab.prompt).toContain("read .vixtab-result.md");
    srv.transcript.kept = false;
  }, LIMIT);

  test("watch tells the job source that the tab closed, once", async () => {
    const w = startWatch();
    await until("the closed event", () => srv.events.some((e) => e.id === "JOB-1" && e.type === "closed"));
    await until("the tab record to go", () => !existsSync(join(cache, "remote", "tabs", "JOB-1.json")));
    await w.stop();
    expect(srv.events.filter((e) => e.type === "closed").length).toBe(1);
  }, LIMIT);

  // ── Jobs offered to run on this machine ──────────────────────────────────────────────────────────────────────────────────
  const offered = (id: string, more: any = {}) => ({
    id, title: `Run ${id}`, url: `${URL_}/web/${id}`, repo: { url: repoUrl }, base: "main", branch: `job/${id.toLowerCase()}`,
    prompt: `Add ${id.toLowerCase()}.txt with its name.\nKeep it short.`, label: "chore", finish: "merge", ...more,
  });
  const five = offered("JOB-5"), six = offered("JOB-6", { finish: "push-branch", label: null });
  const offersCache = () => JSON.parse(readFileSync(join(cache, "remote", "offers.json"), "utf8"));
  const jobEvents = (id: string) => srv.events.filter((e) => e.id === id);

  test("watch --jobs lists each offered job once (an unusable one is skipped), resumes after the last one, starts nothing", async () => {
    for (const j of [five, offered("JOB-7", { finish: "deploy" }), six]) {
      srv.offers.push(j);
      srv.jobs.set(j.id, j);
    }
    const mark = srv.requests.length;
    const w = startWatch("--jobs", "--json");
    const jobLines = () => w.lines.map((l) => JSON.parse(l)).filter((x) => x.type === "job");
    await until("2 offered jobs", () => jobLines().length === 2);
    await until("the poll after the last one", () => srv.requests.slice(mark).some((x) => x.path === "/jobs/next" && x.query.get("after") === "JOB-6"));
    await w.stop();
    expect(jobLines().map((x) => [x.id, x.finish, x.label])).toEqual([["JOB-5", "merge", "chore"], ["JOB-6", "push-branch", null]]);
    expect(jobLines()[0]).toMatchObject({ prompt: five.prompt, base: "main", branch: "job/job-5", repo: { url: repoUrl } });
    expect(jobLines()[0].extra).toBeUndefined();
    const afters = srv.requests.slice(mark).filter((x) => x.path === "/jobs/next").map((x) => x.query.get("after"));
    expect([...new Set(afters)]).toEqual([null, "JOB-5", "JOB-7", "JOB-6"]);
    expect(w.err()).toContain("cannot run (an unknown finish 'deploy'");
    expect(w.err()).not.toContain(TOKEN);
    expect(offersCache().offers.map((o: any) => o.id)).toEqual(["JOB-6", "JOB-5"]);
    expect(existsSync(join(home, "wt-JOB-5"))).toBe(false);
    expect(JSON.parse((await vt(root, "remote", "status", "--json")).out).offers).toEqual(["JOB-6", "JOB-5"]);
    // A restart goes on after the last job returned: nothing is listed again.
    const mark2 = srv.requests.length;
    const w2 = startWatch("--jobs");
    await until("the poll of the restarted watch", () => srv.requests.slice(mark2).some((x) => x.path === "/jobs/next"));
    await w2.stop();
    expect(srv.requests.slice(mark2).find((x) => x.path === "/jobs/next")?.query.get("after")).toBe("JOB-6");
    expect(w2.lines.filter((l) => l.includes(" offered"))).toEqual([]);
  }, LIMIT);

  test("accept: ticket and worktree from the base, the job's prompt pre-filled, opened; watch reports busy, merged, usage, pushed, idle, closed", async () => {
    const SID = "22222222-3333-4444-8555-666666666666";
    const cli = Bun.spawn([process.execPath, "-e", STAY], { env: { ...process.env }, stdout: "ignore", stderr: "ignore" }); // the tab's Claude CLI
    try {
      const sessions = join(root, "claude", "sessions"), reg = join(sessions, `${cli.pid}.json`);
      mkdirSync(sessions, { recursive: true });
      const census = (status: string) => writeFileSync(reg, JSON.stringify({ pid: cli.pid, sessionId: SID, cwd: clone, entrypoint: "claude-vscode", status }));
      census("busy");
      // The tab's transcript and a sub-agent's: a message written as 2 lines (counted once), a synthetic one (not counted).
      const proj = join(root, "claude", "projects", "some-project");
      mkdirSync(join(proj, SID, "subagents"), { recursive: true });
      const msg = (id: string, u: number[], model = "claude-sonnet-5-5") =>
        JSON.stringify({ type: "assistant", message: { id, model, usage: { input_tokens: u[0], output_tokens: u[1], cache_creation_input_tokens: u[2], cache_read_input_tokens: u[3] } } });
      writeFileSync(join(proj, `${SID}.jsonl`), [msg("m1", [10, 5, 100, 1000]), msg("m1", [10, 7, 100, 1000]), JSON.stringify({ type: "user", message: { content: "hi" } }), msg("m2", [3, 2, 0, 50]), msg("m3", [9, 9, 9, 9], "<synthetic>")].join("\n") + "\n");
      writeFileSync(join(proj, SID, "subagents", "agent-1.jsonl"), msg("s1", [1, 1, 2, 3]) + "\n");

      const r = await drive({ FAKE_TAB_PID: String(cli.pid), FAKE_TAB_SESSION: SID }, "accept", "JOB-5");
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
      const W = join(home, "wt-JOB-5");
      expect(git(W, "symbolic-ref", "--short", "HEAD").trim()).toBe("job/job-5");
      expect(git(W, "rev-parse", "HEAD").trim()).toBe(git(clone, "rev-parse", "origin/main").trim());
      expect(r.out).toMatch(/^worktree=.*wt-JOB-5 branch=job\/job-5 finish=merge$/m);
      const tab = JSON.parse(readFileSync(seen, "utf8"));
      expect(tab).toMatchObject({ name: "JOB-5", label: "APP-JOB-5", focus: true, gate: true });
      expect(tab.prompt.startsWith(five.prompt)).toBe(true);
      for (const s of ["wt-JOB-5", "vixtab ticket merge JOB-5", "vixtab ticket done JOB-5", "## Answer"]) expect(tab.prompt).toContain(s);
      expect(jobEvents("JOB-5")).toEqual([{ id: "JOB-5", type: "opened", at: expect.stringMatching(/Z$/) }]);
      const show = (await vt(clone, "ticket", "show", "JOB-5")).out;
      for (const s of ["# JOB-5: Run JOB-5", "Keep it short.", "- **Finish:** merge", "⏳ DOING (APP-JOB-5)"]) expect(show).toContain(s);
      expect(offersCache().offers.map((o: any) => o.id)).toEqual(["JOB-6"]);
      const again = await drive({}, "accept", "JOB-5");
      expect(again.code).toBe(5);
      expect(again.err).toContain("already accepted");

      const w = startWatch();
      await until("busy", () => jobEvents("JOB-5").some((e) => e.type === "busy"));
      writeFileSync(join(W, "five.txt"), "five\n");
      git(W, "add", "five.txt");
      git(W, "commit", "-q", "-m", "Add five.txt");
      const sha = git(W, "rev-parse", "HEAD").trim();
      const m = await vt(W, "ticket", "merge", "JOB-5", "--", process.execPath, "--version");
      expect(m.code).toBe(0);
      await until("merged and usage", () => jobEvents("JOB-5").some((e) => e.type === "usage"));
      expect(jobEvents("JOB-5").find((e) => e.type === "merged")).toMatchObject({ branch: "job/job-5", commits: [{ sha, title: "Add five.txt" }] });
      expect(jobEvents("JOB-5").find((e) => e.type === "usage").tokens).toEqual({ input: 14, output: 10, cacheCreation: 102, cacheRead: 1053, turns: 3 });
      git(W, "push", "-q", "origin", "job/job-5");
      await until("pushed", () => jobEvents("JOB-5").some((e) => e.type === "pushed"));
      census("idle");
      await until("idle", () => jobEvents("JOB-5").some((e) => e.type === "idle"));
      cli.kill();
      await cli.exited;
      await until("closed", () => jobEvents("JOB-5").some((e) => e.type === "closed"));
      await until("the tab record to go", () => !existsSync(join(cache, "remote", "tabs", "JOB-5.json")));
      await w.stop();
      expect(jobEvents("JOB-5").map((e) => e.type)).toEqual(["opened", "busy", "merged", "usage", "pushed", "idle", "closed"]);
      expect(jobEvents("JOB-5").find((e) => e.type === "pushed")).toMatchObject({ branch: "job/job-5" });
      expect(JSON.stringify(srv.events)).not.toContain("Keep it short"); // no prompt text goes back
    } finally {
      cli.kill();
    }
  }, LIMIT);

  test("decline reports once, with its reason; a declined job is not accepted", async () => {
    const r = await vt(root, "remote", "decline", "JOB-6", "--reason", "not  this week");
    expect(r.code).toBe(0);
    expect(r.out).toContain("Declined job JOB-6");
    const again = await vt(root, "remote", "decline", "JOB-6");
    expect(again.code).toBe(0);
    expect(again.out).toContain("already declined");
    expect(jobEvents("JOB-6")).toEqual([{ id: "JOB-6", type: "declined", at: expect.stringMatching(/Z$/), reason: "not this week" }]);
    expect(offersCache().offers).toEqual([]);
    const acc = await drive({}, "accept", "JOB-6");
    expect(acc.code).toBe(5);
    expect(acc.err).toContain("you declined job JOB-6");
  }, LIMIT);

  test("disconnect forgets the token and the cache", async () => {
    const r = await vt(root, "remote", "disconnect");
    expect(r.code).toBe(0);
    expect(existsSync(join(prefs, "remote.json"))).toBe(false);
    expect(existsSync(join(cache, "remote", "jobs.json"))).toBe(false);
    expect(existsSync(join(cache, "remote", "offers.json"))).toBe(false);
    expect(JSON.parse((await vt(root, "remote", "status", "--json")).out).connected).toBe(false);
  }, LIMIT);
});

test("finish text: with tests steps the merge takes no command after --", () => {
  const text = (more: object) => finishText("merge", { branch: "main", repo: "/r", test: "", tests: null, ...more } as any, "T-1", "origin", "b", "main", null);
  expect(text({ tests: { steps: [] }, test: "bun test" })).toContain("vixtab ticket merge T-1 (it rebases");
  expect(text({ test: "bun test" })).toContain("vixtab ticket merge T-1 -- bun test (");
  expect(text({})).toContain("vixtab ticket merge T-1 -- <test command> (");
});
