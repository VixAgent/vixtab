// A batch of the merge worker (src/core/batch.ts) before and after its test run: the commits of several tickets put on main one
// after the other in one worktree, and, when a test is red on the result, the ticket that made it red.
import type { Config } from "./config.ts";
import { readEvents } from "./events.ts";
import { gateWorktreeOf, unstick } from "./gatewt.ts";
import type { HandOver } from "./handover.ts";
import { rebasing } from "./mainline.ts";
import { git, gitOk, refOk, treeOf } from "./run.ts";
import { VixError, sameFolder } from "./util.ts";

/** A ticket in a batch: its commits as they are there (start: the commit they sit on). */
export type Car = { h: HandOver; start: string; end: string };
export type Culprit = { commit: string; ticket: string | null };
/** A ticket whose commits do not apply. on "main": on main itself; "batch": only on the tickets before it, which may still fail. */
export type Conflict = { h: HandOver; on: "main" | "batch"; files: string[]; with: Culprit[] };
/** failed: git could not rebase it, for another reason than a conflict (its own text). tree: of `end`, the same however often the batch is built. */
export type Batch = { main: string; cars: Car[]; conflicts: Conflict[]; failed: { h: HandOver; text: string }[]; end: string; tree: string };

const lines = (s: string) => s.split("\n").map((l) => l.trim()).filter(Boolean);

/** Put the commits of `h` that are not on `main` on top of `onto`, in worktree D; the new head, the conflicting files, or what git says instead. */
function apply(c: Config, D: string, main: string, onto: string, h: HandOver): { end: string } | { files: string[] } | { text: string } {
  const r = git(D, "rebase", "-q", "--onto", onto, main, h.head);
  if (r.code === 0) return { end: refOk(D, "HEAD") };
  const files = lines(git(D, "diff", "--name-only", "--diff-filter=U").out);
  git(D, "rebase", "--abort");
  // One that broke off half way (a file held open, a lock left) may be past that too: the next ticket starts from `onto` alone. Never by force in a ticket's own worktree.
  const gate = sameFolder(D, gateWorktreeOf(c));
  if (gate) unstick(D);
  const text = `git rebase of ${h.id} (${h.head.slice(0, 10)}) failed:\n${(r.err || r.out).trim()}`, at = git(D, "checkout", "-q", "--detach", ...(gate ? ["--force"] : []), onto);
  if (!at.code && !gate && rebasing(D)) throw new VixError(text); // git could not take it back: whoever builds the batch does (halfDone)
  if (at.code) throw new VixError(`${text}\n${(at.err || at.out).trim()}`); // both: the 1st may be the only one that says why
  return files.length ? { files } : { text };
}

/** The newest commit of main since `h` left it that changes one of `files`, and the ticket it came from. */
function mainChange(c: Config, D: string, main: string, h: HandOver, files: string[]): Culprit[] {
  const commit = git(D, "log", "-1", "--format=%H", `${h.head}..${main}`, "--", ...files).out.trim();
  if (!commit) return [];
  const e = readEvents(c.home).findLast((x) => x.type === "merged" && Array.isArray(x.commits) && x.commits.some((k: { sha?: string }) => k?.sha === commit));
  return [{ commit, ticket: e?.id ?? null }];
}

/**
 * Put the hand-overs `hs` on `main`, in their order, in worktree D (detached, clean, of this repository). One that does not
 * apply is left out, the ones after it go on. A ticket whose commits are all on main already has start = end.
 */
export function buildBatch(c: Config, D: string, main: string, hs: HandOver[]): Batch {
  const cars: Car[] = [], conflicts: Conflict[] = [], failed: Batch["failed"] = [];
  let end = main;
  for (const h of hs) {
    const r = apply(c, D, main, end, h);
    if ("end" in r) {
      cars.push({ h, start: end, end: r.end });
      end = r.end;
      continue;
    }
    const alone = "text" in r || end === main ? r : apply(c, D, main, main, h);
    if ("text" in alone) failed.push({ h, text: alone.text });
    else if ("files" in alone) conflicts.push({ h, on: "main", files: alone.files, with: mainChange(c, D, main, h, alone.files) });
    else {
      const touched = cars.filter((k) => lines(git(D, "diff", "--name-only", "--no-renames", k.start, k.end, "--", ...(r as { files: string[] }).files).out).length);
      conflicts.push({ h, on: "batch", files: (r as { files: string[] }).files, with: touched.map((k) => ({ commit: k.end, ticket: k.h.id })) });
    }
    gitOk(D, "checkout", "-q", "--detach", end);
  }
  return { main, cars, conflicts, failed, end, tree: treeOf(D, end) };
}

/**
 * Which of the `n` tickets of a batch made each of these units red: the first with which it is red and without which it is
 * green (1..n), or 0: it is red on main without any of them. `probe(k, units)` says which of them are red on main with the
 * first k tickets; each unit is red with all n. Halves; units share the probes.
 */
export async function findCulprits(n: number, units: string[], probe: (k: number, units: string[]) => Promise<Set<string>>): Promise<Map<string, number>> {
  // green: the most tickets it is known green with (-1: not known on main yet); red: the fewest it is known red with.
  const at = new Map(units.map((u) => [u, { green: -1, red: n }]));
  for (;;) {
    const open = [...at].filter(([, s]) => s.red - s.green > 1);
    if (!open.length) return new Map([...at].map(([u, s]) => [u, s.red]));
    const [, w] = open.reduce((a, b) => (b[1].red - b[1].green > a[1].red - a[1].green ? b : a));
    // Main itself is asked last: most often a ticket is to blame, and then the halving ends there.
    const k = Math.max(0, (Math.max(0, w.green) + w.red) >> 1), asked = open.filter(([, s]) => s.green < k && k < s.red);
    const red = await probe(k, asked.map(([u]) => u));
    for (const [u, s] of asked) red.has(u) ? (s.red = k) : (s.green = k);
  }
}
