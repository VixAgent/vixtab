// The CLI installed on this machine (~/.vixtab/bin), the one the skills call — which need not be the running program: a build
// under test, or an extension newer or older than the CLI, runs from somewhere else.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { platform } from "../platform/index.ts";
import { bashStart } from "./gitstart.ts";
import { spawnOwnSync } from "./program.ts";
import { gitBash } from "./run.ts";
import { isCompiled, selfArgv } from "./self.ts";
import { HOME, IS_WIN, norm, pathKey } from "./util.ts";
import { VERSION } from "../version.ts";

/** ~/.vixtab/bin, read at each call (a changed home folder counts at once). */
export const binDir = () => join(norm(process.env[IS_WIN ? "USERPROFILE" : "HOME"] || HOME), ".vixtab", "bin");

/** The installed CLI: the program, or a development checkout's shim script; null when none is installed. */
export function installedCli(): string | null {
  return [`vixtab${platform.exeSuffix}`, "vixtab"].map((n) => join(binDir(), n)).find((f) => existsSync(f)) ?? null;
}

const isScript = (file: string) => readFileSync(file).subarray(0, 2).toString() === "#!";

/** Is `cli` the running program (or the shim that runs these sources)? */
export function isThisProgram(cli: string): boolean {
  if (isCompiled()) return pathKey(realpathSync(process.execPath)) === pathKey(realpathSync(cli));
  return isScript(cli) && readFileSync(cli, "utf8").includes(`"${selfArgv().at(-1)}"`);
}

/** Run the installed CLI. A shim is a bash script, which Windows cannot start by itself. */
export function runInstalled(cli: string, args: string[], o: { cwd?: string; env?: Record<string, string> } = {}): { code: number; out: string; err: string } {
  const bash = IS_WIN && isScript(cli) ? gitBash() : null;
  try {
    const s = bashStart(bash ? [bash, cli, ...args] : [cli, ...args], { ...process.env, ...o.env });
    const r = spawnOwnSync(s.argv, {
      cwd: o.cwd, env: s.env, stdout: "pipe", stderr: "pipe", timeout: 60_000,
    });
    return { code: r.exitCode ?? 1, out: r.stdout.toString(), err: r.stderr.toString() };
  } catch (e) {
    return { code: 1, out: "", err: String(e) };
  }
}

/** The installed CLI's version ("?" when it cannot tell), without running it when it is this program. */
export function cliVersion(cli: string): string {
  if (isThisProgram(cli)) return VERSION;
  return /\d+\.\d+\.\d+/.exec(runInstalled(cli, ["--version"]).out)?.[0] ?? "?";
}
