// What the tests of batches in a clean checkout share (batch-checkout, batch-whose, batch-setup): a test command that names no file and is red for
// one reason or another, tickets with a file that git ignores in their worktrees, and ways to have them wait together (on handrepo.ts).
import { expect } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hasTaken } from "../src/core/checkout.ts";
import { loadConfig } from "../src/core/config.ts";
import { changeGateState } from "../src/core/gatewt.ts";
import { handoverLines } from "../src/core/handover.ts";
import { projectProgress } from "../src/core/progress.ts";
import { shellCommand } from "../src/core/run.ts";
import { FILES, type Project, STEPS, area, type handRepo, logs, verified } from "./handrepo.ts";
import { inner } from "./quiet.ts";
import { WAIT } from "./temp.ts";
import { LIMIT } from "./wait.ts";

export { LIMIT };
export const two = "export const v = 2;\n", bad = "export const v = -1;\n";
const bun = JSON.stringify(process.execPath.replace(/\\/g, "/"));
/**
 * A command that names no test: logs its run as the unit of its first argument, waits while that is held ("alone": only a run of 1 ticket), exit 5 while a
 * source file exports a negative number, exit 6 without local.txt while one says that it needs it. What follows the unit:
 *  local, changed, diff: exit 6 without local.txt; changed, diff: only when src/b.ts is in VIXTAB_CHANGED_FILES, or in git diff against VIXTAB_BASE
 *  db: exit 6 without a ticket's own DB (env in the config: db_{ticket}) while a source file says that it needs it · once: exit 7 on its first run in wt-merge once `flaky` has been called
 *  apart: exit 5 when src/a.ts and src/b.ts have both changed · new: exit 8 unless every changed .check file says ok
 *  builds: writes dist.txt, which git ignores; built: exit 9 without it · deps: exit 9 unless deps/x is what bun.lock says
 *  gen: exit 9 without gen/schema, when that says bad, and when it is not v2 while a source file says that it needs that
 *  version: exit 9 unless version.txt says ok · edits: writes notes.txt, which git holds; edited: exit 9 unless it has
 *  slow: takes 4 s in wt-merge once `slow` has been called; stuck: does not end there then
 *  compiles: writes target/app, which git ignores and wt-merge keeps, from the source files, exit 4 while one says that it does not build; app: exit 9 without it, exit 5 while it has a negative number
 *  grows: does not end on its first run in wt-merge with that target, exit 0 on the next one: a build that takes longer than the time limit
 */
