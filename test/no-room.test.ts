// A drive is full while something is tested: that is no red test and no ticket's fault. Nothing is recorded of the run, the tickets keep their places, and the worker goes
// on once there is room. End to end; what is free is what a file says (VIXTAB_ROOM_FILE), as no test fills a real drive. The words and numbers alone: room.test.ts; what is tried again: no-room-again.test.ts.
import { describe, expect } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { StepRuns, stepRunsFile } from "../src/core/testcache.ts";
import { projectProgress } from "../src/core/progress.ts";
import { readVerify } from "../src/core/verifystate.ts";
import { merged } from "./checkrepo.ts";
import { cli, concurrent } from "./e2e.ts";
import { Locks } from "../src/core/locks.ts";
import { FILES, type Project, STEPS, area, unitsOf } from "./handrepo.ts";
import { G, SAYS, filter, first, refused, roomRepo, statusOf, together, waits } from "./roomrepo.ts";

const { root, on, refusing } = roomRepo("vixtab-no-room-");
const FULL = /no room on \S+ \(4K free\)/, WAITS = /no room on \S+ \(4K free\): goes on by itself with 8K\. What was handed over keeps its place\. vixtab worktree prune --build/;
/** After a write that was refused nobody knows how much is missing. It is tried again after 1 s, and then after as long as it has waited so far. */
const TRIES = /\S+ had no room for a write \(4K free now\): tries again by itself in \S+, or as soon as more is free\. What was handed over keeps its place\. vixtab worktree prune --build/;
const pausesGrow = (p: Project) => (p.log().match(/: tries again by itself in 1s,/g) ?? []).length <= 2;
/** What a program does that needs 2 GB of a drive: with less it fills it, and `ends` with the system's error. */
const takes = (ends: string) => `{
  const disk = process.env.VIXTAB_ROOM_FILE!, { free } = JSON.parse(readFileSync(disk, "utf8"));
  if (free < 2 * ${G}) { writeFileSync(disk, JSON.stringify({ free: 4096, total: 100 * ${G} })); ${ends} }
}
`;
const EXITS = `console.error("${SAYS}"); process.exit(1);`, uses = 'import { readFileSync, writeFileSync } from "node:fs";\n';
/** A test file of an area (handrepo.ts) that needs so much, and fails in its test when it does not get it. */
const needs = (name: string) => first(name, takes(`throw new Error("${SAYS}");`));
const bun = JSON.stringify(process.execPath.replaceAll("\\", "/"));

concurrent("a batch of 2 tickets: both keep their places, nothing is recorded, and everybody who looks is told; both get in once there is room", async () => {
  const { p, room, start } = await on("batch", 1, {}, { ...FILES, "test/a.test.ts": needs("a"), "test/b.test.ts": needs("b") }), c = loadConfig(p.P);
  const [a, b] = [await p.worked({ "src/a.ts": "export const v = 2;\n" }), await p.worked({ "src/b.ts": "export const v = 2;\n" })];
  await together(p, [a.id, b.id], start);
  await waits(p);
  expect(p.events("no-room")).toEqual([expect.objectContaining({ id: a.id, tickets: [a.id, b.id], free: 4096, need: 8192, message: expect.stringMatching(FULL) })]);
  expect([a, b].map((t) => [!!p.handed(t.id), p.returned(t.id)])).toEqual([[true, null], [true, null]]);
  expect([p.events("failed"), (await p.ok("flaky")).out, new StepRuns(stepRunsFile(c)).get("unit")]).toEqual([[], expect.stringMatching(/^No test needed a retry/), []]);
  // One run found it, and nobody looked for a culprit.
  const ran = p.runs();
  expect(ran.map((r) => r.train.length)).toEqual(ran.map(() => 2));
  expect(unitsOf(ran)).toEqual([...new Set(unitsOf(ran))]);
  // status, gate status, doctor; vixtab wait of an orchestrator, once.
  for (const asked of [["status"], ["gate", "status"]]) expect([asked, (await p.ok(...asked)).out]).toEqual([asked, expect.stringMatching(WAITS)]);
  expect((await p.vt(p.P, "doctor", "--brief")).out).toMatch(/room.*the merge worker waits for room on \S+/);
  expect((await p.ok("wait", a.id, b.id, "--no-rebase")).out).toMatch(/^no-room \S+ 4K free, goes on with 8K\n$/);
  room(50);
  await p.idle();
  expect([merged(p).sort(), p.events("no-room").length, p.events("failed")]).toEqual([[a.id, b.id], 1, []]);
  expect([(await p.ok("status")).out, existsSync(join(p.H, "handover", "no-room"))]).toEqual([expect.not.stringMatching(/no room|waits for room/), false]);
  expect(p.log()).toMatch(/There is room on \S+ again/);
});

