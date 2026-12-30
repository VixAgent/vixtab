// Which red of a ticket is main's, and what the ticket is told of main when it is not: every row of excuses.ts, asked of the functions that decide it
// (askUnits, redAsKnown, sameInputs, mainWas), with real test runs of main and of the tickets. How a merge comes to ask them: batch-excuse.test.ts.
import { afterAll, describe, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Config, loadConfig } from "../src/core/config.ts";
import { type UnitsAnswer, askUnits, mainWas } from "../src/core/mainline.ts";
import { sameInputs } from "../src/core/redkey.ts";
import { idOf } from "../src/core/redrun.ts";
import { globMatcher, redAsKnown } from "../src/core/testcache.ts";
import type { RedTest } from "../src/core/verifystate.ts";
import { src } from "./checkrepo.ts";
import { KINDS, type Kind, all } from "./excuses.ts";
import { TESTER, gitWith } from "./git.ts";
import { test } from "./quiet.ts";
import { LIMIT } from "./wait.ts";

const root = mkdtempSync(join(tmpdir(), "vixtab-excuse-")), dir = join(root, "project"), home = `${dir}.vixtab`, git = gitWith({ set: TESTER });
afterAll(() => rmSync(root, { recursive: true, force: true }));
const put = (files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) mkdirSync(join(dir, f, ".."), { recursive: true }), writeFileSync(join(dir, f), text);
};
put(all);
mkdirSync(home);
git(dir, "init", "-q", "-b", "main");
git(dir, "add", "-A");
git(dir, "commit", "-q", "-m", "initial");

/** together: all of them in 1 run, as in the first merge; alone: 1 run each, as the verification of main lists what is red. */
type How = "together" | "alone";
/** What a run of main, or of a ticket on it, says of each unit. A run that does not end is cut short: how long it may take is not asked here. */
async function answers(c: Config, k: Kind, how: How, ...changes: [string, string][]): Promise<UnitsAnswer[]> {
  const units = c.tests!.steps.flatMap((s) => (s.files ? Object.keys(all).filter(globMatcher(s.files)).map((unit) => ({ step: s.name, unit })) : [{ step: s.name, unit: "" }]));
  const state = { ...Object.fromEntries([k.main, ...changes]) }, out: UnitsAnswer[] = [], cut = k.limitSec && Object.values(state).some((text) => text.includes("hangs"));
  put(state);
  for (const us of how === "together" ? [units] : units.map((u) => [u]))
    out.push(await askUnits(c, dir, c.tests!.steps, us, { phase: "pre", base: "HEAD", timeoutSec: cut ? 3 : 600, vars: { RUNS_LOG: join(root, "runs.log") } }, { heavy: false, noCache: how === "together" }));
  put(Object.fromEntries(Object.keys(state).map((f) => [f, all[f] ?? ""])));
  return out;
}
/** How a ticket ends whose runs say `as`, where main is known to be `red`: "in", or what is said of it. */
function ends(k: Kind, red: RedTest[], as: UnitsAnswer[]): string {
  const lost = as.find((a) => !a.done);
  if (lost) return lost.timedOut ? `timed out after ${k.limitSec} s` : lost.outOfMemory ? `did not finish: out of memory — ${lost.outOfMemory}` : told(red, lost.reds);
  // What a red step hides is not said to be red.
  const mine = as.flatMap((a) => a.reds).filter((u) => !u.below && !redAsKnown(red.filter((r) => !r.beside && idOf(r) === idOf(u)), u.tests) && !red.some((r) => idOf(r) === idOf(u) && sameInputs(r, u)));
  return mine.length ? told(red, mine) : "in";
}
const told = (red: RedTest[], us: UnitsAnswer["reds"]) => us.map((u) => `${u.unit || `step ${u.step}`}${u.tests?.length ? ` (${u.tests.map((x) => `"${x}"`).join(", ")})` : ""}`).join(", ") + mainWas("main", red, us);

for (const k of KINDS)
  describe(`red on main: ${k.red}`, () => {
    const { same, other, unlisted } = k.gets, is = (x: "in" | RegExp) => (x === "in" ? x : expect.stringMatching(x));
    for (const [how, gets] of [["alone", [same, other]], ...(unlisted ? [["together", [unlisted, unlisted]] as const] : [])] as [How, ("in" | RegExp)[]][])
      test(`${how === "alone" ? "" : "not listed by the verification yet: "}a ticket that is red in the same way ${gets[0] === "in" ? "gets in" : "comes back"}, one that is red in another way comes back, the one that mends main gets in`, async () => {
        writeFileSync(join(home, "vixtab.config.json"), JSON.stringify({ heavy: { slots: 1, mem: "512M" }, tests: { steps: k.steps, testFiles: [] }, merge: k.merge ?? {} }));
        const c = loadConfig(dir), red = (await answers(c, k, how)).flatMap((a) => a.reds).map((u): RedTest => ({ ...u, at: "", seen: "0123456789abcdef", why: "new" }));
        expect(red).not.toEqual([]);
        const got: string[] = [];
        for (const ticket of [src("c"), k.other, k.mends]) got.push(ends(k, red, await answers(c, k, how, ticket)));
        expect(got).toEqual([is(gets[0]), is(gets[1]), "in"]);
      }, LIMIT);
  });
