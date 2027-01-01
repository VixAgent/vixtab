// A full drive (no-room.test.ts), where what is known of it is not enough: what was refused once is tried again by itself, a red run on main that may have met one says nothing, and
// what somebody else has done meanwhile, in the ticket's worktree or on the board, stands.
import { describe, expect } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.ts";
import { driveOf, readLack } from "../src/core/room.ts";
import { readVerify } from "../src/core/verifystate.ts";
import { merged } from "./checkrepo.ts";
import { concurrent } from "./e2e.ts";
import { FILES, STEPS } from "./handrepo.ts";
import { G, SAYS, filter, first, leaves, refused, roomRepo, statusOf, together, waits } from "./roomrepo.ts";

const { root, on, refusing } = roomRepo("vixtab-no-room-again-");
const path = (f: string) => f.replaceAll("\\", "/"), bun = JSON.stringify(path(process.execPath));

concurrent("git is refused once, and there is room when VixTab looks: it goes on by itself, and nobody is told", async () => {
  const { p } = await on("once", 100), t = await p.worked({ "src/a.ts": "export const v = 2;\n" }), hook = join(p.P, ".git/hooks/pre-rebase"), once = path(join(root, "once.was"));
  mkdirSync(join(hook, ".."), { recursive: true });
  writeFileSync(hook, `#!/bin/sh\n[ -e '${once}' ] && exit 0\n: > '${once}'\necho 'error: unable to write file src/a.ts: No space left on device' >&2\nexit 1\n`);
  chmodSync(hook, 0o755);
  await p.past([{ "src/c.ts": "export const v = 3;\n" }, "main moves, so that git rebases"]);
  await together(p, [t.id]);
  await p.idle();
  expect([existsSync(once), merged(p), p.events("no-room"), p.events("failed")]).toEqual([true, [t.id], [], []]);
  expect(p.log()).toMatch(/\S+ had no room for a write \(100G free now\)/);
});

concurrent("main's own run is red while the drive is short, in words that nobody knows: that excuses nobody, and nothing of it is listed", async () => {
  const { p, start } = await on("unknown", 1, {}, { ...FILES, "test/b.test.ts": first("b", refused("the page could not be written")) });
  const [a, b] = [await p.worked({ "src/a.ts": "export const v = 2;\n" }), await p.worked({ "src/b.ts": "export const v = -1;\n" })];
  mkdirSync(join(p.H, "handover"), { recursive: true });
  writeFileSync(join(p.H, "handover", "room-took"), JSON.stringify([{ at: new Date().toISOString(), took: { [driveOf(p.H)!.name]: 3 * G } }])); // the leanest batch before took more than there is
  await together(p, [a.id, b.id], start);
  await p.idle();
  expect([merged(p), p.returned(b.id)?.reason, readVerify(loadConfig(p.P)).red]).toEqual([expect.not.arrayContaining([b.id]), "tests-failed", []]);
});

concurrent("the run that looks for a red's ticket meets a full drive in a step whose files nobody knows: the innocent ticket gets in, the broken one comes back", async () => {
  const say = (free: number) => leaves(free), build = `import { readFileSync, writeFileSync } from "node:fs";
if ((process.env.VIXTAB_TRAIN ?? "").split("\\n").filter(Boolean).length === 1 && /wt-merge$/.test(process.cwd())) {
  ${say(4096)}
  console.error("${SAYS}");
  await Bun.sleep(1500);
  ${say(100 * G)}
  process.exit(1);
}
process.exit(readFileSync("src/z.ts", "utf8").includes("broken") ? 1 : 0);
`;
  const { p } = await on("find", 100, { merge: { gateWorktree: true }, tests: { steps: [{ name: "build", run: `${bun} build.ts`, inputs: ["src/**", "build.ts"] }, STEPS.steps[0]], testFiles: [] } }, { ...FILES, "build.ts": build, "src/z.ts": "// fine\n" });
  const [a, b] = [await p.worked({ "src/a.ts": "export const v = 2;\n" }), await p.worked({ "src/z.ts": "// broken\n" })];
  await together(p, [a.id, b.id]);
  await p.idle();
  expect([merged(p), [a, b].map((t) => p.returned(t.id)?.reason)]).toEqual([[a.id], [undefined, "tests-failed"]]);
});

concurrent("nothing is known of the batches before, and the 2nd one in a row fills the drive, with a little less room than the first had: they are tested alone, and the one that fills it comes back once another is through", async () => {
  const { p, room } = await on("second", 100, {}, { ...FILES, "test/a.test.ts": first("a", `if (v === 2) { ${leaves(4096)} throw new Error("${SAYS}"); }`) });
  const [a, b] = [await p.worked({ "src/a.ts": "export const v = 2;\n" }), await p.worked({ "src/b.ts": "export const v = 2;\n" })], full = (n: number) => p.until(`the drive is full, ${n}`, () => p.events("no-room").length >= n);
  await together(p, [a.id, b.id], () => room(30)); // less than half of the drive: more may be what it takes
  await full(1);
  room(29);
  await p.until("tested alone", () => p.log().includes("next alone, after the others"));
  expect(p.log()).toMatch(/had 29G free when that began, and it is not known yet how much a batch takes/);
  await p.until("the drive is full once more", () => JSON.parse(readFileSync(join(root, "second.room"), "utf8")).free === 4096);
  // As a person who frees what can be freed, each time.
  for (; !p.returned(a.id) || !merged(p).length; await Bun.sleep(500)) if (JSON.parse(readFileSync(join(root, "second.room"), "utf8")).free === 4096) await Bun.sleep(1000), room(29);
  await p.idle();
  expect([merged(p), p.returned(a.id)?.message, p.returned(b.id)]).toEqual([[b.id], expect.stringMatching(/no batch before has taken more than .*: it takes all there is/), null]);
});