concurrent("a red test that only prints those words, with room on the drive, is red: its ticket comes back, the other one gets in", async () => {
  const { p } = await on("prints", 100, {}, { ...FILES, "test/a.test.ts": `console.error("${SAYS}");\n${area("a")}` });
  const [a, b] = [await p.worked({ "src/a.ts": "export const v = -1;\n" }), await p.worked({ "src/b.ts": "export const v = 2;\n" })];
  await together(p, [a.id, b.id]);
  await p.idle();
  expect([merged(p), p.returned(a.id)?.reason, p.events("no-room")]).toEqual([[b.id], "tests-failed", []]);
});

describe("whatever meets it", () => {
  const program = { ...FILES, "takes.ts": uses + takes(EXITS) + 'if (process.argv[2]) writeFileSync(process.argv[2], "built");\n' }, run = `${bun} takes.ts`;
  // The setup writes where git ignores it; in the ticket's own worktree it has nothing to do.
  const setup = `case "$PWD" in *wt-merge) echo x >> built/kept.txt && ${run} ;; *) mkdir -p built ;; esac`;
  for (const [name, more, files, what] of [
    ["merge.final", { merge: { final: run } }, program, "merge.final"],
    ["a test command without steps", { tests: undefined, test: run }, program, "the test command"],
    ["the setup of the gate worktree", { setup: `mkdir -p built && ${setup}`, merge: { gateWorktree: true } }, { ...program, ".gitignore": "built/\n" }, "takes.ts"],
    ["a file that ends the runner without a report", {}, { ...FILES, "test/a.test.ts": `${uses}${takes(EXITS)}${area("a").replace(/^import .* from "node:fs";\n/m, 'import { appendFileSync, existsSync } from "node:fs";\n')}` }, "a.test.ts"],
  ] as const)
    concurrent(`${name}: the ticket keeps its place, and gets in once there is room`, async () => {
      const { p, room, start } = await on(`by-${name.replace(/\W+/g, "-")}`, 1, more, files), t = await p.worked({ "src/a.ts": "export const v = 2;\n" });
      await together(p, [t.id], start);
      await waits(p);
      expect([p.events("no-room")[0].message, p.events("no-room")[0].what, p.events("failed"), !!p.handed(t.id)]).toEqual([expect.stringMatching(FULL), expect.stringContaining(what), [], true]);
      const kept = join(p.H, "wt-merge", "built", "kept.txt"), had = existsSync(kept) && readFileSync(kept, "utf8");
      room(50);
      await p.idle();
      expect([merged(p), p.events("failed")]).toEqual([[t.id], []]);
      if (had) expect(readFileSync(kept, "utf8")).toStartWith(had); // what it had built was not thrown away
      expect(!!had).toBe("setup" in more);
    });
});

