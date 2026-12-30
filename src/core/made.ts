// What a step without `files` has made in a worktree, and whether that is still there. The test cache knows only that the step was green on the same inputs
// (ran.ts): the folder it wrote may have been deleted since. So a red test made its build run again every 2nd time, whatever was there.
//
// Nobody has to say what a step makes. Each write moves the change time of a file, each name that comes or goes that of its folder, no program sets it back,
// and reading leaves it alone. So what a step has made is where something is newer than its start, and it is as the step left it while nothing there is newer
// than the look after it:
//  - looked at: what git ignores, a folder without any file of git as one name ("dist/"), all of it: an incremental build writes a part of it only;
//  - once after the step (MadeRun), and before it is left out because it ran here already (madeStands). A look that takes more than looks.share of the step's
//    own time stops: then nothing is known;
//  - nothing is known either of a step that wrote nothing here, or something outside of the worktree. What is not known is as it was without all this: the
//    record stands until something that builds on the step is red.
// Unchanged is not the same as right: a later step can have used it up, a program beside the build changed it before the look, an input be missing in the
// config. So a red speaks against the step all the same, until the step has run again because of it and the same is red again (redCounts).
// Changed since: by whom, the times say. During a run of VixTab: by a test, or it cannot be told, so nothing is known any more. After the last one: by
// somebody else, and the step runs again at once.
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { platform } from "../platform/index.ts";
import { gitDirs } from "./run.ts";
import { isInside, writeAtomic } from "./util.ts";

/**
 * What a look may take of the step's own time. It is paid in each run that leaves the step out, and saves the step in every 2nd run that is red: at a
 * tenth it pays from 1 red run in 5 on. The share that isolation (testcache.ts) allows for extra starts, too.
 */
export const looks = { share: 0.1 };
/** Times in ms are doubles: the same time, read in 2 ways, differs by less than this. */
const ROUNDING = 0.001;

/** What is known of a step: of its last green run here, on `key` ("": it runs, or did not end), which took `ms`. What names no run is of all of them. */
type Made = {
  key: string;
  ms: number;
  /** Which run it was: when it started, or when a later step had written over what it made. */
  run: number;
  /** What it made ("dist/" a folder, "app.js" a file), unchanged since `at`. No `at`: whether it is unchanged is not known. */
  in?: string[];
  at?: number;
  /**
   * Files that git does not ignore and that changed while it ran, or an earlier run: it made them, or somebody edited them. While they are as they were at
   * `at`, that is the same. One that somebody has changed since, and that it leaves so when it runs again on the same key, is not its own.
   */
  beside?: string[];
  /** It has written outside of the worktree, as far as that can be told: what it made is never known. */
  out?: true;
  /** A run of VixTab has changed it: not looked at any more until the step has run again. */
  loose?: true;
  /** What somebody else had changed when the step ran again for that: they always may, so it does not run again for these. */
  redo?: string[];
  /** It ran again for such a change and left alone what had changed: that is no work of this step, and it does not run again for any other. */
  vain?: true;
  /** A look was given up after so many ms. */
  slow?: number;
};
/** Reds of what builds on a chain of steps. asked: these had all of the chain run again, on these keys. again: these were red again after exactly these runs of it. */
type Reds = { asked?: { keys: string; reds: string[] }; again?: { runs: string; reds: string[] } };
/** end: when the last run of VixTab here ended; 0 while one is under way (or was killed). reds: by the steps of the chain, as JSON. */
type State = { end: number; steps: Record<string, Made>; reds?: Record<string, Reds> };
/** What it made can be looked at. */
const known = (m: Made | undefined): m is Made & { in: string[]; at: number } => !!m?.in && m.at !== undefined && !m.loose;

const fileOf = (W: string, name = "made.json") => join(gitDirs(W).dir, "vixtab", name);
function read(W: string): State | null {
  try {
    const s = JSON.parse(readFileSync(fileOf(W), "utf8"));
    return s && typeof s.steps === "object" ? (s as State) : null;
  } catch {
    return null;
  }
}
function write(W: string, s: State): void {
  const f = fileOf(W);
  mkdirSync(dirname(f), { recursive: true });
  writeAtomic(f, JSON.stringify(s));
}
/** Worktree W was cleaned. */
export const forgetMade = (W: string): void => rmSync(fileOf(W), { force: true });

