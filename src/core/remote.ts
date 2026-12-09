// The connection to a job source (a web app that runs jobs for this developer elsewhere), as docs/remote-protocol.md describes
// it: the connection file (url + token, readable by the current user only), the HTTP client, the jobs cache that
// `vixtab remote watch` keeps for other processes, the tabs `remote open` opened, and matching a job's repository to a clone.
// The token is never printed, logged or put in an error message.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { VERSION } from "../version.ts";
import { CACHE } from "./bridge.ts";
import { Locks } from "./locks.ts";
import { prefsDir, readPrefs, savePrefs } from "./prefs.ts";
import { run } from "./run.ts";
import { IS_WIN, VixError, fail, native, norm, nowIso, sleep, writeAtomic } from "./util.ts";

// ── Files ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
export const connFile = () => join(prefsDir(), "remote.json");
export const remoteCache = () => join(CACHE, "remote");
/** The jobs of the last JOBS_DAYS days, the cursor and the last call: written by `remote watch`, read by anyone. */
export const jobsFile = () => join(remoteCache(), "jobs.json");
export const tabsDir = () => join(remoteCache(), "tabs");
export const watchLocks = () => new Locks(remoteCache());
export const JOBS_DAYS = 14;

export type Conn = { url: string; token: string; connectedAt: string };
export type JobItem = { id: string; title: string; state: string; result: string | null; reason: string | null; branch: string | null; url: string | null; at: string };
export type RemoteState = { url: string; cursor: string | null; lastCall: string | null; lastError: string | null; jobs: JobItem[] };
/**
 * A tab `remote open` or `remote accept` opened: watch reports `closed` to the job source once its CLI is gone. `job`: a job
 * accepted to run here (remote accept), whose tab's progress watch reports too.
 */
export type TabRecord = {
  id: string; url: string; label: string; sessionId: string; pid: number; started: number; cwd: string; at: string; opened: boolean; goneSince?: string;
  job?: JobTab;
};
/**
 * What watch follows of an accepted job's tab. home: the clone's VixTab home (its events.jsonl) · seq: the last event read
 * there · state: the last busy/idle sent · pushed: the job branch's remote-tracking commit last seen · usage: the token totals
 * last sent (JSON) · done: the ticket is done.
 */
export type JobTab = {
  home: string; repo: string; remote: string; branch: string; finish: Finish; seq: number; state?: "busy" | "idle"; pushed: string | null; usage?: string; done?: boolean;
};

export function readConn(): Conn | null {
  try {
    const c = JSON.parse(readFileSync(connFile(), "utf8"));
    return typeof c?.url === "string" && typeof c?.token === "string" && c.token ? c : null;
  } catch {
    return null;
  }
}
export const requireConn = () => readConn() ?? fail("not connected to a job source: run vixtab remote connect <url> (the token is read from stdin)", 2);

/** The base URL as stored: https (http only to this machine: the token must not cross a network in clear), no credentials. */
export function checkUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return fail(`not a URL: ${raw}`, 2);
  }
  if (u.username || u.password) fail("the URL must not carry credentials: the token is read from stdin", 2);
  if (u.search || u.hash) fail("the URL must not have a query or a fragment: it is the base the protocol's paths are added to", 2);
  const local = /^(localhost|127(\.\d+){3}|\[::1\])$/i.test(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) fail(`${u.protocol}//: use https:// (http:// only for localhost)`, 2);
  return u.toString().replace(/\/+$/, "");
}

export const checkToken = (t: string) => (t && t.length <= 4096 && !/[\s\x00-\x1f\x7f]/.test(t) ? t : fail("the token is empty, too long, or has spaces or control characters", 2));

/**
 * Write a file that only the current user can read: mode 600, or on Windows an ACL with one entry, the current user's
 * (inheritance removed). Set on an empty file before the secret goes in; the rename keeps it.
 */
