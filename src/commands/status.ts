// vixtab status — is VixTab set up for this project, and which versions: the CLI, the VS Code extension (installed, and what
// each open window runs), the Claude Code skills this project's sessions see, and the ticket board.
import { join } from "node:path";
import { type Options, has, parseArgs } from "../core/args.ts";
import { parseRows } from "../core/board.ts";
import { boardDir, isLegacy, legacyNotice, readBoardFile, syncBoard } from "../core/boardstore.ts";
import { EXTENSION_ID, LEGACY_EXTENSION_ID, callerWindow, windows } from "../core/bridge.ts";
import { type Config, findRepo, loadConfig, mainRef } from "../core/config.ts";
import { checkLine, headlessChecks, isHeadless } from "../core/headless.ts";
import { type HeavySlot, heavySlotLines, heavySlots, lockedSlots } from "../core/heavy.ts";
import { machineLocksDir } from "../core/heavyenv.ts";
import { barsOn, errorLine, progressLine, projectProgress } from "../core/progress.ts";
import { machineCpus } from "../core/resources.ts";
import { currentScope, globalSkillsDir, projectSkillsDir, savedScope, skillsStatus, type SkillState } from "../core/skills.ts";
import { native } from "../core/util.ts";
import { compareVersions, installedExtensionVersions } from "../core/versions.ts";
import { platform } from "../platform/index.ts";
import { ensureWorker, handoverLines } from "../core/handover.ts";
import { roomCheck, roomJson } from "./worktree.ts";
import { verifyLines } from "../core/verifystate.ts";
import { VERSION } from "../version.ts";
import { BIN_DIR } from "./setup.ts";
import { cliVersion, installedCli } from "../core/installed.ts";

export const HELP = `vixtab status [--json] [--offline] [--headless]

Run inside a project. Tells whether its Claude Code sessions can use VixTab, and every version involved:
the vixtab CLI (this program and ~/.vixtab/bin), the VS Code extension (installed, and what each open window runs — a window
keeps the version it started with until it is reopened), the skills (scope, copies, the version stamped in each), the board,
the heavy slots of the machine (vixtab heavy --show: the project of each run that holds one), the long operations running
in this project (vixtab progress: merges, heavy runs, gate and usage waits), the merge worker with what is handed over to it
and what it returned, whether main is verified, with the tests that
are red on it (vixtab verify), and the room on the drives that the project writes to, with the largest build folders
(their sizes are those that vixtab doctor or worktree list measured last).
--offline: do not fetch the main branch (a legacy board on it is read from what is already fetched).
--headless (chosen automatically when no VS Code is installed): a runner without VS Code. No extension or tab lines; instead
the checks of vixtab doctor --headless (claude CLI or VIXTAB_CLAUDE_BIN wrapper, login, board and worktree folders, remote,
heavy cap). Exit code 1 when one of them fails.`;

const describe = (list: SkillState[]) =>
  list.map((s) => `${s.name} ${s.state === "missing" ? "—" : s.version ? `v${s.version}` : "(older than 0.4.1)"}${s.state === "ok" || s.state === "missing" ? "" : ` ${s.state}`}`).join(", ");

export const OPTIONS: Options = {
  "": "--json --offline --headless",
};