/** Now, on the clock that stamps the files here: that of another machine or system may be ahead of ours. */
function clock(W: string): number {
  const f = fileOf(W, "clock");
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, "x");
  return statSync(f).mtimeMs;
}

class TooSlow extends Error {}
/** Not longer than until `until` (performance.now). */
const inTime = (until: number) => {
  if (performance.now() > until) throw new TooSlow();
};
/**
 * The clock's time, once it has moved on: whatever changes from now on is later than that. It goes in steps of up to 16 ms, and what changes in the same step
 * as a look, after it, would seem to be what the look has seen.
 */
export function clockPassed(W: string, until: number): number {
  const at = clock(W);
  while (clock(W) <= at + ROUNDING) {
    inTime(until);
    Bun.sleepSync(1);
  }
  return at;
}
/** Links, and repositories of their own: what lies there belongs to somebody else. */
type Aside = { links: string[]; repos: string[] };

/** When something in folder `dir` last changed. Links are not followed, and a repository inside it is not looked into: both go to `aside`. */
function newestIn(dir: string, until: number, aside?: Aside): number {
  let newest = 0;
  for (const rest = [dir]; rest.length; ) {
    const d = rest.pop()!, below: string[] = [], links: string[] = [];
    let top = 0, repo = false;
    const own = platform.folder(d, (e) => {
      inTime(until);
      if (e.name === ".git") repo = true;
      else if (e.kind === "folder") below.push(`${d}/${e.name}`);
      else {
        top = Math.max(top, e.at);
        if (e.kind === "link") links.push(`${d}/${e.name}`);
      }
    });
    if (repo) {
      aside?.repos.push(d);
      continue;
    }
    newest = Math.max(newest, own, top);
    aside?.links.push(...links);
    rest.push(...below);
  }
  return newest;
}
/** newestIn, or the change time of a file; null: it is not there. */
function newestOf(path: string, until: number): number | null {
  const s = lstatSync(path, { throwIfNoEntry: false });
  if (!s) return null;
  return s.isDirectory() ? newestIn(path, until) : s.ctimeMs;
}
/** When the deepest folder above `path` that is still there last changed: not before `path` was deleted. */
function goneSince(path: string): number {
  for (let d = dirname(path); ; d = dirname(d)) {
    const s = lstatSync(d, { throwIfNoEntry: false });
    if (s || dirname(d) === d) return s?.ctimeMs ?? 0;
  }
}

/** What a look at the whole worktree has found: when each file and folder that git ignores last changed, and each file that it does not. */
type Look = { ignored: Map<string, number>; held: Map<string, number>; outside: number };
/**
 * A look at worktree W. files: those that git does not ignore. outside: folders that are not in W, but may be written by its steps; what is behind a link that
 * leads out of W is one, and a repository inside W. When something in them last changed.
 */
