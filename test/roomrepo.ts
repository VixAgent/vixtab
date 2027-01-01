// A project whose drives have as much room as a file says (VIXTAB_ROOM_FILE), as no test fills a real drive: no-room.test.ts, no-room-again.test.ts.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBoard } from "../src/core/boardstore.ts";
import { loadConfig } from "../src/core/config.ts";
import { FILES, type Project, area, handRepo } from "./handrepo.ts";

export const G = 1024 ** 3, SAYS = "ENOSPC: no space left on device, write";
/** The test of an area (handrepo.ts) that runs `code` before it looks at its source, `v`: it can read and write files. */
export const first = (name: string, code: string) =>
  area(name).replace("readFileSync }", "readFileSync, writeFileSync }").replace(/test\((.+?), \(\) => /, (_, title) => `test(${title}, async () => { ${code} `).replace(/, (\d+)\);\n$/, " }, $1);\n");
/** What needs 2 GB at once, and says so when there is less: nothing has gone of the drive then. */
export const refused = (says = SAYS) => `if (JSON.parse(readFileSync(process.env.VIXTAB_ROOM_FILE!, "utf8")).free < 2 * ${G}) throw new Error("${says}");`;
/** What leaves `free` bytes of the drives, as a program that fills them. */
export const leaves = (free: number, total = 100) => `writeFileSync(process.env.VIXTAB_ROOM_FILE!, JSON.stringify({ free: ${free}, total: ${total * G} }));`;

/** In every process of the project: the system refuses what goes to the files that its room file names (a regular expression). No drive says so by itself in a test. */
const REFUSES = `import * as fs from "node:fs";
import { mock } from "bun:test";
const real = { ...fs };
const or = (name) => (file, ...more) => {
  let on = false;
  try {
    const { refuses } = JSON.parse(real.readFileSync(process.env.VIXTAB_ROOM_FILE, "utf8"));
    on = !!refuses && new RegExp(refuses).test(String(file));
  } catch {}
  if (on && !(name === "openSync" && /^r?$/.test(more[0] ?? ""))) throw Object.assign(new Error("ENOSPC: no space left on device, " + name), { code: "ENOSPC" });
  return real[name](file, ...more);
};
const now = { ...real, writeFileSync: or("writeFileSync"), openSync: or("openSync") };
mock.module("node:fs", () => ({ ...now, default: now }));
`;

export function roomRepo(prefix: string) {
  const { root, project } = handRepo(prefix, { VIXTAB_VERIFY: "0" });
  /** A project whose drives have `free` GB after start(), until `room` gives them more. */
  async function on(name: string, free: number, more: Record<string, unknown> = {}, files: Record<string, string> = FILES, env: Record<string, string> = {}) {
    const disk = join(root, `${name}.room`), room = (gb: number) => writeFileSync(disk, JSON.stringify({ free: gb * G, total: 100 * G }));
    room(100);
    const p = await project(name, more, files, { VIXTAB_ROOM_FILE: disk, ...env });
    return { p, disk, room, start: () => room(free) };
  }
  /** The same, and refuse: what goes to `refuses` is refused, with so many bytes free. */
  async function refusing(name: string, refuses: string, more: Record<string, unknown> = {}, files = FILES) {
    const file = join(root, `${name}.refuses.ts`);
    writeFileSync(file, REFUSES);
    const x = await on(name, 100, more, files, { BUN_OPTIONS: `--preload=${file.replaceAll("\\", "/")}` });
    return { ...x, refuse: (free: number) => writeFileSync(x.disk, JSON.stringify({ free, total: 100 * G, refuses })) };
  }
  return { root, on, refusing };
}
/** Hands these over so that they are 1 batch, and `then` before it begins. */
export async function together(p: Project, ids: string[], then: () => unknown = () => {}) {
  const free = await p.full();
  for (const id of ids) await p.ok("ticket", "hand-over", id);
  await then();
  free();
}
export const statusOf = (p: Project, id: string) => readBoard(loadConfig(p.P)).rows.find((r) => r.id === id)?.status;
export const waits = (p: Project) => p.until("the worker waits for room", () => p.events("no-room").length > 0);
/** Git writes the file `of` of this project by a filter, which runs `sh` first: before that all else of the commit is there. */
export async function filter(p: Project, sh: string) {
  const file = join(p.P, ".git", "drive.sh");
  writeFileSync(file, `${sh}\ncat\n`);
  for (const [k, v] of [["smudge", `sh '${file.replaceAll("\\", "/")}'`], ["clean", "cat"], ["required", "true"]]) await Bun.$`git -C ${p.P} config ${`filter.drive.${k}`} ${v}`.quiet();
}
