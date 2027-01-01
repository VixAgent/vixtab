// Projects for the merge worker's tests (batch*.test.ts): 5 areas, each a source file with a `bun test` file of its own that logs its
// run and waits while <dir>/runs.log.hold, or that of its own area, exists, so that a run can be caught in the middle; tickets in them,
// handed over through the CLI.
import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER_PLACEHOLDER } from "../src/core/board.ts";
import type { Config } from "../src/core/config.ts";
import { readEvents } from "../src/core/events.ts";
import { readHandOver, readPush, returnedOf } from "../src/core/handover.ts";
import { Locks } from "../src/core/locks.ts";
import { progressLine, projectProgress } from "../src/core/progress.ts";
import { writeAtomic } from "../src/core/util.ts";
import { type Out, cli, e2e } from "./e2e.ts";
import { printed } from "./printed.ts";
import { WAIT } from "./temp.ts";
import { LIMIT, until as waitFor } from "./wait.ts";

/**
 * A test file of its own area: red while src/<name>.ts does not export a positive number. Logs the run, then waits while it is held. What
 * ties it to its source is a pattern, not an import: a hand-over leaves it to the batch. Its limit is not the 5 s of bun: a machine that stands
 * still for so long would make it red.
 */
export const area = (name: string) => `// vixtab-test-deps: src/${name}.ts
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { expect, test } from "bun:test";
const v = Number(/v = (-?\\d+)/.exec(readFileSync("src/${name}.ts", "utf8"))![1]);
appendFileSync(process.env.RUNS_LOG!, JSON.stringify({ unit: "${name}", phase: process.env.VIXTAB_PHASE ?? null, train: (process.env.VIXTAB_TRAIN ?? "").split("\\n").filter(Boolean), in: process.cwd().replace(/.*[\\\\/]/, "") }) + "\\n");
${WAIT}
await waitWhile(() => ["", "-${name}"].some((x) => existsSync(process.env.RUNS_LOG! + ".hold" + x)), 50);
test("${name} is positive", () => expect(v).toBeGreaterThan(0), ${LIMIT});
`;
/** For a command or script of sh: logs the run as such a test file does, as that of `unit`. */
export const logs = (unit: string) =>
  `phase=null train=; [ -z "$VIXTAB_PHASE" ] || phase=\\"$VIXTAB_PHASE\\"; for t in $VIXTAB_TRAIN; do train=$train\${train:+,}\\"$t\\"; done; printf '{"unit":"%s","phase":%s,"train":[%s],"in":"%s"}\\n' "${unit}" "$phase" "$train" "\${PWD##*/}" >> "$RUNS_LOG"`;
export const AREAS = ["a", "b", "c", "d", "e"];
export const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "demo", private: true }),
  "notes.txt": "notes\n",
  ...Object.fromEntries(AREAS.flatMap((x) => [[`src/${x}.ts`, "export const v = 1;\n"], [`test/${x}.test.ts`, area(x)]])),
};
export const STEPS = { steps: [{ name: "unit", run: "bun test --reporter=junit --reporter-outfile={report} {files}", files: "test/*.test.ts" }] };
export type Run = { unit: string; phase: string | null; train: string[]; in: string };