function lookAt(W: string, files: string[], outside: string[], until: number): Look {
  const held = new Set(files), folders = new Set<string>(), look: Look = { ignored: new Map(), held: new Map(), outside: 0 }, aside: Aside = { links: [], repos: [] };
  for (const f of files) for (let at = f.lastIndexOf("/"); at > 0 && !folders.has(f.slice(0, at)); at = f.lastIndexOf("/", at - 1)) folders.add(f.slice(0, at));
  for (const rest = [""]; rest.length; ) {
    const d = rest.pop()!, below: string[] = [];
    platform.folder(d ? join(W, d) : W, (e) => {
      inTime(until);
      const p = d ? `${d}/${e.name}` : e.name;
      if (p === ".git") return;
      if (e.kind === "folder") below.push(p);
      else (held.has(p) ? look.held : look.ignored).set(p, e.at);
      if (e.kind === "link") aside.links.push(join(W, p));
    });
    for (const p of below) if (folders.has(p)) rest.push(p);
    else look.ignored.set(`${p}/`, newestIn(join(W, p), until, aside));
  }
  const real = realpathSync.native(W), seen = new Set<string>(), mine = (p: string) => isInside(p, W) || isInside(p, real);
  /** A link of W: where it leads, when that is not in W; what is no link (a file kept in the cloud) is looked at like any other. */
  const leads = (link: string): string[] => {
    inTime(until);
    try {
      const to = resolve(dirname(link), readlinkSync(link));
      return mine(to) ? [] : [to];
    } catch {
      return [link];
    }
  };
  for (const rest = [...outside, ...aside.repos, ...aside.links.flatMap(leads)]; rest.length; ) {
    const p = rest.pop()!, s = seen.has(p) ? undefined : statSync(p, { throwIfNoEntry: false }), more: Aside = { links: [], repos: [] };
    if (!s) continue;
    seen.add(p);
    look.outside = Math.max(look.outside, s.isDirectory() ? wholeIn(p, until, more) : s.ctimeMs);
    rest.push(...more.links.flatMap(leads));
  }
  return look;
}
/** newestIn, of a repository too. */
function wholeIn(dir: string, until: number, aside: Aside): number {
  let newest = 0;
  for (const rest = [dir]; rest.length; ) {
    const d = rest.pop()!;
    const own = platform.folder(d, (e) => {
      inTime(until);
      if (e.kind === "folder") rest.push(`${d}/${e.name}`);
      else newest = Math.max(newest, e.at);
      if (e.kind === "link") aside.links.push(`${d}/${e.name}`);
    });
    newest = Math.max(newest, own);
  }
  return newest;
}

/**
 * Whether a step that was green here still stands. known: all that it made is as it was. why: what speaks against it; redo: what somebody else has changed.
 * mixed: it stands, but a run of VixTab has changed what it made.
 */
export type Stands = { stands: boolean; known?: true; mixed?: true; why?: string; redo?: string[] };
/** What a look before a run has found of each path, for the steps that share it. null: it is gone. */
export type Seen = Map<string, number | null>;

/**
 * Is the record of step `step` true, whose last run in worktree W was green on `key`? This alone decides it. By what the step made, when that is known; else
 * it stands, as whatever is red without the step drops the record itself (redCounts).
 */
export function madeStands(W: string, step: string, key: string, seen: Seen = new Map(), s = read(W)): Stands {
  const m = s?.steps[step];
  if (!s || !known(m) || m.key !== key) return { stands: true };
  const until = performance.now() + m.ms * looks.share, changed: { p: string; at: number; gone: boolean }[] = [];
  try {
    if (m.at > Date.now()) return { stands: true }; // the clock was set back: what has changed meanwhile looks older than it is
    for (const p of m.in) {
      const path = join(W, p), at = seen.has(p) ? seen.get(p)! : newestOf(path, until);
      seen.set(p, at);
      if (at === null) changed.push({ p, at: goneSince(path), gone: true });
      else if (at > m.at + ROUNDING) changed.push({ p, at, gone: false });
    }
    for (const p of m.beside ?? []) {
      inTime(until);
      const at = lstatSync(join(W, p), { throwIfNoEntry: false })?.ctimeMs;
      if (at === undefined || at > m.at + ROUNDING) return { stands: true };
    }
  } catch {
    return { stands: true }; // it takes too long, or cannot be read
  }
  if (!changed.length) return { stands: true, known: true };
  const say = ({ p, gone }: { p: string; gone: boolean }) => `${p} ${gone ? "is gone" : "has changed"}`;
  // Somebody else, after the last run: once for each path, and each time for a folder that is gone, which the step has made again before.
  const again = (p: string, gone: boolean) => (m.redo?.includes(p) ? gone && p.endsWith("/") : !m.vain);
  const theirs = s.end ? changed.filter((x) => x.at > s.end + ROUNDING && again(x.p, x.gone)) : [];
  if (theirs.length) return { stands: false, why: say(theirs[0]), redo: theirs.map((x) => x.p) };
  return { stands: true, mixed: true };
}

/**
 * `reds` build on `chain`, steps that build on each other, in their order; those of `ran` ran for them. Does that speak against the records of the chain
 * (green: the key of each)? Not when all of it ran. Else yes, once: until the whole chain has run again because of them, on the same inputs, and the same is
 * red again. The whole, as a step may use up or change what the one below it made, and is stale when only that one has run. From then on they say nothing
 * while no step of it runs and all that it made is as it was (stands: what was found of it in this run, and here it is added to). They always speak against
 * the chain when nothing is known of a step of it, and when nobody says what is red (reds: none).
 */
