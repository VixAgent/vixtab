// Shared state under stalls: a lock is never held twice when a taker or a remover stalls, a lock whose owner cannot be read is
// never removed, a progress record written by a reused pid survives the removal of the record before it, two writers that both
// find a log full do not lose its history, and temporary files do not pile up. The stalls are injected through the modules'
// test seams (lockHooks, progressHooks, logHooks): nothing here depends on timing.
import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { Locks, lockHooks } from "../src/core/locks.ts";
import { appendLine, logHooks, rotatedFile } from "../src/core/phaselog.ts";
import { progressDir, progressHooks, readProgress } from "../src/core/progress.ts";
import { emitEvent } from "../src/core/events.ts";
import { VixError, fileHooks, native, writeAtomic } from "../src/core/util.ts";
import { platform } from "../src/platform/index.ts";
import { LIMIT } from "./wait.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `vixtab-${p}-`));
async function deadPid(): Promise<number> {
  const p = Bun.spawn([process.execPath, "-e", ""]);
  await p.exited;
  return p.pid;
}
/** Make a path look `s` seconds old. */
const age = (p: string, s: number) => utimesSync(p, new Date(Date.now() - s * 1000), new Date(Date.now() - s * 1000));
/** Longer ago (s) than a lock that names nobody is left to its taker, and since the machine was started: before that every writer is gone. */
const LONG = () => Math.min(3600, (10 + uptime()) / 2);

afterEach(() => {
  delete lockHooks.created;
  delete lockHooks.beforeRemove;
  delete lockHooks.write;
  delete lockHooks.link;
  delete progressHooks.beforeRemove;
  delete logHooks.beforeRotate;
});

