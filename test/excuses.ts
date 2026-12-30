// What is red on main, and which red of a ticket that excuses: 1 row for each kind of red. excuse.test.ts asks the functions about every row, with real test
// runs; batch-excuse.test.ts drives the tickets of a row through the CLI in the places that the row names (`at`), as many as take a way of their own through
// blame in src/core/batch.ts. A new row costs a few processes there, and about 100 for each place here.
import { app, bad, check, compile, files, src, uses, whole } from "./checkrepo.ts";
import { STEPS } from "./handrepo.ts";
import { ASK, CAP, CAPS, GOES_ON, HOARD } from "./hoard.ts";
import { WAIT } from "./temp.ts";

const plain = "bun test {files}";
/** test/t.test.ts: does not end, or ends its runner before a report is written, as it does or as one that is killed does, or takes all the memory it gets, while src/h.ts says so. */
const t = `// vixtab-test-deps: src/**
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
const good = (x: string) => !readFileSync("src/" + x + ".ts", "utf8").includes("= -");
${WAIT}
await waitWhile(() => readFileSync("src/h.ts", "utf8").includes("hangs"), 50);
if (readFileSync("src/h.ts", "utf8").includes("dies")) process.exit(1);
if (readFileSync("src/h.ts", "utf8").includes("killed")) process.exit(137);
if (readFileSync("src/h.ts", "utf8").includes("hoards")) { ${HOARD} }
if (readFileSync("src/h.ts", "utf8").includes("asks")) { ${ASK} }
for (const x of ["a", "b", "h"]) test(x + " is good", () => expect(good(x)).toBe(true));
`;
/** The files of every row, all green. */
export const all: Record<string, string> = { ...files, "test/t.test.ts": t, "test/app.test.ts": app, "src/h.ts": "export const v = 1;\n" };
const step = { name: "unit", run: STEPS.steps[0].run, files: "test/t.test.ts" };

/** Where tickets are tested: several in a batch in wt-merge, 1 there, 1 in its own worktree. */
export type Place = "batch" | "gate" | "own";
/**
 * What is red on `main`, and 2 tickets: 1 that changes nothing about that, and `other`, whose red was not red on main in that way. gets: how each ends, "in"
 * main or with this message; unlisted: how both end while the verification of main has not listed its red, which gives that file a run of its own. `mends`
 * makes main green. limitSec: the time limit of the tests, where that is what ends a run. seen: main is verified first wherever the tickets are tested.
 */
export type Kind = {
  red: string; steps: object[]; main: [string, string]; other: [string, string]; mends: [string, string]; gets: { same: "in" | RegExp; other: RegExp; unlisted?: RegExp };
  whole: string; at: Place[]; merge?: object; limitSec?: number; seen?: true;
};
const NO_RESULT = /^test\/t\.test\.ts; test\/t\.test\.ts gave no result of its own on main at [0-9a-f]{10}: hand over again when main is green/;
export const KINDS: Kind[] = [
  { red: "a test", steps: [step], main: src("a", bad), other: src("b", bad), mends: src("a"), gets: { same: "in", other: /^test\/t\.test\.ts \(.*"b is good"\)/ }, whole: "bun test test/t.test.ts", at: ["batch", "gate", "own"] },
  {
    red: "a test file, and no report names its tests", steps: [{ ...step, files: "test/{a,d}.test.ts", run: plain }], main: src("a", bad), other: src("d", bad), mends: src("a"), whole: "bun test test/a.test.ts test/d.test.ts", at: ["batch", "own"],
    gets: { same: "in", other: /^test\/d\.test\.ts( |$)/, unlisted: /^(test\/a\.test\.ts, test\/d\.test\.ts); \1 gave no result of their own on main at [0-9a-f]{10}: hand over again once main is verified \(vixtab verify\)/ },
  },
  {
    red: "a test file that ends the runner of all of them", steps: [{ ...step, files: "test/{c,d,t}.test.ts" }], main: src("h", "// dies\n"), other: src("d", "// does not load\n"), mends: src("h"), at: ["batch"],
    gets: { same: "in", other: /^test\/d\.test\.ts/, unlisted: /^(test\/c\.test\.ts, test\/d\.test\.ts, test\/t\.test\.ts); \1 gave no result of their own on main at [0-9a-f]{10}: hand over again once main is verified \(vixtab verify\)/ }, whole: "bun test test/c.test.ts test/d.test.ts test/t.test.ts",
  },
  { red: "a step without files", steps: [{ name: "check", run: check() }], main: src("a", bad), other: src("d", bad), mends: src("a"), gets: { same: /^step check/, other: /^step check/ }, whole: check(), at: ["batch"] },
  {
    red: "a step without files that says what it reads", steps: [{ name: "check", run: check(), inputs: ["src/a.ts", "check.sh"] }], main: src("a", bad), other: src("a", "export const v = -2;\n"), mends: src("a"), whole: check(), at: ["gate"], seen: true,
    gets: { same: "in", other: /^step check; main was red in step check at [0-9a-f]{10}: hand over again when main is green, or mend it in this ticket/ },
  },
  {
    red: "a build, and the test file that builds on it", steps: [compile, { ...uses, run: plain }], main: src("z", "// does not build\n"), other: src("z", bad), mends: src("z"), whole, at: ["gate"],
    gets: { same: /^step build; main was red in step build at/, other: /^test\/app\.test\.ts; main was red in step build at [0-9a-f]{10}, which hid test\/app\.test\.ts: hand over again when main is green, or mend it in this ticket/ },
  },
  {
    red: "a test file that does not end", steps: [{ ...step, run: plain }], main: src("h", "// hangs\n"), other: src("h", bad), mends: src("h"), whole: "bun test test/t.test.ts", at: ["gate"], limitSec: 10,
    gets: { same: /^timed out after 10/, other: NO_RESULT },
  },
  { red: "a test file whose runner was killed", steps: [{ ...step, run: plain }], main: src("h", "// killed\n"), other: src("h", bad), mends: src("h"), whole: "bun test test/t.test.ts", at: ["own"], gets: { same: NO_RESULT, other: NO_RESULT } },
  ...(CAPS ? [{
    red: "a test file that uses up its memory cap", steps: [{ ...step, run: plain }], main: src("h", "// hoards\n"), other: src("h", bad), mends: src("h"), whole: "bun test test/t.test.ts", at: ["batch" as const], merge: { mem: CAP },
    gets: { same: /^did not finish: out of memory — unit \(test\/t\.test\.ts\) came up against its memory cap of /, other: NO_RESULT },
  }] : []),
  ...(GOES_ON ? [{
    red: "a test, in a run that was refused memory and went on to its end", steps: [step], main: src("h", "// asks\nexport const v = -1;\n"), other: src("a", bad), mends: src("h"), whole: "bun test test/t.test.ts", at: ["gate" as const], merge: { mem: CAP },
    gets: { same: "in" as const, other: /^test\/t\.test\.ts \(.*"a is good"/ },
  }] : []),
];
