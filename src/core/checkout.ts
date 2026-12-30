// Whether a project's tests pass in a clean checkout (the gate worktree, gatewt.ts), as its own runs there have shown: nothing has
// to qualify first. A green run proves itself: its commit passed in a checkout without leftovers. A red one proves nothing, as the checkout
// lacks what git ignores: the tickets' own worktrees decide (batch.ts), and what they say tells about the checkout. This is kept in the
// gate worktree's state (GateState.shown), so that removing that worktree forgets it.
//  - The first run there is worth it once it replaces 2. After a green one, or a green verification of main, every ticket is tested there, also
//    a single one: a test that passes only beside what git ignores must be found before the push, whatever it costs.
//  - But what is never verified and names no test files (byCost) cannot be found out there: a run can only say yes. There it is a question of
//    cost alone, the setup and a build from nothing included. Measured on both sides, it is used when it is cheaper for the tickets that wait, also for a
//    single one; until then once 2 of them wait. When it is dearer it is measured again now and then, as below: once slow is not always slow.
//  - It was red there and nobody explains it: every ticket of that run was green in its own worktree, or the setup fails on main too. Then every
//    ticket is tested in its own, until it has been so for as long again as at the last try, at least as long as a run takes: the tries get rarer
//    by themselves. At once, and as if it had never been red, when something changes that could make it work (keyOf), and once when the verification of main passes.
// Light on purpose, like verifystate.ts: status, doctor and the merges ask it.
import type { Config } from "./config.ts";
import { mainSeen } from "./maingit.ts";
import { clock, fmtDuration } from "./format.ts";
import { type GateState, LOCKFILES, changeGateState, filesAt, gateStateOf, gateWorktreeOf } from "./gatewt.ts";
import { nowIso } from "./util.ts";
import { type RedTest, readVerify, redSince, verifyOn } from "./verifystate.ts";

/** What runs for a ticket: the project's own tests (command null) or the ticket's command, both with merge.final; docs: merge.select.docs alone. */
export type What = { command: string[] | null; docs?: boolean };
/** What the runs of one `what` in the gate worktree have shown. */
export type Shown = {
  what: What;
  /** The last green run there. */
  green?: { at: string };
  /**
   * How long its last green runs took, for the key: in a ticket's own worktree; there, its setup included, but not one that had to start from
   * nothing. since: the first such run. next: when it is measured again though it is dearer.
   */
  took?: { key: string; own?: number; gate?: { ms: number; since: string; next: string } };
  fails?: Fails;
};
/**
 * Red there, and nobody explains it: the key it holds for, what was red, how its output ended ("": it names its tests), the tickets whose own
 * worktrees passed it ("": the setup failed), what the gate worktree lacked, the files its key has besides.
 */
export type Fails = {
  key: string; text: string; last: string; passed: string; lacks: string[]; files: string[];
  /** The first of these reds since the last green run, the last one, and when it is tried again. */
  since: string; at: string; next: string;
  /** The commit verified at the last one; once: a verification that passed since the first one has had its try. */
  verified: string | null; once: boolean;
  /** It was merge.final, which the verification of main does not run. */
  final?: boolean;
  /** Green since. */
  over?: boolean;
};
/**
 * state "own": each ticket in its own worktree; else in the gate worktree, once `from` of them wait with the same tests ("try": nothing has been
 * green there yet). few: why fewer do not go there. why, fix: of "own", and of what is due to be tried again, for people.
 */
export type Verdict = { state: "gate" | "try" | "own"; why: string; fix: string; from: number; few: string };

/** The setup is the same whatever runs after it. */
const SETUP = "setup";
/** The project's test command given by hand is the project's own. */
const own = (c: Config, w: What) => !w.command || (!c.tests && w.command.join(" ").trim() === c.test.trim());
const idOf = (c: Config, w: What) => (w.docs ? "docs" : own(c, w) ? "tests" : `command ${w.command!.join(" ")}`);
/** Two tickets with the same one may share a run. */
export const sameWhat = (c: Config, a: What, b: What) => idOf(c, a) === idOf(c, b);