describe("main is asked whether it still has a red, and its run meets a full drive", () => {
  /** A step that is red while src/z.ts says so. In the gate worktree, where main is asked, it fills the drive while a mark is there, and gives it back when that says so. */
  const step = `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const disk = process.env.VIXTAB_ROOM_FILE!, say = (free: number) => writeFileSync(disk, JSON.stringify({ free, total: 100 * ${G} }));
if (/wt-merge$/.test(process.cwd()) && existsSync(disk + ".mark")) {
  say(4096);
  console.error("${SAYS}");
  await Bun.sleep(1500);
  if (readFileSync(disk + ".mark", "utf8") === "back") say(100 * ${G});
  process.exit(1);
}
process.exit(readFileSync("src/z.ts", "utf8").includes("broken") ? 1 : 0);
`, steps = [{ name: "build", run: `${bun} step.ts`, inputs: ["src/z.ts", "step.ts"] }, STEPS.steps[0]], files = { ...FILES, "step.ts": step, "src/z.ts": "// broken\n" };
  /** The step is listed as red on main, main has changed it since, and a ticket that has nothing to do with it is handed over. */
  const asked = async (name: string, free: number, mark: string) => {
    const x = await on(name, free, { tests: { steps, testFiles: [] } }, files), { p } = x, file = join(root, `${name}.room.mark`);
    expect((await p.vt(p.P, "verify")).code).toBe(1);
    await p.past([{ "src/z.ts": "// broken still\n" }, "past VixTab"]);
    const t = await p.worked({ "notes.txt": "2\n" });
    writeFileSync(file, mark);
    x.start();
    await p.ok("ticket", "hand-over", t.id);
    return { ...x, t, mended: () => rmSync(file) };
  };

  concurrent("it waits for room, and asks again: the red is main's, and the ticket gets in", async () => {
    const { p, t, room, mended } = await asked("asks-waits", 1, "stays");
    await waits(p);
    expect([!!p.handed(t.id), p.returned(t.id), p.events("failed")]).toEqual([true, null, []]);
    mended();
    room(50);
    await p.idle();
    expect([merged(p), p.log()]).toEqual([[t.id], expect.stringMatching(/asked in the gate worktree: step build red in the same way/)]);
  });

  concurrent("with room enough it would fill it again: it says nothing, so it excuses nobody", async () => {
    const { p, t } = await asked("asks-fills", 100, "back");
    await p.idle();
    expect([merged(p), p.returned(t.id)?.reason, p.returned(t.id)?.message, p.events("no-room")]).toEqual([[], "tests-failed", expect.stringContaining("nobody has looked on"), []]);
    expect(p.log()).toMatch(/main cannot be asked in the gate worktree: Tests did not finish: no room on/);
  });
});

describe("a drive is filled though there was room enough: waiting is no answer", () => {
  /** The test of an area that, where src says "fills", takes all of the drive and gives it back, as one that writes temporary files without end. */
  const fills = (name: string) => first(name, `
  if (readFileSync("src/${name}.ts", "utf8").includes("fills")) {
    const say = (free: number) => writeFileSync(process.env.VIXTAB_ROOM_FILE!, JSON.stringify({ free, total: 100 * ${G} }));
    say(4096);
    console.error("${SAYS}");
    await Bun.sleep(1500);
    say(100 * ${G});
    throw new Error("${SAYS}");
  }
 `);
  const files = { ...FILES, "test/a.test.ts": fills("a") }, FILLS = "export const v = 2; // fills\n";

  concurrent("the tickets are tested alone, after the others: the one that does it comes back with that reason, the others get in, and nobody waits", async () => {
    const { p } = await on("fills", 100, {}, files), [a, b] = [await p.worked({ "src/a.ts": FILLS }), await p.worked({ "src/b.ts": "export const v = 2;\n" })];
    await together(p, [a.id, b.id]);
    await p.idle();
    expect([merged(p), p.returned(a.id)?.reason, p.returned(a.id)?.message, p.events("no-room"), p.events("failed").map((e) => [e.id, e.reason])]).toEqual([
      [b.id], "no-room", expect.stringMatching(/^Tests did not finish: no room on \S+ \(100G free\) — unit.*It was tested alone, and \S+ had 100G free when that began.*NOT pushed to main/), [], [[a.id, "no-room"]]]);
    expect(p.log()).toContain(`${a.id}, ${b.id}: next alone, after the others`);
    expect((await p.ok("flaky")).out).toStartWith("No test needed a retry");
  });

  concurrent("a heavy run of somebody else beside it on that drive: it runs once more, and comes back with that said when there is one again", async () => {
    const { p } = await on("beside", 100, { heavy: { slots: 2, mem: "512M" } }, files), a = await p.worked({ "src/a.ts": FILLS });
    const free = new Locks(p.own.VIXTAB_MACHINE_LOCKS).tryTake("heavy-2", "another project's run")!;
    await p.ok("ticket", "hand-over", a.id);
    await p.until("it runs once more", () => p.log().includes(`${a.id}: once more — a heavy run of somebody else was beside it`));
    await p.idle();
    free();
    expect([merged(p), p.returned(a.id)?.reason, p.returned(a.id)?.message]).toEqual([[], "no-room", expect.stringMatching(/a heavy run of somebody else was beside it on \S+: hand it over again when there is none/)]);
  });

  concurrent("the same beside the verification of main: once more, then it cannot tell, says why, and lists nothing", async () => {
    const { p } = await on("beside-main", 100, { heavy: { slots: 2, mem: "512M" } }, { ...files, "src/a.ts": FILLS }), free = new Locks(p.own.VIXTAB_MACHINE_LOCKS).tryTake("heavy-2", "another project's run")!, r = await p.vt(p.P, "verify");
    free();
    expect([r.code !== 0, r.out + r.err, readVerify(loadConfig(p.P)).red]).toEqual([true, expect.stringMatching(/could not be verified: no room on .*; a heavy run of somebody else was beside it on/), []]);
    expect((r.out + r.err).split("== Verifying").length).toBe(3); // 2 times
  });

  concurrent("main's own test fills it, and it is asked about a ticket's red: that excuses nobody, and no ticket gets in until that is mended", async () => {
    const { p } = await on("main-fills", 100, {}, { ...files, "src/a.ts": FILLS }), [a, b] = [await p.worked({ "src/a.ts": "export const v = -1;\n" }), await p.worked({ "src/b.ts": "export const v = 2;\n" })];
    await together(p, [a.id, b.id]);
    await p.idle();
    expect([merged(p), p.returned(a.id)?.reason, p.returned(b.id)?.reason, p.events("no-room")]).toEqual([[], "tests-failed", "no-room", []]);
    expect(p.log()).toContain(`${a.id}, ${b.id}: next alone, after the others`);
    await p.change(a.W, { "src/a.ts": "export const v = 3;\n" }, a.id);
    await p.ok("ticket", "merge", a.id);
    await p.ok("ticket", "merge", b.id);
    expect(merged(p)).toEqual([a.id, b.id]);
  });
});