/** A test file's projects under one temporary root (e2e.ts); `set` adds to the environment of what they start. */
export function handRepo(prefix: string, set: Record<string, string> = {}, shared = true) {
  const { root, env, sh, git, repo, step, did } = e2e(prefix, { set: { VIXTAB_HEAVY_POLL_MS: "100", VIXTAB_PROGRESS_SEC: "0", ...set }, shared });
  async function project(name: string, more: Record<string, unknown> = {}, files = FILES, vars: Record<string, string> = {}) {
    const dir = join(root, name), log = join(dir, "runs.log"), hold = `${log}.hold`, P = await repo(dir, files), H = `${P}.vixtab`, c = { home: H };
    const own = { ...vars, RUNS_LOG: log, VIXTAB_MACHINE_LOCKS: join(dir, "machine-locks") };
    const vt = (cwd: string, ...a: string[]): Promise<Out> => sh([process.execPath, cli, ...a], cwd, own);
    /** The same with another VixTab, started as `program`. */
    const other = (program: string[], ...a: string[]): Promise<Out> => sh([...program, ...a], P, own);
    /** A command whose stderr is read while it runs. */
    const watched = (...a: string[]) => {
      let err = "";
      const end = sh([process.execPath, cli, ...a], P, own, undefined, (x) => (err += x));
      return { end, err: () => err };
    };
    const ok = async (...a: string[]) => {
      const r = await vt(P, ...a);
      expect([a.join(" "), r.code, r.code ? r.out + r.err : ""]).toEqual([a.join(" "), 0, ""]);
      return r;
    };
    // What init finds in the project's files, its setup and tests, is replaced below.
    await step("init", dir, { key: vars, reads: (f) => f.startsWith("project.vixtab/") }, () => ok("init"));
    const cfgFile = join(H, "vixtab.config.json");
    writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(readFileSync(cfgFile, "utf8")), setup: "", heavy: { slots: 1, mem: "512M" }, tests: STEPS, ...more }));
    /** What decides about a ticket that is made and claimed: all of the config but what only tests and merges ask. */
    const forTickets = () => {
      const { setup, heavy, test, tests, merge, verify, ...rest } = JSON.parse(readFileSync(cfgFile, "utf8"));
      return rest;
    };
    /** The commit of main in a repository of this project, as its file says; "" when git keeps it in another way. */
    const mainOf = (repo: "origin.git" | "project/.git", ref = "refs/heads/main") => {
      try {
        return readFileSync(join(dir, repo, ref), "utf8").trim();
      } catch {
        return "";
      }
    };
    /**
     * The worktree of a ticket as the claim makes it, with `changes` committed: the same commit whenever main is the same one. Of no ticket before it, so
     * that it is copied whatever those have changed.
     */
    const worktree = async (id: string, W: string, changes: Record<string, string>) => {
      await step("worktree", dir, {
        key: [id, changes],
        reads: (f) => /^(origin\.git\/(refs\/heads\/main|packed-refs)|project\/\.git\/(refs\/remotes\/origin\/main|packed-refs))$/.test(f),
        copies: (f) => [`project.vixtab/wt-${id}/`, `project/.git/worktrees/wt-${id}/`, "project/.git/objects/"].some((d) => f.startsWith(d)) || new RegExp(`^project/\\.git/((logs/)?refs/(heads/vixtab/(${id})?|remotes/origin/main)|FETCH_HEAD)$`).test(f),
        needs: async () => (await git(P, "rev-list", "--objects", `origin/main..vixtab/${id}`)).split("\n").filter(Boolean).map((l) => `project/.git/objects/${l.slice(0, 2)}/${l.split(" ")[0].slice(2)}`),
      }, async () => {
        const at = mainOf("origin.git");
        if (!at || at !== mainOf("project/.git", "refs/remotes/origin/main")) await git(P, "fetch", "-q", "origin", "main");
        await git(P, "worktree", "add", "-q", "-b", `vixtab/${id}`, W, "origin/main");
        if (Object.keys(changes).length) await change(W, changes, id);
      });
      // Its branch follows main: in the config of the whole repository, which is not copied; written under git's own lock.
      const config = join(P, ".git/config"), said = `[branch "vixtab/${id}"]`, taken = () => {
        try {
          writeFileSync(`${config}.lock`, "", { flag: "wx" });
          return true;
        } catch {
          return false;
        }
      };
      while (!taken()) await Bun.sleep(10);
      const text = readFileSync(config, "utf8");
      if (!text.includes(said)) writeAtomic(config, `${text}${said}\n\tremote = origin\n\tmerge = refs/heads/main\n`);
      rmSync(`${config}.lock`);
    };
    /** `ticket new` and `ticket claim`, and `changes` committed. A copy: the board, the claim and its event; the worktree is a step of its own. */
    const claimed = async (id: string, W: string, changes: Record<string, string>) => {
      let there = false;
      await step("ticket", dir, {
        key: [id, vars, forTickets()],
        reads: (f) => /^project\.vixtab\/(board\/(?!\.git\/)|locks\/tickets\/)/.test(f),
        copies: (f) => /^project\.vixtab\/(board\/|locks\/tickets\/|events\.jsonl$|wt-T-\d+\/(\.vixtab\.env)?$)|^project\/\.git\/info\/exclude$/.test(f),
        lines: (l) => l.includes(`"${id}"`),
        rest: async () => {
          await worktree(id, W, changes);
          there = true;
        },
      }, async () => {
        await ok("ticket", "new", `Work ${id}`);
        await ok("ticket", "claim", id, "--as", `S-${id}`);
      });
      if (!there && Object.keys(changes).length) await change(W, changes, id);
    };
    let n = 0;
    /** A new ticket, claimed, with `changes` committed. */
    const claim = async (changes: Record<string, string> = {}) => {
      const id = `T-${String(++n).padStart(3, "0")}`, W = join(H, `wt-${id}`);
      await claimed(id, W, changes);
      return { id, W };
    };
    /** Its Answer is written. */
    const answer = (id: string) => {
      const board = join(H, "board"), tf = join(board, readdirSync(board).find((x) => x.startsWith(`${id}-`))!);
      writeFileSync(tf, readFileSync(tf, "utf8").replace(ANSWER_PLACEHOLDER, `Done by ${id}.`));
    };
    /** A new ticket, claimed, with `changes` committed and its Answer written. */
    const worked = async (changes: Record<string, string>) => {
      const t = await claim(changes);
      answer(t.id);
      return t;
    };
    /** A commit in `W`; null: the file is removed. */
    const commit = async (W: string, changes: Record<string, string | null>, title: string) => {
      const names = Object.keys(changes), fresh = names.filter((f) => !existsSync(join(W, f)));
      for (const [f, t] of Object.entries(changes)) {
        if (t === null) rmSync(join(W, f));
        else mkdirSync(join(W, f, ".."), { recursive: true }), writeFileSync(join(W, f), t);
      }
      if (fresh.length) await git(W, "add", ...fresh); // the others git holds already
      await git(W, "commit", "-q", "-m", title, "--", ...names);
    };
    /** The same; its title says which files. */
    const change = (W: string, changes: Record<string, string | null>, title: string) => commit(W, changes, `${title}: ${Object.keys(changes).join(" ")}`);
    /** Commits on main that no merge brought there, in 1 push; each with its changes and its title. */
    const past = async (...commits: [Record<string, string | null>, string][]) => {
      const shas: string[] = [];
      if (!mainOf("project/.git") || mainOf("project/.git") !== mainOf("origin.git")) await git(P, "pull", "-q", "--ff-only", "origin", "main");
      for (const [changes, title] of commits) {
        await commit(P, changes, title);
        shas.push(mainOf("project/.git"));
      }
      await git(P, "push", "-q", "origin", "HEAD:main");
      return shas;
    };
    /** The runs of test files since the last call. */
    const runs = (): Run[] => {
      const out = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
      rmSync(log, { force: true });
      return out;
    };
    /** The worker's output. In merge.1.log when a second one was started before it held its lock: that one moved it there, and ended at once. */
    const workerSaid = () => ["merge.log", "merge.1.log"].map((f) => join(H, "logs", f)).map((f) => (existsSync(f) ? readFileSync(f, "utf8") : "")).find(Boolean) ?? "";
    const origin = join(dir, "origin.git");
    const locks = new Locks(join(H, "locks"));
    /**
     * This process has the machine's only heavy slot, as a run of another project would: whatever is handed over waits, until it is given back. A merge that came
     * back has it a moment longer than its ticket is waited for: the worker frees it at the end of its round.
     */
    const full = async () => {
      const machine = new Locks(own.VIXTAB_MACHINE_LOCKS), take = () => machine.tryTake("heavy-1", "another project's run");
      let free = take();
      await until("the heavy slot is free", () => !!(free ??= take()));
      return () => free!();
    };
    const worker = () => locks.held("merge-worker")[0]?.owner.pid ?? 0;
    const seen = (d: string, how: (s: { size: number; mtimeMs: number }) => number) => {
      try {
        return readdirSync(join(dir, d)).map((f) => `${f} ${((s) => s && how(s))(statSync(join(dir, d, f), { throwIfNoEntry: false }))}`).join();
      } catch {
        return ""; // not there yet
      }
    };
    /** Another one whenever something in this project has got on: a log, the progress of a merge, what is handed over, the runs of test files, the heavy line. */
    const moved = () => [seen("project.vixtab/logs", (s) => s.size), seen("project.vixtab/progress", (s) => s.mtimeMs), seen("project.vixtab/handover", (s) => s.mtimeMs), seen("machine-locks", () => 0), statSync(log, { throwIfNoEntry: false })?.size].join("\n");
    /** Where the worker is: its phase, and the end of its log. */
    const say = () => `${projectProgress(c as Config).map((r) => progressLine(r)).join("\n") || "nothing runs"}\nthe worker's log:\n${workerSaid().slice(-3000)}`;
    /** Until `is`: while somebody runs in this project, and gets on. */
    const until = (what: string, is: () => boolean) => waitFor(what, is, { dir, moved, say });
    return {
      dir, P, H, own, env: { ...env, ...own }, vt, other, watched, ok, claim, answer, worked, change, past, runs, origin, worker, until,
      /** A step of the preparation that the same state and `key` have only once: it is copied the next time (ready.ts). Never what a test is about. */
      once: (name: string, make: () => Promise<unknown>) => step(name, dir, { key: vars }, make),
      full,
      /** Hold every test file, or that of one area. */
      hold: (unit = "") => writeFileSync(hold + (unit && `-${unit}`), ""),
      go: (unit = "") => rmSync(hold + (unit && `-${unit}`), { force: true }),
      /** A run of a test file is under way, in worktree folder `at` or anywhere. */
      running: (unit: string, at = "") => until(`a run of ${unit} ${at}`, () => existsSync(log) && readFileSync(log, "utf8").split("\n").some((l) => l.includes(`"unit":"${unit}"`) && l.includes(`"in":"${at}`))),
      idle: () => until("the worker is done", () => !worker() && !readPush(c) && !readdirSync(join(H, "handover")).some((f) => /^T-\d+\.json$/.test(f))),
      handed: (id: string) => readHandOver(c, id),
      returned: (id: string) => returnedOf(c, id),
      mainHead: async () => mainOf("origin.git") || (await git(origin, "rev-parse", "main")).trim(),
      subjects: async () => (await git(origin, "log", "--reverse", "--format=%s", "main")).trim().split("\n").slice(1),
      /** The branches of the remote. */
      refs: async () => (await git(origin, "for-each-ref", "--format=%(refname:short)", "refs/heads")).trim().split("\n"),
      events: (type: string) => readEvents(H).filter((e) => e.type === type) as Record<string, any>[],
      status: async () => Object.fromEntries(printed(await vt(P, "ticket", "list", "--json")).map((t: any) => [t.id, t.status.replace(/ \(.*/, "")])) as Record<string, string>,
      log: workerSaid,
    };
  }
  return { root, env, sh, git, project, did };
}
export type Project = Awaited<ReturnType<ReturnType<typeof handRepo>["project"]>>;
/** The whole suite passed in a clean checkout: batches are tested in the gate worktree. */
export const verified = async (p: Project) => {
  await p.once("verify", () => p.ok("verify"));
  p.runs();
};
export const unitsOf = (rs: Run[]) => rs.map((r) => r.unit).sort();
