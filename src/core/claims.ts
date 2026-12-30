// Who holds a ticket and how far it is, read from the project's lock folder, the ticket's worktree and the board: what the
// commands that watch or clean up after tickets need, without the ticket command itself.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { countQuestions, setRowStatus, setTicketStatus } from "./board.ts";
import { codeOnly, isLegacy, ticketFileName, ticketOnBoard } from "./boardstore.ts";
import { type Config, claimDir, compareIds, isId, mainRef, worktreeOf } from "./config.ts";
import { mainAt } from "./maingit.ts";
import { git, gitOk, refAt } from "./run.ts";

/** A claim: who holds the ticket since when, and the branch of its worktree (absent in claims of 0.10.0 and older). */
export type Claim = { session: string; at: string; host: string; branch?: string };
export function readClaim(c: Config, id: string): Claim | null {
  try {
    return JSON.parse(readFileSync(join(claimDir(c, id), "claim.json"), "utf8"));
  } catch {
    return null;
  }
}
export const isDone = (c: Config, id: string) => existsSync(join(claimDir(c, id), "done"));
/** No `ticket done` is under way here: its done marker is written, or the ticket was never claimed on this machine. */
export const settled = (c: Config, id: string) => isDone(c, id) || !existsSync(claimDir(c, id));
/** In ticket order: readdir follows the file system's own order (hash order on ext4), and overlap prints this order. */
export function activeTickets(c: Config): string[] {
  const d = join(c.locks, "tickets");
  return existsSync(d)
    ? readdirSync(d).filter((id) => isId(c, id) && !isDone(c, id) && existsSync(worktreeOf(c, id))).sort((x, y) => compareIds(c, x, y))
    : [];
}

/** Board edit (commitOnBoard): status cell + ticket status line (+ optional extra edit of the ticket text). */
export function statusEdit(c: Config, id: string, cell: string, line: string, more?: (t: string) => string) {
  return (read: (p: string) => string | null) => {
    const files: Record<string, string> = {};
    const readme = read("README.md");
    if (readme !== null) {
      const next = setRowStatus(c, readme, id, cell);
      if (next !== null) files["README.md"] = next;
    }
    const f = ticketFileName(c, id);
    if (f) {
      const t = read(f);
      if (t !== null) files[f] = (more ?? ((x: string) => x))(setTicketStatus(t, line));
    }
    return files;
  };
}

export function holderOf(c: Config, id: string): string {
  return readClaim(c, id)?.session ?? "unknown";
}

/**
 * The commits of worktree W's branch (or of `head`, its full name, asked in W) that are not on main (fetched), as "<sha> <title>". On a legacy board a commit that
 * changes only board files does not count: it is the session's Answer, which done pushes with the ✅ DONE status.
 */
export function unmergedCommits(c: Config, W: string, head = "HEAD"): string[] {
  if (refAt(W, head) === mainAt(c)) return [];
  const legacy = isLegacy(c), code = codeOnly(c);
  return gitOk(W, "log", "--format=%x01%h %s", "--name-only", `${mainRef(c)}..${head}`)
    .split("\x01")
    .map((b) => b.split("\n").map((l) => l.trim()).filter(Boolean))
    .filter((lines) => lines.length && (!legacy || lines.slice(1).some(code)))
    .map((lines) => lines[0]);
}

/** For each active ticket: files changed since it forked from main (committed + uncommitted), a legacy board excluded. */
export function changedFilesOfActive(c: Config): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const code = codeOnly(c);
  for (const id of activeTickets(c)) {
    const W = worktreeOf(c, id);
    const base = git(W, "merge-base", mainRef(c), "HEAD").out.trim();
    if (!base) continue;
    out.set(id, git(W, "diff", "--name-only", base).out.split("\n").map((f) => f.trim()).filter(code));
  }
  return out;
}

export const countQuestionsOnBoard = (c: Config, id: string) => {
  const t = ticketOnBoard(c, id);
  return t ? countQuestions(t.text) : 0;
};
