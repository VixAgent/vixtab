// The verification is at a commit of main while a merge asks about a later one, or about that one itself in the middle of its suite. What is said of the one is not said of the other,
// neither before the round of the older one is over nor after it, and nothing is verified while a question of it is open (the 3 rules in verify.ts). End to end.
import { expect } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { Locks } from "../src/core/locks.ts";
import { readSlotLines } from "../src/core/phaselog.ts";
import { askVerify, entryOf, updateVerify } from "../src/core/verifystate.ts";
import { cli, concurrent } from "./e2e.ts";
import { handRepo, verified } from "./handrepo.ts";
import { COUNTED, NAMED, cfg, early, files, heldThere, leaves, mark, merge, saysOwn, slowThere, src, stateOf, waitsOf } from "./redrunrepo.ts";

const { project } = handRepo("vixtab-later-", { VIXTAB_VERIFY: "1" });
const conf = (slots: number, more: object = {}) => ({ ...cfg(NAMED, { gateWorktree: false }), heavy: { slots, mem: "512M" }, ...more });
const X = "test/x.test.ts";

concurrent("a red together of an older commit that a newer one has mended lets nobody in there, neither while the suite of the older one runs nor once that is over", async () => {
  const p = await project("mended", conf(2), { ...files, ...heldThere("n", "z") }), go = (u: string) => rmSync(join(p.dir, `runs.log.hold-v-${u}`), { force: true });
  await verified(p);
  mark(p, "hold-v-n"), mark(p, "hold-v-z");
  const [older] = await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(2), "src/y.ts": src(2) }, "m leaves x"]), t = await p.worked({ "notes.txt": "more\n" });
  expect(await merge(p, t.id)).toMatch(saysOwn("x")); // nobody knows it of main yet: that asks for it
  await p.until("the older commit has said it", () => stateOf(p).said === older);
  expect([early(p), stateOf(p).red]).toEqual([[[older, X, true]], []]);
  const [newer] = await p.past([{ "src/x.ts": src(3, "robust") }, "mends x"]);
  const u = await p.worked({ "src/x.ts": src(4), "src/m.ts": `${leaves("x")}\n`, "src/y.ts": src(4) });
  const end = merge(p, u.id);
  // What is noted of the older commit only says what to ask of the newer one: that is answered after the piece that runs, before the other one that is held.
  await p.until("the ticket waits for that", () => p.log().includes(`${u.id} waits in its place`));
  await p.until("the suite of the older commit runs", () => waitsOf(p) !== "");
  const one = waitsOf(p).at(-1)!;
  go(one);
  expect(await end).toMatch(saysOwn("x"));
  expect([stateOf(p).said, stateOf(p).judged === older]).toEqual([newer, false]);
  expect(early(p)).toEqual([[older, X, true]]); // of the newer one it says that the run is green
  // The machine is busy once the round of the older commit is over: that of the newer one has to wait.
  const slots: (() => void)[] = [], L = new Locks(p.own.VIXTAB_MACHINE_LOCKS), grab = () => ["heavy-1", "heavy-2"].forEach((s) => ((free) => free && slots.push(free))(L.tryTake(s, "another project's run")));
  grab();
  go(one === "n" ? "z" : "n");
  await p.until("the round of the older commit is over", () => (grab(), stateOf(p).judged === older));
  await p.until("both slots are taken", () => (grab(), slots.length === 2));
  // It has found the commit that broke it. That is said of what is closed: x is not on the list again, nobody is told, and what is known of the newer commit stays.
  expect(stateOf(p)).toMatchObject({ red: [], closed: [{ unit: X, why: "commit", sha: older, fixed: newer }], answered: { sha: newer } });
  expect(p.events("main-red")).toEqual([]);
  const r = await p.vt(p.P, "ticket", "merge", "--no-heavy", u.id);
  expect([r.code, r.out + r.err]).toEqual([1, expect.stringContaining("NOT pushed")]);
  slots.forEach((free) => free());
});