export async function status(argv: string[]): Promise<void> {
  const a = parseArgs(argv, OPTIONS[""]);
  let repo: string | null = null, c: Config | null = null, bad = "";
  try {
    repo = findRepo();
    c = loadConfig();
    ensureWorker(c);
  } catch (e) {
    if (repo && !c) bad = errorLine(e);
  }
  const scope = currentScope();
  const global = skillsStatus(globalSkillsDir());
  const project = repo ? skillsStatus(projectSkillsDir(repo)) : [];
  const has2 = (l: SkillState[]) => l.length > 0 && l.every((s) => s.state !== "missing");
  const skillsHere = repo ? (has2(project) ? "project" : has2(global) ? "global" : null) : has2(global) ? "global" : null;
  const used = skillsHere === "project" ? project : skillsHere === "global" ? global : [];
  const usedVersion = used.map((s) => s.version).find(Boolean) ?? null;

  type Board = { state: "ok" | "none" | "unknown"; kind?: "private" | "legacy"; total?: number; open?: number; path?: string; warning?: string };
  let board: Board = { state: "unknown" };
  if (c) {
    if (!has(a, "offline")) syncBoard(c);
    const legacy = isLegacy(c, true); // the board line below says it
    const path = legacy ? `${c.board}/README.md` : native(`${boardDir(c)}/README.md`);
    const readme = readBoardFile(c, "README.md");
    if (readme === null) board = { state: "none", path };
    else {
      const rows = parseRows(c, readme);
      board = { state: "ok", kind: legacy ? "legacy" : "private", path, total: rows.length, open: rows.filter((r) => !r.status.startsWith("✅")).length };
      if (legacy) board.warning = legacyNotice(c);
    }
  }
  const found = installedCli();
  const cli = found ? cliVersion(found) : null;
  if (isHeadless(a)) return headlessStatus(a, repo, c, cli, board);
  const ext = installedExtensionVersions();
  const legacy = installedExtensionVersions(LEGACY_EXTENSION_ID);
  const me = callerWindow();
  const wins = windows();

  const out = {
    project: repo,
    enabled: !!skillsHere,
    cli: { thisProgram: VERSION, installed: cli, path: native(join(BIN_DIR, `vixtab${platform.exeSuffix}`)) },
    extension: {
      id: EXTENSION_ID,
      installed: ext[0] ?? null,
      legacy: legacy.length ? { id: LEGACY_EXTENSION_ID, installed: legacy[0] } : null,
      windows: wins.map((w) => ({ pid: w.pid, version: w.version, folders: w.folders, thisWindow: w.pid === me })),
    },
    skills: { scope, scopeSaved: !!savedScope(), seenBy: skillsHere, version: usedVersion, global: describe(global), project: repo ? describe(project) : null },
    board,
    heavy: heavyJson(),
    running: runningJson(c),
    room: c ? roomJson(c) : null,
    merges: c ? handoverLines(c) : [],
    main: c ? verifyLines(c) : [],
  };
  if (has(a, "json")) return void console.log(JSON.stringify(out, null, 1));

  const latest = [VERSION, cli, ext[0], usedVersion].filter((v): v is string => !!v && v !== "?").sort((x, y) => compareVersions(y, x))[0] ?? VERSION;
  const old = (v: string | null | undefined) => (v && v !== "?" && compareVersions(v, latest) < 0 ? `  ← older than ${latest}` : "");
  console.log(
    repo
      ? `VixTab in ${native(repo)}: ${skillsHere ? "YES, its Claude Code sessions can use VixTab" : "NO, its sessions do not see the VixTab skills"}`
      : `${native(process.cwd())} is not a git repository: ${skillsHere ? "Claude Code sessions here see the VixTab skills (every project), but a ticket board needs a git repository" : "VixTab needs a git repository"}.`,
  );
  console.log(`  CLI        ${cli ? `v${cli}` : "not installed"} (${out.cli.path})${old(cli)}${cli !== VERSION ? `; this program v${VERSION}` : ""}`);
  console.log(`  extension  ${EXTENSION_ID} ${ext.length ? `v${ext[0]} installed` : "not installed"}${ext.length > 1 ? ` (also ${ext.slice(1).map((v) => `v${v}`).join(", ")})` : ""}${old(ext[0])}`);
  if (legacy.length) console.log(`             ${LEGACY_EXTENSION_ID} v${legacy[0]} still installed (VixTab's ID up to 0.6.0) — remove it: code --uninstall-extension ${LEGACY_EXTENSION_ID}`);
  for (const w of wins) console.log(`             window ${w.pid}: v${w.version}${w.pid === me ? " (this window)" : ""}  ${w.folders.map(native).join(", ")}${old(w.version) ? `${old(w.version)} — reopen that window to load the new one` : ""}`);
  console.log(`  skills     scope ${scope === "global" ? "every project" : "only chosen projects"}${savedScope() ? "" : " (default)"}; this project uses ${skillsHere === "project" ? "its own copies" : skillsHere === "global" ? "the copies for every project" : "none"}${usedVersion ? ` v${usedVersion}` : ""}${old(usedVersion)}`);
  console.log(`             every project (${native(globalSkillsDir())}): ${describe(global)}`);
  if (repo) console.log(`             this project (${native(projectSkillsDir(repo))}): ${describe(project)}`);
  const where = board.kind === "legacy" ? `${board.path} on ${mainRef(c!)}` : c && `${native(boardDir(c))} (private)`;
  if (bad) console.log(`  config     cannot be used, nothing is merged: ${bad}`);
  console.log(`  board      ${board.state === "ok" ? `${where}: ${board.total} ticket(s), ${board.open} not done` : board.state === "none" ? "none (create one: vixtab init, or let the orchestrator do it)" : "—"}`);
  if (board.warning) console.log(`             Warning: ${board.warning}`);
  console.log(heavyLine());
  console.log(runningLines(c));
  if (c) console.log(roomLine(c));
  printMain(out.merges, out.main);
  if (!skillsHere) console.log(`Enable it: click VixTab in the status bar of this repository, or run ${scope === "global" ? "vixtab setup" : "vixtab skills install"}.`);
}

