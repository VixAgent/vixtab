// What the tests of runs that are red only together share (batch-redrun, batch-redrun-main): 5 test files that run in 1 command, of which m and n leave something
// behind and x, y, z are red when somebody has left it for them, tickets that do so, and what is said of them.
import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { files as base, fresh, merged } from "./checkrepo.ts";
import { Locks } from "../src/core/locks.ts";
import { type Project, STEPS } from "./handrepo.ts";
import { HOARD } from "./hoard.ts";
import { WAIT } from "./temp.ts";

export const NAMED = { ...STEPS.steps[0], files: "test/{m,n,x,y,z}.test.ts" }, PLAIN = { ...NAMED, run: "bun test {files}" };
/** For a project whose verification has all of its files in 1 command anyway, once it knows their times: they take no longer than they need (head). */
export const TOGETHER = { VIXTAB_HEAVY_POLL_MS: "5000", SUITE_TOGETHER: "1" };
/**
 * Each test takes longer than half of a poll interval (`long`). The verification's suite runs in 1 command what ends within an interval, or within the time of its longest
 * file (nextChunk), and the time of a file is never less than that of its test: so no 2 of them fit, however fast the machine is, and that suite has each file by
 * itself. What is left behind is found, or ends the runner, in the runs that a merge makes or has asked for, and in no other one. Not so with TOGETHER.
 *
 * Logs the run, then does what its source or a mark says (`mark`). ends:N: ends the runner with exit code N. stuck-u, hoard-u: in the runs of u with these
 * numbers, it does not end, or takes all the memory it gets and ends without a report. dies-u, dies-v-u: it ends the runner without a word in its runs with these
 * numbers, or in the verification of main, beside others: that run did not finish, and no time limit is needed, which a busy machine may reach in any other run too.
 * The numbers of a mark count the runs since the log was started anew, or only those in the worktree that it names too ("wt-verify 4"): so when others run at the same time,
 * as the verification does that a merge starts in the background, of which nobody knows how far it is.
 */
