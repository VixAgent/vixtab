// Room on the drives that a run writes to. A command that fails because a drive is full says nothing about the project's tests: it did not finish, as
// one that used up its memory cap. It is told by 2 things together (RoomWatch):
//  - the system's own error is in its output (saysFull): ENOSPC, on Windows the errors 112 and 39, by number or in the words of the system, of git, of SQLite or of Microsoft's linker;
//  - the drive was short of room, by what was measured while it ran: less was left than went between 2 looks at it, so it may have been full between them, or the batch
//    began with less than went during the leanest of the last ones.
// Without the words 1 thing is enough: not even 1 block was free any more, as then nothing can be written, whatever the command makes of that (a linker that is killed says nothing).
// The words without a measured lack leave a doubt: a test may print them, and a program that asks for all of its file at once (a linker that maps its output) is refused with nothing
// gone. Doubt never helps a ticket to main, and never blames main (RoomWatch.met is the 1 place that decides it):
//  - in a run with tickets it is red. A red that is none costs a ticket a second hand-over; one that is taken for a full drive would keep all of them waiting;
//  - a run on main (RoomRun.main) says nothing then: it is no "red on main in the same way", and nothing of it is listed. There a measured lack without the words is such a doubt, too, and so is a
//    drive that began with less than any of the last batches took: a program that was refused may say so in words that nobody has listed here. The limit: one that wrote a file and removed it again
//    between 2 looks, on a drive that began with more than that (or where no batch is known), and says so in words of its own, is red on main.
//
// The merge worker keeps the tickets of such a run in their places and goes on once there is room (NoRoomError, Lack, goesOn). When there was room enough, waiting is no answer: a
// ticket of the batch takes it all (hadEnough). They are tested one at a time then, and the one that does so alone comes back (metFull in batch.ts). While nothing is known of what a batch takes, nobody
// comes back: they are tested one at a time all the same (mayHave), and as soon as one of them is through, it is known.
// A git or a file of VixTab's own that was refused needs next to nothing: there it is not room that is waited for, but a while (pauseAfter), as nobody knows what was free in that moment.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { systemText } from "../platform/winjob.ts";
import type { Config } from "./config.ts";
import { fmtDuration } from "./format.ts";
import { IS_WIN, VixError, fmtBytes, native, nowIso, tidy, writeAtomic } from "./util.ts";

/** A drive (a mounted file system): its name for people, and its top folder. */
export type Drive = { name: string; at: string };
/** What is free of it for this user, its size, and the least that a file takes there, in bytes. none: not 1 block, or no file entry, is left. */
export type Space = { free: number; total: number; none: boolean; block: number };

/** For tests: a file with what the system would say of every drive, {"free": bytes, "total": bytes}: no test fills a real one. */
const FAKE = "VIXTAB_ROOM_FILE";
/** What is free on the drive of `at`; null: it cannot be asked. */
export function spaceOf(at: string): Space | null {
  try {
    if (process.env[FAKE]) return { none: false, total: 0, block: 4096, ...JSON.parse(readFileSync(process.env[FAKE]!, "utf8")) };
    const s = statfsSync(at), free = s.bavail * s.bsize;
    return { free, total: s.blocks * s.bsize, none: free < s.bsize || (s.files > 0 && s.ffree === 0), block: s.bsize };
  } catch {
    return null;
  }
}

