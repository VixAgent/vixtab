// `test` for the files that start test runs inside their own process (runCachedTests, askUnits, runBounded): what those runs print is kept,
// and shown only when the test fails. Every line of it then has a prefix, so that no summary of theirs (" 3 fail") looks like one
// of the run that these tests are part of: whoever reads that output adds up all it finds (OutputWatch in src/core/retry.ts), and takes a line that
// says a step for one of its own (parseStepLine in src/core/progress.ts).
import { afterAll, test as bunTest } from "bun:test";
import { format } from "node:util";
import { teeOutput } from "../src/core/run.ts";

type Body = () => unknown;
type Run = (name: string, fn: Body, ms?: number) => void;

const out = process.stdout.write, err = process.stderr.write;
/** In bun they do not write through process.stdout and process.stderr. */
const says = { log: console.log, info: console.info, warn: console.warn, error: console.error };
/** The output of the test that runs now, or of one that ran into its limit and never ended; null: none. */
let kept: { text: string } | null = null;

/** What a run that a test started has printed, for the output of ours. */
export const inner = (text: string) => `${text.trimEnd().split("\n").map((l) => `  | ${l}`).join("\n")}\n`;
/** Stop keeping; what the last test left is shown. */
function show(): void {
  process.stdout.write = out;
  process.stderr.write = err;
  Object.assign(console, says);
  teeOutput(null);
  const text = kept?.text.trimEnd();
  kept = null;
  if (text) process.stderr.write(inner(text));
}
const quiet = (fn: Body) => async () => {
  show();
  const mine = (kept = { text: "" }), keep = ((x: string | Uint8Array) => ((mine.text += typeof x === "string" ? x : new TextDecoder().decode(x)), true)) as typeof out;
  process.stdout.write = keep;
  process.stderr.write = keep;
  const line = (...x: unknown[]) => void keep(`${format(...x)}\n`);
  Object.assign(console, { log: line, info: line, warn: line, error: line });
  teeOutput(() => {}); // a run whose output would go straight to ours is piped as well
  try {
    await fn();
    if (kept === mine) mine.text = "";
  } finally {
    if (kept === mine) show();
  }
};
process.on("exit", show);

/** bun loads this module once for all files of a run: what a file's last test left is shown at the end of that file, not of the first one. */
const add = (to: (name: string, fn: () => Promise<void>, ms?: number) => void): Run => (name, fn, ms) => {
  afterAll(show);
  to(name, quiet(fn), ms);
};
export const test = Object.assign(
  add((name, fn, ms) => bunTest(name, fn, ms)),
  { skipIf: (skip: boolean): Run => add((name, fn, ms) => bunTest.skipIf(skip)(name, fn, ms)) },
);
