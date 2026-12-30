// The home holds VixTab's own notes (locks, hand-overs, the board). VixTab takes what lies there for its own and acts on it, so nobody else may fill it:
// not the repository, whose files were written by whoever wrote it.
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { git } from "./run.ts";
import { IS_WIN, fail, norm, realKey } from "./util.ts";

/** One spelling for the names that a file system may take for the same one: upper and lower case, the ways to write an accent. */
const fold = (p: string) => p.normalize("NFC").toUpperCase();
/** `p` as seen from `top`: "" for top itself, null when it is not in it. */
function below(top: string, p: string): string | null {
  const r = norm(relative(top, p));
  return r === ".." || r.startsWith("../") || isAbsolute(r) ? null : r;
}
/** `p` with its links resolved; what is not there yet keeps its name. */
function realOf(p: string): string {
  for (let at = p, rest = ""; ; at = dirname(at)) {
    try {
      return join(realpathSync.native(at), rest);
    } catch {}
    if (dirname(at) === at) return p;
    rest = join(basename(at), rest);
  }
}
/** The checkout that `p` lies in, by the nearest .git from there up. */
function checkoutAround(p: string): string | null {
  for (let at = p; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) return at;
    if (dirname(at) === at) return null;
  }
}
/** What git has in checkout `top` at `rel`, in it, or in place of a folder above it (a link, another repository); "": nothing. */
function filledBy(top: string, rel: string): string {
  const parts = rel ? rel.split("/") : [];
  const r = git(top, "ls-files", "-z");
  if (r.code !== 0) return `? (${r.err.trim().split("\n")[0]})`;
  // All names at once first: a repository may have very many, and nearly always none of them is meant.
  const all = `\0${fold(r.out)}`, at = fold(rel);
  if (rel && !all.includes(`\0${at}/`) && !parts.some((_, i) => all.includes(`\0${fold(parts.slice(0, i + 1).join("/"))}\0`))) return "";
  const same = (f: string) => {
    const names = f.split("/"), n = Math.min(names.length, parts.length), a = names.slice(0, n).join("/"), b = parts.slice(0, n).join("/");
    return a === b || (fold(a) === fold(b) && realKey(join(top, a)) === realKey(join(top, b))); // Deep and deep: 1 folder or 2, as the file system has it
  };
  return r.out.split("\0").find((f) => f && same(f)) ?? "";
}

/**
 * Refuses a home that a repository fills. `at`: its full path. `by`: who names it. The person (VIXTAB_HOME): it is asked about only inside the
 * repository. Nobody (the default, beside the repository): in any checkout, as the repository may be a clone inside another one. The config that came
 * with the repository (`named`: its words): that too, and it may be no folder around the repository, which is then a part of it, not in git's own folder,
 * and on no other machine. Costs a start of git only when the home lies in a checkout.
 */
export function checkHome(repo: string, at: string, by: "person" | "default" | "config", named: string | null = null): void {
  const no = (why: string): never =>
    fail(`home: ${JSON.stringify(named ?? norm(at))} ${why}. VixTab acts on the notes in its home, so nothing else may put files there: ${by === "default" ? "set VIXTAB_HOME to" : "name"} a folder that git has nothing in${by === "config" ? ", or none (the default is beside the repository)" : ""}`, 2);
  const root = (p: string) => parse(resolve(p)).root.toLowerCase();
  // Before anything is looked up there: Windows signs in to a machine whose name is in a path.
  if (by === "config" && IS_WIN) {
    if (/^[\\/]{2}/.test(at) && root(at) !== root(repo)) no("is not on a drive of this machine");
    if (at.slice(parse(at).root.length).split(/[\\/]/).some((n) => /[. ]$|[:*?"<>|]/.test(n))) no("has a name in it that Windows reads as another one");
  }
  const check = (top: string | null, p: string, of: string) => {
    if (by === "config" && below(p, of) !== null) no("is the repository or a folder around it");
    const rel = top === null ? null : below(top, p);
    if (by === "config" && rel !== null && fold(rel.split("/")[0]) === ".GIT") no("is in git's own folder"); // git names files there as the remote says
    const has = rel === null ? "" : filledBy(top!, rel);
    if (has) no(`is in a git repository that has files there (${JSON.stringify(has)})`);
  };
  // By its name first, looked for from the folder above it: the home itself may be a link that a checkout has there.
  const top = below(repo, at) !== null ? repo : by === "person" ? null : checkoutAround(dirname(at));
  check(top, at, repo);
  const real = realOf(at), realRepo = realOf(repo), same = (a: string, b: string) => fold(norm(a)) === fold(norm(b));
  const realTop = by !== "person" ? checkoutAround(real) : below(realRepo, real) !== null ? realRepo : null;
  if (top && realTop && same(top, realTop) && same(at, real)) return; // no link on the way: asked above
  check(realTop, real, realRepo);
}