describe("the words of the system, and no lack that was measured: a program asks for all of its file at once, and is refused", () => {
  const step = { name: "build", run: `${bun} build.ts`, inputs: ["src/z.ts", "build.ts"] }, build = `import { readFileSync } from "node:fs";\n${refused()}\nif (readFileSync("src/z.ts", "utf8").includes("broken")) process.exit(1);\n`;
  for (const [name, more, files, broken] of [
    ["test files", {}, { "test/a.test.ts": first("a", refused()), "test/b.test.ts": first("b", refused()) }, { "src/b.ts": "export const v = -1;\n" }],
    ["a step without files, which nobody reads a report of", { tests: { steps: [step, STEPS.steps[0]], testFiles: [] }, merge: { gateWorktree: true } }, { "build.ts": build, "src/z.ts": "// fine\n" }, { "src/z.ts": "// broken\n" }],
  ] as const)
    concurrent(`${name}: main's run says nothing then. The tickets come back, the broken one too, and main is not listed`, async () => {
      const { p, start } = await on(`doubt-${name.slice(0, 4)}`, 1, more, { ...FILES, ...files }), [a, b] = [await p.worked({ "src/a.ts": "export const v = 2;\n", ...("src/z.ts" in broken ? { "src/z.ts": "// fine too\n" } : {}) }), await p.worked(broken)];
      await together(p, [a.id, b.id], start);
      await p.idle();
      expect([merged(p), [a, b].map((t) => p.returned(t.id)?.reason), p.events("no-room"), readVerify(loadConfig(p.P)).red]).toEqual([[], ["tests-failed", "tests-failed"], [], []]);
      expect(p.returned(b.id)!.message).toMatch(/tested alone: main could not say what it has red without it, as \S+ may have been full \(1\.0G free\)/);
    });

  concurrent("the verification of main: it says nothing, lists nothing, and does not wait", async () => {
    const { p, start } = await on("doubt-verify", 1, {}, { ...FILES, "test/a.test.ts": first("a", refused()) });
    start();
    const r = await p.vt(p.P, "verify");
    expect([r.code !== 0, r.out + r.err, p.events("main-red"), readVerify(loadConfig(p.P)).red]).toEqual([true, expect.stringMatching(/could not be verified: \S+ may have been full \(1\.0G free\)/), [], []]);
  });
});

