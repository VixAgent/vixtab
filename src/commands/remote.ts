// vixtab remote connect | disconnect | status | repo | watch | show | log | open | accept | decline — follow the jobs a job
// source (a web app) runs elsewhere for this developer, open a job's result in a local worktree and tab, and run the jobs it
// offers to this machine in a tab here. Protocol: docs/remote-protocol.md.
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Args, type Options, has, parseArgs, specOf, str } from "../core/args.ts";
import { boardKind, syncBoard, ticketFile, ticketOnBoard } from "../core/boardstore.ts";
import { type SessionEntry, registry, sessionTokens, transcriptPath } from "../core/claude.ts";
import { type Config, defaultBranch, findRepo, isId, loadConfig, sessionLabel, worktreeOf } from "../core/config.ts";
import { eventsFile, lastEventSeq, readEvents } from "../core/events.ts";
import { gone } from "../core/locks.ts";
import { alive } from "../core/proc.ts";
import {
  type Conn, type Finish, type JobItem, type JobTab, type LogLine, type Offer, type TabRecord, JOBS_DAYS, RemoteError, allowedRepos, applyUpdates, call,
  checkJobId, checkToken, checkUrl, cloneFor, connFile, dropConn, dropOffers, dropState, dropTab, emptyState, fetchTranscript, getJob, getLog, jobsFile,
  jobsNextPath, offerOf, offersFile, readConn, readOffers, readState, readTabs, remotesOf, requireConn, saveConn, saveRepos, sendEvent, tabsDir,
  updatesPath, watchLocks, writeOffers, writeState, writeTab,
} from "../core/remote.ts";
import { git, run } from "../core/run.ts";
import { isDone, readClaim } from "../core/claims.ts";
import { excludeLocally } from "../core/ticketwt.ts";
import { type Imported, droppedLine, importTranscript, transcriptText } from "../core/transcript.ts";
import { selfArgv } from "../core/self.ts";
import { VixError, fail, native, norm, nowIso, samePath, sleep, tidy } from "../core/util.ts";
import { platform } from "../platform/index.ts";
import { type OpenOptions, openOne } from "./session.ts";

export const HELP = `vixtab remote — follow jobs that a job source (a web app) runs elsewhere for you, open their results here

  remote connect <url>            read the token from stdin (typed: not shown), check it with one updates call, store url
                                  and token next to VixTab's prefs in a file only the current user can read (mode 600; on
                                  Windows an ACL for the current user only). https:// (http:// only for localhost)
  remote disconnect               forget the url, the token, the jobs cache and the tabs being followed
  remote status [--json]          url, last call, cursor, number of jobs, the watch process, allowed clones (never the token)
  remote repo add <folder>        allow a local clone: a job's repo.url is matched to a clone by its git remote URLs (https
  remote repo list | remove <folder>   and ssh alike, with or without .git)
  remote watch [--jobs] [--json]  keep the long poll (one per machine; a second one exits 5 with the holder's PID), store the
                                  cursor after each answer (a restart gets what it missed), back off 5 s → 5 min on errors.
                                  Writes the jobs of the last ${JOBS_DAYS} days to ~/.cache/vixtab/remote/jobs.json for other
                                  processes. Prints one line per change (--json: one JSON object per line). Also tells the
                                  job source when a tab opened by remote open or accept has closed, and how an accepted
                                  job's tab goes: busy, idle, merged, pushed, its token usage.
                                  --jobs: also polls jobs/next and lists each job offered to run on this machine, once
                                  (--json: {"type":"job",…}); kept in ~/.cache/vixtab/remote/offers.json. Starts nothing.
                                  --parent <pid>: stops (exit 0) once that process is gone (the VS Code extension's window)
  remote accept <id> [--trust] [--no-gate]
                                  run an offered job here: picks the allowed clone, git fetch, a ticket <id> (ticket new
                                  --id, the job's prompt as its Request) claimed on the job's branch from <remote>/<base>,
                                  then a tab labeled <prefix>-<id> with the job's prompt pre-filled (not sent), followed by
                                  where to work and how to finish (merge, pull request or pushed branch). Reports "opened"
  remote decline <id> [--reason "…"]   tell the job source you will not run it (once; the offer is dropped)
  remote show <id> [--json]       a job: state, result, branch, PR, tokens, summary, commits, sessions, decisions
  remote log <id> [--follow [--every S]]   its log; --follow: every S seconds (default 10) until the job has ended
  remote open <id> [--no-tab] [--trust] [--no-gate]
                                  the job's result here: picks the allowed clone, git fetch, a ticket <id> (ticket new --id)
                                  claimed on the job's branch (from the last commit when the result is "merged", else
                                  <remote>/<branch>), .vixtab-result.md in the worktree (state, summary, commits, last 50 log
                                  lines; excluded from git), then a tab labeled <prefix>-<id> with a prompt pre-filled (not
                                  sent): read .vixtab-result.md and wait for your question. When the job's work session
                                  has transcript: true, the tab opens on that session instead (its history, on your
                                  account): asked from the runner, fetched every 5 s for at most 3 min, its SHA-256 checked,
                                  then session import into the clone; the prompt says the worktree path changed. Any step
                                  that fails: the .vixtab-result.md tab, with the reason ("transcript: not used — …").
                                  Reports "opened", and "closed" when that tab closes (through remote watch). --no-tab:
                                  worktree and file only, no transcript, no event.
                                  The tab opens in a VS Code window of the clone (its main window, else a ticket window
                                  of it), whichever window runs the command. --trust (open, accept): tell Claude Code to
                                  trust the clone first, when it does not yet (exit 3 with "trust:" otherwise).
                                  --no-gate (open, accept): open the tab even when the resource gate is closed (CPU, RAM,
                                  the usage limit), as after a click in the VS Code extension; without it: exit 6

Exit codes: 2 usage, not connected, or no allowed clone of the job's repository · 3 the job source refused the token, or
Claude Code does not trust the clone yet ("trust:", see --trust) ·
4 no such job for this token (not found, or another user's) · 5 remote watch already runs, or the job is already done,
declined or accepted · 6 the tab did not open ("NOT OPENED": the resource gate, see --no-gate, or no window
could take it) · 1 network or server error.`;

