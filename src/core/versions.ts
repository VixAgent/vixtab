// Versions of VixTab's parts on this machine: the installed VS Code extension, and which parts are newer than this CLI.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EXTENSION_ID, windows } from "./bridge.ts";
import { findRepo } from "./config.ts";
import { globalSkillsDir, projectSkillsDir, skillsStatus } from "./skills.ts";
import { escapeRe } from "./util.ts";
import { platform } from "../platform/index.ts";
import { VERSION } from "../version.ts";

/** Order of two versions x.y.z, as for sort. */
export const compareVersions = (a: string, b: string) => {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};

/**
 * Versions of an extension installed in the VS Code extension folders (local and Remote SSH), newest first. Read from each
 * folder's extensions.json, VS Code's own list: the folders of uninstalled or replaced versions stay on disk until a restart.
 * Older VS Code without that file: the folder names, minus those marked in .obsolete.
 */
export function installedExtensionVersions(id = EXTENSION_ID): string[] {
  const found = new Set<string>();
  const folder = new RegExp(`^${escapeRe(id)}-(\\d+\\.\\d+\\.\\d+)`, "i");
  for (const root of platform.vscodeExtensionRoots()) {
    if (!existsSync(root)) continue;
    try {
      const list = JSON.parse(readFileSync(join(root, "extensions.json"), "utf8")) as { identifier?: { id?: string }; version?: string }[];
      for (const e of list) if (e.identifier?.id?.toLowerCase() === id && e.version) found.add(e.version);
      continue;
    } catch {}
    let obsolete: Record<string, unknown> = {};
    try {
      obsolete = JSON.parse(readFileSync(join(root, ".obsolete"), "utf8"));
    } catch {}
    for (const d of readdirSync(root)) {
      const m = folder.exec(d);
      if (m && !obsolete[d]) found.add(m[1]);
    }
  }
  return [...found].sort((a, b) => compareVersions(b, a));
}

/**
 * For an option this CLI does not know: when the extension (installed, or running in a window) or the skills of this folder
 * are newer than this CLI, a line saying that the option may need a newer VixTab. "" otherwise.
 */
export function newerPartsHint(): string {
  const newest = (vs: (string | null)[]) => vs.filter((v): v is string => !!v && compareVersions(v, VERSION) > 0).sort((a, b) => compareVersions(b, a))[0];
  let project: string[] = [];
  try {
    project = [projectSkillsDir(findRepo())];
  } catch {} // outside a repository: the global skills only
  const parts = [
    ["the VS Code extension", newest([...installedExtensionVersions(), ...windows().map((w) => w.version)])],
    ["the skills", newest([globalSkillsDir(), ...project].flatMap((d) => skillsStatus(d).map((x) => x.version)))],
  ].filter(([, v]) => v);
  if (!parts.length) return "";
  return `This vixtab is ${VERSION}, older than ${parts.map(([what, v]) => `${what} (${v})`).join(" and ")}: the option may need a newer VixTab.`;
}