describe("locks: a stalled taker or remover never makes two holders", () => {
  /** A lock whose owner is dead. */
  const deadLock = async (L: Locks, name: string) => {
    mkdirSync(L.path(name), { recursive: true });
    writeFileSync(join(L.path(name), "owner.json"), JSON.stringify({ pid: await deadPid(), host: hostname(), at: new Date().toISOString(), note: "dead" }));
  };

  test("a taker that stalls after making the lock folder backs off when another one put its owner in", () => {
    const L = new Locks(tmp("locks"));
    let B: (() => void) | null = null;
    lockHooks.created = (dir) => {
      delete lockHooks.created; // once: A stalls here; B's own take goes straight through
      expect(L.tryTake("x", "too early")).toBeNull(); // a folder without an owner is left to its taker at first
      age(dir, 20);
      B = L.tryTake("x", "B");
    };
    expect(L.tryTake("x", "A")).toBeNull();
    expect(B).not.toBeNull();
    expect(L.owner("x")?.note).toBe("B");
    B!();
    expect(readdirSync(L.dir)).toEqual([]);
  });

  test("while a remover stalls nobody else removes or takes the lock; then it is the remover's", async () => {
    const L = new Locks(tmp("locks"));
    await deadLock(L, "x");
    await deadLock(L, "y");
    let stalls = 0;
    lockHooks.beforeRemove = () => {
      stalls++;
      age(`${L.path("x")}.fix`, 3600); // however long it stalls
      expect(L.tryTake("x", "C")).toBeNull();
      expect(L.owner("x")?.note).toBe("dead");
    };
    const R = L.tryTake("x", "R");
    expect([stalls, L.owner("x")?.note]).toEqual([1, "R"]);
    expect(L.tryTake("x", "C")).toBeNull();
    R!();
    expect(readdirSync(L.dir).filter((n) => n.startsWith("x."))).toEqual([]);
  });

  test("a remover that is killed in the middle leaves the way free", async () => {
    const L = new Locks(tmp("locks"));
    await deadLock(L, "x");
    const code = `const { Locks, lockHooks } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/locks.ts"))});
lockHooks.beforeRemove = () => { console.log("stalls"); Bun.sleepSync(60_000); };
new Locks(process.argv.at(-1)).tryTake("x", "killed");`;
    const p = Bun.spawn([process.execPath, "-e", code, L.dir], { stdout: "pipe" });
    await p.stdout.getReader().read();
    expect(L.tryTake("x", "me")).toBeNull();
    p.kill("SIGKILL");
    await p.exited;
    age(`${L.path("x")}.fix`, 6); // the older vixtab's own guard goes by age
    let r: (() => void) | null = null;
    for (const end = Date.now() + 10_000; !r && Date.now() < end; await Bun.sleep(50)) r = L.tryTake("x", "me");
    expect(L.owner("x")?.note).toBe("me");
    r!();
  }, LIMIT);

  const full = () => {
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  };
  const noLinks = () => {
    throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
  };

  for (const [where, link] of [["", undefined], [" (a drive without hard links)", noLinks]] as const)
    test(`a lock whose owner cannot be written is not taken: the error says why, nothing is left, the next caller gets it${where}`, () => {
      const L = new Locks(tmp("locks"));
      let wrote: string[] = [];
      lockHooks.link = link;
      lockHooks.write = (file) => {
        expect(readFileSync(file, "utf8")).toBe(""); // it is there, without a word in it: what a full drive leaves
        wrote.push(file);
        if (wrote.length === (link ? 2 : 1)) full(); // without hard links the file next to the folder goes in, the owner's own does not
      };
      let said: any;
      try {
        L.tryTake("x", "me");
      } catch (e) {
        said = e;
      }
      expect([said?.message, said?.cause?.code]).toEqual([`the lock x cannot be taken in ${native(L.dir)}: ENOSPC: no space left on device, write`, "ENOSPC"]);
      expect([wrote.length, readdirSync(L.dir)]).toEqual([link ? 2 : 1, []]);
      const r = L.tryTake("x", "me")!;
      expect(L.owner("x")?.note).toBe("me");
      r();
      // The folder of another taker, which never put its owner in, is not this one's to remove.
      mkdirSync(L.path("x"));
      age(L.path("x"), 20);
      wrote = [];
      expect(() => L.tryTake("x", "me")).toThrow(/ENOSPC/);
      expect([readdirSync(L.dir), readdirSync(L.path("x"))]).toEqual([["x.lock"], []]);
    });

  test("a lock and a place in line whose folder cannot be made: the same words, no stack trace", () => {
    const at = join(tmp("locks"), "locks"), L = new Locks(at);
    writeFileSync(at, ""); // a file where the folder of the locks goes
    for (const f of [() => L.tryTake("x"), () => L.standInLine("x")]) expect(f).toThrow(VixError);
    for (const f of [() => L.tryTake("x"), () => L.standInLine("x")]) expect(f).toThrow(`the lock x cannot be taken in ${native(at)}: E`);
  });

  test("a refusal that passes (Windows: another program has the file open) is tried again; what a holder tells of itself, or a line that cannot be listed, has the lock's name in its error", () => {
    const L = new Locks(tmp("locks"));
    let refused = 0;
    lockHooks.write = () => {
      if (refused++ < 2) throw Object.assign(new Error("EBUSY: resource busy or locked, write"), { code: "EBUSY" });
    };
    const hold = L.tryTake("x", "me")!;
    expect([refused, L.owner("x")?.note, readdirSync(L.dir)]).toEqual([3, "me", ["x.lock"]]);
    const rename = fileHooks.rename;
    fileHooks.rename = full;
    try {
      expect(() => hold.tell({ note: "more" })).toThrow(`the lock x cannot be taken in ${native(L.dir)}: ENOSPC`);
    } finally {
      fileHooks.rename = rename;
    }
    expect(L.owner("x")?.note).toBe("me");
    hold();
    writeFileSync(L.queueDir("x"), ""); // a file where the folder of the line goes
    expect(() => L.waiters("x")).toThrow(`the lock x cannot be taken in ${native(L.dir)}: E`);
  });

  test("a drive that says only when the file is closed that it had no room: nothing is left there either", async () => {
    const L = new Locks(tmp("locks"));
    // In a process of its own: whoever mocks node:fs does so for every test file that runs in the same one.
    const code = `const { mock } = await import("bun:test"), real = { ...(await import("node:fs")) }, dir = process.argv.at(-1);
let left = 0;
mock.module("node:fs", () => ({ ...real, closeSync: (fd) => { real.closeSync(fd); if (left && !--left) throw Object.assign(new Error("ENOSPC: no space left on device, close"), { code: "ENOSPC" }); } }));
const { Locks, lockHooks } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/locks.ts"))}), L = new Locks(dir), said = [];
for (const bare of [false, true]) {
  if (bare) lockHooks.link = () => { throw Object.assign(new Error("no links"), { code: "EPERM" }); };
  left = bare ? 2 : 1; // the file next to the folder, or the owner's own
  try { said.push(!!L.tryTake("x")); } catch (e) { said.push(e.cause?.code); }
  said.push(real.readdirSync(dir).length, !!L.tryTake("x")?.() );
}
console.log(JSON.stringify(said));`;
    const p = Bun.spawn([process.execPath, "-e", code, L.dir], { stdout: "pipe", stderr: "inherit" });
    expect(JSON.parse(await new Response(p.stdout).text())).toEqual(["ENOSPC", 0, false, "ENOSPC", 0, false]);
    expect(readdirSync(L.dir)).toEqual([]);
  }, LIMIT);

  test("a clock that was set back since does not keep a lock that names nobody", () => {
    const L = new Locks(tmp("locks")), d = L.path("x"), file = join(d, "owner.json");
    for (const own of [true, false]) {
      mkdirSync(d);
      if (own) writeFileSync(file, "");
      const at = (s: number) => [d, ...(own ? [file] : [])].forEach((p) => age(p, s));
      at(-5);
      expect(L.tryTake("x", "me")).toBeNull();
      at(-3600);
      L.tryTake("x", "me")!();
    }
  });

  test("a full drive costs an event, not the wait for its lock, and not the next event", () => {
    const home = tmp("events"), h = { home, locks: join(home, "locks") }, t0 = Date.now();
    lockHooks.write = full;
    expect(emitEvent(h, "claimed", "T-001")).toBeNull();
    delete lockHooks.write;
    expect(emitEvent(h, "claimed", "T-002")).toMatchObject({ seq: 1, id: "T-002" });
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  test("an owner.json that names nobody is left to its writer for 10 s, whatever the system says of it, then held while a process has it open for writing", () => {
    const L = new Locks(tmp("locks"));
    const d = L.path("x"), file = join(d, "owner.json");
    for (const text of ["", '{"pid": 12', "null", "\0\0\0\0"]) {
      mkdirSync(d, { recursive: true });
      writeFileSync(file, text);
      age(d, LONG());
      // Linux shows a new file a moment before it counts the process that is making it: nobody writes it, by what it says.
      expect([platform.nobodyWrites(file), L.tryTake("x", "me"), L.unreadable("x")]).toEqual([true, null, "held"]);
      age(file, LONG());
      const writer = openSync(file, "r+");
      expect([L.tryTake("x", "me"), readFileSync(file, "utf8"), L.unreadable("x")]).toEqual([null, text, "held"]);
      closeSync(writer);
      const reader = openSync(file, "r"); // whoever only reads it is no writer
      expect(L.unreadable("x")).toBe("left");
      const r = L.tryTake("x", "me")!;
      closeSync(reader);
      expect([L.owner("x")?.note, L.unreadable("x")]).toEqual(["me", null]);
      r();
    }
    expect(readdirSync(L.dir).filter((n) => n.startsWith("x."))).toEqual([]);
    mkdirSync(d);
    expect(L.tryTake("x", "me")).toBeNull();
    age(d, 20);
    const r = L.tryTake("x", "me")!;
    expect(L.owner("x")?.note).toBe("me");
    r();
  });

  test("where the system cannot say who writes, an owner.json that names nobody is held until the machine has started again", () => {
    const L = new Locks(tmp("locks")), file = join(L.path("x"), "owner.json"), asked = platform.nobodyWrites;
    mkdirSync(L.path("x"), { recursive: true });
    writeFileSync(file, "");
    age(file, LONG());
    platform.nobodyWrites = () => false;
    try {
      expect(L.tryTake("x", "me")).toBeNull();
      age(file, uptime() + 60);
      L.tryTake("x", "me")!();
    } finally {
      platform.nobodyWrites = asked;
    }
  });

  test("an owner that is written between the 2 looks at it keeps its lock", () => {
    const L = new Locks(tmp("locks")), file = join(L.path("x"), "owner.json"), asked = platform.nobodyWrites;
    mkdirSync(L.path("x"), { recursive: true });
    writeFileSync(file, "");
    age(file, LONG());
    platform.nobodyWrites = (f) => {
      writeFileSync(file, JSON.stringify({ pid: process.pid, host: hostname(), at: "", note: "late" })); // its writer was at the last word
      return asked(f);
    };
    try {
      expect(L.tryTake("x", "me")).toBeNull();
    } finally {
      platform.nobodyWrites = asked;
    }
    expect(L.owner("x")?.note).toBe("late");
  });

  /** A process that takes x and is slow at it: it says "writes" when its owner.json is there and empty, goes on at a line on stdin, says what it got, lets go at the next line. */
  const slow = (how: string, dir: string) => {
    const code = `const fs = require("node:fs"), { join } = require("node:path"), dir = process.argv.at(-1), lines = console[Symbol.asyncIterator]();
${how}
console.log("got " + !!got); await lines.next(); got?.(); process.exit(0);`;
    const p = Bun.spawn([process.execPath, "-e", code, dir], { stdin: "pipe", stdout: "pipe", stderr: "inherit" }), out = p.stdout.getReader();
    const next = () => (p.stdin.write("\n"), p.stdin.flush());
    return { p, next, said: async () => new TextDecoder().decode((await out.read()).value).trim() };
  };
  const SLOW_NEW = `const { Locks, lockHooks } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/locks.ts"))}), wait = new Int32Array(new SharedArrayBuffer(4));
lockHooks.link = () => { throw Object.assign(new Error("no links"), { code: "EPERM" }); };
lockHooks.write = (file) => { if (file.endsWith("owner.json")) { console.log("writes"); fs.readSync(0, Buffer.alloc(1)); } };
const got = new Locks(dir).tryTake("x", "slow");`;
  const SLOW_OLD = `fs.mkdirSync(join(dir, "x.lock"));
const fd = fs.openSync(join(dir, "x.lock", "owner.json"), "w");
console.log("writes"); fs.readSync(0, Buffer.alloc(1));
fs.writeSync(fd, JSON.stringify({ pid: process.pid, host: require("node:os").hostname(), at: "", note: "slow" })); fs.closeSync(fd);
const got = () => fs.rmSync(join(dir, "x.lock"), { recursive: true });`;
  for (const [what, how] of [["this vixtab, on a drive without hard links", SLOW_NEW], ["an older one", SLOW_OLD]] as const)
    test(`a taker that is slow to write its owner keeps the lock, however long it takes; one that ends there does not (${what})`, async () => {
      const L = new Locks(tmp("locks")), d = L.path("x"), a = slow(how, L.dir);
      const old = () => [d, join(d, "owner.json")].forEach((p) => age(p, LONG()));
      expect(await a.said()).toBe("writes");
      old();
      expect([L.tryTake("x", "me"), L.unreadable("x")]).toEqual([null, "held"]);
      a.next();
      expect(await a.said()).toBe("got true");
      expect([L.tryTake("x", "me"), L.owner("x")?.note]).toEqual([null, "slow"]);
      a.next();
      await a.p.exited;
      L.tryTake("x", "me")!();
      const b = slow(how, L.dir);
      expect(await b.said()).toBe("writes");
      old();
      expect(L.tryTake("x", "me")).toBeNull();
      b.p.kill("SIGKILL");
      await b.p.exited;
      const r = L.tryTake("x", "me")!;
      expect(L.owner("x")?.note).toBe("me");
      r();
    }, LIMIT);

  test("a taken lock holds its owner and nothing else; release leaves another one's lock alone", () => {
    const L = new Locks(tmp("locks"));
    const r = L.tryTake("x", "mine")!;
    expect([readdirSync(L.dir), readdirSync(L.path("x"))]).toEqual([["x.lock"], ["owner.json"]]);
    expect(L.owner("x")).toMatchObject({ pid: process.pid, note: "mine" });
    writeFileSync(join(L.path("x"), "owner.json"), JSON.stringify({ pid: process.pid, host: hostname(), at: "2026-01-01T00:00:00.000Z", note: "other" }));
    r();
    expect(L.owner("x")?.note).toBe("other");
  });

  test("a release frees the lock while somebody reads its owner.json", () => {
    const L = new Locks(tmp("locks")), first = L.tryTake("x", "first")!, fd = openSync(join(L.path("x"), "owner.json"), "r");
    try {
      first();
      const second = L.tryTake("x", "second");
      expect(L.owner("x")?.note).toBe("second");
      second!();
    } finally {
      closeSync(fd);
    }
    expect(readdirSync(L.dir)).toEqual([]);
  });

  test.if(process.platform === "win32")("…and as soon as it can when a program keeps it open and lets nobody delete it (Windows)", async () => {
    const { dlopen, ptr } = await import("bun:ffi");
    const k32 = dlopen("kernel32.dll", {
      CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "i64" },
      CloseHandle: { args: ["i64"], returns: "i32" },
    }).symbols;
    /** Open for reading; others may read and write it, not delete it (GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, OPEN_EXISTING). */
    const keep = (file: string) => k32.CreateFileW(ptr(Buffer.from(`${file}\0`, "utf16le")), 0x80000000, 3, null, 3, 0, null);
    const L = new Locks(tmp("locks")), first = L.tryTake("x", "first")!, h = keep(join(L.path("x"), "owner.json"));
    expect(Number(h)).toBeGreaterThan(0);
    first(); // gives up after about 2 s and goes on in the background
    expect([L.owner("x")?.note, L.tryTake("x", "early")]).toEqual(["first", null]);
    k32.CloseHandle(h);
    const second = await L.take("x", 10_000, "second");
    expect(L.owner("x")?.note).toBe("second");
    await Bun.sleep(600); // the first one's background tries leave the second one's lock alone
    expect(L.owner("x")?.note).toBe("second");
    second();
    // The same for an abandoned lock: nobody gets it while it cannot be removed, then the next caller does.
    await deadLock(L, "x");
    const h2 = keep(join(L.path("x"), "owner.json"));
    expect(L.tryTake("x", "early")).toBeNull();
    k32.CloseHandle(h2);
    (await L.take("x", 10_000, "third"))();
    expect(readdirSync(L.dir).filter((n) => n.startsWith("x."))).toEqual([]);
  }, LIMIT);

  /** Taking and releasing a lock as VixTab up to 1.0.1 does (tried again where Windows made that one throw). */
  const OLD = `const fs = require("node:fs"), { join } = require("node:path"), host = require("node:os").hostname();
const read = (d) => { try { return JSON.parse(fs.readFileSync(join(d, "owner.json"), "utf8")); } catch { return null; } };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const left = (d, o) => { if (o) return !alive(o.pid); try { return Date.now() - fs.statSync(d).mtimeMs > 10_000; } catch { return false; } };
const rm = (d) => { for (;;) try { return fs.rmSync(d, { recursive: true, force: true }); } catch { Bun.sleepSync(5); } };
const tryTake = (name, note) => {
  const d = join(dir, name + ".lock");
  try { fs.mkdirSync(d); } catch {
    const o = read(d);
    if (!left(d, o)) return null;
    try { fs.mkdirSync(d + ".fix"); } catch { try { if (Date.now() - fs.statSync(d + ".fix").mtimeMs > 5_000) rm(d + ".fix"); } catch {} return null; }
    const p = read(d);
    if (fs.existsSync(d) && left(d, p) && p?.pid === o?.pid) rm(d);
    rm(d + ".fix");
    return null;
  }
  fs.writeFileSync(join(d, "owner.json"), JSON.stringify({ pid: process.pid, host, at: new Date().toISOString(), note }));
  return () => { if (read(d)?.pid === process.pid) rm(d); };
};`;
  const NEW = `const { Locks } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/locks.ts"))});
const L = new Locks(dir), tryTake = (name, note) => L.tryTake(name, note);`;
  /** The same on a drive without hard links, where the owner's file is there before its words are. */
  const BARE = NEW.replace("{ Locks }", "{ Locks, lockHooks }") + `
lockHooks.link = () => { throw Object.assign(new Error("no links"), { code: "EPERM" }); };
lockHooks.write = (file) => { if (file.endsWith("owner.json")) Bun.sleepSync(Math.random() * 4); };`;
  for (const [what, kinds] of [["6 processes", [NEW, NEW, NEW, NEW, NEW, NEW]], ["3 of them an older vixtab", [NEW, OLD, NEW, OLD, NEW, OLD]], ["without hard links", [BARE, BARE, BARE, BARE, BARE, BARE]]] as const)
    test(`many processes on one lock, each killed at last while it holds it: never 2 holders (${what})`, async () => {
      const L = new Locks(tmp("locks")), log = join(L.dir, "log");
      // Each takes the lock again and again and writes "+" and "-" around its turn; in its last turn it is killed holding the lock.
      const code = (take: string) => `const { appendFileSync } = require("node:fs"), [dir, log, n] = process.argv.slice(-3);
${take}
for (let i = 1; i <= 20; i++) {
  let r; while (!(r = tryTake("x", n))) await Bun.sleep(Math.random() * 5);
  appendFileSync(log, "+" + n + "\\n");
  await Bun.sleep(Math.random() * 3);
  appendFileSync(log, "-" + n + "\\n");
  if (i === 20) process.kill(process.pid, "SIGKILL");
  r();
}`;
      const ps = kinds.map((k, i) => Bun.spawn([process.execPath, "-e", code(k), L.dir, log, String(i)], { stdout: "inherit", stderr: "inherit" }));
      await Promise.all(ps.map((p) => p.exited));
      const lines = readFileSync(log, "utf8").trim().split("\n");
      expect(lines.length).toBe(6 * 20 * 2);
      for (let i = 0; i < lines.length; i += 2) expect([lines[i][0], lines[i + 1]]).toEqual(["+", `-${lines[i].slice(1)}`]);
    }, LIMIT);
});

describe("progress records of reused pids", () => {
  test("a record rewritten by a new process with the same pid, while the old one is being removed, stays", async () => {
    const home = tmp("progress"), dir = progressDir(home);
    mkdirSync(dir, { recursive: true });
    const pid = await deadPid();
    const f = join(dir, `${pid}.json`);
    const rec = (p: number, label: string) => ({ v: 1, kind: "heavy", label, pid: p, host: hostname(), startedAt: new Date().toISOString(), phase: "run" });
    writeFileSync(f, JSON.stringify(rec(pid, "old")));
    // Between the check (pid gone) and the removal, a new process with that pid writes its record (this process stands in for it).
    progressHooks.beforeRemove = (file) => writeFileSync(file, JSON.stringify(rec(process.pid, "new")));
    readProgress(home);
    expect(JSON.parse(readFileSync(f, "utf8")).label).toBe("new");
    delete progressHooks.beforeRemove;
    expect(readProgress(home).map((r) => r.label)).toEqual(["new"]);
    // The record of a process that is gone, unchanged, is removed.
    writeFileSync(f, JSON.stringify(rec(pid, "old")));
    expect(readProgress(home)).toEqual([]);
    expect(existsSync(f)).toBe(false);
  });
});

describe("log rotation", () => {
  test("two writers that both find the log full rotate it once: the rotated history is kept", () => {
    const dir = tmp("log"), file = join(dir, "timeline.jsonl");
    const history = Array.from({ length: 50 }, (_, i) => JSON.stringify({ i, pad: "x".repeat(40) })).join("\n") + "\n";
    writeFileSync(file, history);
    const max = history.length + 4; // any line makes it full
    // Writer 1 finds the log full; before it rotates, writer 2 (which found it full too) rotates it and appends its line.
    logHooks.beforeRotate = () => {
      delete logHooks.beforeRotate;
      appendLine(file, { w: 2 }, max);
    };
    appendLine(file, { w: 1 }, max);
    expect(readFileSync(rotatedFile(file), "utf8")).toBe(history);
    expect(readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).w)).toEqual([2, 1]);
    expect(readdirSync(dir).sort()).toEqual(["timeline.1.jsonl", "timeline.jsonl"]);
    // While a writer rotates, another one that finds the log full only appends.
    const rotating = new Locks(dir).tryTake("timeline.jsonl.rotate")!;
    appendLine(file, { w: 3 }, 1);
    rotating();
    expect(readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l).w)).toEqual([2, 1, 3]);
    expect(readFileSync(rotatedFile(file), "utf8")).toBe(history);
  });
});