export function writePrivate(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(tmp, "", { mode: 0o600 });
    if (IS_WIN) restrictToUser(tmp);
    else chmodSync(tmp, 0o600);
    writeFileSync(tmp, text);
    for (let i = 0; ; i++) {
      try {
        renameSync(tmp, file);
        break;
      } catch (e: any) {
        if (i >= 20 || !/^(EPERM|EBUSY|EACCES)$/.test(e?.code ?? "")) throw e;
        Bun.sleepSync(10 + 10 * i);
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  if (!IS_WIN) chmodSync(file, 0o600);
}

/** A Windows tool by its full path: Git for Windows puts a coreutils whoami.exe ahead of System32's on PATH. */
const system32 = (exe: string) => join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", exe);

function restrictToUser(file: string): void {
  const sid = /S-1-[\d-]+/.exec(run([system32("whoami.exe"), "/user", "/fo", "csv", "/nh"]).out)?.[0];
  if (!sid) fail("cannot find the current user's SID (whoami /user): the token is not stored", 1);
  const r = run([system32("icacls.exe"), native(file), "/inheritance:r", "/grant:r", `*${sid}:F`]);
  if (r.code !== 0) fail(`cannot restrict ${native(file)} to the current user (icacls: ${(r.err || r.out).trim().split("\n")[0]}): the token is not stored`, 1);
}

export function saveConn(url: string, token: string): void {
  writePrivate(connFile(), JSON.stringify({ url, token, connectedAt: nowIso() } satisfies Conn, null, 1) + "\n");
}
export const dropConn = () => rmSync(connFile(), { force: true });

// ── HTTP ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** A failed call. code: 3 the token was refused (401, 403), 4 not found (404), 1 anything else (network, server). */
export class RemoteError extends VixError {
  constructor(message: string, code: number, public status = 0) {
    super(message, code);
  }
}
const oneLine = (s: unknown, max = 300) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** A 2xx answer as received. */
export type RawAnswer = { status: number; headers: Headers; body: Uint8Array };

/**
 * One call to the job source; a status other than 2xx throws a RemoteError. Redirects are not followed: the token goes to
 * the connected URL only.
 */
export async function callRaw(
  conn: Conn, method: "GET" | "POST", path: string, o: { body?: unknown; timeoutMs?: number; accept?: string; maxBytes?: number } = {},
): Promise<RawAnswer> {
  const where = `${method} ${path.replace(/\?.*$/, "")}`;
  let r: Response, body: Uint8Array;
  try {
    r = await fetch(conn.url + path, {
      method,
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${conn.token}`,
        Accept: o.accept ?? "application/json",
        "User-Agent": `vixtab/${VERSION}`,
        ...(o.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
      signal: AbortSignal.timeout(o.timeoutMs ?? 30_000),
    });
    const size = Number(r.headers.get("content-length") ?? 0);
    if (o.maxBytes && size > o.maxBytes) throw new RemoteError(`${conn.url} (${where}): the answer is too large (${size} bytes, at most ${o.maxBytes})`, 1, r.status);
    body = new Uint8Array(await r.arrayBuffer());
  } catch (e) {
    if (e instanceof RemoteError) throw e;
    const m = e instanceof Error ? (e.name === "TimeoutError" ? "no answer in time" : e.message) : String(e);
    throw new RemoteError(`cannot reach ${conn.url} (${where}): ${oneLine(m)}`, 1);
  }
  if (o.maxBytes && body.length > o.maxBytes) throw new RemoteError(`${conn.url} (${where}): the answer is too large (more than ${o.maxBytes} bytes)`, 1, r.status);
  if (r.status >= 200 && r.status < 300) return { status: r.status, headers: r.headers, body };
  const text = new TextDecoder().decode(body);
  let err: { code?: unknown; message?: unknown } = {};
  try {
    err = JSON.parse(text) ?? {};
  } catch {}
  const why = [oneLine(err.code, 60), oneLine(err.message)].filter(Boolean).join(": ") || oneLine(text, 120) || r.statusText;
  if (r.status === 401 || r.status === 403)
    throw new RemoteError(`${conn.url} refused the token (HTTP ${r.status}${why ? `, ${why}` : ""}) — run vixtab remote connect ${conn.url} again with a valid token`, 3, r.status);
  if (r.status === 404) throw new RemoteError(`${where}: not found (HTTP 404${why ? `, ${why}` : ""})`, 4, 404);
  if (r.status >= 300 && r.status < 400) throw new RemoteError(`${conn.url} (${where}) redirects (HTTP ${r.status}) — connect to the URL it redirects to`, 1, r.status);
  throw new RemoteError(`${conn.url} (${where}): HTTP ${r.status}${why ? ` (${why})` : ""}`, 1, r.status);
}

/** One JSON call to the job source. 204 → null. */
export async function call<T = any>(conn: Conn, method: "GET" | "POST", path: string, o: { body?: unknown; timeoutMs?: number } = {}): Promise<T | null> {
  const r = await callRaw(conn, method, path, o);
  if (r.status === 204) return null;
  try {
    return JSON.parse(new TextDecoder().decode(r.body)) as T;
  } catch {
    throw new RemoteError(`${conn.url} (${method} ${path.replace(/\?.*$/, "")}): the answer is not JSON (HTTP ${r.status})`, 1, r.status);
  }
}

/** A job id as it goes into a path: letters, digits, . _ - (job ids are ticket ids: JOB-12). */
export const checkJobId = (id: string | undefined) => (id && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) ? id : fail(`not a job id: '${id ?? ""}' (such as JOB-12)`, 2));

/** GET jobs/<id>, with a 404 that says what it means. */
export async function getJob(conn: Conn, id: string): Promise<any> {
  try {
    return await call(conn, "GET", `/jobs/${encodeURIComponent(id)}`);
  } catch (e) {
    if (e instanceof RemoteError && e.status === 404)
      throw new RemoteError(`job ${id} not found at ${conn.url}: it does not exist, or it belongs to another user than the token's`, 4, 404);
    throw e;
  }
}

/** Every log line of a job after line `after` (pages of at most 500), up to `maxPages` pages. */
export async function getLog(conn: Conn, id: string, after = 0, maxPages = 200): Promise<{ next: number; lines: LogLine[] }> {
  const lines: LogLine[] = [];
  let next = after;
  for (let page = 0; page < maxPages; page++) {
    const r = await call<{ next?: unknown; lines?: unknown }>(conn, "GET", `/jobs/${encodeURIComponent(id)}/log?after=${next}`).catch((e) => {
      if (e instanceof RemoteError && e.status === 404) throw new RemoteError(`job ${id} not found at ${conn.url}: it does not exist, or it belongs to another user than the token's`, 4, 404);
      throw e;
    });
    const got = Array.isArray(r?.lines) ? (r!.lines as any[]).filter((l) => l && typeof l === "object").map(logLine) : [];
    lines.push(...got);
    const n = Number(r?.next);
    if (!got.length || !Number.isFinite(n) || n <= next) break;
    next = n;
  }
  return { next, lines };
}
export type LogLine = { n: number; at: string; kind: string; text: string };
const logLine = (l: any): LogLine => ({ n: Number(l.n) || 0, at: String(l.at ?? ""), kind: String(l.kind ?? ""), text: String(l.text ?? "") });

/** What the developer's machine tells the job source about a job (POST jobs/<id>/events). */
export type JobEvent = "opened" | "busy" | "idle" | "merged" | "pushed" | "closed" | "usage" | "declined";
export const sendEvent = (conn: Conn, id: string, type: JobEvent, at = nowIso(), fields: Record<string, unknown> = {}) =>
  call(conn, "POST", `/jobs/${encodeURIComponent(id)}/events`, { body: { ...fields, type, at } });

// ── Session transcripts ────────────────────────────────────────────────────────────────────────────────────────────────────
/** The largest transcript accepted (gzip as sent). */
export const MAX_TRANSCRIPT_BYTES = 256 * 1024 * 1024;
/** How long remote open waits for the runner to upload a transcript, and how often it asks (tests: VIXTAB_REMOTE_TRANSCRIPT_*). */
const transcriptMaxMs = () => Number(process.env.VIXTAB_REMOTE_TRANSCRIPT_MAX_MS ?? 180_000);
const transcriptPollMs = () => (process.env.VIXTAB_REMOTE_TRANSCRIPT_POLL_MS ? Number(process.env.VIXTAB_REMOTE_TRANSCRIPT_POLL_MS) : null);

const sha256 = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

/**
 * The transcript of session `s` (`sessions[].id`) of job `id`, gzip-compressed as the server sent it, its SHA-256 checked:
 * POST asks the runner for it, then GET every 5 s (or the server's Retry-After, 1 to 30 s) until it is there, at most 3 min.
 * Throws a RemoteError that says why it is not there (404: the runner no longer keeps it, or the request expired).
 */
export async function fetchTranscript(conn: Conn, id: string, s: string, say: (line: string) => void = () => {}): Promise<Uint8Array> {
  const path = `/jobs/${encodeURIComponent(id)}/sessions/${encodeURIComponent(s)}/transcript`;
  const gone = (e: unknown) => {
    if (e instanceof RemoteError && e.status === 404)
      throw new RemoteError(`the job source has no transcript of session ${s} of ${id} (HTTP 404: the runner no longer keeps it, or the request expired)`, 4, 404);
    throw e;
  };
  await callRaw(conn, "POST", path).catch(gone);
  const t0 = Date.now(), until = t0 + transcriptMaxMs();
  let saidAt = 0;
  for (;;) {
    const r = await callRaw(conn, "GET", path, { accept: "application/gzip", timeoutMs: 300_000, maxBytes: MAX_TRANSCRIPT_BYTES }).catch(gone);
    if (r.status === 200) {
      const want = (r.headers.get("x-content-sha256") ?? "").trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(want)) throw new RemoteError(`the transcript of session ${s} came without a valid X-Content-SHA256 header: not imported`, 1, 200);
      const got = sha256(r.body);
      if (got !== want) throw new RemoteError(`the transcript of session ${s} does not match its SHA-256 (received ${got.slice(0, 12)}…, X-Content-SHA256 ${want.slice(0, 12)}…): not imported`, 1, 200);
      return r.body;
    }
    if (r.status !== 202) throw new RemoteError(`GET ${path}: unexpected HTTP ${r.status} (200 or 202 expected)`, 1, r.status);
    const left = until - Date.now();
    if (left <= 0) throw new RemoteError(`the runner did not upload the transcript of session ${s} within ${Math.round((Date.now() - t0) / 1000)} s`, 1, 202);
    const ra = Number(r.headers.get("retry-after"));
    const wait = transcriptPollMs() ?? (Number.isInteger(ra) && ra >= 1 && ra <= 30 ? ra * 1000 : 5000);
    if (Date.now() - saidAt >= 30_000) {
      say(`  … ${id}: waiting for the runner to upload the transcript of session ${s} (up to ${Math.ceil(left / 1000)} s more)`);
      saidAt = Date.now();
    }
    await sleep(Math.min(wait, left));
  }
}

// ── The jobs cache ─────────────────────────────────────────────────────────────────────────────────────────────────────────
export const emptyState = (url: string): RemoteState => ({ url, cursor: null, lastCall: null, lastError: null, jobs: [] });
/** The cache of `url`: a cache of another job source (connected before) counts as empty. */
export function readState(url: string): RemoteState {
  try {
    const s = JSON.parse(readFileSync(jobsFile(), "utf8"));
    return s?.url === url && Array.isArray(s.jobs) ? { ...emptyState(url), ...s } : emptyState(url);
  } catch {
    return emptyState(url);
  }
}
export function writeState(s: RemoteState): void {
  mkdirSync(remoteCache(), { recursive: true });
  writeAtomic(jobsFile(), JSON.stringify(s, null, 1) + "\n");
}
export const dropState = () => rmSync(jobsFile(), { force: true });

const strOrNull = (v: unknown) => (typeof v === "string" && v ? v : null);
/** The fields of an update item VixTab uses (unknown fields are ignored); null when it has no id or state. */
export function jobItem(x: any): JobItem | null {
  if (!x || typeof x !== "object" || typeof x.id !== "string" || !x.id || typeof x.state !== "string") return null;
  return {
    id: x.id, title: typeof x.title === "string" ? x.title : "", state: x.state, result: strOrNull(x.result), reason: strOrNull(x.reason),
    branch: strOrNull(x.branch), url: strOrNull(x.url), at: typeof x.at === "string" && x.at ? x.at : nowIso(),
  };
}

/**
 * One answer of `updates`: its items replace the cached jobs of the same id, jobs older than JOBS_DAYS days are dropped, the
 * cursor moves on. Returns the items, in the server's order.
 */
export function applyUpdates(s: RemoteState, answer: any, now = Date.now()): JobItem[] {
  if (!answer || typeof answer !== "object" || (typeof answer.cursor !== "string" && typeof answer.cursor !== "number"))
    throw new RemoteError(`${s.url}: the updates answer has no cursor`, 1);
  const items = (Array.isArray(answer.items) ? answer.items : []).map(jobItem).filter((x: JobItem | null): x is JobItem => !!x);
  const byId = new Map(s.jobs.map((j) => [j.id, j]));
  for (const it of items) byId.set(it.id, it);
  const since = now - JOBS_DAYS * 86_400_000;
  s.jobs = [...byId.values()].filter((j) => !(Date.parse(j.at) < since)).sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
  s.cursor = String(answer.cursor);
  s.lastCall = nowIso();
  s.lastError = null;
  return items;
}

/** The updates path: after the cursor (none: from the start), the server holding the request at most `wait` seconds. */
export const updatesPath = (cursor: string | null, wait: number) => `/updates?${cursor === null ? "" : `after=${encodeURIComponent(cursor)}&`}wait=${wait}`;

// ── Jobs offered to run on this machine (jobs/next) ────────────────────────────────────────────────────────────────────────
export const FINISHES = ["merge", "pr", "push-branch"] as const;
export type Finish = (typeof FINISHES)[number];
/** A job the job source offers to run here, as `remote watch --jobs` listed it (at: when). */
export type Offer = { id: string; title: string; repo: { url: string }; base: string | null; branch: string | null; prompt: string; label: string | null; finish: Finish; url: string | null; at: string };
/** after: the id of the last job jobs/next returned (sent back so the same job is not returned again) · declined: by remote decline. */
export type OffersState = { url: string; after: string | null; lastCall: string | null; lastError: string | null; offers: Offer[]; declined: { id: string; at: string }[] };
export const offersFile = () => join(remoteCache(), "offers.json");

/** The offer in a job of jobs/next (or an offered job's detail), or why it cannot be one. Unknown fields are ignored. */
export function offerOf(x: any, at = nowIso()): Offer | string {
  if (!x || typeof x !== "object") return "not an object";
  if (typeof x.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(x.id)) return `no valid id ('${oneLine(x.id, 70)}')`;
  if (typeof x.repo?.url !== "string" || !x.repo.url.trim()) return "no repo.url";
  if (typeof x.prompt !== "string" || !x.prompt.trim()) return "no prompt";
  const finish = x.finish ?? "merge";
  if (!FINISHES.includes(finish)) return `an unknown finish '${oneLine(finish, 40)}' (this VixTab knows ${FINISHES.join(", ")})`;
  return {
    id: x.id, title: typeof x.title === "string" ? x.title : "", repo: { url: x.repo.url.trim() }, base: strOrNull(x.base), branch: strOrNull(x.branch),
    prompt: x.prompt, label: strOrNull(x.label), finish, url: strOrNull(x.url), at,
  };
}

export const emptyOffers = (url: string): OffersState => ({ url, after: null, lastCall: null, lastError: null, offers: [], declined: [] });
export function readOffers(url: string): OffersState {
  try {
    const s = JSON.parse(readFileSync(offersFile(), "utf8"));
    return s?.url === url && Array.isArray(s.offers) && Array.isArray(s.declined) ? { ...emptyOffers(url), ...s } : emptyOffers(url);
  } catch {
    return emptyOffers(url);
  }
}
/** Offers and declines older than JOBS_DAYS days are dropped. */
export function writeOffers(s: OffersState, now = Date.now()): void {
  const since = now - JOBS_DAYS * 86_400_000;
  s.offers = s.offers.filter((o) => !(Date.parse(o.at) < since));
  s.declined = s.declined.filter((d) => !(Date.parse(d.at) < since));
  mkdirSync(remoteCache(), { recursive: true });
  writeAtomic(offersFile(), JSON.stringify(s, null, 1) + "\n");
}
export const dropOffers = () => rmSync(offersFile(), { force: true });

/** The jobs/next path: after the last job returned (none: the oldest offered), the server holding the request at most `wait` s. */
export const jobsNextPath = (after: string | null, wait: number) => `/jobs/next?${after === null ? "" : `after=${encodeURIComponent(after)}&`}wait=${wait}`;

// ── Tabs opened by remote open ─────────────────────────────────────────────────────────────────────────────────────────────
const tabFile = (id: string) => join(tabsDir(), `${id}.json`);
export function readTabs(): TabRecord[] {
  if (!existsSync(tabsDir())) return [];
  return readdirSync(tabsDir())
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(join(tabsDir(), f), "utf8")) as TabRecord];
      } catch {
        return [];
      }
    });
}
export function writeTab(t: TabRecord): void {
  mkdirSync(tabsDir(), { recursive: true });
  writeAtomic(tabFile(t.id), JSON.stringify(t) + "\n");
}
export const dropTab = (id: string) => rmSync(tabFile(id), { force: true });