const head = (u: string) => `// vixtab-test-deps: src/${u}.ts
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { expect, test } from "bun:test";
${WAIT}
const src = readFileSync("src/${u}.ts", "utf8"), g = globalThis as any, log = process.env.RUNS_LOG!, train = (process.env.VIXTAB_TRAIN ?? "").split("\\n").filter(Boolean), at = process.cwd().replace(/.*[\\\\/]/, "");
appendFileSync(log, JSON.stringify({ unit: "${u}", phase: null, train, in: at, command: (g.command ??= crypto.randomUUID()) }) + "\\n");
const nth = (mark: string) => {
  const is = existsSync(log + mark) ? readFileSync(log + mark, "utf8").split(" ") : [], place = is.find((x) => x.startsWith("wt-"));
  return (!place || place === at) && is.map(Number).includes(readFileSync(log, "utf8").split("\\n").filter((l) => l.includes('"unit":"${u}"') && (!place || l.includes('"in":"' + place + '"'))).length);
};
if (nth(".stuck-${u}")) await Bun.sleep(60_000);
if (nth(".dies-${u}") || (at === "wt-verify" && g.other && existsSync(log + ".dies-v-${u}"))) process.exit(139);
if (nth(".hoard-${u}")) { try { ${HOARD} } catch {} process.exit(1); }
const ends = /ends:(\\d+)/.exec(src);
if (ends) process.exit(Number(ends[1]));
const long = () => Bun.sleep(process.env.SUITE_TOGETHER ? 0 : Number(process.env.VIXTAB_HEAVY_POLL_MS) / 2 + 10);
`;
/** Leaves the keys that its source names ("leaves:x", "ends-with:x"). */
export const leaver = (u: string) => `${head(u)}g.other = true;\nfor (const k of src.match(/(leaves|ends-with):\\w+/g) ?? []) g[k] = true;\ntest("${u} is there", async () => (await long(), expect(src.includes("bad")).toBeFalsy()));\n`;
/** Red when somebody left its key, unless its source says robust; when its own source is bad; and by chance: mark once-u, solo-u: the first time with 1 ticket in wt-merge, or chance-u: in its runs with these numbers. */
const victim = (u: string) => `${head(u)}await waitWhile(() => existsSync(log + (g.other ? ".hold-beside" : ".hold-alone")), 50);
if (g["ends-with:${u}"]) process.exit(139);
const marks = [".once-${u}", ...(train.length === 1 && at === "wt-merge" ? [".solo-${u}"] : [])].filter((x) => existsSync(log + x));
for (const x of marks) rmSync(log + x);
const red = marks.length > 0 || nth(".chance-${u}") || (g["leaves:${u}"] && !src.includes("robust"));
test("${u} is alone", async () => (await long(), expect(red || src.includes("bad")).toBeFalsy()));\n`;
export const files = {
  ...base, ...Object.fromEntries(["m", "n", "x", "y", "z"].map((u) => [`src/${u}.ts`, "export const v = 1;\n"])),
  "test/m.test.ts": leaver("m"), "test/n.test.ts": leaver("n"), "test/x.test.ts": victim("x"), "test/y.test.ts": victim("y"), "test/z.test.ts": victim("z"),
};
/** `files` with a line before what each of these tests does in the verification's worktree (`at`, `log`: head). */
const first = (us: string[], line: (u: string) => string) => Object.fromEntries(us.map((u) => [`test/${u}.test.ts`, files[`test/${u}.test.ts` as keyof typeof files].replace(/^appendFileSync\(log, /m, () => `if (at === "wt-verify") { ${line(u)} }\nappendFileSync(log, `)]));
/** There the k-th file that runs since the mark "let" waits until that says k; how many have come so far is in "waits". */
export const COUNTED = first(["m", "n", "x", "y", "z"], () => 'if (existsSync(log + ".let")) { appendFileSync(log + ".waits", "."); const k = readFileSync(log + ".waits", "utf8").length; await waitWhile(() => Number(readFileSync(log + ".let", "utf8")) < k, 50); }');
/** There these wait while the mark "hold-v-<file>" is there; the names of those that have come so far are in "waits". */
export const heldThere = (...us: string[]) => first(us, (u) => `appendFileSync(log + ".waits", "${u}"); await waitWhile(() => existsSync(log + ".hold-v-${u}"), 50);`);
/** There these take `ms` more. */
export const slowThere = (ms: number, ...us: string[]) => first(us, () => `await Bun.sleep(${ms});`);
/** Another project's runs have both slots of the machine from the moment on that `when` is so; what gives them back. */
export const busy = async (p: Project, what: string, when: () => boolean) => {
  const L = new Locks(p.own.VIXTAB_MACHINE_LOCKS), slots: (() => void)[] = [];
  await p.until(what, when);
  await p.until("both slots are taken", () => (["heavy-1", "heavy-2"].forEach((s) => ((free) => free && slots.push(free))(L.tryTake(s, "another project's run"))), slots.length === 2));
  return () => slots.forEach((free) => free());
};
/** What "waits" says. */
export const waitsOf = (p: Project) => { const f = join(p.dir, "runs.log.waits"); return existsSync(f) ? readFileSync(f, "utf8") : ""; };
export const src = (n: number, what = "") => `export const v = ${n};${what && ` // ${what}`}\n`, leaves = (...ks: string[]) => src(2, ks.map((k) => `leaves:${k}`).join(" "));
export const cfg = (step: object, merge: object = {}) => ({ tests: { steps: [step], testFiles: [] }, merge: { gateWorktree: true, ...merge } });
export const mark = (p: Project, name: string, text: string | number = "") => writeFileSync(join(p.dir, `runs.log.${name}`), String(text));
/** `ticket merge`: "in", or what it says of the red tests. */
export const merge = async (p: Project, id: string) => {
  const r = await p.vt(p.P, "ticket", "merge", id);
  return r.code ? (r.out + r.err).split("\n").filter((l) => /NOT pushed|red/.test(l)).join("\n") : "in";
};
/** The runs that a merge makes again (hid: that the verification is asked for): with which tickets, and what was red. */
export const kept = (p: Project, of: "tickets" | "hid" = "tickets"): { tickets: string[]; red: string[] }[] => {
  const f = join(p.H, "handover", "red-runs");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")).runs.filter((r: any) => r[of]?.length).map((r: any) => ({ tickets: r[of], red: r.reds.map((u: any) => u.unit.slice(5, 6)) })) : [];
};
/** These tickets are on main, and all its tests, in 1 command, are green in a fresh clone. */
export const green = async (p: Project, ids: string[]) => expect([merged(p), await fresh(p, `bun test ${["m", "n", "x", "y", "z"].map((u) => `test/${u}.test.ts`).join(" ")}`)]).toEqual([ids, 0]);
/** "red with <ticket>": the message names this file, and says so when it is red only together with others. */
export const says = (id: string, unit: string, together = true) => new RegExp(`test/${unit}\\.test\\.ts.* — red with ${id}, green without it, on main [0-9a-f]{10}[^;]*${together ? "; red only together with other files of its run: " : "( — NOT pushed|$)"}`, "m");
/** In an own worktree, where nobody asks main. */
export const saysOwn = (unit: string) => new RegExp(`test/${unit}\\.test\\.ts.*; red only together with other files of its run: `);
/** How often each test file ran in the worktree `at` since the last call, as "m1 x2". */
export const counted = (runs: any[], at: string) =>
  ["m", "n", "x", "y", "z"].map((u) => [u, runs.filter((r) => r.unit === u && r.in === at).length] as const).filter(([, n]) => n).map(([u, n]) => u + n).join(" ");
/** In how many commands in the worktree `at` file `b` ran behind file `a`. */
export const behind = (runs: any[], at: string, a: string, b: string) => {
  const of = Map.groupBy(runs.filter((r) => r.in === at), (r) => r.command), place = (rs: any[], u: string) => rs.findIndex((r) => r.unit === u);
  return [...of.values()].filter((rs) => place(rs, a) >= 0 && place(rs, a) < place(rs, b)).length;
};
/** The commands in the worktree `at`, each as its files in order: "m x". */
export const commands = (runs: any[], at: string) => [...Map.groupBy(runs.filter((r) => r.in === at), (r) => r.command).values()].map((rs) => rs.map((r) => r.unit).join(" ")).sort();
export const stateOf = (p: Project) => JSON.parse(readFileSync(join(p.H, "verify/state.json"), "utf8"));
/** What is noted as red before the end of a round: of which commit, which file, and whether only together with others. */
export const early = (p: Project): [string, string, boolean][] => (stateOf(p).early ?? []).flatMap((e: any) => e.red.map((r: any) => [e.sha, r.unit, r.apart ?? false]));
