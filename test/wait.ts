// Waits that end with what they wait for, and fail when that cannot happen any more: nobody is left who could do it, or whoever is there has stood
// still. How long it takes is no failure: that says only how busy the machine is. The time limit of the test is the last resort (e2e.ts), and says what
// it was waiting for.
import { AsyncLocalStorage } from "node:async_hooks";
import { alive } from "../src/core/proc.ts";
import { type Proc, platform } from "../src/platform/index.ts";

/**
 * Who can make it happen: the processes that stand in the folder `dir` or name it on their command line, and `pids`. `moved`: another value whenever
 * they have got on. `say`: what the error adds.
 */
export type By = { dir?: string; pids?: () => (number | null | undefined)[]; moved?: () => string; say?: () => string };

/** The limit of a test that starts git, the CLI or merges: only against one that never ends. How long those may stand still is what the waits ask. */
export const LIMIT = 600_000;

/** Nobody there for so long, seen again and again (GONE_LOOKS): not just a process that is starting, whose folder cannot be read yet. */
const GONE_MS = 10_000;
/** Without a sign for so long: 3 times the 30 s that lie between 2 lines of a program that says how far it is. */
export const STILL_MS = 3 * 30_000;
const LOOK_MS = 50, WHO_MS = 2500;
/** As many looks as there are in GONE_MS where a look takes no time. On a busy machine it takes seconds, and 1 or 2 of them would fill that time. */
const GONE_LOOKS = GONE_MS / WHO_MS;

/** The waits of a test that are not over yet, for the error of its time limit. */
export const waits = new AsyncLocalStorage<Set<() => string>>();
export const stillWaits = (of: Set<() => string>) => [...of].map((w) => `\nit still waits: ${w()}`).join("");

let seen: { at: number; list: Proc[] } = { at: 0, list: [] };
/** The processes of now, asked for once for all waits. */
const list = () => (Date.now() - seen.at < WHO_MS / 2 ? seen : (seen = { at: Date.now(), list: platform.processes() })).list;
const key = (s: string) => s.replaceAll("\\", "/").toLowerCase();
const who = ({ dir, pids }: By): number[] => {
  const out = new Set((pids?.() ?? []).filter((p): p is number => !!p && alive(p)));
  if (dir) {
    const at = key(dir).split("/").slice(-2).join("/"); // enough to be told from every other one, whatever the way to it is called
    const has = (s: string) => s.split(at).slice(1).some((rest) => !/^[\w.-]/.test(rest));
    for (const p of list()) if (p.pid !== process.pid && (has(key(p.cwd ?? "")) || has(key(p.cmdline)))) out.add(p.pid);
  }
  return [...out].sort((a, b) => a - b);
};

/** Until `is` holds. With `by`: as long as those are there and get on; without: at most `ms`. */
export async function until(what: string, is: () => boolean, by?: By, ms = STILL_MS): Promise<void> {
  const from = Date.now(), all = waits.getStore(), secs = (t: number) => Math.round((Date.now() - t) / 1000);
  const text = () => `${what} (for ${secs(from)} s)${by?.say ? `\n${by.say()}` : ""}`;
  const fail = (why: string) => {
    if (!is()) throw new Error(`${why}: ${text()}`); // it was the last thing they did
  };
  all?.add(text);
  try {
    let last = from, there = from, looked = from, asked = 0, alone = 0, sign: string | undefined, pids = "";
    for (; !is(); await Bun.sleep(LOOK_MS)) {
      const now = Date.now();
      if (now - looked > LOOK_MS * 200) (last += now - looked), (there += now - looked); // this process itself had no turn
      looked = now;
      if (by?.moved) {
        const s = by.moved();
        if (s !== sign) (sign = s), (last = there = now), (alone = 0);
      }
      // Each wait by its own time: the list is shared, and one that others had asked for would leave this one without a look until it gives up.
      if (by && (by.dir || by.pids) && now - Math.max(last, asked) > WHO_MS) {
        const w = who(by).join();
        asked = Date.now();
        if (w) (there = Date.now()), (alone = 0);
        else alone++;
        if (w !== pids) (pids = w), (last = Date.now());
        if (alone >= GONE_LOOKS && Date.now() - there > GONE_MS) return fail("nobody is left who could do it");
      }
      if (Date.now() - last > ms) return fail(by ? `nothing has moved for ${secs(last)} s` : `not within ${ms / 1000} s`);
    }
  } finally {
    all?.delete(text);
  }
}