// ── Clones the developer allows ────────────────────────────────────────────────────────────────────────────────────────────
export const allowedRepos = (): string[] => {
  const r = readPrefs().remoteRepos;
  return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : [];
};
export const saveRepos = (repos: string[]) => savePrefs({ remoteRepos: repos });

/**
 * Comparison key of a git remote URL: the same repository over https and ssh, with or without ".git", a trailing slash, user
 * or port, gives the same key (host/path, lower case). A local path or file:// URL: "file/" + the path.
 */
export function repoKey(url: string): string {
  const s = url.trim().replace(/\\/g, "/");
  let host: string, path: string;
  const m = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?(\[[^\]]*\]|[^/:]*)(?::\d*)?(\/.*)?$/i.exec(s);
  // user@host:path (scp form). A host of 2 characters or more: "C:/repo" is a Windows path.
  const scp = /^(?:[^@/\s]+@)?([^:/\s]{2,}):(?!\/\/)(.+)$/.exec(s);
  if (m && m[1].toLowerCase() !== "file") [host, path] = [m[2], m[3] ?? ""];
  else if (!m && scp) [host, path] = [scp[1], scp[2]];
  else {
    host = "file";
    path = m ? decodeURIComponent(s.replace(/^file:\/\//i, "")) : s;
    path = path.replace(/^\/(?=[a-z]:)/i, "");
  }
  path = path.replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "").replace(/^\/+/, "");
  return `${host.toLowerCase()}/${path.toLowerCase()}`;
}

/** The remotes of a clone: name → URL. */
export function remotesOf(dir: string): { name: string; url: string }[] {
  return run(["git", "config", "--get-regexp", "^remote\\..*\\.url$"], dir)
    .out.split("\n")
    .flatMap((l) => {
      const m = /^remote\.(.+)\.url (.+)$/.exec(l.trim());
      return m ? [{ name: m[1], url: m[2] }] : [];
    });
}

/** The first allowed clone with a remote whose URL is the job's repository, and the name of that remote. */
export function cloneFor(jobRepoUrl: string, repos = allowedRepos()): { dir: string; remote: string } | null {
  const want = repoKey(jobRepoUrl);
  for (const dir of repos) {
    const hit = remotesOf(dir).find((r) => repoKey(r.url) === want);
    if (hit) return { dir: norm(dir), remote: hit.name };
  }
  return null;
}
