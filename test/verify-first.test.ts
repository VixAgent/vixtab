// The verification of main says first what somebody waits for: what is listed as red, and what a merge asks, before the rest of its suite, also while it is in the middle of
// an older commit's. A ticket whose red may be main's keeps its place until then (waitForMain in batch.ts), and comes back as before when nobody can say it. End to end.
import { expect } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Locks } from "../src/core/locks.ts";
import { readProgress } from "../src/core/progress.ts";
import { readUnits, readVerify, unitId } from "../src/core/verifystate.ts";
import { cli, concurrent } from "./e2e.ts";
import { NAMED, cfg, early, files, heldThere, leaves, mark, merge, saysOwn, src, waitsOf } from "./redrunrepo.ts";
import { AREAS, FILES, type Project, STEPS, area, handRepo, verified } from "./handrepo.ts";

const { project } = handRepo("vixtab-verifyfirst-", { VIXTAB_VERIFY: "1" });
/** Each file takes more than half of a poll interval, so no piece of the suite has 2 of them (nextChunk). In wt-verify alone it waits while "hold-verify-<file>" is there. */
const alone = (x: string) => area(x)
  .replace("() => expect(v).toBeGreaterThan(0)", "async () => (await Bun.sleep(Number(process.env.VIXTAB_HEAVY_POLL_MS) / 2 + 10), expect(v).toBeGreaterThan(0))")
  .replace(/^await waitWhile/m, `await waitWhile(() => /wt-verify$/.test(process.cwd()) && existsSync(process.env.RUNS_LOG + ".hold-verify-${x}"), 50);\nawait waitWhile`);
/** test/e: red while src/e.ts or src/f.ts is negative, and the first time that it runs in wt-verify after the mark "once". */
const e = alone("e").replace("deps: src/e.ts", "deps: src/e.ts src/f.ts").replace("readFileSync }", "readFileSync, rmSync }")
  .replace(/^await waitWhile/m, 'const once = process.env.RUNS_LOG + ".once", chance = /wt-verify$/.test(process.cwd()) && existsSync(once);\nif (chance) rmSync(once);\nawait waitWhile')
  .replace("expect(v)", 'expect(chance || readFileSync("src/f.ts", "utf8").includes("= -") ? -1 : v)');