describe("the verification of main", () => {
  const waitsToo = (p: Project) => p.until("the verification waits for room", () => projectProgress(loadConfig(p.P)).some((x) => x.kind === "verify" && WAITS.test(x.detail ?? "")));
  concurrent("main is not red by that: it waits for room, says so, and is verified then", async () => {
    const { p, room, start } = await on("verify", 1, {}, { ...FILES, "test/a.test.ts": needs("a") }, { VIXTAB_VERIFY: "1" });
    start();
    const v = p.watched("verify"), status = async () => (await p.vt(p.P, "verify", "status")).out;
    await waitsToo(p);
    expect([await status(), p.events("main-red")]).toEqual([expect.stringMatching(WAITS), []]);
    expect(await status()).not.toMatch(/\bRED\b|is red|could not/);
    room(50);
    expect((await v.end).code).toBe(0);
    expect(await status()).toContain("verified");
  });

  concurrent("a ticket that waits for what it says keeps its place meanwhile, and gets in with that", async () => {
    // Red on main in 2 commits, the later of which nobody has looked on; where main is verified the drive is full. Bun shows the lines around a red one: the words are in none of them.
    const fills = first("a", `if (/wt-verify$/.test(process.cwd())) ${takes(`console.error("ENO" + "SPC"); process.exit(1);`)}`);
    const { p, room, start } = await on("verify-asked", 1, { merge: { gateWorktree: false } }, { ...FILES, "test/a.test.ts": fills }, { VIXTAB_VERIFY: "1" });
    await p.past([{ "src/a.ts": "export const v = -1;\n" }, "breaks a"]);
    expect([(await p.vt(p.P, "verify")).code, readVerify(loadConfig(p.P)).red.length]).toEqual([1, 1]);
    await p.past([{ "src/a.ts": "export const v = -2;\n" }, "does not mend it"]);
    const t = await p.worked({ "src/b.ts": "export const v = 2;\n" });
    start();
    await p.ok("ticket", "hand-over", t.id);
    await waitsToo(p);
    expect([!!p.handed(t.id), p.returned(t.id)]).toEqual([true, null]);
    room(50);
    await p.idle();
    expect([merged(p), p.events("failed")]).toEqual([[t.id], []]);
  });
});

