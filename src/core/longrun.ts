// A background process that goes on as long as there is work (the merge worker, the verification of main) is of one config and one build of VixTab: what
// it read and what it is when it starts. Before each piece of its work it looks whether both are still the ones that are there. When one is not, it
// starts a new process of its kind, gives it its lock (Held.give: the lock is free at no moment, so nobody starts one more) and ends; the new one goes
// on with what waits. Where that cannot be, it goes on with what it has, says so once, and looks again before the next piece: the config is not valid
// or gone (somebody is writing it), the build is not there (an upgrade is replacing it), or the new process ended before it had the lock.
// The new one works with the config that the old one saw, or not at all: a file that is away as it starts would leave it with the defaults, without tests.
import { claimLog, lastOutput } from "./bglog.ts";
import { type Config, configSource } from "./config.ts";
import { configNow } from "./confignow.ts";
import { type Held, gone } from "./locks.ts";
import { locksOf } from "./maingit.ts";
import { errorLine } from "./progress.ts";
import { BUILD, buildFile, buildNow } from "./self.ts";
import { fail, native, sleep } from "./util.ts";

/** Tells a process whose work it goes on with: the process that gives it its lock, why, the config it is for, and what that one leaves to it. */
const AFTER = "VIXTAB_GOES_ON_FOR";
type After = { pid: number; why: string; config: string; left?: unknown };
/** A config, for whoever has read it too. */
const sign = (file: string | null, text: string) => new Bun.CryptoHasher("sha256").update(JSON.stringify([file, text])).digest("hex");

export class LongRun {
  private L;
  private held: Held | null = null;
  /** The process this one was started by to go on for it, until it has the lock. */
  private after: After | null;
  /** What that one has left (passOn). */
  readonly left: unknown;
  /** The config and the build that this process is of. */
  private own: string;
  /** The ones that due() has looked at, and those that no process can work with: no reason for a new one until the next piece of work. */
  private seen = "";
  private passed = "";
  /** A new process could not go on with this piece of work. */
  private tried = false;
  /** This one was started to go on with the piece that comes next. */
  private took = false;
  /** The ones of which was said why it goes on without them. */
  private said = "";
  /** The work is another process's now: this one has to end. */
  over = false;

  /** lock: held while it works, taken as `note`; log: its output (bglog.ts); start: starts one of its kind with these variables, its pid. */
  constructor(private c: Config, private o: { lock: string; note: string; log: string; start: (env: Record<string, string>) => number }) {
    this.L = locksOf(c);
    this.own = JSON.stringify([c.configFile, c.configText, BUILD]);
    this.after = JSON.parse(process.env[AFTER] ?? "null");
    delete process.env[AFTER]; // not for what this process starts
    this.left = this.after?.left;
  }

  /** Take the lock, and with it the log; false: another one lives. Throws, the lock not touched, when it has read another config than it was started for. */
  async take(): Promise<boolean> {
    const { c, L, o, after } = this;
    this.after = null;
    if (after && after.config !== sign(c.configFile, c.configText)) fail(`${c.configFile ? `${native(c.configFile)} has changed again` : "The config is gone"} since this process was started: pid ${after.pid} looks again`);
    this.held = after ? await L.takeFrom(o.lock, after.pid, o.note) : L.tryTake(o.lock, o.note);
    if (!this.held) return false;
    claimLog(o.log);
    if (after) console.log(`Goes on for pid ${after.pid}: ${after.why}.`);
    this.took = !!after;
    return true;
  }
  release(): void {
    this.held?.();
    this.held = null;
  }

  /**
   * Why a new process has to go on with the work (passOn), or null. `next`: before a piece of work; else while it waits, often: it reads a file and
   * looks at another one. One try for each piece: a process that was started to go on does that piece, and so does this one when the new one could not.
   */
  due(next = false): string | null {
    const c = this.c, build = buildNow(), key = (file: string | null, text: string) => JSON.stringify([file, text, build]);
    if (next) {
      [this.tried, this.passed] = [false, ""];
      if (this.took) return (this.took = false), null;
    }
    if (this.tried) return null;
    try {
      const at = configSource(c.repo);
      this.seen = key(at.file, at.text);
      if (this.seen === this.own) this.said = "";
      if (this.seen === this.own || this.seen === this.passed) return null;
    } catch {} // configNow says it
    const now = configNow(c), what: string[] = [];
    let { not } = now;
    this.seen = key(now.file, now.text);
    if (now.config && now.config !== c && now.file) {
      what.push(`${native(now.file)} has changed`);
      // Its lock and what waits for it are here: once that is done, the next one is started there.
      if (now.config.home !== c.home || now.config.locks !== c.locks) not = `${native(now.file)} names another home, ${native(now.config.home)}`;
    }
    if (build !== BUILD) build === null ? (not ||= `${native(buildFile())} is not there`) : what.push(`${native(buildFile())} is another build of VixTab`);
    if (!not && what.length) return what.join(", and ");
    this.goOn(not);
    return null;
  }
  private goOn(why: string): void {
    if (why && this.seen !== this.said) console.log(`Goes on with the config and the build that it was started with: ${why}`);
    this.said = this.passed = this.seen;
  }

  /**
   * Give the work to a new process, for the reason that due() has said, and leave it `left` (JSON). true: it has it, or yet another one: this one
   * has no lock any more and ends. false: this one goes on.
   */
  async passOn(why: string, left?: unknown): Promise<boolean> {
    const { L, o } = this, [file, text] = JSON.parse(this.seen) as [string | null, string];
    let pid: number;
    this.tried = true;
    try {
      pid = o.start({ [AFTER]: JSON.stringify({ pid: process.pid, why, config: sign(file, text), left } satisfies After) });
    } catch (e) {
      return this.goOn(`${why}, but a new process cannot be started: ${errorLine(e)}`), false;
    }
    let given: boolean;
    try {
      given = await this.held!.give(pid);
    } catch (e) {
      return this.goOn(`${why}, but its lock cannot be given to a new process: ${errorLine(e)}`), false; // still its own
    }
    if (!given) {
      const log = native(lastOutput(o.log));
      // Its lock is a dead process's now. Whoever finds it takes it: this one, unless somebody who lives was faster.
      for (this.held = null; !(this.held = L.tryTake(o.lock, o.note)); await sleep(100)) {
        const by = L.owner(o.lock);
        if (by && !gone(by)) break;
      }
      if (this.held) return this.goOn(`${why}, but the new process ended before it could go on (${log})`), false;
    }
    this.held = null;
    console.log(`${why}: a new process goes on (pid ${L.owner(o.lock)?.pid ?? pid}).`);
    return (this.over = true);
  }
}