concurrent("a listed red that a merge has seen on main since: that an older commit was green, noted by a round that is not over, does not hide it", async () => {
  const p = await project("since", conf(2), files), x = { step: "unit", unit: X, tests: ["x is alone"] };
  await verified(p);
  const [first, mends, again] = await p.past([{ "src/x.ts": src(2, "bad") }, "breaks x"], [{ "src/x.ts": src(3) }, "mends x"], [{ "src/x.ts": src(4, "bad") }, "breaks x again"], [{ "notes.txt": "one\n" }, "a note"]);
  await updateVerify(loadConfig(p.P), (s) => {
    s.rounds++;
    s.judged = first;
    s.red.push({ ...x, at: new Date().toISOString(), seen: first, why: "commit", sha: first, on: { sha: again, tests: x.tests } });
    s.early = [{ sha: mends, red: [], green: [entryOf(x)] }];
  });
  // It changes what x reads, so only main can say whether that red is still there.
  expect(await merge(p, (await p.worked({ "src/x.ts": src(5, "bad") })).id)).toBe("in");
  expect(p.events("failed")).toEqual([]);
});

/** x is red in the run of these files, as a merge has it, or (apart) as main was seen to have it. */
const redIn = (of: string, apart?: true) => [{ step: "unit", unit: X, tests: ["x is alone"], beside: [{ step: "unit", parts: [[[...of].map((u) => `test/${u}.test.ts`)]] }], ...(apart ? { apart, inputs: "of then" } : {}) }];
for (const [was, has] of [["x", "y"], ["", "x"]])
  concurrent(`a run is answered red, and its round is not over: what main has in it is ${has}, as this commit has shown${was && `, and no more ${was}, as an older one had`}`, async () => {
    const p = await project(`shown-${has}`, conf(2), { ...files, ...heldThere("n", "z") }), c = loadConfig(p.P);
    await verified(p);
    if (was) await askVerify(c, await p.mainHead(), redIn("mxy", true));
    const [sha] = await p.past([{ "src/m.ts": leaves(has) }, `m leaves ${has}`]);
    if (!was) await askVerify(c, sha, redIn("mxy"));
    mark(p, "hold-v-n"), mark(p, "hold-v-z");
    const v = p.watched("verify");
    await p.until("it is in its suite", () => stateOf(p).said === sha);
    expect(early(p)).toEqual([[sha, `test/${has}.test.ts`, true]]);
    expect(stateOf(p).ask).toEqual([{ run: redIn("mxy")[0].beside, reds: [expect.objectContaining({ unit: X })], seen: expect.any(String), tried: sha, onMain: { reds: [{ step: "unit", unit: `test/${has}.test.ts`, tests: [`${has} is alone`] }], seen: sha, inputs: expect.stringMatching(/^[0-9a-f]{64}$/) } }]);
    for (const u of ["n", "z"]) rmSync(join(p.dir, `runs.log.hold-v-${u}`));
    expect([(await v.end).code, stateOf(p).ask]).toEqual([1, []]);
  });

for (const end of ["it ends again, green", "x is gone from main"])
  concurrent(`a run that main was seen to have red does not finish there any more: no later commit is verified, though no ticket waits for it, until ${end}`, async () => {
    const p = await project(`unended-${end.length}`, conf(2), files), again = async () => [(await p.vt(p.P, "verify")).code, stateOf(p).ask.map((a: any) => [a.begun, a.apart, a.cut])];
    await verified(p);
    await askVerify(loadConfig(p.P), await p.mainHead(), redIn("myx", true));
    mark(p, "dies-v-y");
    for (const k of [1, 2]) {
      const [sha] = await p.past([{ "notes.txt": `${k}\n` }, `note ${k}`]);
      expect(await again()).toEqual([1, [[true, true, sha]]]);
    }
    const said = (await p.ok("verify", "status")).out;
    expect(said).toMatch(/^main: verified up to .* the last verification could not run: a run of 3 files that was red in a merge could not be made to its end/);
    expect(said).toMatch(/not finished on [0-9a-f]{10}: the run of 3 files in which test\/x\.test\.ts \("x is alone"\) was red in a merge/);
    if (end.startsWith("it")) rmSync(join(p.dir, "runs.log.dies-v-y"));
    await p.past([end.startsWith("it") ? { "notes.txt": "3\n" } : { [X]: null }, end]);
    expect(await again()).toEqual([0, []]);
  });

