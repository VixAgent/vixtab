// What the merge worker does with a red batch when no test file of a ticket is to blame at first sight: merge.final and a test command
// without files (the batch is halved), a test that main has red too, one that is red only in a clean checkout; and the headless
// session of a ticket that comes back.
import { describe, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IS_WIN } from "../src/core/util.ts";
import { concurrent } from "./e2e.ts";
import { FILES, type Project, STEPS, area, handRepo, logs, unitsOf, verified } from "./handrepo.ts";

const { git, project, root } = handRepo("vixtab-batchred-");
const two = "export const v = 2;\n", bad = "export const v = -1;\n";

/** check.sh: exit 5 while a source file exports a negative number; logs each run as the unit "check". */
const CHECK = `${logs("check")}
for f in src/*; do while read -r l; do case $l in *"= -"*) exit 5 ;; esac; done < "$f"; done
`;
const check = ". ./check.sh";
/** One ticket that is under test while 3 others are handed over: the next batch is those 3, the second of them bad. */
async function threeBehindOne(p: Project) {
  const ts = [];
  for (const [f, t] of [["d", two], ["a", two], ["b", bad], ["c", two]]) ts.push(await p.worked({ [`src/${f}.ts`]: t }));
  p.hold();
  await p.ok("ticket", "hand-over", ts[0].id);
  await p.running("d");
  for (const t of ts.slice(1)) await p.ok("ticket", "hand-over", t.id);
  p.go();
  await p.idle();
  return ts;
}

describe("red as a whole: the batch is halved until the ticket is found", () => {
  concurrent("merge.final: once per batch; the ticket that makes it red comes back, the others are merged", async () => {
    // The tests of the areas are green whatever the numbers are: only merge.final finds the bad one.
    const files = { ...FILES, "check.sh": CHECK, ...Object.fromEntries(["a", "b", "c", "d", "e"].map((x) => [`test/${x}.test.ts`, area(x).replace("toBeGreaterThan(0)", "not.toBe(0)")])) };
    const p = await project("final", { merge: { final: check, gateWorktree: true } }, files);
    await verified(p);
    const ts = await threeBehindOne(p);
    expect(p.events("merged").map((e) => e.id).sort()).toEqual([ts[0], ts[1], ts[3]].map((t) => t.id));
    const back = p.returned(ts[2].id)!;
    expect(back).toMatchObject({ reason: "tests-failed", code: 5 });
    expect(back.message).toContain("merge.final, exit 5");
    const finals = p.runs().filter((r) => r.unit === "check").map((r) => (r.train.length ? r.train : [ts[0].id]).join(" "));
    // The first ticket alone; the 3 together; the first 2 of them; the first of those; then what was left.
    expect(finals[0]).toBe(ts[0].id);
    expect(finals[1]).toBe(ts.slice(1).map((t) => t.id).join(" "));
    expect(finals.length).toBeLessThanOrEqual(6);
  });

  concurrent("a test command without test files", async () => {
    const p = await project("command", { tests: undefined, test: check, merge: { gateWorktree: true } }, { ...FILES, "check.sh": CHECK });
    const ts = [];
    for (const [f, t] of [["a", two], ["b", bad], ["c", two]]) ts.push(await p.worked({ [`src/${f}.ts`]: t }));
    await Promise.all(ts.map((t) => p.ok("ticket", "hand-over", t.id)));
    await p.idle();
    expect(p.events("merged").map((e) => e.id).sort()).toEqual([ts[0].id, ts[2].id]);
    expect(p.returned(ts[1].id)).toMatchObject({ reason: "tests-failed", code: 5 });
  });
});