/** The files of commit `sha` on which it may depend whether these commands work there: lockfiles, and the files that they name. */
function keyFiles(c: Config, sha: string, commands: string[]): string[] {
  const files = filesAt(c.repo, sha), words = new Set(commands.flatMap((x) => x.split(/[\s"'`=;|&()<>,]+/)).map((x) => x.replace(/^\.\//, "")));
  return [...files.keys()].filter((p) => LOCKFILES.includes(p.slice(p.lastIndexOf("/") + 1)) || words.has(p)).sort();
}
const commandsOf = (c: Config, w: What | typeof SETUP): string[] => {
  if (w === SETUP) return [c.setup];
  const test = w.docs ? [c.merge.select?.docs ?? ""] : own(c, w) ? (c.tests ? c.tests.steps.map((s) => s.run) : [c.test, c.merge.select?.affected ?? ""]) : w.command!;
  return [c.setup, ...test, w.docs ? "" : (c.merge.final?.run ?? "")];
};
/**
 * What could make it work when it does not: the setup, the commands that run, the config they run under, and on main the lockfiles,
 * the files those commands name, and `more`: the red test files and what the checkout lacked.
 */
export function keyOf(c: Config, w: What | typeof SETUP, more: string[] = []): string {
  const sha = mainSeen(c), files = filesAt(c.repo, sha), steps = w !== SETUP && !w.docs && own(c, w) ? c.tests?.steps : null;
  const has = [...new Set([...keyFiles(c, sha, commandsOf(c, w)), ...more])].map((p) => [p, files.get(p) ?? (p.endsWith("/") && [...files.keys()].some((f) => f.startsWith(p)) ? "folder" : "")]);
  const config = [c.env, c.ports.base, c.merge.gateKeep, c.merge.memMB, w === SETUP ? null : [c.merge.testTimeoutSec, c.merge.final?.after]];
  return new Bun.CryptoHasher("sha256").update(JSON.stringify([commandsOf(c, w), steps, config, has])).digest("hex").slice(0, 20);
}

/** Whether the verification of main runs it too: the project's tests, but not merge.final. */
const covered = (c: Config, w: What) => !w.docs && own(c, w);

/** Where the tests of a ticket run: see the top of this file. merge.gateWorktree true is the user's word that they pass there, false: never. */
export function whereTests(c: Config, w: What = { command: null }): Verdict {
  const is = (state: Verdict["state"], why = "", fix = ""): Verdict => ({ state, why, fix, ...(state === "own" ? { from: Infinity, few: why } : byCost(c, w) ? worthFrom(c, w, s) : { from: state === "gate" ? 1 : 2, few: ALONE }) });
  if (c.merge.gateWorktree) return { state: "gate", why: "", fix: "", from: 1, few: "" };
  const all = gateStateOf(c).shown ?? {}, s = all[idOf(c, w)], v = readVerify(c);
  if (c.merge.gateWorktree === false) return is("own", '"merge": { "gateWorktree": false }');
  let due: [string, string] = ["", ""];
  for (const [what, f] of [[SETUP, c.setup ? all[SETUP]?.fails : undefined], [w, s?.fails]] as const) {
    if (!f || f.over) continue;
    const verified = (what === SETUP || (covered(c, w) && !f.final)) && !f.once && !!v.verified && v.verified.sha !== f.verified;
    const now = verified || Date.now() >= Date.parse(f.next) || keyOf(c, what, f.files) !== f.key, said: typeof due = [failsText(f, now), what === SETUP ? OUTSIDE : FIX];
    if (!now) return is("own", ...said);
    due = said;
  }
  const only = covered(c, w) ? v.red.find((r) => r.passes) : undefined;
  if (only) return is("own", `${nameOf(only)} is red in a clean checkout, ${redSince(only)}`, "tickets are tested together once every test passes in a clean checkout");
  return is(s?.green || (covered(c, w) && v.verified) ? "gate" : "try", ...due);
}
const ALONE = "no other ticket waits with the same tests";
/** Whether only the cost says where `w` runs: see the top of this file. */
const byCost = (c: Config, w: What) => !covered(c, w) || !(verifyOn(c) || c.tests?.steps.some((s) => s.files) || readVerify(c).verified);
/** From how many tickets on a run there is cheaper than one for each of them; 1: also when it is due to be measured again. */
function worthFrom(c: Config, w: What, s?: Shown): Pick<Verdict, "from" | "few"> {
  const { own, gate } = s?.took && s.took.key === keyOf(c, w) ? s.took : {};
  if (own === undefined || !gate) return { from: 2, few: ALONE };
  const from = Date.now() >= Date.parse(gate.next) ? 1 : Math.floor(gate.ms / own) + 1;
  return { from, few: `the last run in a clean checkout took ${fmtDuration(gate.ms)}, setup included, and one in a ticket's own worktree ${fmtDuration(own)}: worth it from ${from} tickets on` };
}
const KEEP = 'faster: name in "merge": { "gateKeep": […] } the ignored folders that a build there can go on from';
const nameOf = (r: RedTest) => r.unit || `step ${r.step}`;
const OUTSIDE = "what it needs from outside may be away (a registry, a login); tried at once when the setup or a lockfile changes";
const FIX = 'commit what they need or let "setup" create it; tried at once when the setup, the test command, the config or a lockfile changes ("merge": { "gateWorktree": false }: never)';
/** "local.env, dist/ (+3 more)". */
export const some = (files: string[]) => `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` (+${files.length - 5} more)` : ""}`;
const failsText = (f: Fails, now: boolean) => {
  const [since, at, next] = [f.since, f.at, f.next].map((x) => clock(Date.parse(x)));
  return [
    `${f.text} in a clean checkout${f.passed && `, green in the own worktree of ${f.passed}`}`, `since ${since}${at === since ? "" : `, last tried ${at}`}`, f.lacks.length && `the checkout lacks ${some(f.lacks)}`,
    f.last && `it ended: ${f.last}`, `tried again ${now ? "with the next batch" : `after ${next}`}`,
  ].filter(Boolean).join("; ");
};
/** Why tickets are tested one at a time, each in its own worktree, or were until now; "": they are not. */
export const noBatches = (c: Config, command: string[] | null = null): string => {
  const { why, fix } = whereTests(c, { command });
  return why + (fix === FIX || fix === OUTSIDE ? ` — ${fix}` : "");
};
/**
 * The same of the project's own tests, its docs check and those of the commands `used` (of what is handed over) that ran there; [] when nothing is
 * in the way. of: which tickets that concerns, "" for all that name no command. What is due to be tried again is said too (state not "own"), and
 * what does not pay for 2 of them.
 */
export function inTheWay(c: Config, used: (string[] | null)[] = []): (Verdict & { of: string })[] {
  const shown = Object.entries(gateStateOf(c).shown ?? {}).filter(([id]) => id !== SETUP).map(([, s]) => s.what);
  const others = shown.filter((w) => (w.docs ? !!c.merge.select?.docs : !own(c, w) && used.some((command) => sameWhat(c, { command }, w))));
  const all = [{ command: null } as What, ...others].map((w) => ({ w, v: whereTests(c, w) })).map(({ w, v }) => ({ ...v, ...(v.why || v.from < 3 ? {} : { why: v.few, fix: KEEP }), of: w.docs ? "tickets that change only docs" : own(c, w) ? "" : `tickets with -- ${w.command!.join(" ")}` })).filter((v) => v.why);
  return all.filter((v, i) => all.findIndex((x) => x.why === v.why) === i);
}

// ── What the merge worker has seen ───────────────────────────────────────────────────────────────────────────────────────

const change = (c: Config, w: What | typeof SETUP, fn: (s: Shown) => void) =>
  changeGateState(gateWorktreeOf(c), (g: GateState) => {
    const id = w === SETUP ? SETUP : idOf(c, w), s: Shown = g.shown?.[id] ?? { what: w === SETUP ? { command: null } : w };
    fn(s);
    g.shown = { ...g.shown, [id]: s };
  });
/** Something of `w` has been green in a clean checkout. */
export const hasPassed = (c: Config, w: What): boolean => !!gateStateOf(c).shown?.[idOf(c, w)]?.green || (covered(c, w) && !!readVerify(c).verified);
const works = (s: Shown) => {
  s.green = { at: nowIso() };
  if (s.fails) s.fails.over = true;
};
/** What had to run of `w` was green there: it works. */
export const wasGreen = (c: Config, w: What): void => change(c, w, works);
/** A green run of `w` took `ms`: in the gate worktree, instead of one for each of `n` tickets, or (0) in a ticket's own. Kept where that matters (byCost). */
export function hasTaken(c: Config, w: What, ms: number, n: number): void {
  if (!byCost(c, w)) return;
  const key = keyOf(c, w), at = nowIso();
  change(c, w, (s) => {
    const was = s.took?.key === key ? s.took : undefined, since = was?.gate?.since ?? at;
    s.took = { ...was, key, ...(n ? { gate: { ms, since, next: pause(since, at, ms) } } : { own: Math.max(1, ms) }) };
  });
}
/** When something is tried again that did not pay at `at`, nor since `since`: after as long again, at least as long as a run takes. The tries get rarer by themselves. */
const pause = (since: string, at: string, ms: number) => new Date(Date.parse(at) + Math.max(Date.parse(at) - Date.parse(since), ms)).toISOString();
/** The setup was green there. */
export const setupWorked = (c: Config): void => change(c, SETUP, works);

/**
 * `x` was red there and nobody explains it: see the top of this file. ms: how long the run took. What a setup made there may be part of it: the
 * next one starts from nothing. Not after a run that was stopped (timedOut): a build longer than the time limit gets on only from where it was.
 */
export function doesNotWork(c: Config, w: What | typeof SETUP, { units = [], ms, timedOut, ...x }: Pick<Fails, "text" | "last" | "passed" | "lacks" | "final"> & { units?: string[]; ms: number; timedOut?: boolean }): void {
  const files = [...units, ...x.lacks], verified = readVerify(c).verified?.sha ?? null;
  change(c, w, (s) => {
    // With another key it was another question: a new series.
    const was = s.fails && !s.fails.over && s.fails.key === keyOf(c, w, s.fails.files) ? s.fails : undefined, at = nowIso(), since = was?.since ?? at;
    s.fails = { ...x, key: keyOf(c, w, files), files, since, at, next: pause(since, at, ms), verified, once: !!was && (was.once || was.verified !== verified) };
  });
  if (!timedOut) changeGateState(gateWorktreeOf(c), (g) => void delete g.setup);
}