for (const red of [false, true])
  concurrent(`a run that main was seen to have red is ${red ? "red" : "green"} on the commit that is verified, and a merge has asked about it on a later one: that question is open, and what main has in it is what was said here`, async () => {
    // The later commit is set up only once this is looked at.
    const setup = 'case "$PWD" in *wt-verify*) while [ -e "$RUNS_LOG.hold-setup" ]; do sleep 0.05; done;; esac';
    const p = await project(`over-${red}`, conf(2, { setup }), { ...files, ...COUNTED }), c = loadConfig(p.P), seen = await p.mainHead();
    await verified(p);
    await askVerify(c, seen, redIn("mx", true));
    const [sha] = await p.past([red ? { "src/m.ts": leaves("x") } : { "notes.txt": "one\n" }, "one"]);
    mark(p, "let", 1);
    const v = p.watched("verify");
    await p.until("x waits in that run", () => waitsOf(p).length === 2);
    mark(p, "hold-setup");
    const [later] = await p.past([{ "notes.txt": "two\n" }, "two"]);
    await askVerify(c, later, redIn("mx"));
    expect(stateOf(p).ask).toEqual([expect.objectContaining({ seen: later, onMain: { reds: [expect.objectContaining({ unit: X })], seen, inputs: "of then" } })]);
    mark(p, "let", 99);
    await p.until("this commit has said it", () => stateOf(p).said === sha);
    expect(stateOf(p).ask.map((a: any) => [a.seen, a.tried, a.onMain?.seen])).toEqual([[later, undefined, red ? sha : undefined]]);
    rmSync(join(p.dir, "runs.log.hold-setup"));
    expect([(await v.end).code, stateOf(p).ask]).toEqual([red ? 1 : 0, []]);
  });

concurrent("a commit whose setup fails while a merge's question about it is answered is not verified before that has its answer; nor is the suite that stopped for it called done", async () => {
  // A red setup is made once more, from nothing: it fails twice.
  const setup = 'case "$PWD" in *wt-verify*) for i in 1 2; do if [ -e "$RUNS_LOG.no-setup$i" ]; then rm "$RUNS_LOG.no-setup$i"; exit 1; fi; done;; esac; mkdir -p gen && echo 1 > gen/x';
  const p = await project("setup", conf(2, { setup }), { ...files, ".gitignore": "gen/\n", ...COUNTED });
  await verified(p);
  const held = () => readSlotLines(p.own.VIXTAB_MACHINE_LOCKS).filter((l) => l.what === "verify unit x1"), before = held().length;
  await p.past([{ "src/m.ts": leaves("x"), "src/x.ts": src(4) }, "m leaves x"]);
  mark(p, "let", 1);
  const v = p.watched("verify");
  await p.until("the 2nd piece of the suite runs", () => waitsOf(p).length === 2);
  const t = await p.worked({ "src/m.ts": `${leaves("x")}\n`, "src/x.ts": src(5) });
  expect(await merge(p, t.id)).toMatch(saysOwn("x"));
  mark(p, "no-setup1"), mark(p, "no-setup2");
  mark(p, "let", 99);
  expect((await v.end).code).toBe(1);
  expect(existsSync(join(p.dir, "runs.log.no-setup2"))).toBe(false);
  expect(stateOf(p)).toMatchObject({ red: [{ unit: X, apart: true }], ask: [] });
  // What it held of the memory by then says nothing of what the whole suite takes.
  expect(held().slice(before).map((l) => [l.files, l.ok])[0]).toEqual([5, false]);
});

concurrent("the search for a commit gives its slot to other tickets, also when a merge has asked about the commit that it started from", async () => {
  const p = await project("search", conf(1), { ...files, ...slowThere(3000, "z") });
  await verified(p);
  await p.past([{ "src/z.ts": src(1, "bad") }, "breaks z"], ...Array.from({ length: 14 }, (_, i): [Record<string, string>, string] => [{ "notes.txt": `${i}\n` }, `note ${i}`]));
  const t = await p.worked({ "src/m.ts": leaves("x"), "src/x.ts": src(2) }), u = await p.worked({ "src/n.ts": src(2) });
  const out = join(p.dir, "verify.txt"), said = () => (existsSync(out) ? readFileSync(out, "utf8") : ""), runs = () => (said().match(/z\.test\.ts alone on/g) ?? []).length;
  const v = Bun.spawn([process.execPath, cli, "verify", "--background"], { cwd: p.P, env: p.env, stdin: "ignore", stdout: Bun.file(out), stderr: "ignore" });
  await p.until("it searches", () => runs() >= 2);
  await merge(p, t.id);
  expect(stateOf(p).ask).toHaveLength(1);
  const from = runs();
  await merge(p, u.id);
  expect([runs() - from <= 1, /^RED: /m.test(said())]).toEqual([true, false]); // the run that it was in, and not the whole search
  await v.exited;
});