/** status --headless: the CLI, the board, and the headless checks (no extension, window or skills lines). */
async function headlessStatus(a: ReturnType<typeof parseArgs>, repo: string | null, c: Config | null, cli: string | null, board: { state: string; kind?: string; total?: number; open?: number; warning?: string }): Promise<void> {
  const checks = await headlessChecks(c, { fetch: !has(a, "offline") });
  const bad = checks.filter((x) => x.status === "FAIL").length;
  process.exitCode = bad ? 1 : 0;
  const path = native(join(BIN_DIR, `vixtab${platform.exeSuffix}`));
  if (has(a, "json")) return void console.log(JSON.stringify({ project: repo, headless: true, ready: !bad, cli: { thisProgram: VERSION, installed: cli, path }, board, heavy: heavyJson(), running: runningJson(c), room: c ? roomJson(c) : null, merges: c ? handoverLines(c) : [], main: c ? verifyLines(c) : [], checks }, null, 1));
  console.log(
    repo
      ? `VixTab in ${native(repo)} (headless, no VS Code): ${bad ? `NOT READY, ${bad} check(s) failed` : "ready"}`
      : `${native(process.cwd())} is not a git repository: VixTab needs one.`,
  );
  console.log(`  CLI        ${cli ? `v${cli}` : "not installed"} (${path})${cli !== VERSION ? `; this program v${VERSION}` : ""}`);
  if (c) {
    const where = board.kind === "legacy" ? `${c.board}/README.md on ${mainRef(c)}` : `${native(boardDir(c))} (private)`;
    console.log(`  board      ${board.state === "ok" ? `${where}: ${board.total} ticket(s), ${board.open} not done` : board.state === "none" ? "none (create one: vixtab init)" : "—"}`);
  }
  console.log(heavyLine());
  console.log(runningLines(c));
  if (c && !checks.some((x) => x.name === "room")) console.log(roomLine(c));
  printMain(c ? handoverLines(c) : [], c ? verifyLines(c) : []);
  for (const x of checks) console.log(checkLine(x).replace(/^/gm, "  "));
}

/** The merge worker, what is handed over and what came back; whether main is verified, and the tests red on it. Nothing of what there is none. */
const printMain = (merges: string[], main: string[]) => {
  for (const [i, l] of merges.entries()) console.log(`${i ? "             " : "  merges     "}${l}`);
  for (const [i, l] of main.entries()) console.log(i ? `           ${l}` : `  verified   ${l}`);
};
/** This project's long operations running now (progress records), with their line. */
const runningJson = (c: Config | null) => (c ? projectProgress(c).map((r) => ({ ...r, line: progressLine(r) })) : []);
const runningLines = (c: Config | null) => {
  const runs = c ? projectProgress(c) : [], o = { bar: barsOn() }; // a bar where the fraction is known (no part lines here)
  return runs.length ? [`  running    ${progressLine(runs[0], Date.now(), o)}`, ...runs.slice(1).map((r) => `             ${progressLine(r, Date.now(), o)}`)].join("\n") : "  running    nothing (vixtab progress)";
};
/** The room on the drives, and the build folders as they were measured last. */
const roomLine = (c: Config) => ((r) => `  room       ${r.status === "WARN" ? "Warning: " : ""}${r.detail}`)(roomCheck(c, false));
/** The machine's heavy slots (shared by every project): who holds one, from which project. */
/** One holder of the pool; cpus: null when its note has none (an older vixtab); cpusDeclared: false for the default weight. */
const slotJson = (h: HeavySlot) => ({ name: h.name, project: h.project || null, pid: h.owner.pid, since: h.owner.at, capMB: h.capMB, cpus: h.cpus, cpusDeclared: h.declared, command: h.command });
const heavyJson = () => {
  const slots = heavySlots(), locked = lockedSlots();
  return {
    dir: native(machineLocksDir()),
    /** The machine's CPUs and the CPUs the holders hold, those of older vixtab notes left out. */
    cpus: machineCpus(),
    cpusHeld: [...slots, ...locked].reduce((t, h) => t + (h.cpus ?? 0), 0),
    slots: slots.map(slotJson),
    /** Slots of merges by an older vixtab, outside the shared ones. */
    locked: locked.map(slotJson),
  };
};
const heavyLine = () => {
  const [head, ...rest] = heavySlotLines();
  return [`  heavy      ${head.replace(/^heavy slots of this machine/, "machine slots")}`, ...rest.map((l) => `           ${l}`)].join("\n");
};