export const check = (...a: string[]) => `. ./check.sh ${a.join(" ")}`.trim();
export const files = {
  ...FILES,
  ".gitignore": "local.txt\ndist.txt\ndeps/\ngen/\ntarget/\n",
  // Waits while one of the files that it is given is there: only then a run of check.sh starts bun.
  "hold.ts": `import { existsSync } from "node:fs";\n${WAIT}\nawait waitWhile(() => process.argv.slice(2).some((f) => existsSync(f)), 50);\n`,
  // The shell of the command itself reads it (check): that starts no process.
  "check.sh": `unit=\${1:-check}; [ $# = 0 ] || shift
is=" $* " log=$RUNS_LOG at=\${PWD##*/} nl='
'
is() { case $is in *" $1 "*) ;; *) false ;; esac; }
has() { case $text in *"$1"*) ;; *) false ;; esac; }
file() { got=; while IFS= read -r l || [ -n "$l" ]; do got=$got\${got:+$nl}$l; done < "$1" || exit 1; } # its text is in $got
changed() { if is diff; then got=$(git diff --name-only "$VIXTAB_BASE...HEAD"); else file "$VIXTAB_CHANGED_FILES"; fi; }
b_changed() { { is changed || is diff; } && changed && case $nl$got$nl in *"$nl"src/b.ts"$nl"*) ;; *) false ;; esac; }
hold() { ${bun} hold.ts "$@" || exit; }
${logs("$unit")}
set -- "$log.hold" "$log.hold-$unit"
[ -z "$VIXTAB_PHASE" ] || [ -n "$VIXTAB_TRAIN" ] || set -- "$@" "$log.hold-alone"
for sign; do [ ! -e "$sign" ] || { hold "$@"; break; }; done
text=; for f in src/*; do file "$f"; text=$text$got; done
if { is local || has "needs local" || b_changed; } && [ ! -e local.txt ]; then echo "there is no local.txt"; exit 6; fi
if is db && has "needs db"; then case $DB in db_T-*) ;; *) exit 6 ;; esac; fi
if is once && [ "$at" = wt-merge ] && [ -e "$log.flaky" ]; then rm "$log.flaky"; exit 7; fi
if is apart; then file src/a.ts; a=$got; file src/b.ts; case $a$nl$got in *"= 2;$nl"*"= 2;") exit 5 ;; esac; fi
if is new; then changed; for f in $got; do case $f in *.check) file "$f"; [ "$got" = ok ] || exit 8 ;; esac; done; fi
if is slow && [ "$at" = wt-merge ] && [ -e "$log.slow" ]; then sleep 4; fi
if is stuck && [ "$at" = wt-merge ] && [ -e "$log.slow" ]; then hold .; fi
if is grows && [ "$at" = wt-merge ] && [ ! -e target/part ]; then [ -d target ] || mkdir target; : > target/part; hold .; fi
if is compiles && has "does not build"; then exit 4; fi
if is compiles; then [ -d target ] || mkdir target; printf %s "$text" > target/app; return 0; fi
if is app; then [ -e target/app ] || exit 9; file target/app; case $got in *"= -"* | *"=  -"*) exit 5 ;; esac; return 0; fi
if is builds; then : > dist.txt; fi
if is edits; then echo made > notes.txt; fi
if is gen; then
  got=bad; [ ! -e gen/schema ] || file gen/schema
  if [ "$got" = bad ] || { has "needs v2" && [ "$got" != v2 ]; }; then exit 9; fi
fi
if is version; then file version.txt; [ "$got" = ok ] || exit 9; fi
if is edited; then file notes.txt; [ "$got" = made ] || exit 9; fi
if is built && [ ! -e dist.txt ]; then exit 9; fi
if is deps; then file deps/x; a=$got; file bun.lock; [ "$a" = "$got" ] || exit 9; fi
if has "= -"; then exit 5; fi
`,
};
/** test/app.test.ts: red while target/app is not there or has a negative number. */
export const app = `// vixtab-test-deps: src/**
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { expect, test } from "bun:test";
appendFileSync(process.env.RUNS_LOG!, JSON.stringify({ unit: "app", phase: process.env.VIXTAB_PHASE ?? null, train: (process.env.VIXTAB_TRAIN ?? "").split("\\n").filter(Boolean), in: process.cwd().replace(/.*[\\\\/]/, "") }) + "\\n");
test("the app is positive", () => expect(existsSync("target/app") && !readFileSync("target/app", "utf8").includes("= -")).toBe(true), ${LIMIT});
`;
/** The step that makes target/app, the one with app.test.ts, and what both are in a fresh clone. */
export const compile = { name: "build", run: check("build", "compiles"), inputs: ["src/**", "check.sh"] }, uses = { name: "unit", run: STEPS.steps[0].run, files: "test/app.test.ts" };
export const whole = `${compile.run} && bun test test/app.test.ts`;
/** test/l.test.ts: red without local.txt, whatever changes. */
export const local = area("l").replace("// vixtab-test-deps: src/l.ts\n", "").replace(/^const v = .*$/m, 'const v = existsSync("local.txt") ? 1 : -1;');
export type Ticket = { id: string; W: string };
/** The verification of main has found it red. */
export const verifiedRed = async (p: Project) => {
  await p.once("verify, red", async () => expect((await p.vt(p.P, "verify")).code).toBe(1));
  p.runs();
};
/** A project whose main does not build (compile, uses). before: it did, and was verified then. seen: the verification has found it. */
export const mainRed = ({ project, git }: Pick<ReturnType<typeof handRepo>, "project" | "git">) => async (name: string, o: { before?: boolean; seen?: boolean; merge?: object } = {}): Promise<Project> => {
  const broken = "// does not build\n";
  const p = await project(name, { tests: { steps: [compile, uses], testFiles: [] }, ...(o.merge ? { merge: o.merge } : {}) }, { ...files, "test/app.test.ts": app, "src/z.ts": o.before ? "export const v = 1;\n" : broken });
  if (o.before) {
    await verified(p);
    await p.once("break the build", async () => {
      writeFileSync(join(p.P, "src/z.ts"), broken);
      await git(p.P, "commit", "-q", "-am", "breaks the build");
      await git(p.P, "push", "-q", "origin", "HEAD:main");
    });
  }
  if (o.seen) await verifiedRed(p);
  p.runs();
  return p;
};
/** Tickets with one change each, every one with a local.txt in its worktree. */
export const tickets = async (p: Project, ...changes: [string, string][]) => {
  const ts: Ticket[] = [];
  for (const [f, text] of changes) {
    ts.push(await p.worked({ [f]: text }));
    writeFileSync(join(ts.at(-1)!.W, "local.txt"), "x\n");
  }
  return ts;
};
/** The next run of a "once" command in wt-merge is red. */
export const flaky = (p: Project) => writeFileSync(join(p.dir, "runs.log.flaky"), "");
/** From now on a "slow" command is that in wt-merge; or no more. */
export const slow = (p: Project, on = true) => (on ? writeFileSync(join(p.dir, "runs.log.slow"), "") : rmSync(join(p.dir, "runs.log.slow")));
/** As if its last green runs had taken so long, in ms: in wt-merge, for 1 ticket, and in a ticket's own worktree. */
export const cost = (p: Project, there: number, alone: number, command: string[] | null = null) => void (hasTaken(loadConfig(p.P), { command }, alone, 0), hasTaken(loadConfig(p.P), { command }, there, 1));
/** wt-merge is cheaper than anything: a single ticket is tested there too. */
export const cheap = (p: Project) => cost(p, 1, HOUR);
let clones = 0;
/** The exit code of `command` in a fresh clone of main where `setup` has run, whatever that said; the files that git holds are main's, with its line ends. What it printed is shown when it is red. */
export async function fresh(p: Project, command: string, setup = ""): Promise<number> {
  const d = join(p.dir, `fresh-${++clones}`), run = async (cwd: string, argv: string[]) => {
    const c = Bun.spawn(argv, { cwd, env: { ...process.env, RUNS_LOG: join(p.dir, "fresh.log") }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, ...said] = await Promise.all([c.exited, new Response(c.stdout).text(), new Response(c.stderr).text()]);
    if (code) process.stderr.write(inner(said.join("")));
    return code;
  };
  expect(await run(p.dir, ["git", "clone", "-q", "-c", "core.autocrlf=false", "origin.git", d])).toBe(0);
  return run(d, shellCommand(setup ? `(${setup}); git checkout -q -f . || exit 99\n${command}` : command));
}
export const src = (x: string, text = two): [string, string] => [`src/${x}.ts`, text];
/** The first of them runs while the others are handed over: they are the next batch. */
export async function behind(p: Project, [first, ...rest]: Ticket[], unit: string, ...command: string[]) {
  p.hold();
  await p.ok("ticket", "hand-over", first.id, ...command);
  await p.running(unit);
  for (const t of rest) await p.ok("ticket", "hand-over", t.id, ...command);
  p.go();
  await p.idle();
}
/** They wait together: the only slot is taken while they are handed over. alone: the first waits without them, as wt-merge is too dear for them, or is used for every ticket by now: then they ride along. */
export async function together(p: Project, ts: Ticket[], ...options: (string | { alone: true })[]) {
  const free = await p.full(), alone = options.some((x) => typeof x === "object");
  for (const t of ts) await p.ok("ticket", "hand-over", t.id, ...options.filter((x) => typeof x === "string"));
  if (!alone) await p.until("they are a batch", () => projectProgress(loadConfig(p.P)).some((x) => (x.ids?.length ?? 0) > 1)); // the first 2; the others ride along when the slot is granted
  free();
  await p.idle();
}
/** Where each run was: "wt-merge T-002 T-003". */
export const where = (p: Project, unit: string) => p.runs().filter((r) => r.unit === unit).map((r) => [r.in, ...r.train].join(" "));
export const back = (p: Project, ts: Ticket[]) => ts.map((t) => p.returned(t.id)?.message);
/** What is red in wt-merge (id: of GateState.shown) is tried again in `ms`. */
export const next = (p: Project, ms: number, id = "tests") => changeGateState(join(p.H, "wt-merge"), (g) => void (g.shown![id].fails!.next = new Date(Date.now() + ms).toISOString()));
export const HOUR = 3_600_000;
/** What status says of the batches: one line, or none. That status prints these lines: the tests of batch-checkout that ask it. */
export const said = (p: Project) => handoverLines(loadConfig(p.P)).filter((l) => /one at a time|clean checkout/.test(l)).map((l) => l.trim());
/** The tests that are noted as flaky (vixtab flaky). */
export const flakyTests = (p: Project): string[] => {
  const f = join(p.H, "flaky.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l).test) : [];
};
export const none = (ts: Ticket[]) => ts.map(() => undefined);
export const merged = (p: Project) => p.events("merged").map((e) => e.id).sort();
export const config = (p: Project, more: object) => {
  const f = join(p.H, "vixtab.config.json");
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), ...more }));
};