const drives = new Map<string, Drive | null>();
/** The drive that `path` is on, or will be once it is made; null: nobody can tell. */
export function driveOf(path: string): Drive | null {
  const known = drives.get(path);
  if (known !== undefined) return known;
  let out: Drive | null = null;
  try {
    let at = resolve(path);
    while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
    at = realpathSync(at);
    const dev = statSync(at).dev;
    for (let up = dirname(at); up !== at && statSync(up).dev === dev; up = dirname(at)) at = up;
    out = { at, name: IS_WIN ? native(at).replace(/\\$/, "") : at };
  } catch {} // a drive that is not there
  drives.set(path, out);
  return out;
}
/** The drives of these paths, each once. */
export function drivesOf(paths: (string | undefined)[]): Drive[] {
  const all = paths.flatMap((p) => (p && isAbsolute(p) ? (driveOf(p) ?? []) : []));
  return all.filter((d, i) => all.findIndex((x) => x.name === d.name) === i);
}
/**
 * Where a run in worktree W with this environment writes, as far as VixTab knows: the worktree, the project's folder, the temporary files, and what the config's
 * "env" or CARGO_TARGET_DIR name as a folder, unless not 1 block is free there: that may be a read-only image, to which nothing is written (an SDK). A place that only the
 * build tool knows, and such a one, is known once the error names it (RoomWatch.line).
 */
export const writesTo = (c: Pick<Config, "home" | "env">, W: string, env?: Record<string, string | undefined>): string[] => [
  W, ...placesOf(c, env).filter((p) => !p.named || !spaceOf(driveOf(p.path)?.at ?? "")?.none).map((p) => p.path),
];
/** The same places but the worktree, and what each is, for people. named: only a variable says so. */
function placesOf(c: Pick<Config, "home" | "env">, env: Record<string, string | undefined> = process.env): { path: string; what: string; named?: true }[] {
  const named = [...new Set([...Object.keys(c.env ?? {}), "CARGO_TARGET_DIR"])].map((k) => ({ path: env[k] ?? c.env?.[k] ?? "", what: k, named: true as const }));
  return [{ path: c.home, what: "worktrees" }, { path: env.TMPDIR || env.TEMP || env.TMP || tmpdir(), what: "temporary files" }, ...named].filter((p) => isAbsolute(p.path));
}
/** What is free on the drives that the project writes to, what each holds, and what the last batch took of it (null: not known). */
export function roomNow(c: Pick<Config, "home" | "env">): { drive: string; free: number; total: number; holds: string[]; lastBatch: number | null }[] {
  const places = placesOf(c).map((p) => ({ ...p, on: driveOf(p.path)?.name })), last = readTook(c).at(-1)?.took ?? {};
  return drivesOf(places.map((p) => p.path)).flatMap((d) => {
    const s = spaceOf(d.at);
    return s ? [{ drive: d.name, free: s.free, total: s.total, holds: [...new Set(places.filter((p) => p.on === d.name).map((p) => p.what))], lastBatch: last[d.name] ?? null }] : [];
  });
}

const own = () => (IS_WIN ? [112, 39] : [28]); // ERROR_DISK_FULL, ERROR_HANDLE_DISK_FULL; ENOSPC
let words: RegExp | null = null;
/** ENOSPC is also what Linux says when a program watches more files than it may. */
const OF_WATCHES = /\binotify|\bfile watch/i;
/** A line of the source around an error, as test runners and compilers show it ("12 | throw …"): nobody says that now. */
const SOURCE = /^[\s>]*\d+\s*[|│]/;
/**
 * Whether a line has the system's error for a full drive: by its name or number, or in its words, on Windows also in the language of this machine. "Out of diskspace": git's own, of its index; "database or disk is
 * full": SQLite; LNK1180: Microsoft's linker.
 */