describe("a project without \"tests\"", () => {
  concurrent("tickets with different test commands never share a run; the merge that waits prints its command's output and has its exit code", async () => {
    const p = await project("commands", { tests: undefined, merge: { gateWorktree: true } }, { ...FILES, "check.sh": CHECK });
    const run = (text: string, code = 0) => `${check} && echo ${text} && exit ${code}`;
    const ts = [];
    for (const f of ["a", "b", "c", "d", "e"]) ts.push(await p.worked({ [`src/${f}.ts`]: two }));
    const busy = ts[4];
    await p.ok("ticket", "hand-over", busy.id, "--", `${check} && while [ -e "$RUNS_LOG.hold" ]; do sleep 0.1; done`);
    p.hold();
    await p.running("check");
    const [a, b, c, d] = ts, merges = [[a, "one"], [b, "other"], [c, "one"]].map(([t, x]) => p.vt(p.P, "ticket", "merge", (t as typeof a).id, "--", run(x as string)));
    merges.push(p.vt(p.P, "ticket", "merge", d.id, "--", run("bad", 7)));
    await p.until("all 4 are handed over", () => [a, b, c, d].every((t) => p.handed(t.id)));
    p.go();
    const [ra, rb, rc, rd] = await Promise.all(merges);
    expect([ra.code, rb.code, rc.code, rd.code]).toEqual([0, 0, 0, 7]);
    for (const [r, x] of [[ra, "one"], [rb, "other"], [rc, "one"], [rd, "bad"]] as const) {
      expect(r.out).toMatch(new RegExp(`^== Tests \\(.*: .*check\\.sh && echo ${x} && exit`, "m"));
      expect(r.out.split("\n").filter((l) => ["one", "other", "bad"].includes(l.trim()))).toEqual([x]);
    }
    expect(p.runs().map((r) => r.train.slice().sort()).filter((x) => x.length)).toEqual([[a.id, c.id]]);
    expect(p.events("merged").map((e) => e.id).sort()).toEqual([a, b, c, busy].map((t) => t.id).sort());
  });
});