export function redCounts(W: string, chain: string[], green: Record<string, string>, ran: ReadonlySet<string>, reds: string[], stands: Map<string, Stands> = new Map()): boolean {
  const s = read(W), ms = chain.map((x) => s?.steps[x]), left = chain.filter((x) => !ran.has(x));
  if (!s || ms.some((m) => !m)) return left.length > 0;
  const of = ((s.reds ??= {})[JSON.stringify(chain)] ??= {}), keys = ms.map((m) => m!.key).join(), runs = ms.map((m) => m!.run).join(), { asked, again } = of;
  const all = (now: string[], had?: string[]) => [...new Set([...(had ?? []), ...now])], seen: Seen = new Map();
  const asItWas = (x: string) => {
    if (!green[x] || s.steps[x].key !== green[x]) return false;
    if (!stands.has(x)) stands.set(x, madeStands(W, x, green[x], seen, s));
    return !!stands.get(x)!.known && known(s.steps[x]);
  };
  if (!left.length) {
    const same = asked?.keys === keys ? reds.filter((r) => asked.reds.includes(r)) : [];
    if (!same.length) return false;
    of.again = { runs, reds: all(same, again?.runs === runs ? again.reds : []) };
    write(W, s);
    return false;
  }
  if (again?.runs === runs && reds.length && reds.every((r) => again.reds.includes(r)) && left.every(asItWas)) return false;
  of.asked = { keys, reds: all(reds, asked?.keys === keys ? asked.reds : []) };
  write(W, s);
  return true;
}

/** Whether a step's record in W can say more than that it ran: a look may be due. */
export const madeKnown = (W: string): boolean => Object.values(read(W)?.steps ?? {}).some(known);
/** Something of VixTab that may write anywhere in W has just ended. ran: the steps that ran in it: what had asked for them has its answer. */
export function madeEnds(W: string, ran?: ReadonlySet<string>): void {
  const s = read(W);
  if (!s) return;
  for (const [chain, of] of Object.entries(s.reds ?? {})) if (ran && (JSON.parse(chain) as string[]).every((x) => ran.has(x))) delete of.asked;
  write(W, { ...s, end: clock(W) });
}

/** What a run of steps in worktree W makes and changes. Nothing is read or written for a project without a step that is watched. */
export class MadeRun {
  /** A run is noted as under way. */
  private begun = false;
  /** The watched steps of this block: since when each runs, and on what it was green. */
  private now = new Map<string, { from: number; was?: Made; redo: string[]; green?: { key: string; ms: number } }>();
  /** The steps whose work was as they had left it when this block began; null: not asked yet. */
  private before: Set<string> | null = null;
  /** A step with files runs in this block. */
  private tests = false;
  /** The steps without files that have run. */
  private ran = new Set<string>();
  /**
   * steps: the names of all, in their order. watched: whether what this one makes is looked at. stands: what was found of the steps before the run.
   * outside: folders not in W that its steps may write.
   */
  constructor(private W: string, private o: { steps: string[]; watched: (step: string) => boolean; stands: ReadonlyMap<string, Stands>; ran: () => Record<string, string>; outside: () => string[] }) {}

