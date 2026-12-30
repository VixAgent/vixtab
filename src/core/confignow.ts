// Whether the project's config can be used now. A process that reads it while its file is away (somebody is writing it, the main checkout is on a branch
// that lacks it) gets the defaults: no tests, and maybe another remote and branch. vixtab init leaves no board without a config, so a project that has a
// board and no config file has lost it for now: nothing is tested, merged or pushed for it. A board in the home is always found, one on main
// where the defaults look for it (tickets/ on origin/main). A home that only the missing file names is not: nor are the worktrees in it, so nothing merges.
import { boardKind } from "./boardstore.ts";
import { type Config, configSource, defaultHome, loadConfig } from "./config.ts";
import { errorLine } from "./progress.ts";
import { fail, native } from "./util.ts";

/** What is missing when `c` are the defaults of a project whose config is away; "": they are not. */
export const configAway = (c: Config): string =>
  c.configFile || boardKind(c) === "none" ? "" : `vixtab.config.json is missing: it is neither in ${native(c.repo)} nor in ${native(defaultHome(c.repo))}, and this project has a board`;
/** For what tests, merges or pushes: not with the defaults of a project that has a config. */
export function requireConfig(c: Config): void {
  const away = configAway(c);
  if (away) fail(`${away}. Nothing is merged without it: put it back, then run this again`, 2);
}
/** What configNow's `not` means for what is handed over while no worker runs. */
export const waitsForConfig = (not: string) => `nothing is merged until the config can be used again: ${not}`;
/** The config as it is now, for a process that has read `c`; config: null when `not` says why it cannot be used. */
export function configNow(c: Config): { file: string | null; text: string; config: Config | null; not: string } {
  let at: ReturnType<typeof configSource> = { file: null, text: "" };
  try {
    at = configSource(c.repo);
    const not = at.file ? "" : c.configFile ? `${native(c.configFile)} is gone` : configAway(c);
    return { ...at, not, config: not ? null : at.file === c.configFile && at.text === c.configText ? c : loadConfig(c.repo) };
  } catch (e) {
    return { ...at, not: errorLine(e), config: null };
  }
}
