// Whether a run met a full drive (src/core/room.ts), and when the merge worker goes on after one. What the system says of a drive is put in: no test fills a real one.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { changesIn, takeBack } from "../src/core/mainline.ts";
import { type NoRoom, NoRoomError, RoomWatch, type Space, type Took, driveOf, goesOn, hadEnough, inRow, lackOf, mayHave, ownLack, readTook, batchTook, readLack, saysFull, spaceOf, triesNow, writeLack, writesTo } from "../src/core/room.ts";
import { systemText } from "../src/platform/winjob.ts";

const dir = mkdtempSync(join(tmpdir(), "vixtab-room-")), WIN = process.platform === "win32", G = 1024 ** 3, M = 1024 ** 2;
const HERE = driveOf(dir)!.name, SAID = WIN ? "write failed: os error (os error 112)" : "write failed (os error 28)";
/** A run on a drive where so much is free, one value at each look: at its start, while it runs, then at each line and at its end; the last one stays. */
function ran(free: number[], lines: string[], o: { took?: number[]; main?: boolean } = {}) {
  let i = 0;
  const took: Took | undefined = o.took?.map((n) => ({ at: "", took: { [HERE]: n } }));
  const w = new RoomWatch([dir], { took, main: o.main, space: (): Space => ((n) => ({ free: n, total: 100 * G, none: !n, block: 4096 }))(free[Math.min(i++, free.length - 1)]) });
  for (let n = 2; n < free.length; n++) w.look();
  for (const l of lines) w.line(l);
  const met = w.met();
  w.end();
  return met;
}

