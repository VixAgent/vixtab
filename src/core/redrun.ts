// A red belongs to the run it was seen in: which steps, in which parts side by side, which commands, which files in which order (SameRun). One rule for
// everybody who judges a red, the merge worker (blame in batch.ts) and the verification of main (together in verify.ts):
//
//  - Kept: a red run of more than 1 file, with the tickets that were in it and what was red (KnownRun), from before anything else runs: what was green in it
//    is recorded green, so nothing else would make it again. It goes when that red is explained (red without the others, flaky, main's) or the ticket is on main.
//  - Hidden: a file that is red without the others is explained, but what a ticket leaves for it does not show meanwhile. No merge waits for that: once a ticket that
//    was in such a run is on main, the verification is asked to make it there once (KnownRun.hid, AskedRun.hid), unless its own runs have asked the same (askedIn).
//  - Judged: 1 run at a time, by the reds of that run alone: first what is red without the others, then what is red when that very run is made again (judgeRun).
//  - What is kept says which run to make. It never says that something is red, or green.
//  - Wherever such a run is asked, with fewer tickets or on another commit, what is red in it is judged like that: a file may be red by itself there, or by chance.
//  - A run that is made to judge goes to its end, whatever is red in it (everyUnit in testcache.ts): a red of main must not hide the answer that it was made for.
//  - Of a file that did not end in it a run says nothing, neither red nor green (saidOf), whatever ended it: a red beside it, its time limit, no memory.
//  - A run that did not finish (its time limit, no memory, a runner that died) says nothing. So it does not clear a ticket that came back because of it before
//    (KnownRun.blamed). For any other ticket it is made on main: when it was begun there and does not finish either, that is no ticket's fault.
import type { CachedTestsResult, UnitOutcome } from "./testcache.ts";

/** What ran in one run of the tests: of each step, in order, its parts that ran side by side; of a part its commands, one after the other; of a command its files, in order ("": a step without files). */
export type SameRun = { step: string; parts: string[][][] }[];
/** A test file (unit "": a step without files) that was red. tests: its failed tests; null: not named; []: nor is it known to be this file, as its command had others. */
export type RedUnit = { step: string; unit: string; tests: string[] | null };
/** beside: the run it is red in, when it is not red in one of its own. apart: it was green without the others of that run, and red again in it. */
export type InRun = { beside?: SameRun; apart?: true };
/**
 * A red run that is not explained yet for `tickets`. blamed: the ones of them that came back because of it: red only together in it, or it finishes on main and not
 * with them. hid: those that were in it while a file of it was red by itself; no merge makes it for them.
 */
export type KnownRun = { run: SameRun; tickets: string[]; reds: RedUnit[]; blamed?: string[]; hid?: string[] };

export const idOf = (u: { step: string; unit: string }) => `${u.step}\0${u.unit}`;
/** A red unit as its run told it; below, slow, inputs, noted: UnitOutcome. */
export type SaidRed = RedUnit & { below?: string; slow?: true; inputs?: string; noted?: true };
export const redOfRun = (u: UnitOutcome): SaidRed => ({ step: u.step, unit: u.unit, tests: u.tests ?? null, ...(u.below ? { below: u.below } : {}), ...(u.slow ? { slow: u.slow } : {}), ...(u.inputs ? { inputs: u.inputs } : {}), ...(u.noted ? { noted: u.noted } : {}) });
/**
 * What a run says of the units `asked`: the one place that knows it, for everybody who judges a run. reds: those with which a command was red that came to its
 * end; one that it does not account for, or that a red step hid (mute), has no name. silent: those that did not end, or whose turn never came: the run says nothing of them, neither red
 * nor green. unended: these, and those of a command that something else ended, whichever of them it was: a message names them when the run is not done. done: there
 * are none that are silent, and it came to its end itself.
 */
export function saidOf(run: Pick<CachedTestsResult, "units" | "mute" | "timedOut" | "died">, asked: { step: string; unit: string }[]): { reds: SaidRed[]; silent: { step: string; unit: string }[]; unended: { step: string; unit: string }[]; done: boolean } {
  const of = new Map<string, SaidRed | null>(run.units.map((u) => [idOf(u), u.ok ? null : redOfRun(u)]));
  for (const u of run.mute) of.set(idOf(u), { ...u, tests: [] });
  const silent = asked.filter((u) => !of.has(idOf(u))), cut = new Set(run.units.filter((u) => u.cut).map(idOf));
  return { reds: asked.flatMap((u) => of.get(idOf(u)) ?? []), silent, unended: asked.filter((u) => silent.includes(u) || cut.has(idOf(u))), done: !silent.length && !run.timedOut && !run.died };
}
const keys = new WeakMap<SameRun, string>();
export function runKey(r: SameRun): string {
  const key = keys.get(r) ?? new Bun.CryptoHasher("sha256").update(JSON.stringify(r)).digest("hex");
  keys.set(r, key);
  return key;
}
export const unitsOfRun = (r: SameRun): { step: string; unit: string }[] => r.flatMap((s) => s.parts.flat(2).map((unit) => ({ step: s.step, unit })));
/** That run with these files only. */
export function only(run: SameRun, us: { step: string; unit: string }[]): SameRun {
  const ids = new Set(us.map(idOf));
  return run.map((s) => ({ ...s, parts: s.parts.map((p) => p.map((fs) => fs.filter((unit) => ids.has(idOf({ step: s.step, unit })))).filter((fs) => fs.length)).filter((p) => p.length) })).filter((s) => s.parts.length);
}
/**
 * Whether the runs `made` have asked what `run` says of the files of `reds`: each ran there in 1 command behind every file that may have run before it in `run`, which
 * are all but those behind it in its own part. A step without files is none of them: it runs before what builds on it wherever that runs (neededHere).
 */
