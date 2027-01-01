// Where the board lives, and every read and write of it.
//  - private board: a local git repository at <home>/board, outside the project and never pushed. It holds README.md (the
//    table), TEMPLATE.md, the ticket files and whatever the orchestrator keeps there (HANDOVER.md). Its history is the audit log.
//  - legacy board: a <board> folder on <remote>/<branch>, published with the code (boards created by `vixtab init --push`).
//    Read and written there as before, with a warning, until `vixtab board migrate` moves it into the private board.
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Row, boardReadme, parseRows, setRowStatus, setTicketStatus, ticketBodyTemplate } from "./board.ts";
import { type Config, mainRef } from "./config.ts";
import { commitOnMain, fetchMain, locksOf } from "./maingit.ts";
import { freeIndex } from "./gitleft.ts";
import { git, gitOk, refOk } from "./run.ts";
import { sweepTemps } from "./locks.ts";
import { alive } from "./proc.ts";
import { fail, native, orSay, replaceFile, saveTexts, tidy } from "./util.ts";

export const boardDir = (c: Config) => `${c.home}/board`;

export type BoardKind = "private" | "legacy" | "none";
/** private: <home>/board exists · legacy: no private board, but <board>/README.md on <remote>/<branch> · none: neither. */
export function boardKind(c: Config): BoardKind {
  if (existsSync(boardDir(c))) return "private";
  return git(c.repo, "cat-file", "-e", `${mainRef(c)}:${c.board}/README.md`).code === 0 ? "legacy" : "none";
}
export const legacyNotice = (c: Config) => `this board is on ${mainRef(c)}, published with your code: vixtab board migrate moves it into the private board`;

let noticed = false;
/** A legacy board? The first call of a command prints the notice on stderr; `quiet`: the caller shows it itself. */
export function isLegacy(c: Config, quiet = false): boolean {
  const legacy = boardKind(c) === "legacy";
  if (legacy && !noticed) {
    noticed = true;
    if (!quiet) console.error(`Warning: ${legacyNotice(c)}`);
  }
  return legacy;
}

/** Where the board is, for messages. */
export const boardWhere = (c: Config) => (isLegacy(c) ? mainRef(c) : native(boardDir(c)));

/** Before reading the board: a legacy one is read from <remote>/<branch>, so fetch it. The private board needs nothing. */
export function syncBoard(c: Config): void {
  if (!existsSync(boardDir(c))) fetchMain(c);
}

/** A filter for changed files: drops the legacy board folder (board edits are not code). A private board is not in the repo. */
export function codeOnly(c: Config): (f: string) => boolean {
  const prefix = isLegacy(c) ? `${c.board}/` : null;
  return (f) => !!f && !(prefix && f.startsWith(prefix));
}

// ── Reading ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
function showMain(c: Config, path: string): string | null {
  const r = git(c.repo, "show", `${mainRef(c)}:${path}`);
  return r.code === 0 ? r.out : null;
}

/** A board file (README.md, a ticket file…), path relative to the board; null when it does not exist. */
export function readBoardFile(c: Config, path: string): string | null {
  if (isLegacy(c)) return showMain(c, `${c.board}/${path}`);
  try {
    return readFileSync(join(boardDir(c), path), "utf8");
  } catch {
    return null;
  }
}
/** A temporary file of saveTexts: it is there for a moment, or a command was killed in that moment. */
const isTemp = (name: string) => /\.md\.\d+(-was)?\.tmp$/.test(name);
/** The whole text of a file that saveTexts had to write in place: a command was killed in that moment, or could write neither the new text nor the old one. */
const CUT_RE = /\.\d+\.new$/;
export function boardFiles(c: Config): string[] {
  if (isLegacy(c)) {
    const r = git(c.repo, "ls-tree", "--name-only", `${mainRef(c)}:${c.board}`);
    return r.code === 0 ? r.out.split("\n").filter(Boolean) : [];
  }
  return existsSync(boardDir(c)) ? readdirSync(boardDir(c)).filter((n) => n !== ".git" && !isTemp(n)) : [];
}
const ticketName = (files: string[], id: string) => files.find((n) => (n.startsWith(`${id}-`) || n === `${id}.md`) && n.endsWith(".md")) ?? null;
/** The name of a ticket's file on the board (T-001-slug.md), or null. */
export const ticketFileName = (c: Config, id: string) => ticketName(boardFiles(c), id);

export function readBoard(c: Config): { readme: string; rows: Row[] } {
  const readme = readBoardFile(c, "README.md");
  if (readme === null) fail(`no board: ${native(boardDir(c))} is missing (run: vixtab init)`, 2);
  return { readme, rows: parseRows(c, readme) };
}
export function ticketOnBoard(c: Config, id: string): { file: string; text: string } | null {
  const file = ticketFileName(c, id);
  const text = file ? readBoardFile(c, file) : null;
  return file && text !== null ? { file, text } : null;
}

