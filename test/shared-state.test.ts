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
import { fileHooks, writeAtomic } from "../src/core/util.ts";
import { LIMIT } from "./wait.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `vixtab-${p}-`));
async function deadPid(): Promise<number> {
  const p = Bun.spawn([process.execPath, "-e", ""]);
  await p.exited;
  return p.pid;
}
/** Make a path look `s` seconds old. */
const age = (p: string, s: number) => utimesSync(p, new Date(Date.now() - s * 1000), new Date(Date.now() - s * 1000));

afterEach(() => {
  delete lockHooks.created;
  delete lockHooks.beforeRemove;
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

  test("an owner.json that names nobody is held until the machine has started again; none at all is filled after 10 s", () => {
    const L = new Locks(tmp("locks"));
    const d = L.path("x"), file = join(d, "owner.json");
    for (const text of ["", '{"pid": 12', "null", "\0\0\0\0"]) {
      mkdirSync(d, { recursive: true });
      writeFileSync(file, text);
      age(d, 3600);
      expect([L.tryTake("x", "me"), readFileSync(file, "utf8"), L.unreadable("x")]).toEqual([null, text, true]);
      age(file, uptime() + 60);
      const r = L.tryTake("x", "me")!;
      expect([L.owner("x")?.note, L.unreadable("x")]).toEqual(["me", false]);
      r();
    }
    mkdirSync(d);
    expect(L.tryTake("x", "me")).toBeNull();
    age(d, 20);
    const r = L.tryTake("x", "me")!;
    expect(L.owner("x")?.note).toBe("me");
    r();
  });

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
  for (const [what, kinds] of [["6 processes", [NEW, NEW, NEW, NEW, NEW, NEW]], ["3 of them an older vixtab", [NEW, OLD, NEW, OLD, NEW, OLD]]] as const)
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
