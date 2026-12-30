// Before the first test file of a `bun test` process (bunfig.toml), once: the environment that everything the tests start is given.
import { afterAll } from "bun:test";
import { join } from "node:path";
import { ownFolder } from "./temp.ts";

// git for Windows asks for the user's locale at every start when no variable names one, which takes longer than git itself. This is the one that VixTab
// gives its own git calls (gitEnv in src/core/run.ts), here for every git that a test or its programs start. A process that is started without `env`
// does not get it: Bun gives those the environment it was started with.
if (process.platform === "win32" && !process.env.LC_ALL && !process.env.LANG) process.env.LC_CTYPE ??= "C.UTF-8";

// Everything a test starts gets this process's environment as it is now. Without `env` Bun gives it the one that this process was started with: that would be
// the user's own folders, locks and limits, not those that are set below.
for (const name of ["spawn", "spawnSync"] as const) {
  const real = Bun[name] as (...a: any[]) => any;
  (Bun as any)[name] = (cmd: any, o?: any) => (Array.isArray(cmd) ? real(cmd, { ...o, env: o?.env ?? process.env }) : real({ ...cmd, env: cmd.env ?? process.env }));
}

const { dir, end } = ownFolder();
// The gates are open for whatever a test runs in a project of its own: that waits neither until this machine has memory and CPU to spare, nor in one line
// with the real runs. These win over a project's config: a test about the limits removes them.
Object.assign(process.env, {
  VIXTAB_MACHINE_LOCKS: join(dir, "machine-locks"), VIXTAB_HEAVY_HEADROOM_MB: "-1000000000", VIXTAB_MIN_FREE_RAM_MB: "1", VIXTAB_MAX_SWAP_MB: "1000000000", VIXTAB_MAX_COMMIT: "1000",
  VIXTAB_MAX_CPU: "1000",
  // What is behind the git and the Git Bash of this machine is asked once for all that the tests start, not once for each user folder they make.
  VIXTAB_LAUNCHERS: join(dir, "launchers.json"),
});
afterAll(end, 120_000);