/** The ticket file a session edits (its ## Answer): on the private board, or (legacy) inside the ticket's worktree W. */
export function ticketFile(c: Config, id: string, W: string): string | null {
  if (isLegacy(c)) return ticketFileIn(c, W, id);
  const f = ticketFileName(c, id);
  return f ? `${boardDir(c)}/${f}` : null;
}

// ── Writing ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Board commits must not fail on a fresh machine: where the user has set no git identity, VixTab's own is given. Whether one is set is git's to say (its config may
// be in several files, some under a condition), and a commit says it too: with STRICT it fails with 128 when git would have to make one up. So git is asked only after
// that, and from then on before each commit, as long as nothing has changed (the note below): then too a commit takes 1 question, not 2 tries.
const STRICT = ["-c", "user.useConfigOnly=true"];
const noIdentity = (dir: string) => join(dir, ".git", "vixtab-no-identity");
/** What identity() found missing, by board. For as long as this process lives, although the user may set one meanwhile: it only names the author of a line in a private log. */
const identities = new Map<string, string[]>();
/** VixTab's own identity for what the user has not set of one, as options of git; none: STRICT will do. */
function identity(dir: string): string[] {
  const set = new Map(git(dir, "config", "--get-regexp", "^user\\.(name|email)$").out.split("\n").map((l) => [l.split(" ")[0], l.slice(l.indexOf(" ") + 1).trim()] as const));
  const is = [...(set.get("user.name") ? [] : ["-c", "user.name=VixTab"]), ...(set.get("user.email") ? [] : ["-c", "user.email=vixtab@localhost"])];
  if (!is.length) return tidy(noIdentity(dir)), STRICT;
  identities.set(dir, is);
  try {
    writeFileSync(noIdentity(dir), "");
  } catch {} // the next command finds it out again
  return is;
}
/**
 * Commit exactly `paths` (as they are on disk) in the board repository; null when they did not change. `known`: they were there before, so git most
 * likely has them and needs no add. What it refuses to commit goes the whole way, which says why.
 */
function commitPaths(dir: string, message: string, paths: string[], known = false): string | null {
  const commit = ["commit", "-q", "-m", message, "--", ...paths];
  let who = identities.get(dir) ?? (existsSync(noIdentity(dir)) ? identity(dir) : STRICT);
  if (!known) gitOk(dir, "add", "--", ...paths);
  let { code } = git(dir, ...who, ...commit);
  if (code === 128 && who === STRICT && (who = identity(dir)) !== STRICT) ({ code } = git(dir, ...who, ...commit));
  if (code !== 0) {
    gitOk(dir, "add", "--", ...paths);
    if (git(dir, "diff", "--cached", "--quiet", "--", ...paths).code === 0) return null;
    gitOk(dir, ...who, ...commit);
  }
  return refOk(dir, "HEAD");
}

/**
 * Edit board files and commit them, under the "board" lock. Same contract as commitOnMain, with paths relative to the board:
 * `edit` receives a reader and returns the new contents of the files it changes (path → text), or null to do nothing. When they cannot
 * be written or committed, they are as they were. The private board is local (no fetch, no push, no retry); a legacy board goes through commitOnMain.
 */
export async function commitOnBoard(
  c: Config,
  message: string,
  edit: (read: (path: string) => string | null) => Record<string, string> | null,
): Promise<string | null> {
  if (isLegacy(c))
    return commitOnMain(c, message, (read) => {
      const files = edit((p) => read(`${c.board}/${p}`));
      return files && Object.fromEntries(Object.entries(files).map(([p, t]) => [`${c.board}/${p}`, t]));
    });
  const dir = boardDir(c);
  const release = await locksOf(c).take("board", Infinity, message.slice(0, 80));
  try {
    if (!existsSync(join(dir, ".git"))) fail(`no board: ${native(dir)} is not a git repository (run: vixtab init)`, 2);
    await freeIndex(dir);
    // While the lock is held: another command may need its own to take a change back.
    const names = readdirSync(dir), cut = names.filter((n) => CUT_RE.test(n));
    sweepTemps(dir, names.filter(isTemp));
    // Said each time, until somebody has looked: what is committed now may be the half of a ticket.
    if (cut.length) console.error(`Warning: a command was stopped while it wrote ${cut.map((n) => `${n.replace(CUT_RE, "")} (the whole text is in ${native(join(dir, n))})`).join(", ")}: put that text in its place, or delete it.`);
    for (;;) {
      // Read from disk, not from HEAD: a session's Answer that done has not committed yet is kept.
      const seen: Record<string, string | null> = {};
      const files = edit((p) => (seen[join(dir, p)] = readBoardFile(c, p)));
      if (!files || !Object.keys(files).length) return null;
      const known = Object.keys(files).every((p) => existsSync(join(dir, p)));
      const texts = Object.fromEntries(Object.entries(files).map(([p, text]) => [join(dir, p), text]));
      // With the commit or not at all: whoever asked for a change that fails takes back what belongs to it (a claim), and the board must not tell of it.
      const done = saveTexts(texts, seen, () => {
        try {
          return commitPaths(dir, message, Object.keys(files), known);
        } catch (e) {
          const made = Object.entries(files).every(([p, text]) => {
            const r = git(dir, "show", `HEAD:${p}`);
            return r.code === 0 && r.out === text;
          });
          if (made) return refOk(dir, "HEAD"); // what follows the commit in git failed
          git(dir, "reset", "-q", "--", ...Object.keys(files));
          throw e;
        }
      });
      if (done) return done.result;
      // A session wrote into one of them just now, and keeps that too: the edit is made again, in what is there now.
    }
  } finally {
    release();
  }
}