  /** A command of step `step` starts. */
  starts(step: string, files: boolean): void {
    if (!this.begun) {
      this.begun = true;
      const s = read(this.W);
      if (s) {
        for (const [name, v] of this.o.stands) if (v.mixed && s.steps[name]) s.steps[name].loose = true;
        write(this.W, { ...s, end: 0 });
      }
    }
    if (files) this.tests = true;
    else if (!this.now.has(step)) {
      const s = read(this.W), was = s?.steps[step];
      this.ran.add(step);
      if (s && was) write(this.W, { ...s, steps: { ...s.steps, [step]: { ...was, key: "" } } });
      if (!this.o.watched(step)) return;
      this.before ??= this.asTheyWere(s, step);
      this.now.set(step, { from: clock(this.W), was, redo: this.o.stands.get(step)?.redo ?? [] });
    }
  }
  /** The steps above `step` whose work is as they left it. */
  private asTheyWere(s: State | null, step: string): Set<string> {
    const ran = this.o.ran(), above = this.o.steps.slice(0, this.o.steps.indexOf(step)), seen: Seen = new Map();
    return new Set(above.filter((name) => s?.steps[name] && ran[name] && madeStands(this.W, name, ran[name], seen, s).known));
  }
  /** Step `step` was green on `key`, in `ms`. */
  green(step: string, key: string, ms: number): void {
    const x = this.now.get(step);
    if (x) x.green = { key, ms };
  }
  /**
   * The steps that ran side by side (or the one that ran) have ended: what they made. files: those that git does not ignore now. input: whether such a file
   * is an input of the step: people edit it meanwhile, and the step's key has it.
   */
  blockEnds(files: () => string[], input: (step: string, file: string) => boolean): void {
    const ran = [...this.now].flatMap(([step, x]) => (x.green ? [{ step, ...x, ...x.green }] : [])), { before, tests } = this;
    this.now = new Map();
    this.before = null;
    this.tests = false;
    if (!ran.length) return;
    const took = Math.max(...ran.map((x) => x.ms)) * looks.share, s = read(this.W) ?? { end: 0, steps: {} };
    // Not again what was given up, before there is time for a longer one.
    const due = ran.filter((x) => !x.was?.slow || took >= x.was.slow * 2);
    let look: Look | null = null, at = 0, slow = false;
    if (due.length)
      try {
        const until = performance.now() + took;
        at = clockPassed(this.W, until);
        look = lookAt(this.W, files(), this.o.outside(), until);
      } catch (e) {
        slow = e instanceof TooSlow;
      }
    for (const x of ran) {
      const { was } = x, redo = [...new Set([...(was?.redo ?? []), ...x.redo])], newer = (t = 0) => t >= x.from - ROUNDING, m: Made = { key: x.key, ms: x.ms, run: x.from };
      const beside = look ? [...look.held].filter(([p, t]) => (newer(t) ? !input(x.step, p) : was?.beside?.includes(p) && (was.key !== x.key || was.at === undefined || t <= was.at + ROUNDING))).map(([p]) => p) : (was?.beside ?? []);
      if (redo.length) m.redo = redo;
      if (beside.length) m.beside = beside;
      if (was?.out || (look && newer(look.outside))) m.out = true; // others may have written there, but who can tell
      if (was?.vain || (look && x.redo.some((p) => !newer(look.ignored.get(p))))) m.vain = true;
      if (slow || !due.includes(x)) m.slow = slow ? took : was!.slow;
      if (look && !m.out) {
        const made = [...look.ignored].filter(([p, t]) => newer(t) || was?.in?.includes(p)).map(([p]) => p);
        if (made.length) Object.assign(m, { in: made, at });
      } else if (was?.in && !m.out) m.in = was.in; // for the next look
      s.steps[x.step] = m;
    }
    // A step that comes later in the list and writes over what one above it made: both made it.
    if (look && !tests)
      for (const name of before ?? []) {
        const m = s.steps[name], by = new Set(ran.flatMap((x) => (this.o.steps.indexOf(x.step) > this.o.steps.indexOf(name) ? (s.steps[x.step].in ?? []) : [])));
        if (m?.in?.every((p) => look.ignored.has(p) && (look.ignored.get(p)! <= m.at! + ROUNDING || by.has(p)))) m.at = m.run = at;
      }
    write(this.W, s);
  }
  /** The run has ended. */
  ends(): void {
    if (this.begun) madeEnds(this.W, this.ran);
  }
}

/**
 * The folders outside of worktree W that the variables `names` lead to (env in the config: a build folder that worktrees share). Not one that W is in: it has
 * the work of everybody.
 */
export const foldersOf = (W: string, names: string[], env: Record<string, string | undefined>): string[] =>
  names.flatMap((k) => {
    const at = env[k] && resolve(W, env[k]);
    return at && !isInside(at, W) && !isInside(W, at) && existsSync(at) ? [at] : [];
  });
