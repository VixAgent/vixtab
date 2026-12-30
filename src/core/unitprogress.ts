// How far a test step's runs are, file by file (src/core/testcache.ts runs the steps and reports their progress).
//  - UnitLane: one line of runs of a step (the step alone, a part of a split step, a step of a group), batch after batch.
//    While a batch runs, its runner's output lines are read for the paths of the batch's units (UnitPaths). A unit named for
//    the first time counts the units named before it in the batch as done: bun prints a file's path before its tests, vitest
//    and jest a line per finished file, so the count is right or a little behind, never ahead. The batch's end counts the
//    rest. With the units' expected times (their last green runs), the lane's expected rest: their sum less the expected
//    times of the units counted done and the time spent in the current one (at most its own expected time), never growing
//    back; before a batch names a unit, the time spent in the batch (at most its expected time).
//  - bun test under Claude Code (CLAUDECODE=1) prints a file's path only before that file's first output, so a passing file
//    leaves no trace. A step whose command runs bun test and whose progress is watched runs without CLAUDECODE (bunPathsFor):
//    bun then prints every path, and bunQuietFilter passes on only what bun would have printed under CLAUDECODE=1.
import type { OutputFilter } from "./run.ts";
import { IS_WIN } from "./util.ts";

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
/** A character that may be part of a path: what stands right before a unit's path (a folder, a drive, file://) is made of them. */
const PATH_CHAR = /[^\s"'`()<>[\]{},;|=]/;
const fold = (s: string) => (IS_WIN ? s.toLowerCase() : s);
const slashes = (s: string) => s.replace(/\\/g, "/");
const bare = (line: string) => line.replace(ANSI, "").replace(/\r$/, "");

/**
 * The paths of a batch's units in lines of output: a unit's path relative to the worktree `root` (with or without ./) or
 * absolute under it (also Git Bash's /d/… form), with either separator, case-insensitive on Windows, and never a part of a
 * longer path (extension/test/a.test.ts does not name test/a.test.ts, nor does test/a.test.tsx).
 */
export class UnitPaths {
  private readonly keys: [string, string][];
  private readonly byKey: Map<string, string>;
  private readonly roots: string[];
  constructor(units: string[], root: string) {
    this.keys = units.filter(Boolean).map((u) => [fold(slashes(u).replace(/^(\.\/)+/, "")), u]);
    this.byKey = new Map(this.keys);
    const r = fold(slashes(root).replace(/\/+$/, ""));
    this.roots = [`${r}/`];
    const drive = /^([A-Za-z]):\/(.*)$/.exec(r);
    if (drive) this.roots.push(`/${drive[1].toLowerCase()}/${drive[2]}/`);
  }
  /** The units named in `line`, in the order they appear there. */
  named(line: string): string[] {
    if (!this.keys.length || !line) return [];
    const s = fold(slashes(bare(line))), found: [number, string][] = [];
    for (const [k, u] of this.keys) {
      const at = this.find(s, k);
      if (at >= 0) found.push([at, u]);
    }
    return found.sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  }
  /** The unit whose path, and a colon, is the whole line (bun's line before a file's tests); null otherwise. */
  header(line: string): string | null {
    const m = /^(.+):$/.exec(fold(slashes(bare(line))).trim());
    if (!m) return null;
    let p = m[1].replace(/^(\.\/)+/, "");
    const root = this.roots.find((r) => p.startsWith(r));
    if (root) p = p.slice(root.length);
    return this.byKey.get(p) ?? null;
  }
  /** Where key `k` stands in `s` as a whole path (alone, after ./ or after the root), -1 when it does not. */
  private find(s: string, k: string): number {
    for (let at = s.indexOf(k); at >= 0; at = s.indexOf(k, at + 1)) {
      const end = at + k.length, next = s[end];
      // A colon (path:line:col, bun's "path:") or a full stop that ends a sentence may follow; any other path character
      // makes it a longer path.
      if (next !== undefined && PATH_CHAR.test(next) && next !== ":" && !(next === "." && (end + 1 === s.length || /\s/.test(s[end + 1])))) continue;
      let b = at;
      while (b > 0 && PATH_CHAR.test(s[b - 1])) b--;
      const pre = s.slice(b, at);
      if (pre === "" || /^(\.\/)+$/.test(pre) || this.roots.some((r) => pre.endsWith(r))) return at;
    }
    return -1;
  }
}

/**
 * One line of runs of a step: its units (`units`, in the order of its batches), their expected times (`est`, ms; null: none
 * known: no rest), the worktree (for absolute paths). `now`: the clock (tests inject one).
 */
export class UnitLane {
  readonly known: boolean;
  private readonly total: number;
  private finished = 0;
  private floor = 0;
  private b: { units: string[]; paths: UnitPaths; at: number; ms: number; named: string[]; lastAt: number } | null = null;
  constructor(units: string[], private readonly est: Map<string, number> | null, private readonly root: string, private readonly now: () => number = Date.now) {
    this.known = est !== null;
    this.total = units.reduce((a, u) => a + this.ms(u), 0);
  }
  private ms(u: string): number {
    return this.est?.get(u) ?? 0;
  }
  /** A batch of these units starts. */
  begin(units: string[]): void {
    this.end();
    this.b = { units, paths: new UnitPaths(units, this.root), at: this.now(), ms: units.reduce((a, u) => a + this.ms(u), 0), named: [], lastAt: 0 };
  }
  /** The paths of the running batch's units (null between batches). */
  paths(): UnitPaths | null {
    return this.b?.paths ?? null;
  }
  /** A line of the running batch's output: how many more of its units it counts as done (0 when none). */
  line(text: string): number {
    const b = this.b;
    if (!b) return 0;
    const before = Math.max(0, b.named.length - 1);
    for (const u of b.paths.named(text)) {
      if (b.named.includes(u)) continue;
      this.doneMs(); // what the clock said so far stays (the floor) before the current unit changes
      b.named.push(u);
      b.lastAt = this.now();
    }
    return Math.max(0, b.named.length - 1) - before;
  }
  /** The running batch ends (or stops): how many of its units were not counted yet; 0 between batches. */
  end(): number {
    const b = this.b;
    if (!b) return 0;
    this.b = null;
    this.finished += b.ms;
    this.floor = Math.max(this.floor, this.finished);
    return b.units.length - Math.max(0, b.named.length - 1);
  }
  /** The lane's expected rest (ms) from its units' expected times and how far it is; null when no unit time is known. */
  rest(): number | null {
    return this.est ? Math.max(0, Math.round(this.total - this.doneMs())) : null;
  }
  /** Expected time done: the batches ended, and in the running one the units counted done and the current one so far. */
  private doneMs(): number {
    const b = this.b;
    let d = this.finished;
    if (b) {
      const t = this.now();
      if (!b.named.length) d += Math.min(Math.max(0, t - b.at), b.ms);
      else {
        for (const u of b.named.slice(0, -1)) d += this.ms(u);
        d += Math.min(Math.max(0, t - b.lastAt), this.ms(b.named[b.named.length - 1]));
      }
    }
    return (this.floor = Math.max(this.floor, d));
  }
}

/** The environment variable that turns the bun paths off ("0": CLAUDECODE stays, the output passes as it is). */
export const BUN_PATHS_ENV = "VIXTAB_TEST_BUN_PATHS";
/** Whether a step's command runs bun test (`bun test …`, also after a path to bun, `&&`, `;` or a parenthesis). */
export const runsBunTest = (cmd: string) => /(?:^|[\s;&|(/\\"'])bun(?:\.exe)?["']?\s+test(?=\s|$)/.test(cmd);
/**
 * Whether a run of command `cmd` with environment `env` should run without CLAUDECODE so that bun prints every file's path:
 * the command runs bun test, CLAUDECODE is on (set, not "" or "0": what makes bun hide passing files) and VIXTAB_TEST_BUN_PATHS
 * is not "0".
 */
export function bunPathsFor(cmd: string, env: Record<string, string | undefined>): boolean {
  const cc = env.CLAUDECODE;
  return !!cc && cc !== "0" && env[BUN_PATHS_ENV] !== "0" && runsBunTest(cmd);
}

const HIDDEN = /^\((?:pass|skip|todo)\) /;
/** Lines after the last file: bun's summary (" 12 pass", "Ran 12 tests across 3 files."), a coverage table. */
const AFTER_FILES = [/^\s*\d+ (?:pass|fail|skip|todo|errors?|snapshots?|expect\(\) calls?)\b/, /^Ran \d+ tests? across \d+ files?\b/, /^\s*File\s+\|/, /^-+\|/];

/**
 * The output bun test prints under CLAUDECODE=1, from the output it prints without it: "(pass)", "(skip)" and "(todo)" lines
 * are dropped, and a file's path line (with the 1 blank line bun puts before it) is held back until that file prints
 * something else (a failure, an error, its tests' own output, on either stream), dropped when the next file or the summary
 * comes first.
 * Everything else passes as it is. `paths`: the batch's units (which lines are a file's path line).
 */
export function bunQuietFilter(paths: UnitPaths): OutputFilter {
  let held: string[] | null = null, blanks: string[] = [];
  const show = (write: (text: string, err: boolean) => void, lines: string[]) => {
    for (const l of lines) write(l, true);
  };
  const flushHeld = (write: (text: string, err: boolean) => void) => {
    if (held) show(write, held);
    held = null;
  };
  return {
    line(text, err, write) {
      if (!err) {
        flushHeld(write); // the file's own output (console.log): bun prints its path line first
        return true;
      }
      const t = bare(text);
      if (!t.trim()) {
        blanks.push(text);
        return false;
      }
      if (paths.header(t)) {
        // bun puts 1 blank line before a file's path line; blank lines before that one end the output before it.
        show(write, blanks.slice(0, -1));
        [held, blanks] = [[...blanks.slice(-1), text], []];
        return false;
      }
      if (HIDDEN.test(t)) {
        if (blanks.length) flushHeld(write), show(write, blanks), (blanks = []); // a blank line of the file's own output
        return false;
      }
      if (AFTER_FILES.some((re) => re.test(t))) held = null;
      else flushHeld(write);
      show(write, blanks);
      blanks = [];
      return true;
    },
    end(write) {
      held = null;
      show(write, blanks);
      blanks = [];
    },
  };
}
