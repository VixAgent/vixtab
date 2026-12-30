// Which steps without `files` have run in a worktree, and on what: a green record in the test cache may be of any worktree, only this says that what the step
// makes is here. Without a lock, though 2 runs may be in 1 worktree (a session's own, and the one of its merge): each run of a step has a note of its own, in
// <git dir>/vixtab/ran/, and what a step was green on counts only when its note is the only one. So no run can put back what another one has taken away:
//  - it starts: its own note first, then those of the runs that are over go. One that is still under way in another process stays, as both write the same files;
//  - it was green: the key goes into its own note, if that is still there;
//  - it was red: its note stays without a key, as it may have written over what a run beside it has made. Red is what builds on it: no note.
// Whatever is lost, or there twice, costs 1 more run of the step.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Owner, gone, me } from "./locks.ts";
import { forgetMade } from "./made.ts";
import { alive } from "./proc.ts";
import { gitDirs } from "./run.ts";
import { tidy, writeAtomic } from "./util.ts";

/** One run of a step: whose, and what it was green on; over: it has ended otherwise; neither: it is under way. */
type Note = Owner & { step: string; key?: string; over?: true };

const dirOf = (W: string) => join(gitDirs(W).dir, "vixtab", "ran");
/**
 * The notes of all steps in 1 file, as the builds after 1.0.2 and before this one write them: one that has run here since knows nothing of ours. While it is there,
 * nothing is known. (1.0.2 writes none at all, so that it has run here cannot be seen.)
 */
const oldFile = (W: string) => join(gitDirs(W).dir, "vixtab", "ran.json");
const idOf = (step: string) => new Bun.CryptoHasher("sha256").update(step).digest("hex").slice(0, 16);
/** <step>.<pid>-<number of the run in that process> */
const NOTE = /^([0-9a-f]{16})\.(\d+)-\d+$/;
type Found = { file: string; pid: number; note: Note | null };
/** The notes of this process, by worktree and step. */
const mine = new Map<string, string>();
const mineOf = (W: string, step: string) => `${gitDirs(W).dir}\0${step}`;
let runs = 0;

/** The notes that are there, by the step's id; null: one that cannot be read. */
function notesIn(W: string, id?: string): Map<string, Found[]> {
  const dir = dirOf(W), out = new Map<string, Found[]>();
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {}
  for (const name of names) {
    const [, of, pid] = NOTE.exec(name) ?? [], file = join(dir, name);
    if (!of || (id && of !== id)) continue;
    let note: Note | null = null;
    try {
      note = JSON.parse(readFileSync(file, "utf8"));
    } catch {}
    out.set(of, [...(out.get(of) ?? []), { file, pid: Number(pid), note }]);
  }
  return out;
}

/** What each step without files was green on when it ran in W last (its key in the test cache). `step`: only this one is asked for. */
export function ranIn(W: string, step?: string): Record<string, string> {
  if (existsSync(oldFile(W))) return {};
  return Object.fromEntries([...notesIn(W, step === undefined ? undefined : idOf(step)).values()].flatMap(([x, ...more]) => (!more.length && x.note?.key ? [[x.note.step, x.note.key]] : [])));
}
/** A new note of this process for `step` in W. */
function put(W: string, step: string, more: Pick<Note, "over"> = {}): string {
  const dir = dirOf(W), file = join(dir, `${idOf(step)}.${process.pid}-${++runs}`);
  mkdirSync(dir, { recursive: true });
  writeAtomic(file, JSON.stringify({ ...me(""), step, ...more } satisfies Note));
  return file;
}
/** Step `step` starts in W. */
export function ranStarts(W: string, step: string): void {
  const file = put(W, step), old = existsSync(oldFile(W));
  mine.set(mineOf(W, step), file);
  // An older vixtab may have run any step here since: the notes of all of them go, and its file only once they are gone, as it is what says so.
  const gone = (old ? [...notesIn(W).keys()] : [idOf(step)]).map((id) => drop(W, id, file));
  if (old && gone.every(Boolean)) tidy(oldFile(W));
}
/** The step that ran in W was green on `key`. */
export function ranGreen(W: string, step: string, key: string): void {
  const file = mine.get(mineOf(W, step));
  if (file && existsSync(file)) writeAtomic(file, JSON.stringify({ ...me(""), step, key } satisfies Note));
}
/** What step `step` has made in W is not to be relied on. */
export function ranNot(W: string, step: string): void {
  if (!drop(W, idOf(step))) put(W, step, { over: true }); // one that somebody holds open stays: beside another it does not count
}
/** A run in W has ended: what has started in it and was not green is not under way any more. */
export function ranEnds(W: string): void {
  const at = mineOf(W, "");
  for (const [k, file] of mine) if (k.startsWith(at)) {
    mine.delete(k);
    try {
      const note = JSON.parse(readFileSync(file, "utf8")) as Note;
      if (!note.key) writeAtomic(file, JSON.stringify({ ...note, over: true } satisfies Note));
    } catch {} // gone: nothing is known of it
  }
}
/** Worktree W is about to be cleaned. It throws when a note cannot go: what the step has made would be taken for something that is still here. */
export function forgetRan(W: string): void {
  rmSync(dirOf(W), { recursive: true, force: true });
  rmSync(oldFile(W), { force: true });
  forgetMade(W);
}

/** Delete the notes of the step `id` but `but` and those of runs that other processes have under way; one that cannot be read may be. false: one of them is still there. */
function drop(W: string, id: string, but?: string): boolean {
  const runs = ({ pid, note }: Found) => pid !== process.pid && (note ? !note.key && !note.over && !gone(note) : alive(pid));
  return (notesIn(W, id).get(id) ?? []).filter((x) => x.file !== but && !runs(x)).map((x) => tidy(x.file)).every(Boolean);
}
