// The user's machine-wide choices, ~/.vixtab/config.json (VIXTAB_PREFS for tests): the skills scope, the usage limit, the local
// clones remote jobs may open. Kept across upgrades; the extension's settings write them through the CLI.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HOME, IS_WIN, fail, insist, jsonOf, native, saveTexts } from "./util.ts";

const prefsFile = () => process.env.VIXTAB_PREFS ?? join(HOME, ".vixtab", "config.json");
/** The folder of the user's prefs: files that belong with them (the remote connection) live here too. */
export const prefsDir = () => dirname(prefsFile());

/** What is in the file (text; null: there is none), as choices, and what is wrong when they cannot be read. `refused`: with the reading, not with them. */
function load(): { text: string | null; prefs: Record<string, unknown>; wrong?: string; refused?: boolean } {
  const read = () => readFileSync(prefsFile(), "utf8"), said = (e: any) => String(e?.message ?? e).split("\n")[0];
  let text: string;
  try {
    text = IS_WIN ? insist(read) : read(); // elsewhere a file that is refused stays so
  } catch (e: any) {
    return e?.code === "ENOENT" ? { text: null, prefs: {} } : { text: null, prefs: {}, wrong: said(e), refused: true };
  }
  try {
    const prefs = text.trim() ? (jsonOf(text) ?? {}) : {};
    return typeof prefs === "object" && !Array.isArray(prefs) ? { text, prefs } : { text, prefs: {}, wrong: "not a JSON object" };
  } catch (e) {
    return { text, prefs: {}, wrong: said(e) };
  }
}
/** The saved choices; none when they cannot be read (brokenPrefs). */
export const readPrefs = (): Record<string, unknown> => load().prefs;
/** The file is there and cannot be read: what is wrong, in 1 line, and what the user can do. Then the defaults count, and nothing is saved. */
export function brokenPrefs(is = load()): { what: string; mend: string } | null {
  return is.wrong ? { what: `${native(prefsFile())} cannot be read (${is.wrong})`, mend: is.refused ? "see what refuses it: another program, or the rights of the file" : "mend the file, or delete it" } : null;
}

/** Merge `patch` into the saved choices. Those that cannot be read are the user's to mend: they are never replaced. */
export function savePrefs(patch: Record<string, unknown>): void {
  for (;;) {
    const is = load();
    const broken = brokenPrefs(is);
    if (broken) fail(`${broken.what}: ${broken.mend}. Nothing was saved.`);
    if (saveTexts({ [prefsFile()]: JSON.stringify({ ...is.prefs, ...patch }, null, 2) + "\n" }, { [prefsFile()]: is.text })) return; // else another command has just saved something
  }
}