describe("red, but not the ticket's doing", () => {
  concurrent("a test that is red once on inputs where it was green is noted as flaky once: the merge worker does not note again what the run has noted", async () => {
    const a = area("a").replace("expect(v)", 'expect(existsSync(process.env.RUNS_LOG + ".red") ? (require("node:fs").rmSync(process.env.RUNS_LOG + ".red"), -1) : v)');
    const p = await project("noted", { tests: { steps: [{ ...STEPS.steps[0], files: "test/a.test.ts" }], testFiles: [] }, merge: { gateWorktree: true } }, { ...FILES, "test/a.test.ts": a }), t = await p.worked({ "src/a.ts": two });
    expect((await p.vt(t.W, "test")).code).toBe(0);
    writeFileSync(join(p.dir, "runs.log.red"), "");
    await p.ok("ticket", "merge", t.id, "--full");
    expect(existsSync(join(p.dir, "runs.log.red"))).toBe(false);
    expect(readFileSync(join(p.H, "flaky.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).test)).toEqual(["a is positive"]);
  });

  concurrent("a test that is red on main too stops nobody", async () => {
    const p = await project("main-red");
    await verified(p);
    const one = await p.worked({ "src/b.ts": two });
    writeFileSync(join(p.P, "src", "a.ts"), bad); // somebody else, past the worker
    await git(p.P, "commit", "-q", "-am", "breaks a");
    await git(p.P, "push", "-q", "origin", "HEAD:main");
    const r = await p.ok("ticket", "merge", one.id);
    expect(p.log()).toMatch(/test\/a\.test\.ts \("a is positive"\): red on main [0-9a-f]{10} without any of these tickets — it stops none of them/);
    expect(r.out).toContain("Pushed to main");
    expect((await p.subjects()).at(-1)).toBe(`${one.id}: src/b.ts`);
  });

  for (const [how, merge, why] of [
    ["", {}, /test\/l\.test\.ts: green in its own worktree, red in a clean checkout, so it needs something that git ignores: commit it, or let "setup" create it \(the checkout lacks local\.txt\)/],
    [", with merge.gateWorktree", { gateWorktree: true }, /; test\/l\.test\.ts: green on the same inputs elsewhere \(.*\), red in a clean checkout, so /],
  ] as [string, object, RegExp][]) concurrent(`red only where files outside git are missing: the ticket comes back with that as the reason${how}`, async () => {
    const local = area("a").replace("// vixtab-test-deps: src/a.ts\n", "").replace(/^const v = .*$/m, 'const v = existsSync("local.txt") ? 1 : -1;').replaceAll("a is", "l is").replace('unit: "a"', 'unit: "l"');
    const p = await project(`clean${how && "-gate"}`, { merge }, { ...FILES, ".gitignore": "local.txt\n" });
    await verified(p);
    const one = await p.worked({ "test/l.test.ts": local });
    writeFileSync(join(one.W, "local.txt"), "x\n");
    expect((await p.vt(one.W, "test")).code).toBe(0);
    const r = await p.vt(p.P, "ticket", "merge", one.id, "--full");
    expect(r.code).toBe(1);
    expect(r.err).toContain('Tests failed (exit 1): test/l.test.ts ("l is positive")');
    expect(r.err).toMatch(why);
    expect(p.events("merged")).toEqual([]);
  });
});

describe("red with the other tests, green alone", () => {
  concurrent("flaky, as the same run is green the 2nd time; red with them again on the same commit, and never recorded green: the ticket comes back, the worker ends", async () => {
    const x = area("x").replace("// vixtab-test-deps: src/x.ts", "// vixtab-test-deps: notes.txt").replace(/^const v = .*$/m, 'const turns = `${process.env.RUNS_LOG}.turns`, beside = existsSync(`${process.env.RUNS_LOG}.a-${process.pid}`), v = beside && (existsSync(turns) ? readFileSync(turns, "utf8").length : 0) % 2 === 0 ? -1 : 1;\nif (beside) appendFileSync(turns, "x");');
    const p = await project("together", { merge: { gateWorktree: true } }, {
      ...FILES, "test/a.test.ts": `${area("a")}appendFileSync(\`\${process.env.RUNS_LOG}.a-\${process.pid}\`, "x");\n`,
      // It changes a file it depends on: a green run of it is not recorded.
      "test/x.test.ts": `${x}appendFileSync("notes.txt", "x");\nappendFileSync("src/a.ts", "// x\\n");\n`,
    });
    const one = await p.worked({ "src/a.ts": two });
    // Main moved: each time the batch is built its commits are new ones.
    writeFileSync(join(p.P, "src", "b.ts"), two);
    await git(p.P, "commit", "-q", "-am", "somebody else");
    await git(p.P, "push", "-q", "origin", "HEAD:main");
    const r = await p.vt(p.P, "ticket", "merge", one.id, "--full");
    expect([r.code, r.err]).toEqual([1, expect.stringContaining("test/x.test.ts, red with the other tests twice and green alone — NOT pushed to main")]);
    expect(p.log()).toContain("test/x.test.ts: red, then green alone on the same commit, and in the same run once more — flaky");
    expect(p.events("merged")).toEqual([]);
  });
});

describe("a test that main has red, and not the same way each time", () => {
  /** test/v.test.ts, red on every commit: its run number k fails in the tests `fails` says; green from the 13th on, so that a search without an end ends here. */
  const varying = (fails: string) => ({
    ...FILES,
    "test/v.test.ts": `import { appendFileSync, readFileSync } from "node:fs";
import { expect, test } from "bun:test";
appendFileSync(process.env.RUNS_LOG!, JSON.stringify({ unit: "v" }) + "\\n");
const k = readFileSync(process.env.RUNS_LOG!, "utf8").split('"v"').length - 1, red: string = k > 12 ? "" : (${fails});
for (const t of ["A", "B"]) test(t, () => expect(red).not.toContain(t));
`,
  });
  const gate = { merge: { gateWorktree: true } };

  concurrent("first in one test, then in both, on main as well: each is known then, the ticket is merged", async () => {
    const p = await project("varies", gate, varying('k <= 3 ? "A" : "AB"')), one = await p.worked({ "src/a.ts": two });
    await p.ok("ticket", "merge", one.id);
    expect(unitsOf(p.runs()).filter((u) => u === "v").length).toBe(7); // 2 runs of the batch, each looked into with it and without it, and the last run
    expect(await p.subjects()).toEqual([`${one.id}: src/a.ts`]);
  });

  concurrent("the ticket's own change reaches it: its quick tests do not stop the hand-over, nor the batch the merge", async () => {
    const q = area("q").replace("// vixtab-test-deps: src/q.ts", 'import "../src/q.ts";');
    const p = await project("quick", gate, { ...FILES, "src/q.ts": "export const v = -1;\n", "test/q.test.ts": q });
    expect((await p.vt(p.P, "verify")).code).toBe(1);
    const one = await p.worked({ "src/q.ts": "export const v = -2;\n" });
    p.runs();
    const r = await p.ok("ticket", "hand-over", one.id);
    expect(r.out).toContain("test/q.test.ts fails as it does on main");
    await p.idle();
    expect([await p.subjects(), unitsOf(p.runs())]).toEqual([[`${one.id}: src/q.ts`], ["q", "q"]]);
  });

  concurrent("in both with the batch, in one alone and on main, again and again: the second search learns nothing, the ticket comes back", async () => {
    const p = await project("no-end", gate, varying('k % 3 === 1 ? "AB" : "A"')), one = await p.worked({ "src/a.ts": two });
    const r = await p.vt(p.P, "ticket", "merge", one.id);
    expect([r.code, r.err]).toEqual([1, expect.stringContaining("test/v.test.ts, red with the other tests twice and alone only as on main — NOT pushed to main")]);
    expect(unitsOf(p.runs()).filter((u) => u === "v").length).toBe(6);
    expect(await p.subjects()).toEqual([]);
  });
});

describe("the headless session of a ticket that comes back", () => {
  concurrent("goes on with what came back; the same red again: it does not, the orchestrator decides", async () => {
    const dir = join(root, "fake"), log = join(dir, "prompts.log"), bin = join(dir, IS_WIN ? "claude.cmd" : "claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "claude.ts"), `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2), at = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null), prompt = await Bun.stdin.text();
const session_id = at("--resume") ?? at("--session-id") ?? "none";
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ resumed: !!at("--resume"), prompt }) + "\\n");
console.log(JSON.stringify({ type: "system", subtype: "init", session_id }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, session_id }));
`);
    writeFileSync(bin, IS_WIN ? `@echo off\r\n"${process.execPath}" "%~dp0claude.ts" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/claude.ts" "$@"\n`);
    if (!IS_WIN) chmodSync(bin, 0o755);
    const prompts = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { resumed: boolean; prompt: string }) : []);
    const p = await project("headless", {}, FILES, { VIXTAB_CLAUDE_BIN: bin });
    await verified(p);
    const one = await p.worked({ "src/a.ts": bad });
    await p.ok("session", "open", one.id, "--headless", "--no-gate");
    await p.until("the first run", () => prompts().length === 1);
    await p.ok("ticket", "hand-over", one.id);
    await p.idle();
    await p.until("the session goes on", () => prompts().length === 2);
    expect(prompts()[1]).toMatchObject({ resumed: true, prompt: expect.stringContaining(`Ticket ${one.id}, which you handed over, came back from the merge worker`) });
    expect(prompts()[1].prompt).toContain('test/a.test.ts ("a is positive")');

    await p.change(one.W, { "src/a.ts": "export const v = -2;\n" }, "not fixed");
    await p.ok("ticket", "hand-over", one.id);
    await p.idle();
    await p.until("the worker says so", () => p.log().includes(`${one.id} came back for the same reason as the last time: its headless session is not resumed`));
    expect(prompts().length).toBe(2);
    expect((await p.status())[one.id]).toBe("⏳ RETURNED");
    expect(unitsOf(p.runs()).filter((u) => u !== "a")).toEqual([]);
  });
});
