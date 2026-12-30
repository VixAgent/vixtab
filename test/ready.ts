// What the preparation of a throwaway project leaves (a clone, vixtab init, a verified main, a claimed ticket) is made once by the code under test and
// copied when the same step comes again on the same state: each of them starts 10 to 60 processes, and nearly every test of the merge worker begins with
// them. Never what a test is about: that runs for real. ready.test.ts compares a copy with the real thing.
// The steps are shared by the processes of a run, and by later runs of the same code on the same day: they are in the git folder of this checkout, below
// a key of src, these helpers, bun and git, and what another key left there goes when a run starts. One process makes a step, the others wait for it.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { Locks } from "../src/core/locks.ts";
import { gitDirs } from "../src/core/run.ts";
import { STILL_MS } from "./wait.ts";

/** Files of a folder (path with /, relative to it): their bytes as latin1, with the folder's own path as a sign. */
type Files = Map<string, string>;
type Change = { was: string | null; now: string | null; mode: number };
/** What a step changed; `dirs`: the folders that were there after it. */
type Left = { changes: Map<string, Change>; dirs: string[] };

const WIN = process.platform === "win32", top = join(import.meta.dir, "..");
const bytes = (s: string) => Buffer.from(s).toString("latin1");
/** The ways in which a folder's path is written in the files below it: as given and as the system says it, on Windows with /, \ and the \\ of JSON. */
const forms = (dir: string) =>
  [dir, realpathSync.native(dir)].flatMap((d) => (WIN ? [d.replaceAll("\\", "/"), d.replaceAll("/", "\\"), JSON.stringify(d.replaceAll("/", "\\")).slice(1, -1)] : [d])).map(bytes);
const sign = (i: number) => `\x01folder${i}\x01`;

/** git's objects: named by what they hold. */
const isObject = (f: string) => /(^|\/)objects\/[0-9a-f]{2}\//.test(f);
/** Logs that only grow: what a step added is added to whatever is there. */
const grows = (f: string) => /\.jsonl$|\/logs\//.test(f);
/** What git writes anew each time, or fills with the times of the files: overwritten whatever it was. */
const anew = (f: string) => /\/(FETCH_HEAD|ORIG_HEAD|COMMIT_EDITMSG|index)$/.test(f);
/** Not part of a project's state: what the machine shares, the runs that tests log, records of what runs now, a lock that is held for a moment, git's examples. */
const apart = (f: string) => /^(machine-locks\/|runs\.log)|^project\.vixtab\/(progress\/.|test-cache\/[^/]+\.lock)|\/hooks\/.*\.sample$/.test(f);

