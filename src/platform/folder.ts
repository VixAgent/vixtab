// A folder's entries and when each of them last changed, 1 look per file: Linux, and Windows where the listing of windows.ts cannot be had.
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { FolderEntry } from "./types.ts";

export function folderByLstat(dir: string, each: (e: FolderEntry) => void): number {
  const at = lstatSync(dir).ctimeMs;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) each({ name: e.name, kind: "folder", at: 0 });
    else {
      const s = lstatSync(join(dir, e.name), { throwIfNoEntry: false });
      if (s) each({ name: e.name, kind: s.isSymbolicLink() ? "link" : "file", at: s.ctimeMs }); // gone meanwhile: the folder's own time has moved
    }
  }
  return at;
}
