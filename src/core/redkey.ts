// A red that names no test (a build, a type check, a Rust package) cannot be compared with main's by its names. What it was red on can: when main was red on
// the very same inputs, a ticket that changes none of them is not to blame. What is compared are 2 results of runs, each with the inputs that it had
// (inputsOf): main's, from a clean checkout of a commit of main (its verification, or a question of the merge worker), and the ticket's.
//
//  - A record of the test cache never says that something is red. It only takes an excuse away: a key that was green once does not decide the result.
//  - The inputs: the unit's key, those of all steps without files that it builds on, and the lockfiles, as a step's `inputs` need not name them.
//  - Names go first: where both reds name tests, these are compared (sameRed). Another name on the same inputs is another fault.
//  - It says nothing of a run that did not finish: that has no inputs here. Those of a red that is there only together with other files (redrun.ts) are what all of its
//    run ran on (runInputs): it is one of a later commit of main too while they are the same there. They excuse no other red (sameInputs).
//  - What builds on a step that is excused here still runs. Green is green: the ticket changes nothing of that step, and the verification of main runs it again once
//    main is mended. Red is main's too when the ticket changes nothing that it depends on (untouched); else it is looked into as any red.
//  - A step that reads a file which its `inputs` leave out may have a second fault there. On a green main the same key lets that ticket in without a run, and as there
//    the verification of main, which goes by no key, finds it.
import type { TestStep } from "./config.ts";
import { LOCKFILES } from "./gatewt.ts";
import { type SameRun, idOf, unitsOfRun } from "./redrun.ts";
import type { Planner, UnitPlan } from "./testcache.ts";

/** What of a red the comparison goes by. */
export type OnInputs = { tests: string[] | null; inputs?: string; beside?: unknown; apart?: true };
type Unit = { step: string; unit: string };

const isLock = (p: string) => LOCKFILES.includes(p.slice(p.lastIndexOf("/") + 1));
const locksOf = (pl: Planner) => pl.tree.files.filter(isLock).map((p) => [p, pl.tree.hash(p)]);
/** The units of a step as they are in the tree of `pl`, each step planned once: many files can be red after 1 build. */
function unitsOf(pl: Planner, step: TestStep): UnitPlan[] {
  const of = plans.get(pl) ?? plans.set(pl, new Map()).get(pl)!;
  return of.get(step.name) ?? of.set(step.name, pl.plan(step, { noCache: true }).units).get(step.name)!;
}
const plans = new WeakMap<Planner, Map<string, UnitPlan[]>>();
const buildsOf = (pl: Planner, on: TestStep[]) => on.map((s) => unitsOf(pl, s)[0]);
/** The unit that a red is of, as it is in the tree of `pl`. */
const planOf = (pl: Planner, steps: TestStep[], x: Unit) => {
  const step = steps.find((s) => s.name === x.step);
  return step && unitsOf(pl, step).find((u) => u.unit === x.unit);
};

/**
 * 1 hash of all that unit `u` depends on, with the steps `on` that it builds on (basedOn); undefined: a key of these could not be computed, or its own was green
 * once.
 */
export function inputsOf(pl: Planner, u: UnitPlan, on: TestStep[]): string | undefined {
  const units = [u, ...buildsOf(pl, on)];
  if (units.some((x) => !x?.key) || pl.store.wasGreen(u.key!)) return undefined;
  try {
    return new Bun.CryptoHasher("sha256").update(JSON.stringify([units.map((x) => [x.step, x.unit, x.key]), locksOf(pl)])).digest("hex");
  } catch {
    return undefined; // a lockfile that cannot be read
  }
}
/**
 * 1 hash of all that run `run` runs on in the commit that `pl` plans: what each of its files depends on there, with the steps that these build on, and the lockfiles. 2 commits with the same one
 * are the same to that run. A file that the commit has not is nothing there. undefined: nobody knows, as one of them depends on something that the commit does not hold, or has never been seen
 * to say what it uses; so it is the same as nothing.
 */
export function runInputs(pl: Planner, steps: TestStep[], basedOn: (step: string) => TestStep[], run: SameRun): string | undefined {
  try {
    const of = new Map<string, string | undefined | null>(), add = (u: UnitPlan) => void (of.has(idOf(u)) || of.set(idOf(u), pl.dependsOn(u)));
    for (const x of unitsOfRun(run)) {
      const u = planOf(pl, steps, x);
      if (u) [u, ...buildsOf(pl, basedOn(x.step))].forEach(add);
      else of.set(idOf(x), null);
    }
    pl.save();
    if ([...of.values()].includes(undefined)) return undefined;
    return new Bun.CryptoHasher("sha256").update(JSON.stringify([[...of].sort(([a], [b]) => (a < b ? -1 : 1)), locksOf(pl)])).digest("hex");
  } catch {
    return undefined; // what cannot be read
  }
}
/** Whether neither red names a test and both were on the same inputs. */
export const sameInputs = (main: OnInputs, here: OnInputs): boolean =>
  !!main.inputs && main.inputs === here.inputs && !main.tests && !here.tests && ![main, here].some((r) => r.beside || r.apart);

/** Whether one of the files `changed` is among what these units depend on: also one that is gone now, or a new name in a folder that a test was learned to list. */
const touched = (us: UnitPlan[], changed: string[]) =>
  changed.some((p) => isLock(p) || us.some((u) => !u.reaches || u.reaches(p) || [...(u.learned?.keys() ?? [])].some((k) => k.endsWith("/") && (k === "./" || p.startsWith(k)))));
/** Whether the files `changed`, against some commit, are nothing to unit `u` of tree `pl` nor to the steps `on` that it builds on: it goes here as it goes there. */
export const untouched = (pl: Planner, u: UnitPlan, on: TestStep[], changed: string[]): boolean =>
  !touched([u, ...buildsOf(pl, on)], changed) && !(u.unit && changed.some((p) => !pl.tree.has(p))); // one that is gone may be what an import of a test file found

/**
 * `reds` were seen on other commits of main than the one below tree `pl`, from which the tree differs in the files `changed`. same: those that this one has too, as
 * the tree has the inputs that they were seen on, and none of them has changed since; open: the others whose inputs have not changed since: main can be asked about them.
 */
export function onLater<R extends Unit & OnInputs>(pl: Planner, steps: TestStep[], basedOn: (step: string) => TestStep[], reds: R[], changed: string[]): { same: R[]; open: R[] } {
  const same: R[] = [], open: R[] = [];
  for (const r of reds) {
    const u = planOf(pl, steps, r);
    if (!u) continue;
    const on = basedOn(r.step);
    if (untouched(pl, u, on, changed)) (r.inputs && inputsOf(pl, u, on) === r.inputs ? same : open).push(r);
  }
  return { same, open };
}