/** Is there anything of this name? A link to a drive that is not there now is something, and not to be taken for nothing: null. */
const there = (path: string): boolean | null => (lstatSync(path, { throwIfNoEntry: false }) ? existsSync(path) || null : false);

/**
 * Create the private board: git init, README.md, TEMPLATE.md (+ `extra` files, which win), first commit. False when it exists. It is made in a
 * folder of its own beside it, which takes the board's name once it is whole: half a board would pass for one. In a folder that lost its .git (a copy
 * put back without it), it is made in there, and the README.md stays: it holds the table. When it fails, only what was made here goes again: under
 * the "board" lock, so that is never what another command makes at the same time.
 */
export async function createBoard(c: Config, extra: Record<string, string | Uint8Array> = {}, message = "vixtab: create the board"): Promise<boolean> {
  const dir = boardDir(c);
  if (there(join(dir, ".git"))) return false;
  const release = await locksOf(c).take("board", Infinity, message.slice(0, 80));
  try {
    const own = there(dir) === false, at = own ? `${dir}.${process.pid}.tmp` : dir, made = own ? at : join(dir, ".git");
    for (const p of [dir, join(dir, ".git")]) if (there(p) === null) fail(`${native(p)} is a link to something that is not there now (a drive that is not connected?): nothing was made`);
    if (there(join(dir, ".git"))) return false; // made while this one waited
    sweepHalfBoards(c.home);
    const files = Object.fromEntries(Object.entries({ "README.md": boardReadme(c), "TEMPLATE.md": ticketBodyTemplate(), ...extra }).filter(([p]) => p in extra || !existsSync(join(at, p))));
    try {
      saveTexts(Object.fromEntries(Object.entries(files).map(([p, data]) => [join(at, p), data])), {}, () => {
        gitOk(at, "init", "-q");
        gitOk(at, "config", "core.autocrlf", "false");
        commitPaths(at, message, ["README.md", "TEMPLATE.md", ...Object.keys(extra)]);
      });
      if (own) orSay(`cannot give the new board its name, ${native(dir)} (nothing was made: run the same command again)`, () => replaceFile(at, dir));
    } catch (e) {
      tidy(made, { recursive: true });
      throw e;
    }
    return true;
  } finally {
    release();
  }
}
/** What is left of a board that createBoard was killed in the middle of; one with this process's own pid is an earlier one's. */
function sweepHalfBoards(home: string): void {
  for (const n of existsSync(home) ? readdirSync(home) : []) {
    const pid = Number(/^board\.(\d+)\.tmp$/.exec(n)?.[1]);
    if (pid && (pid === process.pid || !alive(pid))) tidy(join(home, n), { recursive: true });
  }
}

// ── Legacy boards: the ticket file inside a worktree, status cells written there after the rebase ─────────────────────────
/** Ticket file inside a checkout or worktree W. */
export function ticketFileIn(c: Config, W: string, id: string): string | null {
  const d = join(W, c.board);
  if (!existsSync(d)) return null;
  const f = ticketName(readdirSync(d), id);
  return f ? join(d, f) : null;
}

/** Write DOING/DONE… into README + ticket inside worktree W; returns repo-relative paths to stage. */
export function writeStatusIn(c: Config, W: string, id: string, cell: string, ticketLine: string): string[] {
  const readme = join(W, c.board, "README.md");
  const changed: string[] = [], texts: Record<string, string> = {};
  if (existsSync(readme)) {
    const next = setRowStatus(c, readFileSync(readme, "utf8"), id, cell);
    if (next !== null) {
      texts[readme] = next;
      changed.push(`${c.board}/README.md`);
    } else console.log(`  (no row for ${id} in ${c.board}/README.md — skipped)`);
  }
  const t = ticketFileIn(c, W, id);
  if (t) {
    texts[t] = setTicketStatus(readFileSync(t, "utf8"), ticketLine);
    changed.push(`${c.board}/${t.split(/[\\/]/).pop()}`);
  }
  saveTexts(texts);
  return changed;
}
