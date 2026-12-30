// The private resources of a ticket's worktree, and of the verification of main: a dev-server port — base + its number; if
// something already listens there, +1000, +2000… — and the config's "env" with that port, number, name and worktree filled in.
import { readFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import type { Config } from "./config.ts";

const TRIES = 8, STEP = 1000;
/**
 * The number of the verification of main: no ticket has it (own ids stay far below, an outside id's number is under 10000), and
 * its port is none that a ticket gets, however far that one had to go up.
 */
export const VERIFY_NUMBER = 10_000 + STEP * (TRIES - 1);
/** The number of the merge worker's gate worktree, for the same reasons. */
export const MERGE_NUMBER = VERIFY_NUMBER + 1;

export function portBusy(port: number): Promise<boolean> {
  return new Promise((done) => {
    const c = createConnection({ host: "127.0.0.1", port });
    c.once("connect", () => (c.destroy(), done(true)));
    c.once("error", () => {
      const s = createServer();
      s.once("error", () => done(true));
      s.listen(port, "127.0.0.1", () => s.close(() => done(false)));
    });
    c.setTimeout(500, () => (c.destroy(), done(false)));
  });
}

/** A port past 65535 goes on from 1024. */
const inRange = (port: number) => (port < 65536 ? port : 1024 + ((port - 65536) % (65536 - 1024)));
export async function pickPort(base: number, n: number): Promise<number> {
  for (let k = 0; k < TRIES; k++) {
    const port = inRange(base + n + STEP * k);
    if (!(await portBusy(port))) return port;
    if (k < TRIES - 1) console.log(`  port ${port} is in use — trying ${inRange(base + n + STEP * (k + 1))}`);
  }
  return inRange(base + n);
}

/** The variables that give worktree W its own port and values: VIXTAB_PORT, VIXTAB_WORKTREE and the config's "env". */
export async function privateEnv(c: Pick<Config, "ports" | "env">, o: { ticket: string; n: number; W: string }): Promise<{ port: number; vars: Record<string, string> }> {
  const port = await pickPort(c.ports.base, o.n), vars: Record<string, string> = { VIXTAB_PORT: String(port), VIXTAB_WORKTREE: o.W };
  for (const [k, v] of Object.entries(c.env)) vars[k] = v.replaceAll("{port}", String(port)).replaceAll("{n}", String(o.n)).replaceAll("{ticket}", o.ticket).replaceAll("{worktree}", o.W);
  return { port, vars };
}
/** A ticket worktree's private variables as a file its session sources. */
export const PRIVATE_ENV = ".vixtab.env";
export const privateEnvText = (id: string, vars: Record<string, string>) =>
  `# Private resources of ${id} — load with: source .vixtab.env\n` + Object.entries({ VIXTAB_TICKET: id, ...vars }).map(([k, v]) => `export ${k}=${JSON.stringify(v)}`).join("\n") + "\n";
/** The variables of W's file, for a run in W that no session started. */
export function readPrivateEnv(W: string): Record<string, string> {
  const vars: Record<string, string> = {};
  try {
    for (const l of readFileSync(join(W, PRIVATE_ENV), "utf8").split(/\r?\n/)) {
      const m = /^export (\w+)=(".*")$/.exec(l);
      if (m) vars[m[1]] = JSON.parse(m[2]);
    }
  } catch {} // no file, or one edited by hand: what was read so far
  return vars;
}