concurrent("nothing is known, and no ticket fits, with a little more room each time: tested alone they keep their places, wait for twice as much, and get in with that", async () => {
  const needs = (name: string) => first(name, `if (v === 2 && JSON.parse(readFileSync(process.env.VIXTAB_ROOM_FILE!, "utf8")).free < 2 * ${G}) { ${leaves(4096)} throw new Error("${SAYS}"); }`);
  const { p, disk, room } = await on("fit", 100, {}, { ...FILES, "test/a.test.ts": needs("a"), "test/b.test.ts": needs("b") });
  const [a, b] = [await p.worked({ "src/a.ts": "export const v = 2;\n" }), await p.worked({ "src/b.ts": "export const v = 2;\n" })];
  await together(p, [a.id, b.id], () => room(1));
  const free = () => JSON.parse(readFileSync(disk, "utf8")).free as number, need = () => readLack(loadConfig(p.P))?.need ?? 0;
  let gb = 1;
  for (; need() < 2 * gb * G || free() !== 4096 || !p.log().includes("next alone"); await Bun.sleep(500)) if (free() === 4096) await Bun.sleep(1500), need() < 2 * gb * G && room((gb += 0.01));
  expect([gb, merged(p), p.events("failed")]).toEqual([expect.closeTo(1.03), [], []]); // both, both, and each alone
  room(3);
  await p.idle();
  expect([merged(p), p.events("failed")]).toEqual([[a.id, b.id], []]);
});

for (const [free, tries] of [[60, "more than half of the drive"], [30, "less, and nothing is known"]] as const)
  concurrent(`the repository's own hook says no to a ticket, in the system's words, with ${tries}: the others get in, and it comes back with what git said`, async () => {
    const { p, start } = await on(`hook-${free}`, free), [a, b] = [await p.worked({ "src/a.ts": "export const v = 2;\n" }), await p.worked({ "src/b.ts": "export const v = 2;\n" })], hook = join(p.P, ".git/hooks/pre-push");
    mkdirSync(join(hook, ".."), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nread -r _ sha _\ngit show "$sha:src/a.ts" | grep -q 'v = 2' || exit 0\necho 'not ok 12 - the cache survives "No space left on device"' >&2\nexit 1\n`);
    chmodSync(hook, 0o755);
    await together(p, [a.id, b.id], start);
    await p.idle();
    expect([merged(p), p.returned(a.id)?.reason, p.returned(a.id)?.message]).toEqual([[b.id], "no-room", expect.stringMatching(/not ok 12 - the cache survives.*tested alone.*, as the time before\. NOT pushed/s)]);
  });

describe("what somebody else has done meanwhile stands", () => {
  concurrent("a file that the ticket's session writes while git is stopped half way in its worktree: it is kept, the ticket comes back, and it says which file", async () => {
    const { p, disk, room, start } = await on("session", 1, { merge: { gateWorktree: false } }, { ...FILES, ".gitattributes": "src/d.ts filter=drive\n" });
    const t = await p.worked({ "src/a.ts": "export const v = 2;\n" }), mine = join(t.W, "notes.txt");
    await filter(p, `if grep -q '"free":4096' '${path(disk)}'; then echo 'work of the session' > '${path(mine)}'; echo 'error: unable to write file src/d.ts: No space left on device' >&2; exit 1; fi`);
    await p.past([{ "src/c.ts": "export const v = 3;\n", "src/d.ts": "export const v = 3;\n" }, "2 files of main"]);
    start();
    await together(p, [t.id], () => writeFileSync(disk, JSON.stringify({ free: 4096, total: 100 * G })));
    await waits(p);
    room(50);
    await p.idle();
    expect([merged(p), p.returned(t.id)?.message, readFileSync(mine, "utf8")]).toEqual([[], expect.stringContaining("notes.txt"), "work of the session\n"]);
  });

  concurrent("a ticket came back while the board could not be written: it says so as soon as it can be, while the others still wait for room, and what is made of the ticket after that stays", async () => {
    // b's test needs 20 GB, and leaves 3: that is enough for the board.
    const needs = first("b", `if (v === 2 && JSON.parse(readFileSync(process.env.VIXTAB_ROOM_FILE!, "utf8")).free < 20 * ${G}) { ${leaves(3 * G)} throw new Error("${SAYS}"); }`);
    const { p, refuse, room } = await refusing("late", String.raw`\.vixtab[\\/]board[\\/]`, { merge: { gateWorktree: false } }, { ...FILES, "test/b.test.ts": needs });
    const [a, b] = [await p.worked({ "src/a.ts": "export const v = -1;\n" }), await p.worked({ "src/b.ts": "export const v = 2;\n" })];
    await together(p, [a.id, b.id], async () => {
      await p.until("the worker has its lock", () => !!p.worker());
      refuse(10 * G);
    });
    await p.until("a came back, and the others wait for b's room", () => !!p.returned(a.id) && p.events("no-room").some((e) => e.tickets?.includes(b.id)));
    await p.until("the board says so while they wait", () => /RETURNED/.test(statusOf(p, a.id) ?? ""));
    await p.ok("ticket", "claim", a.id, "--as", "S-other", "--takeover");
    const now = statusOf(p, a.id);
    room(90);
    await p.idle();
    expect([now, statusOf(p, a.id), merged(p)]).toEqual([expect.stringContaining("S-other"), now, [b.id]]);
  });
});