export function saysFull(line: string): boolean {
  if (!words) {
    const said = IS_WIN ? own().map((n) => systemText(n)).filter(Boolean) : []; // "": it has no text for it
    words = new RegExp([`\\bENOSPC\\b`, "no space (?:left )?on device", "\\b(?:not enough|insufficient) disk space\\b", "\\bout of diskspace\\b", "\\bdatabase or disk is full\\b", "\\bLNK1180\\b", `\\(os error (?:${own().join("|")})\\)`, "not enough space on the disk", "\\bthe disk is full\\b", ...said.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))].join("|"), "i");
  }
  return words.test(line) && !OF_WATCHES.test(line) && !SOURCE.test(Bun.stripANSI(line));
}
/** The folders of the paths in such a line that are there. */
const pathsIn = (line: string): string[] =>
  (line.match(IS_WIN ? /[a-z]:[\\/][^"'`:*?<>|\r\n]*/gi : /(?<![\w./])\/[^\s"'`:]+/g) ?? []).map((p) => dirname(p.trim())).filter((d) => existsSync(d));

/**
 * A drive that was full: what was free when it was at its lowest, when the run began, when its batch did (batch; the run itself when it is of none), and when it had ended, and
 * all that it holds (size; 0: not known), in bytes. doubt: nobody can tell, as it was a run on main that only said so, or for which the drive was only short. beside: a heavy run of somebody else was on that
 * drive meanwhile. own: VixTab could not write a file of its own (ownLack). git: a git of VixTab could not write (byGit). main: it was a run on main. next: another ticket has its try now, with
 * what there is (mayHave). found: the ticket that fills it has come back.
 */
export type NoRoom = { drive: string; at: string; low: number; began: number; batch: number; left: number; size: number; doubt?: true; beside?: true; own?: true; git?: true; main?: true; next?: true; found?: true };
/** What a run is looked at for (RoomWatch): where it writes (writesTo), what the last batches took there, and whether it is of a commit of main, without any ticket. */
export type RoomRun = { paths: string[]; took?: Took; main?: boolean };
/** What the last batches took of each drive, by its name, the newest one last (tookOf). */
export type Took = { at: string; took: Record<string, number> }[];

const amounts = (took: Took, drive: string) => took.flatMap((x) => x.took[drive] ?? []);
/** What went of the drive during the leanest of the last batches, and during the one that took most; 0: nothing is known. */
const leanest = (took: Took, drive: string) => ((all) => (all.length ? Math.min(...all) : 0))(amounts(took, drive));
const most = (took: Took, drive: string) => Math.max(0, ...amounts(took, drive));
/** More than half of the drive was free when it began: there is no twice as much (lackOf). */
const halfFree = (r: NoRoom) => r.size > 0 && 2 * r.batch > r.size;
/** It is known what a batch takes there. */
const known = (took: Took, r: Pick<NoRoom, "drive">) => amounts(took, r.drive).length > 0;
/**
 * The batch that met the drive full had room enough, so waiting is no answer: it began with as much as went during any of the last ones, or, while nothing is known of those, with more than half of the drive.
 * Nor is it one to a doubt. It is always one to VixTab's own files: they need next to nothing.
 */
export const hadEnough = (r: NoRoom, took: Took): boolean => !r.own && (!!r.doubt || (known(took, r) ? r.batch >= most(took, r.drive) : halfFree(r)));
/** Full for the 2nd time in a row, `was` being what was waited for before: whatever was free each time. A git that is refused is not the same as a run that filled it. */
export const inRow = (r: NoRoom, was: Lack | null): boolean => !!was && was.drive === r.drive && !was.doubt && !was.own && !was.git === !r.git;
/**
 * Nothing is known, and it may have had enough: it is full `again` (inRow), or there is room now for one more run that leaves on the drive what this one has, so nobody has to free any, but for a git that is
 * refused: that has taken nothing. A reason to test its tickets after each other, and none to send one back.
 */
export const mayHave = (r: NoRoom, took: Took, again: boolean): boolean => !r.own && !known(took, r) && (again || (!r.git && r.left > 0 && r.left >= r.began - r.left));
/** For people: why that was enough, or may have been. */
export const enoughText = (r: NoRoom, took: Took) =>
  `${r.drive} had ${fmtBytes(r.batch)} free when that began, ${known(took, r) ? `and no batch before has taken more than ${fmtBytes(most(took, r.drive))}` : halfFree(r) ? `more than half of the ${fmtBytes(r.size)} that it holds` : "and it is not known yet how much a batch takes"}`;

/** How often the drives are looked at while something runs: more often sees a file that is written and removed at once, and nothing else. */
const LOOK_MS = 500;
/** When a run of this process last found a drive full: what ran beside it had no room either, and may be red without a word of it. */
const seenFull = new Map<string, number>();

export class RoomWatch {
  /** The batch that runs in this process: its runs are a part of it. */
  private static batch: RoomWatch | null = null;
  static inBatch = () => RoomWatch.batch !== null;
  /** How many runs are looked at now, and the drives on which others had a heavy run beside one of this batch. */
  private static runs = 0;
  private near = new Set<string>();
  /** step: the most that went between 2 looks. none: there was a moment with not 1 block free; never: from the start. */
  private on = new Map<string, Drive & { began: number; low: number; last: number; step: number; none: boolean; never: boolean }>();
  private said = false;
  private timer: ReturnType<typeof setInterval> | null;
  private since = performance.now();
  /** paths, took, main: RoomRun. batch: it is a whole batch, or a verification, until its end; others: the drives on which somebody else has a heavy run (othersOn). space: what the system says of a drive. */
  constructor(paths: string[], private o: Omit<RoomRun, "paths"> & { batch?: boolean; others?: () => string[]; space?: (at: string) => Space | null } = {}) {
    if (o.batch) RoomWatch.batch = this;
    else RoomWatch.runs++;
    this.add([...paths, ...[...(RoomWatch.batch?.on.values() ?? [])].map((d) => d.at)]); // what its batch has found
    this.timer = setInterval(() => this.look(), LOOK_MS);
    this.timer.unref?.();
  }
  private space = (at: string) => (this.o.space ?? spaceOf)(at);
  private add(paths: string[]): void {
    for (const d of drivesOf(paths)) {
      const s = this.on.has(d.name) ? null : this.space(d.at);
      if (s) this.on.set(d.name, { ...d, began: s.free, low: s.free, last: s.free, step: 0, none: s.none, never: s.none });
    }
  }
  /** It begins now: it has waited for its turn until then, and what went meanwhile was not its doing, nor there for it. */
  begins(): void {
    for (const d of this.on.values()) {
      const s = this.space(d.at);
      if (s) Object.assign(d, { began: s.free, low: s.free, last: s.free, step: 0, none: s.none, never: d.never && s.none });
    }
  }
  look(): void {
    for (const d of this.on.values()) {
      const s = this.space(d.at);
      if (s) (d.step = Math.max(d.step, d.last - s.free)), (d.last = s.free), (d.low = Math.min(d.low, s.free)), (d.none ||= s.none);
    }
    if (this.o.others && RoomWatch.runs) for (const name of this.o.others()) this.near.add(name);
  }
  /** Something that it printed, or an error that ended it. */
  line(text: string): void {
    if (!saysFull(text)) return;
    this.said = true;
    this.add(pathsIn(text));
    this.look();
    for (const d of this.on.values()) if (this.short(d)) seenFull.set(d.name, performance.now());
  }
  private ofBatch = <D extends { name: string; began: number; never: boolean }>(d: D) => RoomWatch.batch?.on.get(d.name) ?? d;
  /** See the top of this file. A drive with nothing free from the start is no proof by itself: it may be one that nobody writes to. */
  private short(d: { name: string; began: number; low: number; step: number; none: boolean; never: boolean }, said = this.said): boolean {
    const { began, never } = this.ofBatch(d);
    return said ? d.none || d.low < d.step || began < leanest(this.o.took ?? [], d.name) : d.none && !never;
  }
  /** The drive that a run which has ended red met full; null: none, and in a run with tickets also when nobody can tell. sure: something was refused there, whatever was measured (byGit), on the drive of `at` if that is said. */
  met(sure = false, at = ""): NoRoom | null {
    this.look();
    const all = [...this.on.values()].sort((a, b) => a.low - b.low), is = all.find((d) => this.short(d) || (seenFull.get(d.name) ?? -1) > this.since);
    const full = (at && all.find((d) => d.name === driveOf(at)?.name)) || is || (sure ? all[0] : this.o.main ? (all.find((d) => this.short(d, true) || d.began < most(this.o.took ?? [], d.name)) ?? (this.said ? all[0] : undefined)) : undefined);
    if (!full) return null;
    const now = this.space(full.at);
    return { drive: full.name, at: full.at, low: full.low, began: full.began, batch: this.ofBatch(full).began, left: now?.free ?? full.low, size: now?.total ?? 0, ...(is || sure ? {} : { doubt: true as const }), ...(sure ? { git: true as const } : {}), ...(this.o.main ? { main: true as const } : {}), ...(RoomWatch.batch?.near.has(full.name) ? { beside: true as const } : {}) };
  }
  /** What `e`, which ended what this looks at, says about a full drive: a run met one, or git, or a file of VixTab could not be written; null: nothing. begins, where: NoRoomError. */
  failed(e: unknown, begins: string, where = ""): NoRoomError | null {
    if (e instanceof NoRoomError) return e;
    this.look();
    const git = byGit(e), own = git ? null : ownLack(e, [...this.on.values()].sort((a, b) => a.low - b.low)[0]?.at ?? "");
    if (own) return own;
    this.line(textOf(e));
    const room = this.met(git, git ? pushedTo(textOf(e)) : "");
    return room && new NoRoomError(room, firstLine(e), 1, begins, where);
  }
  /** What has gone of each drive since it began, whoever took it. */
  took(): Record<string, number> {
    this.look();
    return Object.fromEntries([...this.on.values()].map((d) => [d.name, d.began - d.low]));
  }
  end(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    if (!this.o.batch) RoomWatch.runs--;
    else if (RoomWatch.batch === this) RoomWatch.batch = null;
  }
}

/** A git, or VixTab itself, was refused room for a file: that needs next to nothing, and nobody knows what was free in that moment. */
const refusal = (r: Pick<NoRoom, "own" | "git">) => !!(r.own || r.git);
/** "no room on D: (312M free)". */
export const noRoomText = (r: Pick<NoRoom, "drive" | "left" | "doubt" | "own" | "git">) =>
  ((free) => (r.doubt ? `${r.drive} may have been full (${free})` : refusal(r) ? `${r.drive} had no room for a write (${free} now)` : `no room on ${r.drive} (${free})`))(`${fmtBytes(r.left)} free`);
/** How a message begins about tests that say nothing, as a drive was full. */
export const NO_ROOM = "Tests did not finish";
/** Something ended because a drive is full. It is nobody's fault, and nothing is recorded of it. what: which command, for people. where: the worktree in which it ran. */
export class NoRoomError extends VixError {
  constructor(readonly room: NoRoom, readonly what = "", code = 1, begins = NO_ROOM, readonly where = "") {
    super(`${begins}: ${noRoomText(room)}${what && ` — ${what}`}`, code || 1);
  }
}

const textOf = (e: unknown) => (e instanceof Error ? e.message : String(e)), firstLine = (e: unknown) => ((l) => (l[0].endsWith(":") ? l.slice(0, 2).join(" ") : l[0]).slice(0, 300))(textOf(e).split("\n")); // "git … failed:", and why
/** The system refused a write of this process: that error, or what was made of it (cause). No word of a test or of another program is in it, so it is proof by itself. */
const refused = (e: unknown): boolean => byGit(e) || (e instanceof Error && ((e as NodeJS.ErrnoException).code === "ENOSPC" || refused(e.cause)));
/**
 * The same of a git that VixTab ran (gitOk, remoteFailure): by what it said when it failed, but for what the remote says of its own drives, unless they are this machine's (pushedTo). Where it gives no reason ("unable to write file …") it needs what
 * was measured, as any other.
 */
const byGit = (e: unknown): boolean => /^git \S.* failed(:$| — )/m.test(textOf(e)) && textOf(e).split("\n").some((l) => saysFull(l) && (!/(^|: )remote: /.test(l.trim()) || !!pushedTo(textOf(e))));
/** The remote that has rejected a push, when it is a folder of this machine; "" too when it was a hook there: that says what it likes. */
function pushedTo(text: string): string {
  const to = /\[remote rejected\]/.test(text) && !/hook declined/.test(text) ? /^\s*To (?:file:\/\/(?:\/(?=[A-Za-z]:))?)?(.+)$/m.exec(text)?.[1].trim() : "";
  return to && isAbsolute(to) && existsSync(to) ? to : "";
}
/** `e` says that VixTab could not write a file of its own (a lock, its state) as the drive is full: that which the error names, or that of `at`; null: it says something else. */
export function ownLack(e: unknown, at: string): NoRoomError | null {
  const d = refused(e) ? drivesOf([...pathsIn(textOf(e)), at])[0] : undefined, s = d && spaceOf(d.at);
  return d && s ? new NoRoomError({ drive: d.name, at: d.at, low: s.free, began: s.free, batch: s.free, left: s.free, size: s.total, own: true }, firstLine(e), 1, "VixTab cannot write") : null;
}

// ── What the merge worker keeps: the drive it waits for, and what its batches took ──────────────────────────────────────
type Home = Pick<Config, "home">;
/** Not .json: what is in that folder by that name is a ticket that was handed over (handover.ts). */
const fileOf = (c: Home, name: "no-room" | "room-took") => join(c.home, "handover", name);
function read<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}
/** Written on a drive that may be full: the worker has it in memory all the same. false: it is not there. */
function write(file: string, x: unknown): boolean {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeAtomic(file, JSON.stringify(x));
    return true;
  } catch {
    return false;
  }
}
/**
 * The worker waits for room on a drive: `need` bytes free. since: when that began; tries: how often it has found the drive full in a row. what: which command did. text, needs: what the extension shows (needs "": it
 * tries again by itself). After a refusal (refusal) it tries again at `until` (ms), or once twice as much is free as there was before or after any of the tries (seen: triesNow, lackOf).
 * brief: it was refused 1 time, and there is room already: nobody has to be told of that.
 */
export type Lack = NoRoom & { brief?: true; since: string; need: number; tries: number; what: string; tickets: string[]; text: string; needs: string; until?: number; seen?: number };
/** How long to wait before something is tried again that has failed since `since` (ms): as long as that has lasted, so that nothing waits more than twice as long as it had to. */
export const pauseAfter = (since: number, now = Date.now()) => Math.max(1000, now - since);
/**
 * What the worker waits for after `e`, `was` being what it waited for before: twice what was free at the lowest, and no less than went during the leanest of the last batches. When it
 * had not enough (hadEnough), nobody knows how much it needs, so each try has at least twice the room of the one before (the first one: twice what is left), where one that had nothing had 1 block: however much
 * it is, few runs are made for it. That is never more than any of the last batches took: with so much it has enough; nor more than the drive holds. To a doubt nobody waits. Where another ticket has its try
 * (next), it is not more than the drive was short of; once the ticket is found that filled it, what that left says nothing of what the others need.
 * What is free after a write was refused says nothing of what was free then, as others may just have made room, and a write needs next to nothing: 1 block has to be free, and a while to have passed.
 */
export function lackOf(e: NoRoomError, was: Lack | null, tickets: string[], took: Took): Lack {
  const { room } = e, { low, began, left } = room, block = spaceOf(room.at)?.block ?? 1, again = was?.drive === room.drive && refusal(was) === refusal(room) ? was : null, tries = (again?.tries ?? 0) + 1;
  const is = { ...room, tries, what: e.what, tickets, text: noRoomText(room) };
  if (refusal(room) && !room.doubt) {
    const since = again?.since ?? now();
    return { ...is, since, need: block, needs: "", until: Date.now() + pauseAfter(Date.parse(since)), seen: Math.max(again?.seen ?? 0, left), ...(tries === 1 && left >= 2 * block ? { brief: true as const } : {}) };
  }
  const more = room.next || hadEnough(room, took) ? 0 : Math.max(2 * Math.max(left, again ? began : 0), 2 ** tries * block);
  const need = room.doubt ? 0 : Math.min(room.size || Infinity, Math.max(room.found ? 1 : Math.max(low + 1, 2 * low), leanest(took, room.drive), Math.min(more, most(took, room.drive) || Infinity)));
  return { ...is, since: now(), need, needs: fmtBytes(need) };
}
/** To the ms: it is also what tells 1 wait from the next, and a git is refused twice within 1 s. */
const now = () => new Date().toISOString();
/** There is room again: as much as it waits for; after a refusal also the time to try again. Also when the drive cannot be asked any more. */
export function goesOn(l: Lack, space: Pick<Space, "free" | "none"> | null = spaceOf(l.at), now = Date.now()): boolean {
  return !space || (!space.none && space.free >= l.need && (!l.until || now >= l.until || space.free >= twice(l)));
}
/** More than any of the tries had. */
const twice = (l: Lack) => 2 * Math.max(l.seen ?? 0, l.need);
/**
 * The same for whoever tries then, and why, for its log; null: it waits. What is free now is what that try has: refused again, it was not enough. Else a few blocks that come and go on a full drive would be twice
 * what the refused one had left, each time.
 */
export function triesNow(l: Lack): string | null {
  const space = spaceOf(l.at), more = !l.until || !space || space.free >= twice(l);
  if (!goesOn(l, space)) return null;
  if (l.until && space) l.seen = Math.max(l.seen ?? 0, space.free);
  return `There is room on ${l.drive} again: ${more ? "goes on" : `${fmtBytes(space.free)}, so it is tried once more`}`;
}
/** null also for a file that is not whole: of another version, or cut off by the very drive that was full. */
export const readLack = (c: Home): Lack | null =>
  ((l) => (l && [l.need, l.left].every(Number.isFinite) && [l.drive, l.at, l.since, l.text, l.needs].every((x) => typeof x === "string") && Array.isArray(l.tickets) ? l : null))(read<Partial<Lack>>(fileOf(c, "no-room"))) as Lack | null;
export const writeLack = (c: Home, l: Lack | null): boolean => (l ? write(fileOf(c, "no-room"), l) : (tidy(fileOf(c, "no-room")), true));
/** The command that shows what can go. */
export const FREES = "vixtab worktree prune --build (--dry-run first)";
/** For vixtab wait: "D: 312M free, goes on with 624M". */
export const lackEvent = (l: Lack) => `${l.drive} ${fmtBytes(l.left)} free, ${l.needs ? `goes on with ${l.needs}` : "tries again by itself"}`;
/** What the worker waits for; null: it does not, or there is room again. A worker that was stopped leaves it: who asks looks first whether anything waits (lackHere in handover.ts). */
export const lackNow = (c: Home): Lack | null => ((l) => (l && !goesOn(l) ? l : null))(readLack(c));
/** For people: what is missing, and what helps. `now`: what is free at this moment. */
export function lackLine(l: Lack, now = spaceOf(l.at)?.free ?? l.left): string {
  const goes = l.until ? `tries again by itself in ${fmtDuration(Math.max(0, l.until - Date.now()))}, or as soon as more is free` : `goes on by itself with ${l.needs}`;
  return `${noRoomText({ ...l, left: now })}: ${goes}. What was handed over keeps its place. ${FREES} frees build folders`;
}

/** So many batches are remembered: a few, so that 1 that found everything built is not all that is known, and one that took much more is forgotten soon, as the project changes. */
const BATCHES = 5;
export const readTook = (c: Home): Took => {
  const t = read<Took>(fileOf(c, "room-took"));
  return Array.isArray(t) ? t.filter((x) => x && typeof x.took === "object") : [];
};
/** A batch that ran something has come to main: what had gone of the drives since it began. */
export const batchTook = (c: Home, took: Record<string, number>): boolean => write(fileOf(c, "room-took"), [...readTook(c), { at: nowIso(), took }].slice(-BATCHES));