describe("a red run met a full drive", () => {
  for (const [name, free, lines, o, full, short] of [
    ["the system's error, and less is left than went between 2 looks", [5 * G, 300 * M], [SAID], {}, true],
    ["slowly, down to the last MB", [5 * G, 3 * G, G, 90 * M, 40 * M], [SAID], {}, true],
    ["a build that has removed its files again before anybody looks: the leanest of the last batches took more than there ever was", [2 * G], [SAID], { took: [3 * G, 9 * G] }, true],
    ["not a block is left, and nothing says so (a linker that is killed)", [5 * G, 0], ["collect2: fatal error"], {}, true],
    ["not a block was free from the start, and nothing says so: it may be a drive that nobody writes to; main's run says nothing", [0], ["1 test failed: expected 3 to be 4"], {}, false, true],
    ["1 of the last batches took more than there ever was, another one nothing, as all was built: main's run says nothing", [2 * G], ["the page could not be written"], { took: [3 * G, 0] }, false, true],
    ["the same, and the system says so", [0], [SAID], {}, true],
    ["a test that only prints those words, with room on the drive", [50 * G], ["ENOSPC: no space left on device, write"], {}, false],
    ["the same, beside others that take some of it", [50 * G, 40 * G], ["ENOSPC: no space left on device, write"], { took: [3 * G] }, false],
    ["the same, in a run that takes 60 GB and leaves 40", Array.from({ length: 31 }, (_, i) => (100 - 2 * i) * G), ["ENOSPC: no space left on device, write"], { took: [3 * G] }, false],
    ["so many files are watched that the system refuses one more, which it calls ENOSPC too", [50 * G], ["Error: ENOSPC: System limit for number of file watchers reached, watch '/x'"], {}, false],
    ["little is left, and nothing says that this was too little: main's run says nothing then, as nobody knows all words for it", [5 * G, 300 * M], ["1 test failed: expected 3 to be 4"], { took: [3 * G] }, false, true],
    ["SQLite says it, on a drive that began with less than the leanest batch took", [G], ["SQLiteError: database or disk is full"], { took: [3 * G] }, true],
    ["the words stand in the source that a test runner shows around an error, on a drive that is short", [5 * G, 300 * M], ["12 |   throw new Error(\"ENOSPC: no space left on device\");"], {}, false, true],
    ["the same, with room", [50 * G], ["\x1b[2m   12 |\x1b[0m   throw new Error(\"ENOSPC: no space left on device\");", ">  7 | // No space left on device"], {}, false],
    ["in doubt, on a drive that was nearly full from its start and where no batch was measured yet: red", [300 * M], [SAID], {}, false],
  ] as const)
    test(`${full ? "yes" : "no"}: ${name}`, () => {
      const said = lines.some(saysFull), of = (main: boolean) => ran([...free], [...lines], { ...(o as { took?: number[] }), main }), what = (x: ReturnType<typeof of>) => x && [x.drive, x.began, x.left, x.size, !!x.doubt];
      // A run on main that only says so, or for which the drive was only short, says nothing: neither that main is red, nor that anybody has to wait for room.
      expect([false, true].map((main) => what(of(main)))).toEqual([full ? [HERE, free[0], free.at(-1)!, 100 * G, false] : null, full || said || short ? [HERE, free[0], free.at(-1)!, 100 * G, !full] : null]);
    });

  test("what ran beside a run that met one had no room either, whatever it says; what began after it did", () => {
    let free = 5 * G;
    const space = (): Space => ({ free, total: 100 * G, none: false, block: 4096 }), beside = new RoomWatch([dir], { space }), one = new RoomWatch([dir], { space });
    free = 100 * M;
    one.line(SAID);
    const later = new RoomWatch([dir], { space });
    expect([one.met(), beside.met(), later.met()].map((x) => !!x)).toEqual([true, true, false]);
    for (const w of [one, beside, later]) w.end();
  });

  test("a run is a part of its batch: what that has taken before was there for it", () => {
    let free = 10 * G;
    const o = { took: [{ at: "", took: { [HERE]: 9 * G } }], space: (): Space => ({ free, total: 100 * G, none: false, block: 4096 }) }, batch = new RoomWatch([dir], { ...o, batch: true });
    free = 3 * G;
    const run = new RoomWatch([dir], o);
    run.line(SAID);
    expect(run.met()).toBeNull();
    // On main it may have been others who took it, and then there was too little: such a run says nothing.
    const main = new RoomWatch([dir], { ...o, main: true });
    expect(main.met()).toMatchObject({ doubt: true, began: 3 * G });
    main.end();
    batch.end();
    expect(run.met()).toMatchObject({ began: 3 * G, batch: 3 * G }); // of no batch any more: it began with less than the leanest took
    run.end();
  });

  test("a batch begins when it has its slot: what went while it waited was not its doing, and was not there for it", () => {
    let free = 50 * G;
    const o = { took: [{ at: "", took: { [HERE]: 3 * G } }], space: (): Space => ({ free, total: 100 * G, none: !free, block: 4096 }) }, batch = new RoomWatch([dir], { ...o, batch: true });
    free = 0;
    batch.look();
    free = G;
    batch.begins();
    const run = new RoomWatch([dir], o);
    expect([batch.took(), run.met()]).toEqual([{ [HERE]: 0 }, null]);
    run.line(SAID);
    expect(run.met()).toMatchObject({ began: G, batch: G });
    run.end(), batch.end();
  });

  test("a drive that only the error names is looked at too", () => {
    const at = join(dir, "target"), w = new RoomWatch([], { took: [{ at: "", took: { [HERE]: 3 * G } }], space: () => ({ free: G, total: 9 * G, none: false, block: 4096 }) });
    mkdirSync(at);
    w.line(`error: ENOSPC: no space left on device, open '${join(at, "x.rlib")}'`);
    expect(w.met()?.drive).toBe(HERE);
    w.end();
  });

  test("the system's words, by number, by name, and in the language of this machine", () => {
    const own = WIN ? [112, 39].map(systemText) : ["No space left on device"];
    for (const l of [...own, SAID, "ENOSPC", "fatal: sha1 file write error: No space left on device", "There is not enough space on the disk.", "cp: no space on device", "Not enough disk space", "error: insufficient disk space for x.o", "database or disk is full", "LINK : fatal error LNK1180: insufficient disk space to complete link"]) expect([l, saysFull(l)]).toEqual([l, true]);
    for (const l of ["", "XENOSPCS", "no space in this name", "not enough space", "(os error 2)", `(os error ${WIN ? 28 : 112})`, "inotify_add_watch(7, /x) failed: No space left on device"]) expect([l, saysFull(l)]).toEqual([l, false]);
  });
});