describe("temporary files", () => {
  test("writeAtomic removes its temporary file when it gives up", () => {
    const dir = tmp("atomic"), file = join(dir, "state.json");
    mkdirSync(join(file, "in-the-way"), { recursive: true }); // a folder where the file goes: the rename can never succeed
    expect(() => writeAtomic(file, "{}")).toThrow();
    expect(readdirSync(dir)).toEqual(["state.json"]);
  }, LIMIT);

  test("a rename that Windows refuses for a moment is tried again; several processes write and read one file at once", async () => {
    const dir = tmp("atomic"), file = join(dir, "usage.json"), rename = fileHooks.rename;
    let refused = 0;
    fileHooks.rename = (a, b) => {
      if (refused++ < 3) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      rename(a, b);
    };
    try {
      writeAtomic(file, '{"n":0}');
    } finally {
      fileHooks.rename = rename;
    }
    expect([refused, readFileSync(file, "utf8")]).toEqual([4, '{"n":0}']);
    const code = `const { writeAtomic } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/util.ts"))});
const { readFileSync } = await import("node:fs"), file = process.argv.at(-1);
for (let i = 0; i < 100; i++) { writeAtomic(file, JSON.stringify({ n: i, pad: "x".repeat(5000) })); JSON.parse(readFileSync(file, "utf8")); }`;
    const ps = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", code, file], { stdout: "inherit", stderr: "inherit" }));
    expect(await Promise.all(ps.map((p) => p.exited))).toEqual([0, 0, 0, 0]);
    expect(readdirSync(dir)).toEqual(["usage.json"]);
  }, LIMIT);

  test("stale temporary files of dead processes are swept from a lock's queue and the progress folder; live ones stay", async () => {
    const dead = await deadPid();
    const L = new Locks(tmp("locks")), q = L.queueDir("x");
    mkdirSync(q, { recursive: true });
    const left = join(q, `000000000000001-${dead}-aaaaaa.json.${dead}.tmp`);
    writeFileSync(left, "{");
    age(left, 120);
    writeFileSync(join(q, `000000000000002-${process.pid}-bbbbbb.json.${process.pid}.tmp`), "{");
    const old = join(q, `000000000000003-${process.pid}-cccccc.json.${process.pid}.tmp`);
    writeFileSync(old, "{");
    age(old, 7 * 86_400); // written before this process started: by another one that had its pid
    expect(L.waiters("x")).toEqual([]);
    expect(readdirSync(q)).toEqual([`000000000000002-${process.pid}-bbbbbb.json.${process.pid}.tmp`]);

    const home = tmp("progress"), dir = progressDir(home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${dead}.json.${dead}.tmp`), "{");
    age(join(dir, `${dead}.json.${dead}.tmp`), 120);
    writeFileSync(join(dir, `${process.pid}.json.${process.pid}.tmp`), "{");
    expect(readProgress(home)).toEqual([]);
    expect(readdirSync(dir)).toEqual([`${process.pid}.json.${process.pid}.tmp`]);
  });
});