/** A job that has not ended yet: log --follow goes on. */
const ACTIVE = new Set(["waiting-approval", "approved", "running"]);
const MIN_BACKOFF = 5_000, MAX_BACKOFF = 300_000;
/** How often watch checks the tabs it follows. VIXTAB_REMOTE_TAB_EVERY_MS: tests. */
const tabEveryMs = () => Number(process.env.VIXTAB_REMOTE_TAB_EVERY_MS ?? 10_000);
/** How long a tab's CLI must be gone before "closed" is sent (a window reload restarts it). VIXTAB_REMOTE_TAB_GRACE_MS: tests. */
const tabGraceMs = () => Number(process.env.VIXTAB_REMOTE_TAB_GRACE_MS ?? 30_000);

/** What remote open talks to besides the job source: the tab opener (a fake in the tests). */
export type RemoteDeps = { openTab: (c: Config, name: string, o: OpenOptions) => Promise<string[]> };
const realDeps: RemoteDeps = { openTab: (c, name, o) => openOne(c, name, o) };

export const OPTIONS: Options = {
  connect: "",
  disconnect: "",
  status: "--json",
  repo: "",
  watch: "--jobs --json --parent <pid>",
  accept: "--trust --no-gate",
  decline: "--reason <text>",
  show: "--json",
  log: "--follow [--every <s>]",
  open: "--no-tab --trust --no-gate",
};

export async function remote(argv: string[], deps: RemoteDeps = realDeps): Promise<void> {
  const [action, ...rest] = argv;
  const a = parseArgs(rest, specOf(argv, OPTIONS));
  switch (action) {
    case "connect":
      return connect(a);
    case "disconnect": {
      const conn = readConn();
      dropConn();
      dropState();
      dropOffers();
      rmSync(tabsDir(), { recursive: true, force: true });
      console.log(conn ? `Disconnected from ${conn.url}: the token, the jobs cache, the offered jobs and the followed tabs are removed.` : "Not connected (nothing to remove).");
      return;
    }
    case "status":
      return status(a);
    case "repo":
      return repo(a);
    case "watch":
      return watch(a);
    case "show": {
      const conn = requireConn();
      const job = await getJob(conn, checkJobId(a._[0]));
      console.log(has(a, "json") ? JSON.stringify(job, null, 1) : jobReport(job).join("\n"));
      return;
    }
    case "log":
      return log(a);
    case "open":
      return open(a, deps);
    case "accept":
      return accept(a, deps);
    case "decline":
      return decline(a);
    default:
      console.log(HELP);
      if (action && action !== "help") process.exitCode = 2;
  }
}