/** What `look` finds; undefined: it is gone since its folder was listed, as something in the project was still being removed. */
function unlessGone<T>(look: () => T): T | undefined {
  try {
    return look();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

const entries = (dir: string) => readdirSync(dir, { withFileTypes: true });
/** The files and folders of `dir`, but for those that go while it is read. */
export function read(dir: string, list = entries): { files: Files; dirs: string[] } {
  const files: Files = new Map(), dirs: string[] = [], own = forms(dir);
  const walk = (at: string, es: ReturnType<typeof entries>) => {
    for (const e of es) {
      const f = at ? `${at}/${e.name}` : e.name;
      if (e.isDirectory()) {
        const below = apart(`${f}/`) ? undefined : unlessGone(() => list(join(dir, f)));
        if (below) dirs.push(f), walk(f, below);
      } else if (e.isFile() && !apart(f)) {
        let text = unlessGone(() => readFileSync(join(dir, f), "latin1"));
        if (text === undefined) continue;
        if (!isObject(f)) for (const [i, p] of own.entries()) text = text.replaceAll(p, sign(i));
        files.set(f, text);
      }
    }
  };
  walk("", list(dir));
  return { files, dirs };
}

/** Where the steps of this code are kept; null: this is no git checkout, each process has its own only. */
let kept: string | null | undefined;
function store(): string | null {
  if (kept !== undefined) return kept;
  const h = new Bun.CryptoHasher("sha256"), git = Bun.which("git");
  for (const f of [...new Bun.Glob("src/**/*").scanSync({ cwd: top }), "test/ready.ts", "test/e2e.ts", "test/handrepo.ts"].sort()) h.update(`\0${f}\0`).update(readFileSync(join(top, f)));
  h.update(JSON.stringify([Bun.version, git && [git, statSync(git).mtimeMs], new Date().toISOString().slice(0, 10)])); // the day: what a step dates is never older
  const key = h.digest("hex").slice(0, 32);
  try {
    const all = join(gitDirs(top).dir, "vixtab-tests");
    mkdirSync(join(all, key), { recursive: true });
    // Whoever still uses another one makes its steps itself from now on.
    for (const other of readdirSync(all)) if (other !== key) rmSync(join(all, other), { recursive: true, force: true });
    kept = join(all, key);
  } catch {
    kept ??= null;
  }
  return kept;
}

const load = (file: string): Left | null => {
  try {
    return deserialize(readFileSync(file)) as Left;
  } catch {
    return null; // not there (any more)
  }
};
const known = new Map<string, Promise<Left | null>>();
/**
 * What step `key` left; or this process is the one to make it, and calls `tell` then (null: it failed, and the next one tries). After `patience` ms of waiting
 * for another process it makes the step too, for itself.
 */
async function leftOf(key: string, shared: boolean, patience: number): Promise<{ left: Left } | { tell: (l: Left | null) => void }> {
  for (let mine; (mine = known.get(key)); ) {
    const left = await mine;
    if (left) return { left };
  }
  let done!: (l: Left | null) => void;
  known.set(key, new Promise((r) => (done = r)));
  const own = (l: Left | null) => (l || known.delete(key), done(l));
  const at = shared ? store() : null, from = Date.now();
  if (!at) return { tell: own };
  const file = join(at, key), locks = new Locks(at);
  /** Held by the process that makes the step: one that was killed holds it no more. */
  let release: (() => void) | null = null;
  for (;;) {
    const left = load(file);
    if (left) return release?.(), done(left), { left };
    if (release) break; // and still not there
    try {
      release = locks.tryTake(key, "makes a step for the tests");
    } catch {} // the folder is just being removed
    if (release) continue;
    if (Date.now() - from > patience) return { tell: own };
    await Bun.sleep(50);
  }
  return {
    tell: (l) => {
      if (l)
        try {
          writeFileSync(`${file}.${process.pid}`, serialize(l));
          renameSync(`${file}.${process.pid}`, file);
        } catch {} // the folder is gone: this process has it
      release();
      own(l);
    },
  };
}

export type Step = {
  /** What the step depends on beside the files that `reads` names: its arguments, its environment. */
  key: unknown;
  /** The files that decide what it does. Default: all but logs, git's objects and its index. */
  reads?: (f: string) => boolean;
  /** The files that a copy brings; the rest is up to `rest`, which runs before them. */
  copies?: (f: string) => boolean;
  /** Of what a file that grows has got meanwhile, the lines that are this step's: a project goes on beside it, and what it writes then is no part of another one. Default: all. */
  lines?: (l: string) => boolean;
  /** Files that a copy brings although they were there before: git writes an object that another commit has already no second time. */
  needs?: () => Promise<string[]>;
  rest?: () => Promise<unknown>;
};

/** `step` does `make` in folder `dir`, or copies what it left the first time. `env`: what is special about the environment of these projects. `shared: false`: this process only. */
export function ready(env: unknown, shared = true, patience = STILL_MS) {
  const did = { made: 0, copied: 0 };
  /** Per folder the steps that its files are from: such a file counts as that step's, whatever times and commits are in it. */
  const from = new Map<string, Map<string, { key: string; text: string }>>();

  async function step(name: string, dir: string, o: Step, make: () => Promise<unknown>): Promise<void> {
    mkdirSync(dir, { recursive: true });
    if (readdirSync(dir, { withFileTypes: true }).some((e) => e.isSymbolicLink())) return void (await make()); // a home folder moved elsewhere: its paths are what the test is about
    const before = read(dir).files, origin = from.get(dir) ?? new Map<string, { key: string; text: string }>(), h = new Bun.CryptoHasher("sha256").update(JSON.stringify([name, env, o.key]));
    from.set(dir, origin);
    for (const f of [...before.keys()].sort()) {
      if (grows(f) || anew(f) || isObject(f) || !(o.reads?.(f) ?? true)) continue;
      const text = before.get(f)!, was = origin.get(f);
      h.update(`\0${f}\0${was?.text === text ? was.key : text}`);
    }
    const key = h.digest("hex"), wanted = (f: string) => o.copies?.(f) ?? true;
    /** Every file that the step changed is as it was when it did. */
    const fits = (l: Left) => [...l.changes].every(([f, c]) => grows(f) || anew(f) || isObject(f) || (before.get(f) ?? null) === c.was);
    const is = await leftOf(key, shared, patience);
    let left: Left | null = null;
    if ("left" in is) {
      if (!fits(is.left)) return void (await make());
      left = is.left;
      await o.rest?.();
      put(dir, left);
      did.copied++;
    } else
      try {
        await make();
        const after = read(dir), changes: Left["changes"] = new Map();
        for (const [f, is] of after.files) {
          const was = before.get(f) ?? "", now = o.lines && grows(f) && is.startsWith(was) ? was + (is.slice(was.length).match(/[^\n]*\n|[^\n]+$/g) ?? []).filter(o.lines).join("") : is;
          if (!wanted(f) || before.get(f) === now) continue;
          const s = unlessGone(() => statSync(join(dir, f)));
          if (s) changes.set(f, { was: before.get(f) ?? null, now, mode: s.mode & 0o777 });
          else after.files.delete(f);
        }
        for (const f of (await o.needs?.()) ?? []) {
          const now = after.files.get(f);
          if (now !== undefined && !changes.has(f)) changes.set(f, { was: null, now, mode: statSync(join(dir, f)).mode & 0o777 });
        }
        for (const [f, text] of before) if (wanted(f) && !after.files.has(f)) changes.set(f, { was: text, now: null, mode: 0 });
        left = { changes, dirs: after.dirs.filter((d) => wanted(`${d}/`)) };
        did.made++;
      } finally {
        is.tell(left);
      }
    for (const [f, { now }] of left.changes) now === null ? origin.delete(f) : origin.set(f, { key, text: now });
  }
  return { step, did };
}

function put(dir: string, l: Left): void {
  const own = forms(dir), told = (s: string) => own.reduce((t, p, i) => t.replaceAll(sign(i), () => p), s);
  for (const d of l.dirs) mkdirSync(join(dir, d), { recursive: true });
  for (const [f, { was, now, mode }] of l.changes) {
    const at = join(dir, f);
    if (now === null) {
      rmSync(at, { force: true });
      continue;
    }
    if (isObject(f) && existsSync(at)) continue;
    mkdirSync(dirname(at), { recursive: true });
    if (grows(f) && now.startsWith(was ?? "")) {
      const old = existsSync(at) ? readFileSync(at, "latin1") : "";
      writeFileSync(at, old + numbered(f, old, told(now.slice(was?.length ?? 0))), "latin1");
    } else writeFileSync(at, isObject(f) ? now : told(now), "latin1");
    if (!WIN) chmodSync(at, mode);
  }
}

/** Events are numbered one by one (src/core/events.ts): added ones go on from the last. */
function numbered(f: string, old: string, more: string): string {
  if (!f.endsWith("/events.jsonl")) return more;
  let n = Number(/"seq":(\d+)[^\n]*\n$/.exec(old)?.[1] ?? 0);
  return more.replace(/^\{"seq":\d+/gm, () => `{"seq":${++n}`);
}