const good = (n: number) => `export const v = ${n};\n`, bad = good(-1), WAITS = /nobody has looked on [0-9a-f]{10} yet: hand over again once main is verified/;
const CONFIG = { merge: { gateWorktree: false }, heavy: { slots: 2, mem: "512M" } }, SUITE = { ...FILES, ...Object.fromEntries(AREAS.map((x) => [`test/${x}.test.ts`, alone(x)])), "src/f.ts": good(1), "test/e.test.ts": e };
const state = (p: Project) => readVerify({ home: p.H });
/** Main has e red (or `unit`, as `src` is bad) since its last commit but one, which the verification has found; nobody has looked at the last one, whose sha this returns. */
const redMain = async (name: string, config: Record<string, unknown> = CONFIG, { src = "e", unit = "test/e.test.ts", next = "d" } = {}) => {
  const p = await project(name, config, SUITE);
  await verified(p);
  await p.past([{ [`src/${src}.ts`]: bad }, `breaks ${src}`]);
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  expect(state(p).red.map((r) => [r.unit, r.why])).toContainEqual([unit, "commit"]);
  const [sha] = await p.past([{ [`src/${next}.ts`]: good(2) }, "moves on"]);
  p.runs();
  return { p, sha };
};
/** `vixtab verify` as a process of this test. */
const verifying = (p: Project) => Bun.spawn([process.execPath, cli, "verify"], { cwd: p.P, env: p.env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
const OTHERS = ["a", "b", "c", "d"], hold = (p: Project) => OTHERS.forEach((x) => p.hold(`verify-${x}`)), go = (p: Project, of = OTHERS) => of.forEach((x) => p.go(`verify-${x}`));
/** The files that the verification has run, or begun, since the last call; or so far (peek). */
const inVerify = (p: Project) => p.runs().filter((r) => r.in === "wt-verify").map((r) => r.unit);
const peek = (p: Project) => (existsSync(p.own.RUNS_LOG) ? readFileSync(p.own.RUNS_LOG, "utf8") : "").split("\n").flatMap((l) => (l.includes('"in":"wt-verify"') ? /"unit":"(\w+)"/.exec(l)![1] : []));
const said = (p: Project, sha: string) => p.until(`what main says of ${sha.slice(0, 10)}`, () => state(p).said === sha);

concurrent("what is listed as red is asked, and noted, before the rest of the suite; killed then, the verification goes on where it was", async () => {
  const { p, sha } = await redMain("noted");
  hold(p);
  const v = verifying(p);
  await said(p, sha);
  expect([early(p), state(p).rounds]).toEqual([[[sha, "test/e.test.ts", false]], 2]);
  expect(state(p).red.map((r) => [r.unit, r.on?.sha === sha])).toEqual([["test/e.test.ts", false]]); // the list is written by the end of the round
  expect(state(p).judged).not.toBe(sha);
  v.kill();
  await v.exited;
  go(p);
  expect(inVerify(p).slice(0, 2)).toEqual(["e", "e"]); // red twice, as ever, and nothing before it
  expect((await p.vt(p.P, "verify")).code).toBe(1);
  expect(state(p)).toMatchObject({ judged: sha, red: [{ unit: "test/e.test.ts", why: "commit", on: { sha } }], early: [] });
  expect([...new Set(inVerify(p))].sort()).toEqual(["a", "b", "c", "d", "e"]);
  expect(p.events("main-red")).toHaveLength(1);
});

concurrent("a merge that asks while the suite of an older commit runs has its answer between 2 pieces of it, in its place in the line; the others go on meanwhile", async () => {
  const { p, sha } = await redMain("asks");
  hold(p);
  const v = verifying(p), others = () => peek(p).filter((x) => x !== "e");
  await p.until("the suite runs", () => others().length > 0);
  const [first] = others();
  await p.past([{ "src/a.ts": good(2) }, "moves on again"]);
  const t = await p.worked({ "src/f.ts": good(2) }), u = await p.worked({ "src/c.ts": good(2) }), merge = p.watched("ticket", "merge", t.id);
  await p.until("the ticket waits for what main says", () => p.log().includes(`${t.id} waits in its place`));
  await p.ok("ticket", "merge", u.id);
  expect(p.handed(t.id)).toBeTruthy();
  const main = await p.mainHead();
  await p.until("main is asked as it is now", () => state(p).want === main);
  expect(inVerify(p)).toEqual(["e", "e", first]);
  go(p, [first]);
  const r = await merge.end;
  expect([r.code, r.code ? r.out + r.err : ""]).toEqual([0, ""]);
  expect(p.events("failed")).toEqual([]);
  // What the suite of the older commit has passed by then stands, and the answer came before what was left of it, which goes on now.
  await p.until("the suite goes on", () => others().length > 0);
  expect(readUnits({ home: p.H })[unitId("unit", `test/${first}.test.ts`)]).toBe(sha);
  expect(peek(p).slice(0, 2)).toEqual(["e", "e"]);
  go(p);
  expect(await v.exited).toBe(1);
  expect(state(p)).toMatchObject({ judged: await p.mainHead(), red: [{ unit: "test/e.test.ts", why: "commit" }] });
  expect(p.events("main-red")).toHaveLength(1);
});

concurrent("a verification that dies with a question is not waited for: the ticket comes back as before", async () => {
  const { p } = await redMain("dies");
  p.hold("verify-e");
  const t = await p.worked({ "src/f.ts": good(2) }), merge = p.watched("ticket", "merge", t.id);
  await p.running("e", "wt-verify");
  process.kill(new Locks(join(p.H, "locks")).held("verify")[0].owner.pid, "SIGKILL");
  const r = await merge.end;
  expect([r.code, r.out + r.err]).toEqual([1, expect.stringMatching(WAITS)]);
  p.go("verify-e");
});

concurrent("red by chance on the commit that a merge asks about: main is not red, and the ticket that breaks the same test stays out", async () => {
  const { p } = await redMain("chance");
  await p.past([{ "src/e.ts": good(3) }, "mends e"]);
  await Bun.write(join(p.dir, "runs.log.once"), "");
  const t = await p.worked({ "src/f.ts": bad }), r = await p.vt(p.P, "ticket", "merge", t.id);
  expect([r.code, r.out + r.err]).toEqual([1, expect.stringContaining("NOT pushed")]);
  expect(r.out + r.err).not.toMatch(WAITS);
  await p.idle();
  await p.vt(p.P, "verify");
  expect(state(p)).toMatchObject({ red: [], verified: { sha: await p.mainHead() } });
});

concurrent("a red only together with other files, about which main is asked already: that ticket waits for the answer, the first one has come back", async () => {
  const p = await project("apart", cfg(NAMED, { gateWorktree: false }), { ...files, "src/m.ts": leaves("x") });
  // Each changes m and x, m not in what it leaves behind.
  const [t, u] = [await p.worked({ "src/x.ts": src(2), "src/m.ts": `${leaves("x")}\n` }), await p.worked({ "src/x.ts": src(3), "src/m.ts": `${leaves("x")}\n\n` })];
  const free = new Locks(join(p.H, "locks")).tryTake("verify", "no verification runs before this is given back")!;
  // Nothing is known of main yet: as ever it is the ticket's.
  expect(await merge(p, t.id)).toMatch(saysOwn("x"));
  expect(p.log()).not.toContain("waits in its place");
  const end = merge(p, u.id);
  await p.until("the 2nd one waits", () => p.log().includes(`${u.id} waits in its place`));
  free();
  expect(await end).toBe("in");
  await p.vt(p.P, "verify"); // the end of the round lists it
  expect([...new Set(state(p).red.map((r) => `${r.unit} ${r.apart}`))]).toEqual(["test/x.test.ts true"]);
});

concurrent("a red step that names no test is noted at once as well, on what it is red on now: the ticket that waits for it gets in", async () => {
  const types = { name: "types", run: '! grep -q "= -" src/a.ts src/b.ts', inputs: ["src/a.ts", "src/b.ts"], after: [] };
  const { p, sha } = await redMain("step", { ...CONFIG, tests: { steps: [types, { ...STEPS.steps[0], after: [] }], testFiles: [] } }, { src: "a", unit: "", next: "b" });
  const rest = OTHERS.filter((x) => x !== "a"); // that one is red with the step
  rest.forEach((x) => p.hold(`verify-${x}`));
  const t = await p.worked({ "notes.txt": "nothing of it\n", "src/f.ts": good(2) });
  await p.ok("ticket", "merge", t.id);
  expect(p.log()).toContain(`${t.id} waits in its place`);
  expect(state(p).judged).not.toBe(sha); // its suite is held: that was no answer of the end of the round
  go(p, rest);
});

concurrent("a merge inside a slot does not wait for main's answer, which may need that very slot: the ticket comes back as before", async () => {
  const { p } = await redMain("inslot", { ...CONFIG, heavy: { slots: 1, mem: "512M" } });
  // --mem: where the cap is one of address space (Linux without cgroups), 512M is not enough for the runtime of the merge itself.
  const t = await p.worked({ "src/f.ts": good(2) }), r = await p.vt(p.P, "heavy", "--mem", "2G", "--", process.execPath, cli, "ticket", "merge", t.id);
  expect([r.code, r.out + r.err]).toEqual([1, expect.stringMatching(WAITS)]);
  expect(p.log()).not.toContain("waits in its place");
});

concurrent("others go past a ticket that waits for main's answer once, not again: then that comes first", async () => {
  const { p } = await redMain("past");
  p.hold("verify-e");
  const t = await p.worked({ "src/f.ts": good(2) }), us = [await p.worked({ "src/a.ts": good(3) }), await p.worked({ "src/b.ts": good(3) })], first = p.watched("ticket", "merge", t.id);
  await p.until("it waits", () => p.log().includes(`${t.id} waits in its place`));
  await p.ok("ticket", "merge", us[0].id);
  const next = p.watched("ticket", "merge", us[1].id);
  await p.until("the next one waits behind it", () => readProgress(p.H).some((r) => r.id === us[1].id && r.detail?.startsWith(`${t.id} goes first`)));
  p.go("verify-e");
  expect([(await first.end).code, (await next.end).code]).toEqual([0, 0]);
  expect(p.events("merged").map((e) => e.id)).toEqual([us[0].id, t.id, us[1].id]);
});

concurrent("main moves on when it has said what a ticket waits for, red only together: it is asked on what main is now, and the ticket keeps its place", async () => {
  const p = await project("moves", { ...cfg(NAMED, { gateWorktree: false }), heavy: CONFIG.heavy }, { ...files, ...heldThere("n", "y", "z"), "test/m.test.ts": files["test/m.test.ts"].replace(/^const nth/m, 'await waitWhile(() => at === "wt-T-003" && existsSync(log + ".hold-own"), 50);\nconst nth') });
  await verified(p);
  const [older] = await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(4) }, "m leaves x"]);
  const [t, u, v] = [await p.worked({ "src/x.ts": src(2), "src/m.ts": `${leaves("x")}\n` }), await p.worked({ "src/x.ts": src(3), "src/m.ts": `${leaves("x")}\n\n` }), await p.worked({ "notes.txt": "more\n" })];
  for (const x of ["n", "y", "z"]) mark(p, `hold-v-${x}`); // the suite of the older commit does not end before the ticket is in
  const free = new Locks(join(p.H, "locks")).tryTake("verify", "no verification runs before this is given back")!;
  expect(await merge(p, t.id)).toMatch(saysOwn("x"));
  const end = merge(p, u.id);
  await p.until("the 2nd one waits", () => p.log().includes(`${u.id} waits in its place`));
  // Another one is tested while main says it, and moves main then.
  mark(p, "hold-own");
  const other = merge(p, v.id);
  await p.running("m", `wt-${v.id}`);
  free();
  const run = verifying(p); // the merge worker has its hands full
  await said(p, older);
  expect([early(p), state(p).red]).toEqual([[[older, "test/x.test.ts", true]], []]);
  rmSync(join(p.dir, "runs.log.hold-own"));
  expect(await other).toBe("in");
  // It is asked of the newer commit, between 2 pieces of the older one's suite: the one that runs may end, no other one does.
  const newer = await p.mainHead();
  await p.until("that is asked of what main is now, or the ticket is back", () => !p.handed(u.id) || (waitsOf(p) !== "" && !!state(p).ask?.some((a) => a.seen === newer)));
  rmSync(join(p.dir, `runs.log.hold-v-${waitsOf(p).at(-1)}`), { force: true });
  expect(await end).toBe("in");
  expect([p.events("failed").map((e) => e.id), p.events("merged").map((e) => e.id), state(p).judged === older]).toEqual([[t.id], [v.id, u.id], false]);
  for (const x of ["n", "y", "z"]) rmSync(join(p.dir, `runs.log.hold-v-${x}`), { force: true });
  await run.exited;
});