test("the drive of a path, also of one that is not there yet; what is free on it is asked of the system", () => {
  expect([driveOf(join(dir, "not", "there"))?.name, driveOf(dirname(import.meta.dir))?.at === resolve(import.meta.dir, "/") || !WIN]).toEqual([HERE, true]);
  const s = spaceOf(dir)!;
  expect([s.free > 0, s.total > s.free, s.none, spaceOf(join(dir, "not-there"))]).toEqual([true, true, false, null]);
  expect(writesTo({ home: dir, env: { OUT_DIR: join(dir, "out"), NAME: "x" } }, join(dir, "wt"), { TEMP: join(dir, "tmp"), TMPDIR: join(dir, "tmp") })).toEqual(["wt", "", "tmp", "out"].map((x) => join(dir, x)));
  // Not 1 block is free on the drive of a folder that only a variable names: it may be a read-only image, with an SDK.
  const was = process.env.VIXTAB_ROOM_FILE, file = join(dir, "says.json");
  try {
    writeFileSync(file, JSON.stringify({ free: 0, total: 9 * G, none: true }));
    process.env.VIXTAB_ROOM_FILE = file;
    expect(writesTo({ home: dir, env: { SDK_ROOT: join(dir, "sdk") } }, join(dir, "wt"), { TEMP: join(dir, "tmp"), TMPDIR: join(dir, "tmp") })).toEqual(["wt", "", "tmp"].map((x) => join(dir, x)));
  } finally {
    if (was === undefined) delete process.env.VIXTAB_ROOM_FILE;
    else process.env.VIXTAB_ROOM_FILE = was;
  }
});

const met = (began: number, left: number, low = left, more: Partial<NoRoom> = {}) => new NoRoomError({ drive: HERE, at: dir, low, began, batch: began, left, size: 1000 * G, ...more }, "cargo build");
const batches = (...n: number[]): Took => n.map((x) => ({ at: "", took: { [HERE]: x * G } }));
test("the merge worker goes on once there is more than what was left: twice that, and twice what the try before had, so that few runs are made for it", () => {
  const has = (free: number): Space => ({ free, total: 100 * G, none: false, block: 4096 }), { block } = spaceOf(dir)!;
  const one = lackOf(met(5 * G, 300 * M), null, ["T-001"], []);
  expect([one.need, one.tries, goesOn(one, has(300 * M)), goesOn(one, has(500 * M)), goesOn(one, has(600 * M)), goesOn(one, { ...has(9 * G), none: true })]).toEqual([600 * M, 1, false, false, true, false]);
  const two = lackOf(met(600 * M, M), one, ["T-001"], []), three = lackOf(met(1200 * M, M), two, ["T-001"], []);
  expect([two, three].map((l) => [l.need, l.tries])).toEqual([[1200 * M, 2], [2400 * M, 3]]);
  // What the last batches took is known: no try with less than the leanest of them, and none waits for more than any of them took.
  expect([lackOf(met(5 * G, 300 * M), null, [], batches(8, 3, 4)), lackOf(met(7 * G, 300 * M), one, [], batches(8, 3, 4))].map((l) => l.need)).toEqual([3 * G, 8 * G]);
  // One that had nothing had 1 block: so there is an end to tries that find nothing. And when the drive cannot be asked, a try says what is the matter.
  const none = lackOf(met(0, 0), null, [], []), none2 = lackOf(met(0, 0), none, [], []);
  expect([[none, none2].map((l) => l.need), goesOn(none, has(2 * block - 1)), goesOn(none, has(2 * block)), goesOn({ ...one, at: join(dir, "not-there") })]).toEqual([[2 * block, 4 * block], false, true, true]);
  expect(met(G, 312 * M).message).toBe(`Tests did not finish: no room on ${HERE} (312M free) — cargo build`);
});