// ── connect, status, repo ──────────────────────────────────────────────────────────────────────────────────────────────────
/** The token: typed at a terminal without echo, or the first line of what is piped in. */
async function readSecret(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const reader = Bun.stdin.stream().getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (/[\r\n]/.test(buf)) break;
    }
    return buf.split(/\r?\n/)[0].trim();
  }
  process.stderr.write(prompt);
  return await new Promise<string>((ok, no) => {
    let s = "";
    const end = (v: string | null) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      v === null ? no(new VixError("cancelled", 130)) : ok(v.trim());
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString()) {
        if (ch === "\r" || ch === "\n") return end(s);
        if (ch === "\u0003" || ch === "\u0004") return end(null);
        if (ch === "\u007f" || ch === "\b") s = s.slice(0, -1);
        else if (ch >= " ") s += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}

async function connect(a: Args): Promise<void> {
  const url = checkUrl(a._[0] ?? fail("usage: vixtab remote connect <url>   (the token is read from stdin)", 2));
  const token = checkToken(await readSecret(`Token for ${url} (not shown): `));
  const conn: Conn = { url, token, connectedAt: nowIso() };
  // The same url and token again keep the cursor; another token may be another user: start afresh.
  const old = readConn();
  const s = old && old.url === url && old.token === token ? readState(url) : emptyState(url);
  const items = applyUpdates(s, await call(conn, "GET", updatesPath(s.cursor, 0)));
  saveConn(url, token);
  writeState(s);
  console.log(`Connected to ${url}: ${s.jobs.length} job(s) of the last ${JOBS_DAYS} days${items.length ? "" : " (no change since the last call)"}.`);
  console.log(`  token : stored in ${native(connFile())}, readable by the current user only (never printed)`);
  console.log(`  next  : vixtab remote watch, in the background (the VS Code extension starts it), and vixtab remote repo add <clone>`);
}

function status(a: Args): void {
  const conn = readConn();
  const s = conn ? readState(conn.url) : null;
  const w = watchLocks().held("watch").find((x) => x.name === "watch")?.owner ?? null;
  const o = conn ? readOffers(conn.url) : null;
  const out = {
    connected: !!conn, url: conn?.url ?? null, connectedAt: conn?.connectedAt ?? null, lastCall: s?.lastCall ?? null, lastError: s?.lastError ?? null,
    cursor: s?.cursor ?? null, jobs: s?.jobs.length ?? 0, cache: native(jobsFile()), watch: w ? { pid: w.pid, since: w.at } : null, repos: allowedRepos().map(native),
    offers: o?.offers.map((x) => x.id) ?? [], offersFile: native(offersFile()),
  };
  if (has(a, "json")) return void console.log(JSON.stringify(out, null, 1));
  if (!conn) return void console.log("Not connected. vixtab remote connect <url> (the token is read from stdin).");
  console.log(`connected : ${conn.url} (since ${conn.connectedAt})`);
  console.log(`last call : ${out.lastCall ?? "none yet"}${out.lastError ? ` — error: ${out.lastError}` : out.lastCall ? " (ok)" : ""}`);
  console.log(`cursor    : ${out.cursor ?? "none (from the start)"}`);
  console.log(`jobs      : ${out.jobs} of the last ${JOBS_DAYS} days (${out.cache})`);
  console.log(`watch     : ${w ? `pid ${w.pid}, since ${w.at}` : "not running (vixtab remote watch)"}`);
  console.log(`offered   : ${out.offers.length ? `${out.offers.join(", ")} (vixtab remote accept <id> | decline <id>)` : "none (remote watch --jobs lists them)"}`);
  console.log(`clones    : ${out.repos.length ? out.repos.join(", ") : "none allowed (vixtab remote repo add <folder>)"}`);
}

function repo(a: Args): void {
  const [what, folder] = a._;
  const repos = allowedRepos();
  if (what === "list") {
    if (!repos.length) return void console.log("No clone allowed yet: vixtab remote repo add <folder>");
    for (const r of repos) {
      const rs = existsSync(r) ? remotesOf(r) : [];
      console.log(`${native(r)}${existsSync(r) ? "" : "   (missing)"}`);
      for (const x of rs) console.log(`  ${x.name.padEnd(10)} ${x.url}`);
    }
    return;
  }
  if (what !== "add" && what !== "remove") fail("usage: vixtab remote repo add <folder> | list | remove <folder>", 2);
  if (!folder) fail(`usage: vixtab remote repo ${what} <folder>`, 2);
  const dir = norm(resolve(folder));
  if (what === "remove") {
    const left = repos.filter((r) => !samePath(r, dir));
    if (left.length === repos.length) fail(`${native(dir)} is not an allowed clone (vixtab remote repo list)`, 2);
    saveRepos(left);
    return void console.log(`Removed ${native(dir)}: remote open no longer uses it.`);
  }
  if (!existsSync(dir)) fail(`no such folder: ${native(dir)}`, 2);
  const main = findRepo(dir); // a linked worktree counts as its main checkout
  const rs = remotesOf(main);
  if (!rs.length) fail(`${native(main)} has no git remote: a job's repository is matched to a clone by its remote URL`, 2);
  if (repos.some((r) => samePath(r, main))) return void console.log(`${native(main)} is already allowed.`);
  saveRepos([...repos, main]);
  console.log(`Allowed ${native(main)} (${rs.map((r) => `${r.name} ${r.url}`).join(", ")}): remote open puts the results of its jobs here.`);
}

// ── watch ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const itemLine = (it: JobItem) =>
  `${it.at} ${it.id} ${it.state}${it.result ? ` (${it.result})` : ""}${it.branch ? ` [${it.branch}]` : ""} ${it.title}${it.reason ? ` — ${it.reason}` : ""}`;
const sameConn = (x: Conn | null, y: Conn) => !!x && x.url === y.url && x.token === y.token;

async function watch(a: Args): Promise<void> {
  const json = has(a, "json");
  const parentArg = str(a, "parent");
  const parent = parentArg === undefined ? 0 : Number(parentArg);
  if (parentArg !== undefined && !(Number.isInteger(parent) && parent > 0)) fail("--parent: a process id", 2);
  let conn = requireConn();
  const L = watchLocks();
  const release = L.tryTake("watch", "remote watch");
  if (!release) {
    const o = L.owner("watch");
    fail(`remote watch already runs on this machine (pid ${o?.pid ?? "?"}, since ${o?.at ?? "?"}): one per machine — other programs read ${native(jobsFile())}`, 5);
  }
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(0));
  let s = readState(conn.url);
  console.error(`remote watch: ${conn.url}, pid ${process.pid}, ${s.cursor === null ? "from the start" : `after cursor ${s.cursor}`}; jobs in ${native(jobsFile())}`);
  let checking = false;
  const tick = async () => {
    // The window that started this watch is gone (closed, or its extension host crashed): another window starts its own.
    if (parent && !alive(parent)) {
      console.error(`remote watch: the parent process ${parent} is gone — stopping`);
      release();
      process.exit(0);
    }
    if (checking) return;
    checking = true;
    try {
      await checkTabs();
    } catch (e) {
      console.error(`remote watch: tabs: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      checking = false;
    }
  };
  await tick();
  const timer = setInterval(tick, tabEveryMs());

  const updates = async () => {
    let delay = 0;
    for (;;) {
      const now = readConn();
      if (!now) return void console.error("remote watch: disconnected (vixtab remote disconnect) — stopping");
      if (!sameConn(now, conn)) {
        conn = now;
        s = readState(conn.url);
        console.error(`remote watch: the connection changed, now ${conn.url}`);
      }
      const t0 = Date.now();
      try {
        const answer = await call(conn, "GET", updatesPath(s.cursor, 55), { timeoutMs: 75_000 });
        if (!sameConn(readConn(), conn)) continue; // reconnected meanwhile: this answer belongs to the old connection
        const items = applyUpdates(s, answer);
        writeState(s);
        for (const it of items) console.log(json ? JSON.stringify(it) : itemLine(it));
        delay = 0;
        if (!items.length && Date.now() - t0 < 1000) await sleep(2000); // a server that does not hold the request: no hammering
      } catch (e) {
        if (!(e instanceof VixError)) throw e;
        delay = delay ? Math.min(MAX_BACKOFF, delay * 2) : MIN_BACKOFF;
        if (sameConn(readConn(), conn)) {
          Object.assign(s, { lastCall: nowIso(), lastError: e.message });
          writeState(s);
        }
        console.error(`remote watch: ${e.message} — next try in ${delay / 1000} s`);
        await sleep(delay);
      }
    }
  };

  /** jobs/next: each job offered to this machine, listed once and kept in offers.json; nothing starts without remote accept. */
  const offered = async () => {
    let jc = conn, delay = 0;
    for (;;) {
      const now = readConn();
      if (!now) return;
      if (!sameConn(now, jc)) jc = now;
      const t0 = Date.now();
      try {
        const answer = await call<{ job?: unknown }>(jc, "GET", jobsNextPath(readOffers(jc.url).after, 55), { timeoutMs: 75_000 });
        if (!sameConn(readConn(), jc)) continue;
        if (!answer || typeof answer !== "object" || !("job" in answer)) throw new RemoteError(`${jc.url}: the jobs/next answer has no job field`, 1);
        const raw: any = answer.job ?? null, got = raw === null ? null : offerOf(raw);
        const o = readOffers(jc.url); // re-read: accept and decline change it meanwhile
        let fresh = false;
        if (raw !== null && typeof raw?.id === "string") o.after = raw.id;
        if (typeof got === "string") console.error(`remote watch: jobs/next returned a job VixTab cannot run (${got}) — skipped`);
        else if (got && !o.offers.some((x) => x.id === got.id) && !o.declined.some((d) => d.id === got.id) && !readTabs().some((t) => t.id === got.id && t.job)) {
          o.offers.unshift(got);
          fresh = true;
        }
        Object.assign(o, { lastCall: nowIso(), lastError: null });
        writeOffers(o);
        if (fresh && got && typeof got !== "string") console.log(json ? JSON.stringify({ type: "job", ...got }) : offerLine(got));
        delay = 0;
        if (!fresh && Date.now() - t0 < 1000) await sleep(2000); // the same job again, or a server that does not hold the request
      } catch (e) {
        if (!(e instanceof VixError)) throw e;
        delay = delay ? Math.min(MAX_BACKOFF, delay * 2) : MIN_BACKOFF;
        if (sameConn(readConn(), jc)) {
          const o = readOffers(jc.url);
          writeOffers(Object.assign(o, { lastCall: nowIso(), lastError: e.message }));
        }
        console.error(`remote watch: jobs: ${e.message} — next try in ${delay / 1000} s`);
        await sleep(delay);
      }
    }
  };

  try {
    await Promise.all([updates(), has(a, "jobs") ? offered() : null]);
  } finally {
    clearInterval(timer);
    release();
  }
}

const offerLine = (o: Offer) =>
  `${o.at} job ${o.id} offered${o.label ? ` [${o.label}]` : ""}: ${o.title || "(no title)"} — ${o.repo.url} ${o.base ?? "(main)"} → ${o.branch ?? `vixtab/${o.id}`}, ` +
  `finish ${o.finish}. vixtab remote accept ${o.id} | vixtab remote decline ${o.id}`;

/**
 * The tabs remote open and accept opened: "opened" again where it could not be sent, "closed" once the tab's CLI has been
 * gone for the grace time (no live process of its session: a window reload starts a new one for the same session). For an
 * accepted job also busy / idle, merged, pushed and usage (followJob), and the last usage before "closed".
 */
export async function checkTabs(now = Date.now(), graceMs = tabGraceMs()): Promise<void> {
  const conn = readConn();
  if (!conn) return;
  const sessions = registry() as (SessionEntry & { status?: unknown })[];
  for (const t of readTabs()) {
    if (t.url !== conn.url) {
      dropTab(t.id); // a tab of a job source that is no longer connected
      continue;
    }
    try {
      if (!t.opened) {
        await sendEvent(conn, t.id, "opened", t.at);
        t.opened = true;
        writeTab(t);
      }
      const pidLive = t.pid > 0 && !gone({ pid: t.pid, host: hostname(), at: "", note: "", started: t.started });
      const other = t.sessionId ? sessions.find((e) => e.sessionId === t.sessionId && e.pid !== t.pid && alive(e.pid)) : undefined;
      const live = pidLive || !!other;
      if (live) {
        if (other && !pidLive) Object.assign(t, { pid: other.pid, started: platform.startKey(other.pid) });
        if (t.goneSince || other) {
          delete t.goneSince;
          writeTab(t);
        }
      }
      if (t.job) await followJob(conn, t, live ? sessions.find((e) => e.pid === t.pid && (!t.sessionId || e.sessionId === t.sessionId))?.status : undefined);
      if (live) continue;
      if (!t.goneSince) {
        t.goneSince = new Date(now).toISOString().replace(/\.\d+Z$/, "Z");
        writeTab(t);
      }
      if (now - Date.parse(t.goneSince) < graceMs) continue;
      if (t.job) await reportUsage(conn, t);
      await sendEvent(conn, t.id, "closed", t.goneSince);
      dropTab(t.id);
      console.error(`remote watch: the tab ${t.label} of ${t.id} closed — told ${conn.url}`);
    } catch (e) {
      if (e instanceof RemoteError && e.status === 404) dropTab(t.id); // the job is gone (or not this user's): nobody to tell
      else if (!(e instanceof VixError)) throw e; // network: next check
    }
  }
}

/** Size of each accepted job's events.jsonl when it was last read (this process): unchanged, nothing new to read. */
const eventsSize = new Map<string, number>();

/**
 * An accepted job's tab, each check: `ticket merge` and `done` of its ticket from the clone's events.jsonl (merged with its
 * branch and commits, then usage), busy / idle when the census (Claude Code's registry) changes, and pushed when the job
 * branch's remote-tracking ref has moved (any push from the clone). Each step is saved once sent, so a failed call is retried
 * from there at the next check.
 */
async function followJob(conn: Conn, t: TabRecord, status: unknown): Promise<void> {
  const j = t.job!;
  let size = -1;
  try {
    size = statSync(eventsFile(j.home)).size;
  } catch {}
  if (size !== eventsSize.get(t.id)) {
    for (const e of readEvents(j.home, j.seq)) {
      const mine = e.id === t.id;
      if (mine && e.type === "merged") {
        await sendEvent(conn, t.id, "merged", e.at, { branch: typeof e.branch === "string" ? e.branch : j.branch, commits: Array.isArray(e.commits) ? e.commits : [] });
        console.error(`remote watch: ${t.id} merged — told ${conn.url}`);
      }
      if (mine && e.type === "done") j.done = true;
      j.seq = e.seq;
      writeTab(t);
      if (mine && (e.type === "merged" || e.type === "done")) await reportUsage(conn, t);
    }
    eventsSize.set(t.id, size);
  }
  if ((status === "busy" || status === "idle") && status !== j.state) {
    await sendEvent(conn, t.id, status);
    j.state = status;
    writeTab(t);
  }
  const sha = trackedSha(j.repo, j.remote, j.branch);
  if (sha && sha !== j.pushed) {
    await sendEvent(conn, t.id, "pushed", nowIso(), { branch: j.branch });
    j.pushed = sha;
    writeTab(t);
    console.error(`remote watch: ${t.id} pushed ${j.branch} — told ${conn.url}`);
    await reportUsage(conn, t);
  }
}

/** The token totals of an accepted job's tab session (its sub-agents included), sent when they changed since the last time. */
async function reportUsage(conn: Conn, t: TabRecord): Promise<void> {
  const j = t.job!;
  if (!t.sessionId) return;
  const tokens = sessionTokens(transcriptPath(t.cwd, t.sessionId));
  const key = JSON.stringify(tokens);
  if (key === j.usage || (j.usage === undefined && !tokens.turns)) return;
  await sendEvent(conn, t.id, "usage", nowIso(), { tokens });
  j.usage = key;
  writeTab(t);
}

// ── show, log ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
const txt = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const fmtN = (n: number) => n.toLocaleString("en-US");
function duration(a: string, b: string): string {
  const ms = Date.parse(b) - Date.parse(a);
  if (!(ms >= 0)) return "";
  const m = Math.round(ms / 60_000);
  return m < 1 ? `${Math.round(ms / 1000)} s` : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** A job's detail as markdown lines (remote show, and the head of .vixtab-result.md). */
export function jobReport(j: any): string[] {
  const L: string[] = [`# ${txt(j.id)}: ${txt(j.title)}`, ""];
  const fact = (k: string, v: string) => v && L.push(`- **${k}:** ${v}`);
  fact("State", `${txt(j.state)}${j.result ? ` (${txt(j.result)})` : ""}`);
  fact("Reason", txt(j.reason));
  fact("Repository", txt(j.repo?.url));
  fact("Branch", j.branch ? `${txt(j.branch)}${j.base ? ` (from ${txt(j.base)})` : ""}${j.target ? `, target ${txt(j.target)}` : ""}` : "");
  fact("Pull request", j.pr?.url ? `${txt(j.pr.url)}${j.pr.number ? ` (#${txt(j.pr.number)})` : ""}` : "");
  const took = j.startedAt && j.finishedAt ? duration(txt(j.startedAt), txt(j.finishedAt)) : "";
  fact("Started", j.startedAt ? `${txt(j.startedAt)}${j.finishedAt ? `, finished ${txt(j.finishedAt)}${took ? ` (${took})` : ""}` : ""}` : "");
  const t = j.tokens;
  if (t && typeof t === "object")
    fact("Tokens", `input ${fmtN(num(t.input))} · output ${fmtN(num(t.output))} · cache write ${fmtN(num(t.cacheCreation))} · cache read ${fmtN(num(t.cacheRead))} · ${fmtN(num(t.turns))} turns`);
  fact("Web", txt(j.url));
  L.push("", "## Summary", "", txt(j.summary).trim() || "_(none)_", "", "## Commits", "");
  const commits = Array.isArray(j.commits) ? j.commits : [];
  if (!commits.length) L.push("_(none)_");
  for (const c of commits) {
    const files = Array.isArray(c?.files) ? c.files.length : num(c?.files);
    L.push(`- \`${txt(c?.sha).slice(0, 10)}\` ${txt(c?.title)} — ${files} file${files === 1 ? "" : "s"}, +${num(c?.added)} −${num(c?.deleted)}`);
  }
  const sessions = Array.isArray(j.sessions) ? j.sessions : [];
  if (sessions.length) {
    L.push("", "## Sessions", "");
    for (const x of sessions) L.push(`- ${txt(x?.role) || "work"}: ${txt(x?.sessionId) || txt(x?.id)}${x?.model ? ` (${txt(x.model)})` : ""}${x?.transcript ? " — transcript kept by the runner" : ""}`);
  }
  const decisions = Array.isArray(j.decisions) ? j.decisions : [];
  if (decisions.length) {
    L.push("", "## Decisions", "");
    for (const d of decisions) L.push(`- ${txt(d?.at)}: ${txt(d?.text)}`);
  }
  return L;
}

const logText = (l: LogLine) => `${l.at} ${l.kind.padEnd(7)} ${l.text}`;

async function log(a: Args): Promise<void> {
  const conn = requireConn();
  const id = checkJobId(a._[0]);
  const every = Number(str(a, "every") ?? 10);
  if (!(every > 0)) fail("--every: a number of seconds", 2);
  let next = 0;
  for (;;) {
    const r = await getLog(conn, id, next);
    for (const l of r.lines) console.log(logText(l));
    next = r.next;
    if (!has(a, "follow")) return;
    const job = await getJob(conn, id);
    if (!ACTIVE.has(txt(job?.state))) {
      for (const l of (await getLog(conn, id, next)).lines) console.log(logText(l)); // lines written as it ended
      return void console.error(`(job ${id} is ${txt(job?.state)}${job?.result ? ` (${txt(job.result)})` : ""})`);
    }
    await sleep(every * 1000);
  }
}

// ── open ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
export const RESULT_FILE = ".vixtab-result.md";

/** A fence longer than any run of backticks in `text`. */
const fence = (text: string) => "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));

export function resultText(job: any, conn: Conn, lines: LogLine[]): string {
  const [head, ...rest] = jobReport(job);
  const logBody = lines.map(logText).join("\n") || "(no log lines)";
  const f = fence(logBody);
  return [
    head,
    "",
    `The result of a job run by ${conn.url}, written by vixtab remote open at ${nowIso()}. This file is not part of the repository (git ignores it here).`,
    ...rest,
    "",
    `## Last ${lines.length} log lines`,
    "",
    f,
    logBody,
    f,
    "",
  ].join("\n");
}

/**
 * The job's work session (the last one with role "work") as a session of the clone, labeled like the tab: asked from the
 * runner, its SHA-256 checked, then `session import`. null, with the reason printed, when any step fails: the tab then opens
 * on .vixtab-result.md.
 */
async function importJobSession(conn: Conn, job: any, id: string, c: Config, label: string): Promise<Imported | null> {
  const work = (Array.isArray(job.sessions) ? job.sessions : []).filter((x: any) => x && typeof x === "object" && (txt(x.role) || "work") === "work");
  const s = work.filter((x: any) => x.transcript === true && txt(x.id)).at(-1);
  if (!s) {
    console.log(`transcript: ${work.length ? "the runner keeps no transcript of the job's session" : "the job lists no session"}: the tab opens on ${RESULT_FILE}`);
    return null;
  }
  const sid = txt(s.id);
  try {
    const r = importTranscript(transcriptText(await fetchTranscript(conn, id, sid, (l) => console.error(l))), c.repo, label);
    console.log(`transcript: session ${sid} of ${id}${txt(s.sessionId) ? ` (${txt(s.sessionId)} on the runner)` : ""} imported as session=${r.id}, ${r.kept} lines; left out: ${droppedLine(r.dropped)}`);
    return r;
  } catch (e) {
    const why = (e instanceof Error ? e.message : String(e)).split("\n")[0];
    console.log(`transcript: not used — ${why}; the tab opens on ${RESULT_FILE} instead`);
    return null;
  }
}

/** The allowed clone of a job's repository and its own VixTab config, whatever repository this command was started in. */
function jobClone(repoUrl: string, id: string): { c: Config; remote: string } {
  const clone = cloneFor(repoUrl);
  if (!clone) fail(`no allowed clone of ${repoUrl} on this machine: clone it, then vixtab remote repo add <folder> (vixtab remote repo list shows the allowed ones)`, 2);
  delete process.env.VIXTAB_REPO;
  const c = loadConfig(clone.dir);
  if (!isId(c, id)) fail(`job id ${id} cannot be a ticket id on this machine (capital letters or digits, "-", a number, such as JOB-12)`, 2);
  return { c, remote: clone.remote };
}

/** The vixtab CLI in the clone, failing with its output. */
function vtIn(c: Config) {
  const env = { ...process.env };
  return (what: string, ...args: string[]) => {
    const r = run([...selfArgv(), ...args], c.repo, env);
    if (r.code !== 0) throw new VixError(`${what} failed (exit ${r.code}):\n${(r.err || r.out).trim()}`, r.code);
    return r;
  };
}

const knownRef = (c: Config, ref: string) => git(c.repo, "rev-parse", "-q", "--verify", `${ref}^{commit}`).code === 0;

/**
 * The ticket <id> on the clone's board (created with `body` when missing, after a board when there is none), claimed on
 * `branch` (null: vixtab/<id>) from `from`. A claimed ticket whose worktree is there is used as it is. Returns the worktree.
 */
function ticketForJob(c: Config, id: string, title: string, body: string, branch: string | null, from: string): string {
  const vt = vtIn(c);
  if (boardKind(c) === "none") {
    vt("vixtab init", "init");
    console.log(`(${native(c.repo)} had no VixTab board: created one with vixtab init)`);
  }
  syncBoard(c);
  if (!ticketOnBoard(c, id)) {
    const tmp = mkdtempSync(join(tmpdir(), "vixtab-job-"));
    try {
      writeFileSync(join(tmp, "body.md"), body);
      const t = title.replace(/\s+/g, " ").replace(/^-+/, "").trim().slice(0, 120) || id;
      vt(`vixtab ticket new --id ${id}`, "ticket", "new", t, "--id", id, "--body-file", join(tmp, "body.md"));
    } finally {
      tidy(tmp, { recursive: true });
    }
  }
  const W = worktreeOf(c, id), label = sessionLabel(c, id);
  if (isDone(c, id)) fail(`${id} is already done on the board of ${native(c.repo)}: nothing to open`, 5);
  const held = readClaim(c, id);
  if (held && existsSync(W)) console.log(`${id} is already claimed (by ${held.session}): its worktree ${native(W)} is used as it is.`);
  else {
    const r = vt(
      `vixtab ticket claim ${id}`,
      "ticket", "claim", id, "--as", label, ...(branch && branch !== c.branch ? ["--branch", branch] : []), "--from", from, ...(held || existsSync(W) ? ["--takeover"] : []),
    );
    process.stdout.write(r.out);
  }
  return W;
}

/**
 * Open the tab with `prompt` pre-filled, tell the job source ("opened"; watch retries when it fails) and follow the tab.
 * `resumed`: the tab opens on that imported session; when Claude Code cannot show it (an empty tab), the imported file is
 * removed and the tab opens with the `fallback` prompt instead. `trust`: --trust (Claude Code is told to trust the clone).
 */
async function openJobTab(
  conn: Conn, c: Config, id: string, prompt: string, deps: RemoteDeps,
  o: { job?: (sessionId: string) => JobTab; resumed?: { imported: Imported; fallback: string }; trust?: boolean; noGate?: boolean } = {},
): Promise<void> {
  const { job, resumed } = o;
  const options = (p: string, s?: Imported): OpenOptions => ({
    cwd: c.repo, prompt: p, model: undefined, focus: true, here: false, trust: !!o.trust, gate: !o.noGate, waitMs: 600_000, gateWaitMs: 0, timings: false,
    say: (l) => console.error(l), session: s ? { id: s.id, model: s.model } : undefined,
    // The clone's own window (Claude Code opens only sessions of a window's folder), not the caller's when it shows another
    // project: the VS Code extension runs this from any window.
    projectWindow: true,
  });
  let out: string[];
  try {
    out = await deps.openTab(c, id, options(prompt, resumed?.imported));
  } catch (e) {
    if (!resumed) throw e;
    // A tab that is open but slow to start its CLI shows the imported session: keep it. Otherwise no tab shows it.
    if (!(e instanceof VixError && /did not start its Claude process/.test(e.message))) tidy(resumed.imported.file);
    if (!(e instanceof VixError && e.code === 4 && /empty tab/.test(e.message))) throw e;
    console.log(`transcript: not used — the tab did not open the imported session (${e.message.split("\n")[0]}); the tab opens on ${RESULT_FILE} instead`);
    out = await deps.openTab(c, id, options(resumed.fallback));
  }
  for (const l of out) console.log(l);
  const m = /^session=(\S+) .*?\bpid=(\d+)/.exec(out[0] ?? "");
  const pid = Number(m?.[2] ?? 0), sessionId = m?.[1] ?? "";
  const rec: TabRecord = {
    id, url: conn.url, label: sessionLabel(c, id), sessionId, pid, started: pid ? platform.startKey(pid) : 0, cwd: c.repo, at: nowIso(), opened: false,
    ...(job ? { job: job(sessionId) } : {}),
  };
  try {
    await sendEvent(conn, id, "opened", rec.at);
    rec.opened = true;
  } catch (e) {
    if (!(e instanceof VixError)) throw e;
    console.error(`Warning: could not tell ${conn.url} that the tab is open (${e.message}); remote watch tries again.`);
  }
  writeTab(rec);
  if (!watchLocks().held("watch").some((x) => x.name === "watch"))
    console.log(`Note: vixtab remote watch is not running: ${conn.url} hears how this tab goes once it runs (the VS Code extension starts it).`);
}

async function open(a: Args, deps: RemoteDeps): Promise<void> {
  const conn = requireConn();
  const id = checkJobId(a._[0]);
  const job = await getJob(conn, id);
  const repoUrl = txt(job?.repo?.url) || fail(`job ${id} has no repo.url: no clone can be matched`, 1);
  const { c, remote: rem } = jobClone(repoUrl, id);

  const f = git(c.repo, "fetch", "-q", rem);
  if (f.code !== 0) fail(`git fetch ${rem} (in ${native(c.repo)}) failed:\n${f.err.trim()}`, 1);
  const commits = Array.isArray(job.commits) ? job.commits : [];
  const branch = txt(job.branch) || null;
  let from: string;
  if (job.result === "merged" && commits.length) {
    // The job branch may be gone after the merge: its last commit is on the target branch.
    from = txt(commits[commits.length - 1]?.sha);
    if (!/^[0-9a-f]{7,64}$/i.test(from)) fail(`job ${id}: the last commit has no valid sha ('${from}')`, 1);
    if (!knownRef(c, from)) git(c.repo, "fetch", "-q", rem, from);
    if (!knownRef(c, from)) fail(`job ${id}: commit ${from} is not in ${rem} (fetched in ${native(c.repo)})`, 1);
  } else if (branch && knownRef(c, `${rem}/${branch}`)) from = `${rem}/${branch}`;
  else {
    from = `${rem}/${txt(job.base) || c.branch}`;
    if (!knownRef(c, from)) fail(`job ${id}: neither its branch ${branch ?? "(none)"} nor ${from} is on ${rem}`, 1);
    console.log(`Note: the job's branch ${branch ?? "(none)"} is not on ${rem}: the worktree starts from ${from}.`);
  }

  const body = `## Request\n\n${txt(job.title)}\n\n${txt(job.summary).trim() || "_(no summary)_"}\n\nJob: ${txt(job.url) || conn.url}\n`;
  const W = ticketForJob(c, id, txt(job.title), body, branch, from);
  const lines = (await getLog(conn, id)).lines.slice(-50);
  writeFileSync(join(W, RESULT_FILE), resultText(job, conn, lines));
  excludeLocally(W, RESULT_FILE);
  const on = git(W, "symbolic-ref", "-q", "--short", "HEAD").out.trim();
  console.log(`worktree=${native(W)} branch=${on} result=${native(join(W, RESULT_FILE))}`);
  if (has(a, "no-tab")) return void console.log("(no tab: --no-tab)");

  // The job's own session, when the runner keeps its transcript: imported as a session of the clone (the tab's folder).
  const resumed = await importJobSession(conn, job, id, c, sessionLabel(c, id));
  const resultPrompt =
    `Job ${id} ran on another machine; its result is checked out in the worktree ${native(W)} (branch ${on}). Work only there: ` +
    `cd into it and read ${RESULT_FILE} (state, summary, commits, last log lines). Then wait for my question.`;
  if (!resumed) return openJobTab(conn, c, id, resultPrompt, deps, { trust: has(a, "trust"), noGate: has(a, "no-gate") });
  const sessionPrompt =
    `This session ran on another machine${resumed.fromCwd ? `, in ${resumed.fromCwd}` : ""} (job ${id}). Its result is now checked out here, in ` +
    `the worktree ${native(W)} (branch ${on}): the paths in the history above are those of the other machine, so work only in ` +
    `that worktree. ${RESULT_FILE} there has the job's state, summary, commits and last log lines. Wait for my question.`;
  await openJobTab(conn, c, id, sessionPrompt, deps, { resumed: { imported: resumed, fallback: resultPrompt }, trust: has(a, "trust"), noGate: has(a, "no-gate") });
}

// ── accept, decline: jobs offered to run on this machine ──────────────────────────────────────────────────────────────────
/** The commit the remote-tracking ref of `branch` points to in `repo` (a push from any worktree of the clone moves it), or null. */
function trackedSha(repo: string, remote: string, branch: string): string | null {
  const r = git(repo, "rev-parse", "-q", "--verify", `refs/remotes/${remote}/${branch}^{commit}`);
  return r.code === 0 ? r.out.trim() || null : null;
}

/** How the session ends the job, as the pre-filled prompt says it. */
export function finishText(finish: Finish, c: Config, id: string, remote: string, branch: string, base: string, ticket: string | null): string {
  const push = `git push -u ${remote} ${branch}`;
  if (finish === "push-branch") return `When the work is done: commit in the worktree and push its branch (${push}); do not merge it.`;
  if (finish === "pr")
    return `When the work is done: commit in the worktree, push its branch (${push}) and open a pull request into ${base} (gh pr create --base ${base} --head ${branch}); do not merge it.`;
  // With "tests" steps the steps are the gate: a command after -- would replace them.
  const test = c.tests ? "" : c.test ? ` -- ${c.test}` : " -- <test command>";
  return (
    `When the work is done: commit in the worktree, run vixtab ticket merge ${id}${test} (it rebases, tests and merges into ${c.branch}), ` +
    `write commits, tests and notes under ## Answer in ${ticket ? native(ticket) : `the ticket (vixtab ticket show ${id})`}, then run vixtab ticket done ${id} from ${native(c.repo)}.`
  );
}

async function accept(a: Args, deps: RemoteDeps): Promise<void> {
  const conn = requireConn();
  const id = checkJobId(a._[0]);
  const st = readOffers(conn.url);
  const no = st.declined.find((d) => d.id === id);
  if (no) fail(`you declined job ${id} at ${no.at} (vixtab remote decline): it is not run here`, 5);
  if (readTabs().some((t) => t.id === id && t.job && t.url === conn.url)) fail(`job ${id} is already accepted: its tab is open (remote watch reports how it goes)`, 5);
  // Listed by remote watch --jobs; else the job's detail, which carries the same fields for a job offered to this machine.
  let job = st.offers.find((o) => o.id === id) ?? null;
  if (!job) {
    const got = offerOf(await getJob(conn, id));
    if (typeof got === "string") fail(`job ${id} at ${conn.url} is not offered to run here (${got}): remote watch --jobs lists the jobs you can accept`, 2);
    job = got;
  }
  const { c, remote: rem } = jobClone(job.repo.url, id);
  const f = git(c.repo, "fetch", "-q", rem);
  if (f.code !== 0) fail(`git fetch ${rem} (in ${native(c.repo)}) failed:\n${f.err.trim()}`, 1);
  const base = job.base || c.branch, from = `${rem}/${base}`;
  if (!knownRef(c, from)) fail(`job ${id}: its base ${from} is not on ${rem} (fetched in ${native(c.repo)})`, 1);
  const branch = job.branch && job.branch !== c.branch ? job.branch : defaultBranch(id);

  const body =
    `## Request\n\n${job.prompt.trim()}\n\n## Job\n\n- **From:** ${job.url ?? conn.url}\n- **Repository:** ${job.repo.url}\n` +
    `- **Branch:** ${branch} (from ${base})\n- **Finish:** ${job.finish}\n`;
  const W = ticketForJob(c, id, job.title || id, body, branch, from);
  const on = git(W, "symbolic-ref", "-q", "--short", "HEAD").out.trim() || branch;
  console.log(`worktree=${native(W)} branch=${on} finish=${job.finish}`);

  const prompt =
    `${job.prompt.trim()}\n\n---\nVixTab ticket ${id} (job ${id} from ${job.url ?? conn.url}): the worktree ${native(W)} (branch ${on}, from ${base}) is ` +
    `claimed for it. Work only there: cd into it, then source .vixtab.env. ${finishText(job.finish, c, id, rem, on, base, ticketFile(c, id, W))}`;
  const seq = lastEventSeq(c.home), pushed = trackedSha(c.repo, rem, on);
  const finish = job.finish;
  await openJobTab(conn, c, id, prompt, deps, { job: () => ({ home: c.home, repo: c.repo, remote: rem, branch: on, finish, seq, pushed }), trust: has(a, "trust"), noGate: has(a, "no-gate") });
  const o = readOffers(conn.url);
  o.offers = o.offers.filter((x) => x.id !== id);
  writeOffers(o);
}

async function decline(a: Args): Promise<void> {
  const conn = requireConn();
  const id = checkJobId(a._[0]);
  const reason = str(a, "reason")?.replace(/\s+/g, " ").trim().slice(0, 300) || undefined;
  const was = readOffers(conn.url).declined.find((d) => d.id === id);
  if (was) return void console.log(`Job ${id} is already declined (told ${conn.url} at ${was.at}): nothing sent again.`);
  if (readTabs().some((t) => t.id === id && t.job && t.url === conn.url)) fail(`job ${id} is accepted and its tab is open: close the tab (${conn.url} hears "closed")`, 5);
  const at = nowIso();
  await sendEvent(conn, id, "declined", at, reason ? { reason } : {});
  const o = readOffers(conn.url); // re-read after the call: remote watch writes it too
  o.offers = o.offers.filter((x) => x.id !== id);
  o.declined.unshift({ id, at });
  writeOffers(o);
  console.log(`Declined job ${id}: told ${conn.url}${reason ? ` (reason: ${reason})` : ""}.`);
}
