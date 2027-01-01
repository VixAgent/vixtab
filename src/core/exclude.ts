// The repository's own list of what git leaves out (.git/info/exclude, shared by all its worktrees): the user's file, to which VixTab adds a line for
// what it writes into a checkout.
import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitDirs } from "./run.ts";
import { VixError, native } from "./util.ts";

/**
 * Add those of `lines` that the list of the checkout at `top` lacks; in no repository there is nothing to do. It is added to, never written anew: 2
 * commands that do it at once both count. When the drive is full, the half of a line that is there goes again: it can hide more than the whole
 * one (/.claude for /.claude/skills/vixtab-ticket/).
 */
export function excludeFromGit(top: string, ...lines: string[]): void {
  let file: string;
  try {
    file = join(gitDirs(top).common, "info", "exclude");
  } catch {
    return;
  }
  try {
    const was = existsSync(file) ? readFileSync(file) : Buffer.alloc(0), has = String(was).split(/\r?\n/), want = lines.filter((l) => !has.includes(l));
    if (!want.length) return;
    const more = Buffer.from(`${was.length && was.at(-1) !== 10 ? "\n" : ""}${want.join("\n")}\n`);
    mkdirSync(dirname(file), { recursive: true });
    try {
      appendFileSync(file, more);
    } catch (e) {
      const now = existsSync(file) ? readFileSync(file) : was, end = now.lastIndexOf(10) + 1, half = now.subarray(end);
      // Only that half: a whole line stays, as another command may have added the same one by now.
      if (half.length && end >= was.length && want.some((l) => Buffer.from(l).subarray(0, half.length).equals(half))) truncateSync(file, end === was.length + 1 ? was.length : end);
      throw e;
    }
  } catch (e) {
    throw new VixError(`cannot write ${native(file)}: ${e instanceof Error ? e.message : e}`, 1, { cause: e });
  }
}