test("a batch that had room enough and fills the drive all the same: nobody waits for more than the drive was short of", () => {
  // As much as any of the last batches took. While none is known, as much is free now as it has left there: it may have been enough.
  expect([met(8 * G, 0), met(7 * G, 0)].map((e) => hadEnough(e.room, batches(8, 3, 4)))).toEqual([true, false]);
  expect([met(100 * G, 99 * G, 0), met(100 * G, 60 * G, 0), met(100 * G, 40 * G, 0), met(5 * G, 300 * M)].map((e) => [hadEnough(e.room, []), mayHave(e.room, [], false)])).toEqual([[false, true], [false, true], [false, false], [false, false]]);
  // More than half of the drive was free: nobody can have twice as much. And nobody waits for more than it holds.
  expect([[5 * G, 9 * G], [5 * G, 10 * G], [0, G]].map(([n, size]) => hadEnough(met(n, 0, 0, { size }).room, []))).toEqual([true, false, false]);
  expect(lackOf(met(47 * M, 0, 0, { size: 48 * M }), lackOf(met(40 * M, 0, 0, { size: 48 * M }), null, [], []), [], batches(1)).need).toBe(48 * M);
  // Full a 2nd time in a row, whatever it began with: it may have been enough too, while nothing is known of any batch. The next one that is tested alone need not wait for twice as much, and the others not for what the one left that is found.
  const git = { git: true } as const, was = lackOf(met(30 * G, 4096), null, [], []), wasGit = lackOf(met(30 * G, 0, 0, git), null, [], []), again = (o: Partial<NoRoom> = {}) => met(40 * G, 4096, 4096, o);
  expect([[29 * G, was], [31 * G, was], [31 * G, null], [31 * G, wasGit]].map(([n, l]) => inRow(met(n as number, 0).room, l as typeof was))).toEqual([true, true, false, false]);
  expect([inRow(again(git).room, wasGit), inRow(again(git).room, was), inRow(again().room, { ...was, own: true }), inRow(again().room, { ...was, doubt: true })]).toEqual([true, false, false, false]);
  expect([mayHave(again(git).room, [], true), mayHave(again().room, [], true), mayHave(again({ own: true }).room, [], true), mayHave(again().room, batches(50), true)]).toEqual([true, true, false, false]);
  expect([lackOf(again(), was, [], []), lackOf(again({ next: true }), was, [], []), lackOf(again({ found: true, next: true }), was, [], []), lackOf(again({ found: true }), was, [], batches(3, 2))].map((l) => l.need)).toEqual([80 * G, 8192, 1, 2 * G]);
  // A run on main that only said so: nobody waits.
  const doubt = met(G, G, G, { doubt: true });
  expect([hadEnough(doubt.room, batches(8)), goesOn(lackOf(doubt, null, [], batches(8)), { free: G, none: false }), doubt.message]).toEqual([true, true, `Tests did not finish: ${HERE} may have been full (1.0G free) — cargo build`]);
  // It has given all back: no wait for twice of what the drive has, now or the next time.
  const one = lackOf(met(100 * G, 99 * G, 4096, { next: true }), null, [], []), two = lackOf(met(99 * G, 98 * G, 4096, { next: true }), one, [], []);
  expect([one, two].map((l) => [l.need, goesOn(l, { free: 98 * G, none: false })])).toEqual([[8192, true], [8192, true]]);
});

test("VixTab cannot write a file of its own: the system's error is proof there, wherever it stands; the words of somebody else are not", () => {
  const e = Object.assign(new Error("ENOSPC: no space left on device, open"), { code: "ENOSPC" }), at = join(dir, "locks"), lock = Object.assign(new Error(`the lock x cannot be taken: ${join(at, "x.lock")}`), { cause: e });
  mkdirSync(at);
  expect([ownLack(e, dir), ownLack(lock, "")].map((x) => x && [x.room.drive, x.room.own, x.message.startsWith(`VixTab cannot write: ${HERE} had no room for a write (`)])).toEqual([[HERE, true, true], [HERE, true, true]]);
  expect([ownLack(new Error(`remote: fatal: write error: ${e.message}`), dir), ownLack("ENOSPC", dir), ownLack(Object.assign(new Error("x"), { code: "EACCES" }), dir)]).toEqual([null, null, null]);
  // 1 block is enough for it, whatever the batches took; and nobody is tested alone for it.
  const own = met(4096, 4096, 4096, { own: true }), w = new RoomWatch([dir]);
  expect([hadEnough(own.room, []), hadEnough(own.room, batches(1)), lackOf(own, null, [], batches(8, 9)).need]).toEqual([false, false, spaceOf(dir)!.block]);
  expect([w.failed(lock, "x")?.room.own, w.failed(new Error(`git push: ${e.message}`), "x")]).toEqual([true, null]);
  w.end();
});

