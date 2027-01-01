// vixtab setup — install the CLI to ~/.vixtab/bin, put it on PATH, apply the skills scope (every project by default, or only the
// repositories you orchestrate), optionally install the extension.
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, futimesSync, mkdirSync, openSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Options, has, parseArgs, str } from "../core/args.ts";
import { LEGACY_EXTENSION_ID } from "../core/bridge.ts";
import { which } from "../core/program.ts";
import { run, runInherit } from "../core/run.ts";
import { isCompiled, selfArgv } from "../core/self.ts";
import { applyScope, currentScope, parseScope } from "../core/skills.ts";
import { sweepTemps } from "../core/locks.ts";
import { HOME, IS_WIN, VixError, fail, native, pathKey, replaceFile, tidy } from "../core/util.ts";
import { platform } from "../platform/index.ts";

export const BIN_DIR = join(HOME, ".vixtab", "bin");

export const HELP = `vixtab setup [--scope global|project] [--bin] [--path] [--extension <file.vsix>]

Without --bin/--path/--extension: all of --bin --path, and the skills for the scope.
  --scope global   (default) VixTab for every project: skills in ~/.claude/skills, every Claude Code session can use it
  --scope project  only the repositories you orchestrate: the VixTab button and vixtab init add the skills to
                   <repo>/.claude/skills (kept out of git); other projects never see them
                   The choice is saved in ~/.vixtab/config.json and kept by later setups and upgrades
                   (also: vixtab skills scope, VIXTAB_SKILLS_SCOPE for the installers).
  --bin            copy this program to ${native(BIN_DIR)} (the path the skills call)
  --path           add that folder to the user PATH (Linux: ~/.local/bin/vixtab link)
  --extension      install the VS Code extension from a .vsix with \`code --install-extension\` (and remove ${LEGACY_EXTENSION_ID},
                   its ID up to 0.6.0)`;

/** Programs that made way for a newer one. */
const olds = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []).filter((f) => f.startsWith("vixtab.old-")).map((f) => join(dir, f));
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
/**
 * Put a program in its place. `write` makes it beside the one that is there, which stays until the new one is complete on the drive: a full
 * drive or a kill in the middle leaves a program that works. One that runs cannot be overwritten on Windows, but it can be renamed: it steps
 * aside there for the moment of 2 renames, and gets its name back when the new one cannot take it. A kill in that moment leaves only that one, so
 * those that stepped aside go once the new one is in its place.
 */
export function putProgram(target: string, write: (file: string) => void): void {
  const dir = dirname(target), tmp = `${target}.${process.pid}.tmp`, aside = join(dir, `vixtab.old-${Date.now()}${platform.exeSuffix}`);
  let moved = false;
  try {
    write(tmp);
    if (!IS_WIN) chmodSync(tmp, 0o755);
    const fd = openSync(tmp, "r+");
    try {
      futimesSync(fd, new Date(), new Date()); // a copy has the time of its source on Windows: another setup would take it for what a killed one left
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (IS_WIN)
      try {
        replaceFile(target, aside);
        moved = true;
      } catch (e: any) {
        if (e?.code !== "ENOENT") throw e; // there is none, or another setup has just moved it
      }
    try {
      replaceFile(tmp, target);
    } catch (e) {
      try {
        if (moved && !existsSync(target)) replaceFile(aside, target);
      } catch (back) {
        throw new Error(`${why(e)}; the one that was there cannot take its name again: ${why(back)}`, { cause: e });
      }
      throw e;
    }
  } catch (e) {
    tidy(tmp);
    const left = existsSync(target) ? "; the one that is there stays" : olds(dir).length ? `; there is none now. The last one is ${native(moved ? aside : olds(dir).sort().at(-1)!)}: rename it to ${basename(target)}, or run setup again` : "";
    throw new VixError(`cannot write ${native(target)}: ${why(e)}${left}`, 1, { cause: e });
  }
}

export function installBin(): string {
  mkdirSync(BIN_DIR, { recursive: true });
  const said = putBin();
  // The new one is in its place. One that still runs (a background `vixtab wait` of a running orchestration) cannot be deleted on Windows:
  // the next upgrade removes it.
  for (const f of olds(BIN_DIR)) tidy(f);
  sweepTemps(BIN_DIR);
  return said;
}
function putBin(): string {
  const target = join(BIN_DIR, `vixtab${platform.exeSuffix}`);
  if (!isCompiled()) {
    // Development checkout: a shim that runs the sources with Bun (works in bash and Git Bash).
    const [bun, ...cli] = selfArgv();
    const shim = join(BIN_DIR, "vixtab");
    putProgram(shim, (file) => writeFileSync(file, `#!/usr/bin/env bash\nexec "${bun.replace(/\\/g, "/")}" ${cli.map((x) => `"${x}"`).join(" ")} "$@"\n`));
    return `installed a development shim ${native(shim)} → ${cli.at(-1)}`;
  }
  if (pathKey(process.execPath) === pathKey(target)) return `${native(target)} is this program`;
  putProgram(target, (file) => copyFileSync(process.execPath, file));
  return `installed ${native(target)}`;
}

export const OPTIONS: Options = {
  "": "--scope <scope> --bin --path --extension <vsix>",
};

export async function setup(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  const any = ["bin", "path", "extension"].some((k) => has(a, k));
  const want = (k: string) => (any ? has(a, k) : k === "bin" || k === "path");
  if (want("bin")) console.log(installBin());
  if (want("path")) console.log(platform.addToUserPath(BIN_DIR));
  if (!any || str(a, "scope")) for (const n of applyScope(str(a, "scope") ? parseScope(str(a, "scope")) : currentScope(), false, want("bin"))) console.log(n);
  const vsix = str(a, "extension");
  if (vsix) {
    if (!existsSync(vsix)) fail(`no such file: ${vsix}`, 2);
    const code = which("code") ?? fail("the `code` command is not on PATH (VS Code: Command Palette ▸ Shell Command: Install 'code' command)", 2);
    process.exitCode = await runInherit([code, "--install-extension", resolve(vsix), "--force"], HOME, process.env);
    // Up to 0.6.0 the extension's ID was phanthaitrung.vixtab: left installed, both copies would run in every window. The new
    // extension, started at once in the open windows, removes it too, often first.
    const listed = () => run([code, "--list-extensions"]).out.split(/\r?\n/).map((l) => l.trim().toLowerCase());
    if (process.exitCode === 0 && listed().includes(LEGACY_EXTENSION_ID)) {
      run([code, "--uninstall-extension", LEGACY_EXTENSION_ID]);
      console.log(listed().includes(LEGACY_EXTENSION_ID) ? `could not remove ${LEGACY_EXTENSION_ID}: run code --uninstall-extension ${LEGACY_EXTENSION_ID}` : `removed ${LEGACY_EXTENSION_ID} (VixTab's extension ID up to 0.6.0); open VS Code windows switch when reloaded`);
    }
  }
  console.log("Next: open a repository in VS Code and click 'VixTab' in the status bar.");
}