concurrent("git cannot write, whether it says why or not: no ticket is at fault", async () => {
  const { p, disk, room } = await on("git", 100), a = await p.worked({ "src/a.ts": "export const v = 2;\n" }), b = await p.worked({ "src/b.ts": "export const v = 2;\n" }), hook = join(p.P, ".git/hooks/pre-rebase");
  mkdirSync(join(hook, ".."), { recursive: true });
  for (const [i, says] of ["error: unable to write file src/a.ts: No space left on device", "fatal: unable to write new index file"].entries()) {
    writeFileSync(hook, `#!/bin/sh\nprintf '{"free":0,"total":${1000 * G},"none":true}' > '${disk.replaceAll("\\", "/")}'\necho '${says}' >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    if (!i) await together(p, [a.id, b.id]);
    else room(100);
    await p.until("the worker waits for room", () => p.events("no-room").length > i);
    expect([says, [a, b].map((t) => !!p.handed(t.id)), p.events("failed")]).toEqual([says, [true, true], []]);
  }
  rmSync(hook);
  room(300); // twice what the try before had
  await p.idle();
  expect([merged(p), p.events("failed")]).toEqual([[a.id, b.id], []]);
});

for (const [at, name, files] of [["on its way to main", "half-there", FILES], ["on its way back, after its tests", "half-back", { ...FILES, "test/a.test.ts": needs("a") }]] as const)
  concurrent(`git stops in the middle of the ticket's own worktree, ${at}: what it has left half done there is taken back once there is room, and the ticket gets in`, async () => {
    const { p, disk, start, room } = await on(name, 1, { merge: { gateWorktree: false } }, { ...files, ".gitattributes": "src/d.ts filter=drive\n" });
    // Git writes src/d.ts after what else it has to: by then the drive is full. The others are of the other commit, and that one is not there.
    await filter(p, `if grep -q '"free":4096' '${disk.replaceAll("\\", "/")}'; then echo 'error: unable to write file src/d.ts: No space left on device' >&2; exit 1; fi`);
    const t = await p.worked({ "src/a.ts": "export const v = 2;\n" });
    await p.past([{ "src/c.ts": "export const v = 3;\n", "src/d.ts": "export const v = 3;\n" }, "2 files of main"]);
    await together(p, [t.id], name === "half-back" ? start : () => writeFileSync(disk, JSON.stringify({ free: 4096, total: 100 * G })));
    await waits(p);
    await p.until("the round is over", () => (name === "half-back" ? WAITS : TRIES).test(p.log()));
    await Bun.sleep(2500);
    expect(pausesGrow(p)).toBe(true);
    expect([/ [MD] src\/d\.ts/.test(await Bun.$`git -C ${t.W} status --porcelain`.quiet().text()), !!p.handed(t.id), p.events("failed")]).toEqual([true, true, []]);
    room(50);
    await p.idle();
    expect([merged(p), p.events("failed"), p.log().match(/Warning.*/)?.[0]]).toEqual([[t.id], [], undefined]);
  });

describe("VixTab cannot write a file of its own", () => {
  const handover = String.raw`\.vixtab[\\/]handover[\\/]`, board = String.raw`\.vixtab[\\/]board[\\/]`;
  for (const [name, key, files, v, ends] of [
    ["the note of a push", "note", handover, 2, "in"], ["what a round says at its end", "end", handover, -1, "back"],
    ["a lock of the project", "lock", String.raw`\.vixtab[\\/]locks[\\/]`, 2, "in"], ["a heavy slot of the machine", "slot", String.raw`machine-locks[\\/]heavy-1`, 2, "in"],
    ["the board, for a ticket that is on main", "done", board, 2, "in"],
  ] as const)
    concurrent(`${name}: the worker lives, waits for room, and does it then`, async () => {
      const { p, refuse, room } = await refusing(`own-${key}`, files), t = await p.worked({ "src/a.ts": `export const v = ${v};\n` });
      await together(p, [t.id], async () => {
        await p.until("the worker has its lock", () => !!p.worker()); // without it one ends, and the next command that looks starts another
        refuse(4096);
      });
      await p.until("the worker waits for room", () => TRIES.test(p.log()));
      const worker = p.worker();
      await Bun.sleep(2500);
      expect([p.worker(), !!p.handed(t.id), p.events("failed"), pausesGrow(p)]).toEqual([worker, true, [], true]);
      refuse(6000); // more, and not enough: nobody was told, as that could not be written either
      room(50);
      await p.idle();
      expect([merged(p), p.returned(t.id)?.reason, existsSync(join(p.H, "handover", "no-room"))]).toEqual(ends === "in" ? [[t.id], undefined, false] : [[], "tests-failed", false]);
      if (ends === "in") expect([p.events("merged").length, p.events("done").length, p.events("failed"), statusOf(p, t.id)]).toEqual([1, 1, [], expect.stringContaining("DONE")]);
    });
  concurrent("the board, for a ticket that has come back: it says so once there is room, also when nothing else waits", async () => {
    const { p, refuse, room } = await refusing("own-back", board), [t, u] = [await p.worked({ "src/a.ts": "export const v = -1;\n" }), await p.worked({ "src/b.ts": "export const v = -1;\n" })];
    await together(p, [t.id, u.id], async () => {
      await p.until("the worker has its lock", () => !!p.worker());
      refuse(4096);
    });
    await p.until("both came back, and it cannot say so", () => !!p.returned(t.id) && !!p.returned(u.id) && /VixTab cannot write: \S+ had no room for a write/.test(p.log()));
    const worker = p.worker();
    await Bun.sleep(2500);
    expect([p.worker(), statusOf(p, t.id), statusOf(p, u.id), pausesGrow(p)]).toEqual([worker, expect.stringContaining("HANDED OVER"), expect.stringContaining("HANDED OVER"), true]);
    room(50);
    await p.idle();
    expect([statusOf(p, t.id), statusOf(p, u.id), p.events("failed").map((e) => e.id).sort(), existsSync(join(p.H, "handover", "no-room"))]).toEqual([expect.stringContaining("RETURNED"), expect.stringContaining("RETURNED"), [t.id, u.id].sort(), false]);
  });
});

concurrent("what a stopped worker has left of its wait: nobody waits once nothing is handed over, and a file of another version holds nobody up", async () => {
  const { p } = await on("left", 100), t = await p.worked({ "src/a.ts": "export const v = 2;\n" }), file = join(p.H, "handover", "no-room");
  const lack = { drive: "D:", at: p.H, low: 1, began: 9, batch: 9, left: 1, size: 0, since: new Date().toISOString(), need: 200 * G, tries: 1, what: "", tickets: [t.id], text: "no room on D: (1 free)", needs: "200G" };
  mkdirSync(join(p.H, "handover"), { recursive: true });
  writeFileSync(file, JSON.stringify(lack));
  expect((await p.vt(p.P, "doctor", "--brief")).out).not.toMatch(/waits for room/);
  writeFileSync(file, JSON.stringify({ ...lack, need: undefined, wants: "200G" }));
  await p.ok("ticket", "merge", t.id);
  expect([merged(p), existsSync(file)]).toEqual([[t.id], false]);
});

concurrent("vixtab cache run: its command writes where VixTab does, so the order and the bytes are its own, and what it leaves running goes on", async () => {
  const { p } = await on("cache-run", 100), file = join(p.dir, "out.txt"), left = join(p.dir, "left.txt"), fd = openSync(file, "w");
  const script = `for i in 1 2 3; do echo out $i; echo err $i >&2; done; printf 'caf\\351\\n'; (for i in 1 2 3; do echo tick; echo $i > "${left.replaceAll("\\", "/")}"; sleep 1; done) & echo started`;
  await Bun.spawn([process.execPath, cli, "cache", "run", "--name", "x", "--inputs", "src/**", "--", script], { cwd: p.P, env: p.env as Record<string, string>, stdout: fd, stderr: fd, stdin: "ignore" }).exited;
  closeSync(fd);
  expect(readFileSync(file, "latin1")).toContain("out 1\nerr 1\nout 2\nerr 2\nout 3\nerr 3\ncaf\u00e9\n");
  await p.until("what it left running has ended by itself", () => readFileSync(left, "utf8").trim() === "3");
});

concurrent("the quick tests before a hand-over: not handed over, and it says why; finish --push-branch: the branch is pushed, the reason is no-room", async () => {
  const test = (x: string) => `${uses}import { expect, test } from "bun:test";\nimport { v } from "../src/${x}.ts";\ntest("${x}", () => {\n${takes(`throw new Error("${SAYS}");`)}expect(v).toBeGreaterThan(0);\n});\n`;
  const { p, room, start } = await on("quick", 1, {}, { ...FILES, "test/a.test.ts": test("a") }), t = await p.worked({ "src/a.ts": "export const v = 2;\n" });
  start();
  const r = await p.vt(p.P, "ticket", "hand-over", t.id);
  expect([r.code !== 0, r.err, p.handed(t.id)]).toEqual([true, expect.stringMatching(/no room on \S+ \(4K free\)[^]*was not handed over: hand it over again once there is room/), null]);
  start();
  const f = await p.vt(p.P, "ticket", "finish", t.id, "--push-branch", "--json");
  expect([f.code !== 0, JSON.parse(f.out), p.events("failed").map((e) => e.reason)]).toEqual([true, expect.objectContaining({ no_room: true, branch_pushed: true }), ["no-room"]]);
  room(50);
  await p.ok("ticket", "merge", t.id);
  expect(merged(p)).toEqual([t.id]);
});

concurrent("less room than went during the last batch: status and doctor warn before the next one begins", async () => {
  const { p, room } = await on("before", 100), t = await p.worked({ "src/a.ts": "export const v = 2;\n" });
  p.hold("a");
  await together(p, [t.id]);
  await p.running("a");
  room(70); // 30 GB have gone while it ran
  p.go("a");
  await p.idle();
  expect((await p.ok("status")).out).toMatch(/room {7}(?!Warning).*70G free of 100G.*30G went during the last batch/);
  room(20);
  expect((await p.ok("status")).out).toMatch(/room {7}Warning: less room on \S+ than went during the last batch\. .*20G free/);
  expect(JSON.parse((await p.ok("status", "--json")).out).room.drives[0]).toMatchObject({ free: 20 * G, lastBatch: 30 * G });
});