test("a git of VixTab says that the drive is full: that is proof by itself, but not what the remote says of its own drives, nor what a hook or a test prints", () => {
  const says = (text: string) => {
    const w = new RoomWatch([dir]), e = w.failed(new Error(text), "The merge did not finish");
    w.end();
    return e && [e.room.drive, !!e.room.doubt, !!e.room.own, e.message.split(" — ")[1].slice(0, 12)];
  };
  // It needs next to nothing, and nobody knows what was free in that moment: a while has to pass, longer each time, or twice as much has to be free as after any of the tries. So nobody waits for ever.
  const git = (n: number, size = 100 * G) => met(n, n, n, { git: true, size }), { block } = spaceOf(dir)!, at = (free: number): Space => ({ free, total: 100 * G, none: free < block, block });
  for (const o of [{ git: true }, { own: true }] as const) {
    const t = Date.now(), one = lackOf(met(60 * G, 60 * G, 60 * G, { size: 100 * G, ...o }), null, [], batches(8)), begun = { ...one, since: new Date(t - 8000).toISOString() }, two = lackOf(met(40 * G, 40 * G, 40 * G, { size: 100 * G, ...o }), begun, [], []);
    expect([one.need, one.needs, one.brief, goesOn(one, at(60 * G), t), goesOn(one, at(60 * G), one.until!), goesOn(one, at(0), one.until!), goesOn(one, at(120 * G), t)]).toEqual([block, "", true, false, true, false, true]);
    expect([two.since, two.tries, two.seen, two.brief, Math.round((one.until! - t) / 1000), Math.round((two.until! - t) / 1000)]).toEqual([begun.since, 2, 60 * G, undefined, 1, 8]);
  }
  // What a try had, and was refused with, is not more than it had; nor are 1 or 2 blocks that come and go.
  const none = lackOf(git(0), null, [], []), free = spaceOf(dir)!.free;
  expect([goesOn(none, at(block), 0), goesOn(none, at(2 * block), 0), triesNow(none), none.seen! >= Math.min(free, spaceOf(dir)!.free) / 2, goesOn(none, at(1.5 * none.seen!), 0), triesNow(none)]).toEqual([false, true, expect.stringContaining("again: goes on"), true, false, null]);
  expect([lackOf(git(4096), null, [], []).brief, lackOf(git(4096), lackOf(met(G, 0), null, [], []), [], []).tries]).toEqual([4096 >= 2 * block || undefined, 1]); // hardly any room; and one for room was another wait
  expect([hadEnough(git(4096).room, []), hadEnough(git(4 * G).room, batches(3)), hadEnough(git(60 * G).room, [])]).toEqual([false, true, true]);
  const index = "fatal: sha1 file '.git/index.lock' write error. Out of diskspace", yes = [HERE, false, false, "git checkout"];
  expect([`git checkout -q --detach 1 (in ${dir}) failed:\n${index}`, `git checkout -q --detach 1 (in ${dir}) failed:\nerror: pathspec`, index].map(says)).toEqual([yes, null, null]);
  expect(["error: cannot open '.git/FETCH_HEAD': No space left on device", "remote: fatal: write error: No space left on device"].map((l) => says(`git fetch -q origin failed — exit 1: ${l}\n  (in ${dir}) git said:\n  ${l}`)?.[0])).toEqual([HERE, undefined]);
  // A remote that is a folder of this machine has its drive, but not what a hook there prints.
  const push = (to: string, why: string) => says(`git push -q origin 1:refs/heads/main failed — exit 1: remote: fatal: unable to write loose object file: No space left on device\n  (in ${dir}) git said:\n  To ${to}\n   ! [remote rejected] 1 -> main (${why})`)?.[0];
  expect([push(dir, "unpacker error"), push(`file://${WIN ? "/" : ""}${dir}`, "unpacker error"), push("git@example.com:x/y.git", "unpacker error"), push(dir, "pre-receive hook declined")]).toEqual([HERE, HERE, undefined, undefined]);
});