export function askedIn(made: SameRun[], run: SameRun, reds: RedUnit[]): boolean {
  const commands = made.flatMap((r) => r.flatMap((s) => s.parts.flat().map((files) => ({ step: s.step, files }))));
  return reds.every((r) => aboutOf({ ...r, beside: run }).every((unit) => {
    const behind = run.flatMap((s) => (s.step === r.step ? s.parts.flatMap((p) => (p.flat().includes(unit) ? p.flat().slice(p.flat().indexOf(unit) + 1) : [])) : []));
    const before = unitsOfRun(run).filter((u) => u.unit && !(u.step === r.step && (u.unit === unit || behind.includes(u.unit))));
    return commands.some(({ step, files }) => step === r.step && files.includes(unit) && before.every((u) => u.step === step && files.slice(0, files.indexOf(unit)).includes(u.unit)));
  }));
}
/** These reds, run by run. */
export function byRun<U extends InRun>(us: U[]): { run: SameRun; units: U[] }[] {
  const out = new Map<string, { run: SameRun; units: U[] }>();
  for (const u of us) if (u.beside) out.set(runKey(u.beside), { run: u.beside, units: [...(out.get(runKey(u.beside))?.units ?? []), u] });
  return [...out.values()];
}
/** The files that a red is about: its own, or all of its command when no report names a test. */
export const aboutOf = (r: RedUnit & InRun): string[] =>
  (r.beside && !r.tests?.length && r.beside.find((s) => s.step === r.step)?.parts.flat().find((fs) => fs.includes(r.unit))) || [r.unit];
/** Whether one of main's `reds` is this file's, and only beside others: merges run it alone, where it is green, and any red of it is theirs. */
export const isApart = (reds: (RedUnit & InRun)[], u: { step: string; unit: string }): boolean => reds.some((r) => r.apart && r.step === u.step && aboutOf(r).includes(u.unit));
/** Whether main is known to be red like `u` in this very run. */
export const apartIn = (reds: (RedUnit & InRun)[], run: SameRun, u: RedUnit): boolean => reds.some((r) => apartLike(r, u) && runKey(r.beside!) === runKey(run));
/** Whether `u` is red as `r` is only together with other files, whatever these are: the same file, and no other test of it. */
export const apartLike = (r: RedUnit & InRun, u: RedUnit): boolean =>
  !!r.apart && r.step === u.step && aboutOf(r).includes(u.unit) && (r.tests?.length ? !!u.tests?.length && u.tests.every((t) => r.tests!.includes(t)) : !u.tests?.length);

/** "red only together with other files of its run: a, b, green alone", of reds of one and the same run. */
export function togetherText(reds: (RedUnit & InRun)[]): string {
  const run = reds[0].beside!, of = new Set(reds.flatMap((r) => aboutOf(r).map((unit) => idOf({ step: r.step, unit })))), others = unitsOfRun(run).filter((u) => !of.has(idOf(u)));
  // First those of the same command: what it left in the process is the likeliest reason.
  const near = new Set(run.flatMap((s) => s.parts.flat().filter((fs) => fs.some((unit) => of.has(idOf({ step: s.step, unit })))).flat().map((unit) => idOf({ step: s.step, unit }))));
  const names = [...others.filter((u) => near.has(idOf(u))), ...others.filter((u) => !near.has(idOf(u)))].map((u) => u.unit || `step ${u.step}`);
  return names.length ? `red only together with other files of ${of.size > 1 ? "their" : "its"} run: ${names.slice(0, 10).join(", ")}${names.length > 10 ? ` (+${names.length - 10} more)` : ""}, green alone` : "red only together, each green alone";
}

/**
 * What the reds of a run are. own: red without the others; together: red in it again, and green without them; flaky: green the second time; said: a red command
 * that names no test was red by another file; open: what of that run is not explained by `own` and `flaky`: it stays known.
 */
export type Judged<U> = { own: Map<string, U>; together: U[]; flaky: U[]; said: U[]; open: U[] };
/**
 * Judge run `run`, in which `first` was red. alone: makes the run of these only, and returns what is red in it; again: makes that very run, as `doubt` are green alone; null: it did not finish.
 * whole: `alone` of all of `first` is that very run already. Null: nobody can tell. One that was red only by a time limit under load (slow) is not asked in it again.
 */
export async function judgeRun<U extends RedUnit & { slow?: true }>(run: SameRun, first: U[], o: { whole: boolean; alone: (us: U[]) => Promise<U[]>; again: (doubt: U[]) => Promise<U[] | null> }): Promise<Judged<U> | null> {
  const own = new Map<string, U>(), ask = async (us: U[]) => {
    for (const u of us.length ? await o.alone(us) : []) own.set(idOf(u), u);
  };
  const by = (u: U) => [...aboutOf({ ...u, beside: run })].map((unit) => own.get(idOf({ step: u.step, unit }))).find(Boolean);
  await ask(first);
  const doubt = o.whole ? [] : first.filter((u) => !by(u) && !u.slow);
  let together: U[] = [];
  if (doubt.length) {
    const second = await o.again(doubt);
    if (!second) return null;
    await ask(second.filter((u) => !first.some((x) => idOf(x) === idOf(u)))); // the first run did not get to these, or something else was red in their place
    together = second.filter((u) => !by(u));
  }
  const green = first.filter((u) => !by(u)), more = first.filter((u) => own.get(idOf(u))?.tests?.length && !u.tests?.every((t) => own.get(idOf(u))!.tests!.includes(t)));
  return { own, together, flaky: together.length ? green.filter((u) => u.slow) : green, said: first.filter((u) => by(u) && !own.has(idOf(u))), open: [...together, ...(together.length ? doubt : []), ...more] };
}