test("what git has left half done in a worktree is taken back, also a rebase in its middle; nothing is once somebody has worked there, and it says which file", () => {
  const W = join(dir, "half"), git = (...a: string[]) => Bun.spawnSync(["git", "-C", W, "-c", "user.name=x", "-c", "user.email=x@example.invalid", "-c", "commit.gpgsign=false", ...a], { stderr: "ignore" }), put = (f: string, t: string) => writeFileSync(join(W, f), t);
  mkdirSync(W);
  git("init", "-q", "-b", "main");
  put("a.txt", "1\n"), put("b.txt", "1\n"), put("same.txt", "1\n");
  git("add", "."), git("commit", "-qm", "1"), git("checkout", "-q", "-b", "t");
  put("b.txt", "t\n");
  git("commit", "-qam", "t"), git("checkout", "-q", "main");
  put("a.txt", "two\n"), put("b.txt", "2\n"), put("new file.txt", "new\n"), git("add", ".");
  git("commit", "-qam", "2"), git("checkout", "-q", "t");
  const theirs = (...f: string[]) => ({ theirs: expect.stringContaining(`half way, and ${f.join(", ")} changed meanwhile`) });
  expect([changesIn(W), takeBack(W, "t", "main", [])]).toEqual([[], {}]);
  git("rebase", "-q", "main"); // stops at b.txt
  put("a.txt", ""), put("new file.txt", "n"), put("mine.txt", "m"); // cut short, and one that neither commit has
  const left = changesIn(W), names = (xs: string[]) => xs.map((x) => x.split("\0")[0]);
  expect(names(left)).toEqual([" M a.txt", "UU b.txt", " M new file.txt", "?? mine.txt"]);
  put("a.txt", "somebody's");
  expect([takeBack(W, "t", "main", left), names(changesIn(W))]).toEqual([theirs("a.txt"), names(left)]);
  const lock = join(W, ".git", "index.lock");
  put("a.txt", ""), put("same.txt", "somebody's"); // before git was seen to have stopped: neither commit changes it
  expect([takeBack(W, "t", "main", changesIn(W)), readFileSync(join(W, "same.txt"), "utf8"), existsSync(join(W, ".git", "rebase-merge"))]).toEqual([theirs("same.txt"), "somebody's", true]);
  put("same.txt", "1\n");
  put("a.txt", "1\nof both\n"); // as git writes what comes of both sides: neither has it, and it is git's also when git could not take it back at once
  writeFileSync(lock, "");
  expect([takeBack(W, "t", "main", changesIn(W)).why, existsSync(join(W, ".git", "rebase-merge"))]).toEqual([expect.stringContaining("index.lock"), true]);
  rmSync(lock);
  expect([takeBack(W, "t", "main", changesIn(W)), names(changesIn(W)), readFileSync(join(W, ".git", "HEAD"), "utf8"), existsSync(join(W, ".git", "rebase-merge"))]).toEqual([{}, ["?? mine.txt"], "ref: refs/heads/t\n", false]);
  // Stopped in a checkout: git's index says nothing of the files that only the other commit has. It cannot be done yet: what git says; and what is there then can be taken back later.
  put("a.txt", "tw"), put("new file.txt", "n");
  expect(names(changesIn(W))).toEqual([" M a.txt", "?? mine.txt", "?? new file.txt"]);
  // Saved in that moment, one that both commits have, each in its way: what neither says is somebody's.
  for (const [f, was] of [["a.txt", "tw"], ["new file.txt", "n"]]) {
    put(f, "somebody's");
    expect([takeBack(W, "t", "main", changesIn(W)), readFileSync(join(W, f), "utf8")]).toEqual([theirs(f), "somebody's"]);
    put(f, was);
  }
  writeFileSync(lock, "");
  expect(takeBack(W, "t", "main", changesIn(W)).why).toMatch(/^git checkout --force t \(in .*\) failed:\n[\s\S]*index\.lock/);
  rmSync(lock);
  expect([takeBack(W, "t", "main", changesIn(W)), names(changesIn(W)), readFileSync(join(W, "a.txt"), "utf8").trim()]).toEqual([{}, ["?? mine.txt"], "1"]);
});

test("what it waits for and what the last batches took is kept; a file that says nothing is none", () => {
  const c = { home: join(dir, "home") };
  expect([readLack(c), readTook(c)]).toEqual([null, []]);
  for (let n = 1; n <= 7; n++) batchTook(c, { [HERE]: n });
  expect(readTook(c).map((x) => x.took[HERE])).toEqual([3, 4, 5, 6, 7]);
  const lack = lackOf(new NoRoomError({ drive: HERE, at: dir, low: 1, began: 9, batch: 9, left: 1, size: 99 }), null, ["T-001"], []);
  writeLack(c, lack);
  expect(readLack(c)).toEqual(lack);
  // Cut off, or of another version that says something else.
  for (const x of ["", "{", JSON.stringify({ ...lack, need: undefined, wants: 4096 }), JSON.stringify({ ...lack, tickets: "T-001" })]) {
    writeFileSync(join(c.home, "handover", "no-room"), x);
    expect(readLack(c)).toBeNull();
  }
  writeLack(c, null);
  writeFileSync(join(c.home, "handover", "room-took"), "{");
  expect([existsSync(join(c.home, "handover", "no-room")), readLack(c), readTook(c)]).toEqual([false, null, []]);
});

// A drive of its own, 4 MB in memory: on Linux whoever may have a mount table of its own needs no rights for that.
const OWN = process.platform === "linux" && Bun.spawnSync(["unshare", "-rm", "mount", "-t", "tmpfs", "-o", "size=4m", "x", dir], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
test.skipIf(!OWN)("a real drive that is full, with the system's own words, and a command that is red beside it on one that is not; git says there what has changed", () => {
  const at = join(dir, "small"), run = join(import.meta.dir, "../src/core/run.ts"), script = join(dir, "fills.ts");
  mkdirSync(at);
  writeFileSync(script, `import { appendFileSync } from "node:fs";
import { git, runBounded, shellCommand } from ${JSON.stringify(run)};
const at = ${JSON.stringify(at)}, out = [];
const run = async (cmd, main) => out.push((await runBounded(shellCommand(cmd), at, process.env, true, 60_000, {}, undefined, { room: { paths: [at], took: [], main } })).noRoom);
await run("echo 'No space left on device'; exit 1", false);
await run("echo 'No space left on device' >&2; exit 1", true);
git(at, "init", "-q");
appendFileSync(at + "/f", "1");
git(at, "add", "f");
await run("cat /dev/zero > x", false);
const s = git(at, "status", "--porcelain");
console.log(JSON.stringify([...out, [s.code, s.out]]));
`);
  const r = Bun.spawnSync(["unshare", "-rm", "sh", "-c", `mount -t tmpfs -o size=4m x "$0" && exec "$1" "$2"`, at, process.execPath, script], { stderr: "pipe" });
  expect([r.exitCode, r.exitCode ? r.stderr.toString() : ""]).toEqual([0, ""]);
  expect(JSON.parse(r.stdout.toString())).toEqual([null, { drive: at, at, low: 4 * M, began: 4 * M, batch: 4 * M, left: 4 * M, size: 4 * M, doubt: true, main: true }, { drive: at, at, low: 0, began: expect.any(Number), batch: expect.any(Number), left: 0, size: 4 * M }, [0, "A  f\n?? x\n"]]);
});
