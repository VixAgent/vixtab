// VixTab VS Code extension.
// 1. Bridge: executes tab commands that the `vixtab` CLI writes to ~/.cache/vixtab/commands/<pid>-<id>.cmd.json (pid = this
//    window's extension host), answering in <pid>-<id>.result.json. The window registers in ~/.cache/vixtab/windows/<pid>.json
//    and keeps its Claude tabs (count, labels, layout, its tab cap) in ~/.cache/vixtab/window-tabs/<pid>.json, rewritten at
//    every tab change and every 15 s, so the CLI counts tabs without asking the window.
// 2. UI: status bar button and commands to start an orchestrator tab, set up the CLI and the Claude Code skills (every project, or per repository), run the doctor,
//    and create a playground. The CLI ships inside this extension (bin/), built for the platform of the .vsix.
// 3. Remote jobs: one `vixtab remote watch` per machine while a job source is connected, the jobs in the panel, a notification
//    when one ends or asks, and Open result / Open on the web / Show log; jobs offered to run on this machine, with Open
//    (remote accept) and Decline (see "Remote jobs" below).
// 4. Progress: the running merges, heavy runs and gate waits of the window's project in the status bar, read from the CLI's
//    progress records (see "Progress" below), also in ticket windows.
const vscode = require("vscode");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFile, spawn } = require("node:child_process");

const CACHE = path.join(os.homedir(), ".cache", "vixtab");
const COMMANDS = path.join(CACHE, "commands");
const WINDOWS = path.join(CACHE, "windows");
const WINDOW_FILE = path.join(WINDOWS, `${process.pid}.json`);
const TABS_FILE = path.join(CACHE, "window-tabs", `${process.pid}.json`);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXE = process.platform === "win32" ? ".exe" : "";
const INSTALLED = path.join(os.homedir(), ".vixtab", "bin", `vixtab${EXE}`);
const SETTINGS = "@ext:vixagent.vixtab";
const LEGACY_ID = "phanthaitrung.vixtab"; // this extension's ID up to 0.6.0

let out;
const LOGS = path.join(CACHE, "logs");
const LOG_FILE = path.join(LOGS, `ext-${process.pid}.log`);
function log(s) {
  const line = `[${new Date().toISOString()}] ${s}`;
  if (out) out.appendLine(line);
  try {
    fs.mkdirSync(LOGS, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1 << 20) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    fs.appendFileSync(LOG_FILE, line + "\n");
  } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Tabs ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const isClaudeTab = (t) => t.input instanceof vscode.TabInputWebview && /claudeVSCodePanel/.test(t.input.viewType);

function layout() {
  return vscode.window.tabGroups.all.map((g) => ({
    column: g.viewColumn,
    active: g.isActive,
    tabs: g.tabs.map((t) => ({ label: t.label, claude: isClaudeTab(t), active: t.isActive })),
  }));
}

const claudeTabs = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter(isClaudeTab).map((t) => ({ t, column: g.viewColumn })));

// Most Claude tabs VixTab opens in this window (the CLI reads it with every layout, so a change applies to the next tab).
function maxTabs() {
  const n = Math.floor(Number(vscode.workspace.getConfiguration("vixtab").get("maxTabsPerWindow", 6)));
  return n >= 1 ? n : 6;
}

// stack: put the tab into the last group instead of a new column (ticket windows keep one group of stacked tabs).
// max: the CLI's cap for this window. The Claude tabs are counted again here, inside the queue of tab actions, because tabs may
// have opened since the CLI counted them: at the cap, nothing opens and the CLI chooses another window.
let opening = 0; // > 0 while a tab is being opened: a ticket window must not close itself meanwhile
async function openSession(args) {
  opening++;
  try {
    return await openSessionNow(args);
  } finally {
    opening--;
    publishTabs();
  }
}
// A tab label, or the label followed by one or more " (fork)" suffixes (Claude Code restores tabs as forks after a restart).
function sameLabel(actual, label) {
  if (actual === label) return true;
  if (typeof actual !== "string" || !actual.startsWith(label)) return false;
  const rest = actual.slice(label.length);
  return rest.length > 0 && rest.split(" (fork)").join("") === "";
}

async function openSessionNow({ session, prompt, focus = false, here = false, stack = false, label, max = 0 }) {
  if (!UUID.test(session || "")) throw new Error("session must be a UUID");
  const held = claudeTabs().length;
  if (max > 0 && held >= max) {
    log(`open ${session}: not opened, this window holds ${held} Claude tabs (max ${max})`);
    return { full: true, held, max, layout: layout() };
  }
  for (let attempt = 1; ; attempt++) {
    const groups = vscode.window.tabGroups.all;
    const last = Math.max(...groups.map((g) => g.viewColumn));
    const column = here ? vscode.window.tabGroups.activeTabGroup.viewColumn || 1 : stack ? last : last + 1;
    // Count tabs by (column, label): Tab objects are not guaranteed to keep their identity between reads.
    const EMPTY = "Claude Code";
    const count = (lab) => claudeTabs().filter((x) => x.column === column && x.t.label === lab).length;
    const countAll = (lab) => claudeTabs().filter((x) => sameLabel(x.t.label, lab)).length;
    const emptyBefore = count(EMPTY), wantedBefore = countAll(label || "");

    // claude-vscode.editor.open(sessionId, initialPrompt, viewColumn | showOptions, group, fullEditor, options) — Claude Code's
    // own command (not a public API; checked with Claude Code 2.1.280 and 2.1.308). initialPrompt only pre-fills the input.
    try {
      await vscode.commands.executeCommand("claude-vscode.editor.open", session, prompt || undefined, { viewColumn: column, preserveFocus: !focus }, undefined, undefined, { programmatic: "pin-to-panel" });
    } catch (err) {
      if (/disposed/i.test(String(err && err.message))) throw new Error("reload needed: Claude Code's tab state in this window is broken (\"Webview is disposed\"); reload the window (Developer: Reload Window) — this restarts the Claude sessions of this window");
      throw err;
    }
    if (!label) {
      await sleep(300);
      if (!here && !stack) await vscode.commands.executeCommand("workbench.action.evenEditorWidths");
      return { column, layout: layout() };
    }
    // The tab takes its label from the session title once Claude Code has loaded the session. A tab still called
    // "Claude Code" means it could not load it (busy extension host, session list not refreshed yet) and opened an EMPTY
    // conversation instead: close that one and try again.
    let ok = false;
    for (let i = 0; i < 40 && !ok; i++) {
      await sleep(250);
      ok = countAll(label) > wantedBefore;
    }
    // Only ever close a tab that is exactly an empty "Claude Code" conversation that appeared in the new column just now.
    const fresh = !ok && count(EMPTY) > emptyBefore ? claudeTabs().filter((x) => x.column === column && x.t.label === EMPTY).pop() : null;
    if (ok) {
      if (!here && !stack) await vscode.commands.executeCommand("workbench.action.evenEditorWidths");
      return { column, labeled: true, attempts: attempt, layout: layout() };
    }
    log(`open ${session}: tab did not show "${label}" (attempt ${attempt}${fresh ? ", an empty conversation opened instead: closing it" : ""})`);
    if (fresh) await closeWithTimeout(fresh.t);
    if (attempt >= 3) return { column, labeled: false, attempts: attempt, layout: layout() };
    await sleep(1500 * attempt);
  }
}

// Closing a Claude tab makes Claude Code shut its CLI down, which can take a minute (MCP servers closing). Wait for it: two
// Claude tabs disposed at the same moment can leave Claude Code 2.1.x with a disposed panel in its session map, after which
// every claude-vscode.editor.open fails with "Webview is disposed" until the window is reloaded.
async function closeWithTimeout(tab, ms = 120000) {
  const column = tab.group.viewColumn, label = tab.label;
  const before = claudeTabs().filter((x) => x.column === column && x.t.label === label).length;
  await Promise.race([vscode.window.tabGroups.close(tab), sleep(ms)]);
  for (let i = 0; i < 40 && claudeTabs().filter((x) => x.column === column && x.t.label === label).length >= before; i++) await sleep(250);
  await sleep(1000);
}

// column: only a tab of that column (several can be called "Claude Code").
async function closeTab({ label, column }) {
  const matches = claudeTabs().filter((x) => sameLabel(x.t.label, label) && (!column || x.column === column)).map((x) => x.t);
  if (matches.length !== 1) return { closed: false, matches: matches.length, layout: layout() };
  await closeWithTimeout(matches[0]);
  await vscode.commands.executeCommand("workbench.action.evenEditorWidths");
  publishTabs();
  return { closed: true, matches: 1, layout: layout() };
}

const ACTIONS = {
  layout: async () => ({ layout: layout(), maxTabs: maxTabs() }),
  open: openSession,
  close: closeTab,
  even: async () => {
    await vscode.commands.executeCommand("workbench.action.evenEditorWidths");
    return { layout: layout() };
  },
  join: async () => {
    await vscode.commands.executeCommand("workbench.action.joinAllGroups");
    return { layout: layout() };
  },
  ping: async () => ({ pid: process.pid }),
};

// ── Bridge ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
const busy = new Set();
let queue = Promise.resolve(); // one tab-changing action at a time
const serial = (fn) => {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
};
async function handle(name) {
  const m = /^(\d+)-([A-Za-z0-9_-]+)\.cmd\.json$/.exec(name);
  if (!m || Number(m[1]) !== process.pid || busy.has(name)) return;
  busy.add(name);
  const cmdFile = path.join(COMMANDS, name);
  const resultFile = path.join(COMMANDS, `${m[1]}-${m[2]}.result.json`);
  let text;
  try {
    // fs.watch may report a file twice; the second time it is already gone.
    text = fs.readFileSync(cmdFile, "utf8");
    fs.unlinkSync(cmdFile);
  } catch {
    busy.delete(name);
    return;
  }
  let result;
  const t0 = Date.now();
  try {
    const cmd = JSON.parse(text);
    log(`${cmd.action} ${cmd.session || cmd.label || ""}: start (queued ${Math.max(0, Date.now() - Number(m[2].slice(0, 13)))} ms)`);
    const action = ACTIONS[cmd.action];
    if (!action) throw new Error(`unknown action "${cmd.action}"`);
    result = { ok: true, ...(await (cmd.action === "layout" || cmd.action === "ping" ? action(cmd) : serial(() => action(cmd)))) };
    log(`${cmd.action} ${cmd.session || cmd.label || ""}: ok in ${Date.now() - t0} ms`);
  } catch (e) {
    result = { ok: false, error: String((e && e.message) || e) };
    log(`command failed: ${result.error}`);
  } finally {
    busy.delete(name);
  }
  fs.writeFileSync(`${resultFile}.tmp`, JSON.stringify(result));
  fs.renameSync(`${resultFile}.tmp`, resultFile);
}

// A ticket window that VixTab opened closes itself once it has no Claude tab left — however the tabs were closed (by VixTab,
// by the user, by Claude Code). Only after it has held at least one Claude tab (a new window is empty for a few seconds), never
// while VixTab is opening a tab in it (a retry briefly closes an empty conversation), and only if still empty 5 s later.
let hadClaudeTab = false, closeTimer = null;
function watchTicketWindow(context) {
  if (!isTicketWindow()) return;
  const check = () => {
    const n = claudeTabs().length;
    if (n > 0) hadClaudeTab = true;
    if (closeTimer) clearTimeout(closeTimer), (closeTimer = null);
    if (n > 0 || !hadClaudeTab || opening > 0 || !vscode.workspace.getConfiguration("vixtab").get("closeEmptyTicketWindows", true)) return;
    closeTimer = setTimeout(() => {
      if (claudeTabs().length || opening > 0) return;
      log("no Claude tab left: closing this ticket window");
      try {
        fs.unlinkSync(workspaceFile());
      } catch {}
      void vscode.commands.executeCommand("workbench.action.closeWindow");
    }, 5000);
  };
  context.subscriptions.push(vscode.window.tabGroups.onDidChangeTabs(check), vscode.window.tabGroups.onDidChangeTabGroups(check), { dispose: () => closeTimer && clearTimeout(closeTimer) });
  check();
}
const scan = () => {
  try {
    for (const f of fs.readdirSync(COMMANDS)) void handle(f);
  } catch {}
};

// A ticket window is a VS Code window that VixTab opened from <repo>/.vixtab/windows/<project>-tickets-N.code-workspace.
const workspaceFile = () => (vscode.workspace.workspaceFile && vscode.workspace.workspaceFile.scheme === "file" ? vscode.workspace.workspaceFile.fsPath : null);
const isTicketWindow = () => /[\\/]\.vixtab[\\/]windows[\\/][^\\/]+\.code-workspace$/i.test(workspaceFile() || "");

let registeredAt = "";
function registerWindow(context) {
  fs.mkdirSync(WINDOWS, { recursive: true });
  const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
  registeredAt = new Date().toISOString();
  const info = { pid: process.pid, folders, version: context.extension.packageJSON.version, at: registeredAt, kind: isTicketWindow() ? "tickets" : "main", workspaceFile: workspaceFile() };
  fs.writeFileSync(`${WINDOW_FILE}.tmp`, JSON.stringify(info));
  fs.renameSync(`${WINDOW_FILE}.tmp`, WINDOW_FILE);
  publishTabs();
}

// The window's Claude tabs for the CLI: written whenever they change (VS Code tab events, and right after each open or close
// this extension performs) and every 15 s as a heartbeat. A file whose heartbeat stopped belongs to a window that no longer
// runs its extension host normally: the CLI does not put new tabs there. Readers on Windows can make the rename fail for a
// moment: the next change or heartbeat writes it again.
function publishTabs() {
  if (!registeredAt) return;
  const tabs = claudeTabs();
  const state = { pid: process.pid, at: registeredAt, beat: Date.now(), maxTabs: maxTabs(), claude: tabs.length, labels: tabs.map((x) => x.t.label), layout: layout() };
  try {
    fs.mkdirSync(path.dirname(TABS_FILE), { recursive: true });
    fs.writeFileSync(`${TABS_FILE}.tmp`, JSON.stringify(state));
    fs.renameSync(`${TABS_FILE}.tmp`, TABS_FILE);
  } catch (e) {
    log(`could not write ${TABS_FILE}: ${(e && e.message) || e}`);
  }
}
let publishTimer = null;
const tabsChanged = () => {
  if (publishTimer) return;
  publishTimer = setTimeout(() => {
    publishTimer = null;
    publishTabs();
  }, 150);
};
function watchTabs(context) {
  const beat = setInterval(publishTabs, 15000);
  context.subscriptions.push(
    vscode.window.tabGroups.onDidChangeTabs(tabsChanged),
    vscode.window.tabGroups.onDidChangeTabGroups(tabsChanged),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("vixtab.maxTabsPerWindow") && tabsChanged()),
    { dispose: () => (clearInterval(beat), publishTimer && clearTimeout(publishTimer)) },
  );
}

// ── CLI ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
let ctx;
let remote = null; // Remote (below): remote jobs
function cliPath() {
  const bundled = path.join(ctx.extensionPath, "bin", `vixtab${EXE}`);
  if (fs.existsSync(bundled)) {
    if (!EXE) {
      try {
        fs.chmodSync(bundled, 0o755);
      } catch {}
    }
    return bundled;
  }
  if (fs.existsSync(INSTALLED)) return INSTALLED;
  // Not started by its name: Windows looks for that in the current folder first, which may be a repository. Nowhere: the error names the place it belongs in.
  const folders = (process.env.PATH || "").split(path.delimiter).map((d) => d.replace(/"/g, "")).filter((d) => (EXE ? /^([a-z]:[\\/]|[\\/]{2})/i : /^\//).test(d));
  return folders.map((d) => path.join(d, `vixtab${EXE}`)).find((f) => fs.existsSync(f)) || INSTALLED;
}

// quiet: background reads for the side panel — nothing in the output channel unless they fail.
function runCli(args, cwd, quiet = false) {
  return new Promise((resolve) => {
    const env = { ...process.env, VIXTAB_EXT_HOST_PID: String(process.pid) };
    if (!quiet) log(`$ vixtab ${args.join(" ")}`);
    execFile(cliPath(), args, { cwd: cwd || os.homedir(), env, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      const text = `${stdout || ""}${stderr || ""}`.trim();
      if (text && !quiet) out.appendLine(text);
      resolve({ code, text, stdout: stdout || "" });
    });
  });
}

async function pickFolder() {
  const fs_ = vscode.workspace.workspaceFolders || [];
  if (!fs_.length) {
    vscode.window.showWarningMessage("VixTab: open a folder (a git repository) first.");
    return null;
  }
  if (fs_.length === 1) return fs_[0].uri.fsPath;
  const pick = await vscode.window.showQuickPick(fs_.map((f) => ({ label: f.name, description: f.uri.fsPath, f })), { placeHolder: "Orchestrate which folder?" });
  return pick ? pick.f.uri.fsPath : null;
}

// Skills scope (the user's choice): "allProjects" (default) = skills in ~/.claude/skills, every Claude Code session of every
// project can use VixTab; "perProject" = only the repositories the user orchestrates get them (<repo>/.claude/skills, kept out
// of git). The CLI saves the choice in ~/.vixtab/config.json; the setting wins when the user has set it explicitly.
const needsSetup = () => !(fs.existsSync(INSTALLED) || fs.existsSync(path.join(os.homedir(), ".vixtab", "bin", "vixtab")));
const PREFS = path.join(os.homedir(), ".vixtab", "config.json");
/** A JSON file that a person edits, as the CLI reads it: without the byte order mark that some editors put first. */
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
function scope() {
  const s = vscode.workspace.getConfiguration("vixtab").inspect("skillsScope");
  const explicit = (s && s.globalValue) || null; // for every project: not what a repository's .vscode/settings.json says
  if (explicit) return explicit === "perProject" ? "project" : "global";
  try {
    const saved = readJson(PREFS).skillsScope;
    if (saved === "project" || saved === "global") return saved;
  } catch {}
  return "global";
}

// Usage limit (percent): at or above it on the Claude account's 5-hour session or week, the orchestrator pauses its ticket
// sessions and new tabs do not open. The CLI keeps it in ~/.vixtab/config.json for every project; a setting the user has set
// explicitly is copied there (`vixtab usage limit <n>`).
function usageLimitSetting() {
  const s = vscode.workspace.getConfiguration("vixtab").inspect("usageLimit");
  const v = s && s.globalValue; // as in scope()
  return Number.isInteger(v) && v >= 1 && v <= 100 ? v : null;
}
async function syncUsageLimit(announce) {
  const n = usageLimitSetting();
  if (n === null) return;
  let saved = null;
  try {
    saved = readJson(PREFS).usageLimit;
  } catch {}
  if (saved === n) return;
  const r = await runCli(["usage", "limit", String(n)], undefined, !announce);
  if (r.code !== 0) out.show(true);
  else if (announce) vscode.window.setStatusBarMessage(`VixTab: usage limit = ${n} % for every project`, 8000);
}

async function setup(silent, chosen) {
  const sc = chosen || scope();
  const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "VixTab: setting up…" }, () => runCli(["setup", "--scope", sc]));
  if (r.code !== 0) {
    out.show(true);
    vscode.window.showErrorMessage("VixTab setup failed — see the VixTab output.");
    return false;
  }
  if (!silent)
    vscode.window.showInformationMessage(
      sc === "global"
        ? "VixTab is ready for every project: click 'VixTab' in the status bar of any repository, or ask Claude Code to use VixTab."
        : "VixTab is ready: click 'VixTab' in the status bar of a repository — that repository gets the skills, other projects are untouched.",
    );
  return true;
}

async function orchestrate() {
  const folder = await pickFolder();
  if (!folder) return;
  if (needsSetup() && !(await setup(true))) return;
  const sk = await runCli(scope() === "global" ? ["skills", "install", "--global"] : ["skills", "install"], folder);
  if (sk.code !== 0) {
    out.show(true);
    vscode.window.showErrorMessage(`VixTab: could not install the Claude Code skills for ${folder} (is it a git repository?) — see the VixTab output.`);
    return;
  }
  // The CLI adds the project's session prefix (VE-Orchestrator); exit 5 = that label is open already: try the next number.
  let name = "Orchestrator";
  const prompt = vscode.workspace.getConfiguration("vixtab").get("orchestratorPrompt") || "/vixtab-orchestrate ";
  const open = (trust) =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `VixTab: opening "${name}"…` }, () =>
      runCli(["session", "open", name, "--cwd", folder, "--here", "--focus", "--no-gate", "--prompt", prompt, ...(trust ? ["--trust"] : [])], folder),
    );
  let r = await open(false);
  for (let i = 2; r.code === 5 && i <= 9; i++) {
    name = `Orchestrator ${i}`;
    r = await open(false);
  }
  if (r.code === 3 && /^trust:/m.test(r.text)) {
    const yes = "Trust folder and continue";
    const ans = await vscode.window.showWarningMessage(
      `Claude Code has not been told to trust this folder yet:\n${folder}\n\nVixTab opens Claude sessions here, so Claude Code asks once whether you trust the files in this folder (its settings may run commands). Trust it?`,
      { modal: true },
      yes,
    );
    if (ans !== yes) return;
    r = await open(true);
  }
  if (r.code !== 0) {
    out.show(true);
    vscode.window.showErrorMessage(`VixTab: could not open the orchestrator tab (exit ${r.code}) — see the VixTab output.`);
    return;
  }
  const label = (/ label=(.+?) auto_name=/.exec(r.stdout) || [])[1] || name;
  vscode.window.setStatusBarMessage(`VixTab: "${label}" is ready — type your goal after ${prompt.trim()} and press Enter.`, 15000);
}

async function doctor() {
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  out.show(true);
  await runCli(["doctor"], folder ? folder.uri.fsPath : undefined);
}

async function showStatus() {
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  out.show(true);
  await runCli(["status"], folder ? folder.uri.fsPath : undefined);
}

// Quick, local answer for the status-bar tooltip: is VixTab usable in this folder, and which versions.
function skillVersion(file) {
  try {
    const m = /vixtab-managed v(\d+\.\d+\.\d+)/.exec(fs.readFileSync(file, "utf8"));
    return m ? m[1] : "older than 0.4.1";
  } catch {
    return null;
  }
}
function tooltip(version) {
  const folder = (vscode.workspace.workspaceFolders || [])[0];
  const claude = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const proj = folder ? skillVersion(path.join(folder.uri.fsPath, ".claude", "skills", "vixtab-orchestrate", "SKILL.md")) : null;
  const glob = skillVersion(path.join(claude, "skills", "vixtab-orchestrate", "SKILL.md"));
  const where = proj ? `this project's skills v${proj}` : glob ? `skills for every project v${glob}` : null;
  const md = new vscode.MarkdownString(
    [
      `**VixTab ${version}** (extension in this window)`,
      "",
      where ? `✔ This project can use VixTab — ${where}.` : "✘ This project's Claude Code sessions do not see VixTab yet — click to set it up here.",
      `Skills scope: ${scope() === "global" ? "every project" : "only chosen projects"} · CLI: ${needsSetup() ? "not installed" : "~/.vixtab/bin"}`,
      "",
      "Click: start an orchestrator tab · *VixTab: Show status* for every version",
    ].join("\n\n"),
  );
  return md;
}

// ── Progress ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The CLI writes one record per running long operation in <project home>/progress/<pid>.json (src/core/progress.ts) and
// lists the homes in ~/.vixtab/locks/progress-homes/. The status bar shows those of this window's project, read straight from
// the files (no CLI call per refresh): every 5 s while any runs, every 15 s otherwise. The line format is the CLI's.
const PROGRESS_HOMES = path.join(process.env.VIXTAB_MACHINE_LOCKS || path.join(os.homedir(), ".vixtab", "locks"), "progress-homes");
const pathKey = (p) => {
  const k = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? k.toLowerCase() : k;
};
const inside = (p, root) => {
  const a = pathKey(p), b = pathKey(root);
  return a === b || a.startsWith(`${b}/`);
};
/** The folders of this window, and for a ticket window the repository its workspace file belongs to. */
function windowFolders() {
  const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath);
  const ws = workspaceFile();
  if (ws && isTicketWindow()) folders.push(path.dirname(path.dirname(path.dirname(ws))));
  return folders;
}
function progressAlive(r) {
  if (r.host && r.host !== os.hostname()) return true; // another machine's (a shared folder): cannot tell
  // The pid may be another process's by now: the machine has started since the record was written, or (Linux, as the CLI: the
  // start time in clock ticks of 10 ms) the process with that pid started at another time than the record's. Windows has no
  // cheap way to ask for a start time here: there the CLI removes the record the next time it reads them.
  if (Date.parse(r.updatedAt || r.startedAt) < Date.now() - os.uptime() * 1000 - 2000) return false;
  try {
    if (r.started && process.platform === "linux") {
      const st = fs.readFileSync(`/proc/${r.pid}/stat`, "utf8");
      return Math.abs(Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[19]) * 10 - r.started) <= 2000;
    }
    process.kill(r.pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}
/** This window's project's running long operations, oldest first. */
function readProgressRecords() {
  const out_ = [];
  for (const { home } of projectHomes())
    for (const r of readRecords(path.join(home, "progress"), ".json"))
      if (typeof r.pid === "number" && typeof r.phase === "string" && progressAlive(r)) out_.push(r);
  return out_.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}
/** The VixTab folders of the projects this window has open ({ home, repo }), from the index the CLI keeps of them. */
function projectHomes() {
  const folders = windowFolders(), seen = new Set();
  return readRecords(PROGRESS_HOMES, ".json").filter((idx) => {
    if (typeof idx.home !== "string" || seen.has(pathKey(idx.home))) return false;
    seen.add(pathKey(idx.home));
    return folders.some((f) => (idx.repo && (inside(f, idx.repo) || inside(idx.repo, f))) || inside(f, idx.home));
  });
}
/** The objects in the JSON files of `dir` whose names end with `end`; one that cannot be read now is left out. */
function readRecords(dir, end) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(end));
  } catch {}
  return names.flatMap((n) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) || [];
    } catch {
      return [];
    }
  });
}
const fmtDur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return r ? `${m}m${String(r).padStart(2, "0")}s` : `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
};
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th"}`;
/** The CLI's progress line (progressLine in src/core/progress.ts). */
function progressLine(r, now = Date.now()) {
  const el = now - Date.parse(r.phaseStartedAt), exp = r.expectedMs;
  let s = `[${r.kind} ${Array.isArray(r.ids) ? r.ids.join(", ") : r.label}] ${r.phase} ${fmtDur(el)}`;
  if (exp > 0)
    s += el > exp ? ` of ~${fmtDur(exp)}, longer than usual (+${fmtDur(el - exp)})` : ` of ~${fmtDur(exp)} (${Math.min(99, Math.round((el / exp) * 100))}%), eta ${fmtDur(exp - el)}`;
  if (r.step) s += ` · step ${r.step.i}/${r.step.n} ${r.step.name}`;
  if (r.place) s += ` · ${ordinal(r.place.position)} of ${r.place.waiting} in line`;
  if (r.total) s += ` · ${r.done || 0}/${r.total}${r.unit ? ` ${r.unit}` : ""}`;
  if (r.detail) s += ` (${r.detail})`;
  return s;
}
/** "T-035 tests-pre 42%", "T-036 wait-batch 2nd 4m" (its place in line, the time left), "T-037 tests-locked +1m20s" (past its estimate), "T-038 run 2m30s". */
function progressShort(r, now = Date.now()) {
  const el = now - Date.parse(r.phaseStartedAt), exp = r.expectedMs;
  const how = r.place ? `${ordinal(r.place.position)}${exp > el ? ` ${fmtDur(exp - el)}` : ""}` : exp > 0 ? (el > exp ? `+${fmtDur(el - exp)}` : `${Math.min(99, Math.round((el / exp) * 100))}%`) : fmtDur(el);
  return `${r.label} ${r.phase} ${how}`;
}
/**
 * How far a running phase (or a part of one) is, 0..0.99: by its expected time, else by its counts; a part that ended is 1.
 * null: nothing to draw (no estimate and no counts, or a place in line, which is said in words).
 */
function progressFraction(r, now = Date.now()) {
  if (r.state && r.state !== "running") return 1;
  if (r.place) return null;
  const el = now - Date.parse(r.phaseStartedAt || r.startedAt);
  if (r.expectedMs > 0 && Number.isFinite(el)) return Math.max(0, Math.min(0.99, el / r.expectedMs));
  if (r.total > 0 && r.done != null) return Math.max(0, Math.min(0.99, r.done / r.total));
  return null;
}
const BAR_CELLS = 5;
/** The status bar's ●●●○○ (Segoe UI and the macOS / Linux UI fonts have both): the last cell fills only at 1. */
function progressBar(f) {
  const n = f >= 1 ? BAR_CELLS : Math.max(0, Math.min(BAR_CELLS - 1, Math.round((f || 0) * BAR_CELLS)));
  return "●".repeat(n) + "○".repeat(BAR_CELLS - n);
}
/** The tooltip's bar, in a code block in the editor font: the CLI's textBar (src/core/progress.ts). */
function textBar(f, width = 20) {
  const halves = Math.floor(Math.min(1, Math.max(0, f || 0)) * width * 2), full = Math.floor(halves / 2), half = halves % 2;
  return "█".repeat(full) + (half ? "▌" : "") + "─".repeat(width - full - half);
}
/** "T-035 ●●○○○ 42% 3m" (the time left), "… +1m20s" past the estimate; without a fraction, progressShort's words. */
function progressChip(r, now = Date.now()) {
  const f = progressFraction(r, now);
  if (f == null) return progressShort(r, now);
  const el = now - Date.parse(r.phaseStartedAt), exp = r.expectedMs;
  const how = !(exp > 0) ? `${Math.round(f * 100)}%` : el > exp ? `+${fmtDur(el - exp)}` : `${Math.min(99, Math.round(f * 100))}% ${fmtDur(exp - el)}`;
  return `${r.label} ${progressBar(f)} ${how}`;
}
const ACTIVE_MARK = "▸";
/**
 * Whether the operation belongs to the ticket of the tab labeled `tabLabel` (or a fork of it), the label being
 * `<prefix>-<id>`; a batch of the merge worker (`ids`) belongs to each of its tickets. A record of an older vixtab has no
 * `id`: its `label` stands for it.
 */
function ofTabTicket(r, tabLabel, prefix) {
  const names = Array.isArray(r.ids) ? r.ids : [r.id === undefined ? r.label : r.id];
  return !!tabLabel && !!prefix && names.some((name) => typeof name === "string" && !!name && sameLabel(tabLabel, name.startsWith(`${prefix}-`) ? name : `${prefix}-${name}`));
}
/** The active tab's ticket first, the rest in their order; `active` holds that ticket's operations. */
function orderByActive(runs, tabLabel, prefixOf) {
  const active = new Set(runs.filter((r) => ofTabTicket(r, tabLabel, prefixOf(r))));
  return { runs: [...active, ...runs.filter((r) => !active.has(r))], active };
}
/** "3 running ●●●○○ · 2 in line · next T-051 in 2m": the mean fraction, and the operation with the least estimated time left. */
function progressSummary(runs, now = Date.now()) {
  const fs_ = runs.map((r) => progressFraction(r, now)).filter((f) => f != null);
  const waits = runs.filter((r) => r.place).length;
  let s = `${runs.length - waits} running`;
  if (fs_.length) s += ` ${progressBar(fs_.reduce((a, b) => a + b, 0) / fs_.length)}`;
  if (waits) s += ` · ${waits} in line`;
  let next = null;
  for (const r of runs) {
    const left = r.expectedMs - (now - Date.parse(r.phaseStartedAt));
    // A place in line ends in a turn, not in a result; past its estimate, nobody knows when it ends.
    if (r.place || !(r.expectedMs > 0) || !(left > 0)) continue;
    if (!next || left < next.left) next = { r, left };
  }
  return next ? `${s} · next ${next.r.label} in ${fmtDur(next.left)}` : s;
}
/**
 * The status bar's text for runs in display order: a chip each up to `max` operations; past it, the active tab's chip (if it
 * has one) and a summary of all.
 */
function progressStatusText(runs, now = Date.now(), { active = new Set(), max = 3 } = {}) {
  const chip = (r) => `${active.has(r) ? ACTIVE_MARK : ""}${progressChip(r, now)}`;
  if (runs.length <= max) return runs.map(chip).join(" · ");
  const first = runs.find((r) => active.has(r));
  return [...(first ? [chip(first)] : []), progressSummary(runs, now)].join(" · ");
}
/** An operation's lines in the tooltip: its bar and the CLI's line, then a bar per part. */
function progressTooltipLines(r, now = Date.now()) {
  const f = progressFraction(r, now);
  const lines = [`${f == null ? "" : `${textBar(f)} `}${progressLine(r, now)}`];
  const parts = Array.isArray(r.parts) ? r.parts.filter((p) => p && typeof p.name === "string") : [];
  const width = Math.max(0, ...parts.map((p) => p.name.length));
  for (const p of parts) {
    const pf = progressFraction(p, now);
    const count = p.total > 0 ? `${p.done || 0}/${p.total}` : pf != null && p.state === "running" ? `${Math.round(pf * 100)}%` : "";
    const state = p.state === "running" ? (pf == null ? "running" : "") : p.state === "ok" ? "" : p.state;
    lines.push(["  " + p.name.padEnd(width), pf == null ? "" : textBar(pf), count, state].filter(Boolean).join(" "));
  }
  return lines;
}
/** The label of the window's active editor tab when it is a Claude Code tab, else null. */
function activeClaudeLabel() {
  const t = vscode.window.tabGroups.activeTabGroup?.activeTab;
  return t && isClaudeTab(t) ? t.label : null;
}
/** The tab label prefix of a record's project, as the CLI resolves it (config, else the folder's initials). */
function recordPrefix(r) {
  for (const dir of [r.project, r.home]) {
    if (!dir) continue;
    try {
      const p = readJson(path.join(dir, "vixtab.config.json")).sessionPrefix;
      if (p) return p;
      break;
    } catch {}
  }
  return r.project ? folderPrefix(path.basename(r.project)) : null;
}
/** folderPrefix in src/core/config.ts. */
function folderPrefix(folder) {
  const words = folder.normalize("NFD").replace(/\p{M}/gu, "").replace(/\u0111/gi, "d").split(/[^A-Za-z0-9]+/).filter(Boolean);
  const p = words.length > 1 ? words.map((w) => w[0]).join("").slice(0, 4) : (words[0] ?? "").slice(0, 3);
  return p.toUpperCase() || "VT";
}
function progressItem(context) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  item.command = "vixtab.showProgress";
  let timer = null, shownFor = null;
  const tick = () => {
    const config = vscode.workspace.getConfiguration("vixtab");
    const all = config.get("statusBar") ? readProgressRecords() : [];
    shownFor = activeClaudeLabel();
    if (!all.length) item.hide();
    else {
      const now = Date.now();
      const { runs, active } = orderByActive(all, shownFor, recordPrefix);
      const max = Math.max(1, Math.min(6, Math.trunc(Number(config.get("statusBarMaxItems"))) || 3));
      item.text = `$(sync~spin) ${progressStatusText(runs, now, { active, max })}`;
      const blocks = runs.map((r) => {
        const [head, ...parts] = progressTooltipLines(r, now);
        return ["```text", `${active.has(r) ? ACTIVE_MARK : ""}${head}`, ...parts, "```"].join("\n");
      });
      item.tooltip = new vscode.MarkdownString(["**VixTab — running now**", "", ...blocks, "", "Click: *vixtab progress* in the output"].join("\n\n"));
      item.show();
    }
    clearTimeout(timer);
    timer = setTimeout(tick, all.length ? 5000 : 15000);
  };
  // Another tab came to the front: reorder at once.
  const onTabs = () => activeClaudeLabel() !== shownFor && tick();
  context.subscriptions.push(
    item,
    { dispose: () => clearTimeout(timer) },
    vscode.window.tabGroups.onDidChangeTabs(onTabs),
    vscode.window.tabGroups.onDidChangeTabGroups(onTabs),
    vscode.workspace.onDidChangeConfiguration((e) => (e.affectsConfiguration("vixtab.statusBar") || e.affectsConfiguration("vixtab.statusBarMaxItems")) && tick()),
  );
  tick();
}
async function showProgress() {
  const folder = windowFolders()[0];
  out.show(true);
  await runCli(["progress"], folder);
}

// ── Tickets that the merge worker returned (<home>/handover/<id>.result.json, src/core/handover.ts) ───────────────────────
/** Those of this window's projects that nobody has taken up again. */
const readReturned = () =>
  projectHomes().flatMap(({ home, repo }) => readRecords(path.join(home, "handover"), ".result.json").filter((o) => o.result === "returned" && typeof o.id === "string").map((o) => ({ ...o, home, project: repo })));
/** "VixTab: T-003 came back from the merge — Tests failed (exit 1): test/c.test.ts". */
const returnedText = (o) => `VixTab: ${o.id} came back from the merge — ${String(o.message || o.reason).split("\n")[0].replace(/ Output: .*$/, "")}`;
/** The full drives that the merge workers of this window's projects wait for (<home>/handover/no-room, src/core/room.ts). */
const readNoRoom = () =>
  projectHomes().flatMap(({ home, repo }) => {
    try {
      const l = JSON.parse(fs.readFileSync(path.join(home, "handover", "no-room"), "utf8"));
      const waits = Array.isArray(l.tickets) && l.tickets.some((id) => fs.existsSync(path.join(home, "handover", `${id}.json`))); // a worker that was stopped has left it
      return waits && !l.brief && typeof l.text === "string" && typeof l.needs === "string" ? [{ ...l, home, project: repo }] : [];
    } catch {
      return [];
    }
  });
/** "VixTab: no room on D: (312M free) — the merge of T-001, T-002 waits, and goes on by itself with 624M free". needs "": it was a write that was refused, which needs next to nothing, and is tried again. */
const noRoomText = (l) => `VixTab: ${l.text} — the merge of ${l.tickets.join(", ")} waits, and ${l.needs ? `goes on by itself with ${l.needs} free` : "is tried again by itself"}`;
/** Each return is said once on this machine: by the window that has the ticket's tab, else by one that has the project open. So is each full drive that the merges wait for. */
function watchReturned(context) {
  const seen = new Set();
  const tick = () => {
    for (const l of readNoRoom()) {
      const key = [pathKey(l.home), "no-room", l.since];
      if (seen.has(key.join("\n"))) continue;
      seen.add(key.join("\n"));
      setTimeout(async () => {
        if (!markNotified(NOTIFIED, key, "no room\n")) return;
        const what = "Show what can go";
        if ((await vscode.window.showWarningMessage(noRoomText(l), what)) !== what) return;
        out.show(true);
        await runCli(["worktree", "prune", "--build", "--dry-run"], l.project || l.home);
      }, vscode.window.state.focused ? 0 : 3000); // the window that is looked at says it
    }
    for (const o of readReturned()) {
      const key = [pathKey(o.home), o.id, o.at], label = `${recordPrefix(o)}-${o.id}`;
      if (seen.has(key.join("\n"))) continue;
      seen.add(key.join("\n"));
      const here = claudeTabs().some((x) => sameLabel(x.t.label, label));
      setTimeout(async () => {
        if (!markNotified(NOTIFIED, key, `${o.id} returned\n`)) return;
        const open = here ? "Open session" : "Open ticket", log_ = "Show output";
        const a = await vscode.window.showWarningMessage(returnedText(o), open, ...(o.log && fs.existsSync(o.log) ? [log_] : []));
        if (a === open && !(await revealTab(label))) await showTicket(o.id, o.project);
        if (a === log_) await vscode.window.showTextDocument(vscode.Uri.file(o.log));
      }, here ? 0 : vscode.window.state.focused ? 6000 : 9000); // longer than a window with the tab takes to look (5 s)
    }
  };
  const timer = setInterval(tick, 5000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
}
/** Where the notifications shown on this machine are marked, one file each (cleaned by Remote). */
const NOTIFIED = path.join(CACHE, "remote", "notified");
/** Creates the marker file of a notification in `dir`; false when it exists (another window, or an earlier run, showed it). */
function markNotified(dir, parts, text) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, crypto.createHash("sha1").update(parts.join("\n")).digest("hex")), text, { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

// ── Timeline ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The Timeline view (under the VixTab tree; it can be dragged to the bottom panel) and the editor tab of "VixTab: Open
// Timeline" draw `vixtab timeline --json` (timeline-view.js; the model is src/core/timeline.ts). The CLI is asked only while a
// page is visible: every 3 s while a merge, heavy run or gate wait runs, every 10 s otherwise, and at once when a page shows
// or its range changes (the page itself grows running bars to now in between). The orientation (rows | columns) is
// remembered per workspace; the setting vixtab.timeline.orientation is the default. Clicking a row shows that ticket's
// Claude tab when this window has it, otherwise the ticket.
const timelineView = require("./timeline-view.js");
/** The data each range needs: what is in view and some of what came before it, to scroll back to. */
const TIMELINE_SINCE = { "1h": "6h", "6h": "24h", "24h": "72h", all: "all" };
const ORIENTATION_KEY = "vixtab.timeline.orientation";
function timelineOrientation() {
  const saved = ctx.workspaceState.get(ORIENTATION_KEY);
  if (saved === "rows" || saved === "columns") return saved;
  return vscode.workspace.getConfiguration("vixtab").get("timeline.orientation") === "columns" ? "columns" : "rows";
}
const FOCUS_GROUP = ["First", "Second", "Third", "Fourth", "Fifth", "Sixth", "Seventh", "Eighth"];
/** Bring this window's Claude tab labeled `label` (or a fork of it) to the front; false when this window has none. */
async function revealTab(label) {
  for (const g of vscode.window.tabGroups.all) {
    const i = g.tabs.findIndex((t) => isClaudeTab(t) && sameLabel(t.label, label));
    if (i < 0 || !(g.viewColumn >= 1 && g.viewColumn <= FOCUS_GROUP.length)) continue;
    await vscode.commands.executeCommand(`workbench.action.focus${FOCUS_GROUP[g.viewColumn - 1]}EditorGroup`);
    await vscode.commands.executeCommand("workbench.action.openEditorAtIndex", i);
    return true;
  }
  return false;
}
class Timeline {
  constructor() {
    this.pages = new Set(); // { webview, visible(), range }
    this.model = null;
    this.at = 0;
    this.busy = false;
    this.panel = null;
    this.timer = setInterval(() => void this.refresh(false), 1000);
  }
  dispose() {
    clearInterval(this.timer);
  }
  // The view (WebviewViewProvider).
  resolveWebviewView(view) {
    const page = this.attach(view.webview, () => view.visible, true);
    view.onDidChangeVisibility(() => view.visible && void this.refresh(true));
    view.onDidDispose(() => this.pages.delete(page));
  }
  // The wide editor tab.
  open() {
    if (this.panel) return this.panel.reveal();
    const panel = (this.panel = vscode.window.createWebviewPanel("vixtab.timelineEditor", "VixTab Timeline", vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] }));
    const page = this.attach(panel.webview, () => panel.visible, false);
    panel.onDidChangeViewState(() => panel.visible && void this.refresh(true));
    panel.onDidDispose(() => {
      this.pages.delete(page);
      this.panel = null;
    });
  }
  attach(webview, visible, inView) {
    webview.options = { enableScripts: true, localResourceRoots: [] };
    const page = { webview, visible, range: ctx.workspaceState.get("vixtab.timeline.range") || "6h" };
    this.pages.add(page);
    webview.html = timelineView.timelineHtml(this.model, { nonce: crypto.randomBytes(18).toString("base64"), cspSource: webview.cspSource, orientation: timelineOrientation(), range: page.range, inView });
    webview.onDidReceiveMessage((m) => void this.onMessage(page, m || {}));
    return page;
  }
  post(msg, pages = this.pages) {
    for (const p of pages) void p.webview.postMessage(msg);
  }
  async setOrientation(o) {
    await ctx.workspaceState.update(ORIENTATION_KEY, o);
    this.post({ type: "orientation", value: o });
  }
  async onMessage(page, m) {
    if (m.type === "ready" || m.type === "range") {
      const r = m.type === "ready" ? m.range : m.value;
      if (TIMELINE_SINCE[r]) page.range = r;
      if (m.type === "range") await ctx.workspaceState.update("vixtab.timeline.range", page.range);
      // A page shown again starts from the HTML it was given: bring it up to date.
      if (m.type === "ready") this.post({ type: "orientation", value: timelineOrientation() }, [page]);
      if (m.type === "ready" && this.model) this.post({ type: "model", model: this.model }, [page]);
      return this.refresh(true);
    }
    if (m.type === "orientation" && (m.value === "rows" || m.value === "columns")) return this.setOrientation(m.value);
    if (m.type === "openEditor") return this.open();
    if (m.type === "reveal" && typeof m.id === "string") {
      if (typeof m.label === "string" && (await revealTab(m.label))) return;
      return showTicket(m.id);
    }
  }
  async refresh(force) {
    const shown = [...this.pages].filter((p) => p.visible());
    if (!shown.length || this.busy) return;
    const running = this.model && this.model.rows.some((r) => r.bars.some((b) => b.live && b.kind !== "ticket"));
    if (!force && Date.now() - this.at < (running ? 3000 : 10000)) return;
    const order = Object.keys(TIMELINE_SINCE);
    const since = TIMELINE_SINCE[order[Math.max(...shown.map((p) => order.indexOf(p.range)))] || "6h"];
    const folder = windowFolders()[0];
    if (!folder) return this.post({ type: "error", text: "Open a folder (a git repository) to see its timeline." });
    this.busy = true;
    try {
      const r = await runCli(["timeline", "--json", "--since", since], folder, true);
      this.at = Date.now();
      let model = null;
      try {
        model = JSON.parse(r.stdout);
      } catch {}
      if (model && model.v === 1 && Array.isArray(model.rows)) {
        this.model = model;
        this.post({ type: "model", model });
      } else this.post({ type: "error", text: `No timeline: ${r.text.split("\n")[0] || "vixtab timeline gave no answer"}${/unknown command/.test(r.text) ? " (this vixtab is older than the extension: run VixTab: Set up)" : ""}` });
    } finally {
      this.busy = false;
    }
  }
}

async function createPlayground() {
  const dir = await vscode.window.showInputBox({ prompt: "Create the VixTab playground in", value: path.join(os.homedir(), "vixtab-playground") });
  if (!dir) return;
  const r = await runCli(["playground", "create", dir]);
  if (r.code !== 0) {
    out.show(true);
    vscode.window.showErrorMessage("VixTab: could not create the playground — see the VixTab output.");
    return;
  }
  const openIt = "Open in new window";
  if ((await vscode.window.showInformationMessage(`Playground created in ${dir}.`, openIt)) === openIt)
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(path.join(dir, "project")), { forceNewWindow: true });
}

// ── Side panel (Activity Bar) ──────────────────────────────────────────────────────────────────────────────────────────────
// VixTab icon in the left Activity Bar, like Claude Code's: start an orchestrator, see whether this project can use VixTab and
// with which versions, browse the board's tickets (click one to read it), open the playground, doctor and settings.
// id: keeps a node's expanded/collapsed state across refreshes; collapsed: starts collapsed; context: for view/item/context menus.
const node = (label, o = {}) => {
  const state = !o.children ? vscode.TreeItemCollapsibleState.None : o.collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded;
  const t = new vscode.TreeItem(label, state);
  if (o.id) t.id = o.id;
  if (o.icon) t.iconPath = new vscode.ThemeIcon(o.icon, o.color ? new vscode.ThemeColor(o.color) : undefined);
  if (o.description) t.description = o.description;
  if (o.tooltip) t.tooltip = o.tooltip;
  if (o.context) t.contextValue = o.context;
  if (o.command) t.command = { command: o.command, title: label, arguments: o.args || [] };
  t.children = o.children;
  return t;
};
const TICKET_ICON = [
  [/^✅/, "pass", "testing.iconPassed"],
  [/^⏳ HANDED OVER/, "git-merge", "charts.purple"],
  [/^⏳ RETURNED/, "warning", "charts.orange"],
  [/^⏳/, "sync", "charts.blue"],
  [/^❓/, "question", "charts.yellow"],
  [/^☐/, "circle-large-outline", undefined],
];

// Tabs: every Claude tab of this machine by VS Code window (`vixtab tabs --json`), and the tabs VixTab opened that have closed.
const TAB_ICON = { busy: ["sync~spin", "charts.blue"], idle: ["circle-large-outline", undefined], asking: ["question", "charts.yellow"] };
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const shortStatus = (s) => s.replace(/\s*\(.*\)\s*$/, ""); // "⏳ DOING (T-006)" → "⏳ DOING"
function duration(ms) {
  const s = Math.max(0, Math.round(ms / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60);
  return s < 60 ? `${s}s` : m < 60 ? `${m}m` : h < 24 ? `${h}h ${String(m % 60).padStart(2, "0")}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}
const when = (t) => new Date(t).toLocaleString();

function tabsSection(o, loads) {
  if (!o || o.error) return node("Tabs", { id: "tabs", icon: "warning", color: "charts.yellow", description: "could not read", tooltip: o ? o.error : "" });
  const s = o.summary, g = s.gate, now = Date.now();
  const load = (w) => (loads && loads.windows[w.pid]) || w.load;
  const busiest = (loads && loads.busiest) || s.busiestRenderer;
  const tip = [
    s.text,
    g ? `Resource gate: ${g.open === null ? "no project here (RAM and CPU only)" : g.open ? "a new tab can open" : `closed — ${g.missing.join("; ")}`}` : "",
    g ? g.line : "",
    busiest ? `Busiest renderer: ${busiest.pct} % (pid ${busiest.pid}${busiest.window ? `, the workbench of window ${busiest.window}` : ", a webview renderer, where Claude tabs draw; VS Code does not say of which window"}). ≥ ~90 % = tabs lag.` : "Renderer load: measured at most once a minute while this panel is visible, and on Refresh.",
    `Windows without the VixTab extension are not listed${s.unlisted ? ` (${plural(s.unlisted, "Claude tab")} there)` : ""}.`,
  ].filter(Boolean).join("\n");
  const tabNode = (t) => {
    const [icon, color] = TAB_ICON[t.state] || ["circle-large-outline"];
    const tk = t.ticket ? shortStatus(t.ticket.status) + (/^✅/.test(t.ticket.status) ? " — waiting to be closed" : "") : "";
    const desc = [`${t.state}${t.since ? " " + duration(now - t.since) : ""}`, tk, t.model].filter(Boolean).join(" · ");
    const tooltip = [
      t.ticket ? `${t.ticket.id}  ${t.ticket.title}\n${t.ticket.status}` : t.label,
      `State: ${t.state}${t.since ? ` since ${when(t.since)}` : ""}`,
      t.model ? `Model: ${t.model}` : "",
      `Project: ${t.repo || t.cwd}`,
      `Session: ${t.sessionId} · pid ${t.pid}`,
      t.openedAt ? `Opened by VixTab: ${when(t.openedAt)}` : t.startedAt ? `Started: ${when(t.startedAt)}` : "",
      t.ticket ? "Click to read the ticket." : "",
    ].filter(Boolean).join("\n");
    return node(t.label, { id: `tab:${t.sessionId}`, icon, color, description: desc, tooltip, command: t.ticket ? "vixtab.showTicket" : undefined, args: t.ticket ? [t.ticket.id, t.repo] : [] });
  };
  const winNode = (w) => {
    const l = load(w), hot = l && l.pct >= 90;
    const desc = [w.kind === "tickets" ? "ticket window" : "main window", plural(w.tabs.length, "Claude tab"), l ? `renderer ${l.pct} %` : ""].filter(Boolean).join(" · ");
    const tooltip = [w.folders.join("\n") || "(no folder)", `Extension host pid ${w.pid} · VixTab v${w.version}`, l ? `Workbench renderer (pid ${l.renderer}): busiest thread ${l.pct} %${hot ? " — this window's tabs lag" : ""}` : ""].filter(Boolean).join("\n");
    return node(w.project, { id: `win:${w.pid}`, icon: hot ? "warning" : "window", color: hot ? "charts.yellow" : undefined, description: desc, tooltip, children: w.tabs.length ? w.tabs.map(tabNode) : undefined });
  };
  const closed = o.closed.map((c) =>
    node(c.label, {
      id: `closed:${c.sessionId}:${c.closedAt}`,
      icon: c.status && /^✅/.test(c.status) ? "pass" : "circle-slash",
      color: c.status && /^✅/.test(c.status) ? "testing.iconPassed" : undefined,
      description: [c.project, `ran ${duration(c.ranMs)}`, `closed ${duration(now - c.closedAt)} ago`, c.status ? shortStatus(c.status) : ""].filter(Boolean).join(" · "),
      tooltip: [c.label, c.status || "", `Project: ${c.cwd}`, c.model ? `Model: ${c.model}` : "", `Opened: ${when(c.openedAt)}`, `Closed: ${when(c.closedAt)}${c.how === "gone" ? " (seen gone: closed outside VixTab)" : ""}`, `Session: ${c.sessionId}`].filter(Boolean).join("\n"),
    }),
  );
  return node("Tabs", {
    id: "tabs",
    icon: g && g.open === false ? "warning" : "layers",
    color: g && g.open === false ? "charts.yellow" : undefined,
    description: s.text,
    tooltip: tip,
    children: [
      ...o.windows.map(winNode),
      node("Finished and closed", { id: "closed", icon: "history", description: o.closed.length ? `${o.closed.length}` : "none yet", collapsed: true, context: "vixtab.closedTabs", tooltip: "Tabs VixTab opened that have closed, newest first (last 50)", children: closed.length ? closed : undefined }),
    ],
  });
}

// Claude usage: the account's 5-hour session and week (`vixtab usage --json`), the limit, and the reset times.
const isMain = (l) => l.kind === "session" || l.kind === "week";
// Reset times come a few ms before or after the minute: show the nearest minute.
const atMinute = (t) => new Date(Math.round(t / 60000) * 60000).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
function usageSection(u) {
  const base = { id: "usage", command: "vixtab.showUsage" };
  if (!u) return node("Claude usage", { ...base, icon: "dashboard", description: "reading…" });
  if (u.error)
    return node("Claude usage", { ...base, icon: "dashboard", description: "unknown", tooltip: `${u.error}\n\nThe usage guard needs Claude Code logged in with a claude.ai plan. Click to read again.` });
  const main = u.limits.filter(isMain);
  const over = u.over && u.over.length > 0, near = main.some((l) => l.percent >= u.limit - 10);
  const tooltip = [
    `${u.account} · ${u.plan}`,
    ...u.limits.map((l) => `${l.label}: ${Math.floor(l.percent)} %${l.resetsAt ? ` — resets ${atMinute(l.resetsAt)}` : ""}`),
    ...(u.extra ? [`Extra usage: ${u.extra.enabled ? "on" : "off"}`] : []),
    "",
    `Usage limit: ${u.limit} % (Settings ▸ VixTab: Usage Limit). At or above it on the 5-hour session or the week, the orchestrator pauses its ticket sessions and reopens them when the limit resets; new tabs do not open meanwhile.`,
    u.stale ? `Read ${when(u.at)}; a newer reading failed (${u.stale}). Click to read again.` : `Read ${when(u.at)}. Click to read again.`,
  ].join("\n");
  return node("Claude usage", {
    ...base,
    icon: over ? "warning" : "dashboard",
    color: over ? "charts.red" : near ? "charts.yellow" : undefined,
    description:
      main.map((l) => `${l.kind === "session" ? "5h" : "week"} ${Math.floor(l.percent)} %`).join(" · ") +
      (over ? ` — at the ${u.limit} % limit` : "") +
      (u.stale ? ` (as of ${new Date(u.at).toLocaleTimeString(undefined, { timeStyle: "short" })})` : ""),
    tooltip,
  });
}

// ── Remote jobs ────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Jobs that a job source (a web app, `vixtab remote connect`) runs elsewhere. One `vixtab remote watch --json` per machine
// keeps the jobs cache (~/.cache/vixtab/remote/jobs.json) up to date: a window that finds none running starts it as its child,
// with --parent so that it stops once this extension host is gone; another window then starts its own (the watch lock lets
// only one run). Every window reads the cache for the panel and notices the job changes in it; a marker file per change lets
// one window notify, the focused one first. The watch runs with --jobs: the jobs the source offers to run on this machine are
// kept in offers.json next to the cache; every window reads it, one notifies each new offer (Open, Later, Decline), and the
// panel lists the offers above the jobs until `remote accept` or `remote decline` drops them. The token stays with the CLI:
// the extension reads `vixtab remote status --json`, the cache and offers.json, which hold none, and runs `remote show`,
// `remote log`, `remote open`, `remote accept` and `remote decline` for the rest.
const JOB_ACTIVE = new Set(["waiting-approval", "approved", "running"]);
const JOB_ENDED = new Set(["done", "failed", "cancelled"]);
const JOB_ICON = {
  "waiting-approval": ["clock", "charts.yellow"],
  approved: ["clock", "charts.blue"],
  running: ["sync~spin", "charts.blue"],
  done: ["pass", "testing.iconPassed"],
  failed: ["error", "charts.red"],
  cancelled: ["circle-slash", undefined],
};
const jobIcon = (j) => (j.result === "needs-answer" ? ["question", "charts.yellow"] : JOB_ICON[j.state] || ["circle-large-outline", undefined]);
const jobState = (j) => `${j.state}${j.result ? ` (${j.result})` : ""}`;
/** A change worth a notification: the job has ended, or its session waits for the developer's answer. */
const notable = (j) => JOB_ENDED.has(j.state) || j.result === "needs-answer";
const webUrl = (u) => (typeof u === "string" && /^https?:\/\/[^\s]+$/i.test(u) ? u : null);
const txt = (v) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const count = (v) => (Number(v) || 0).toLocaleString("en-US");
/** The last line of a CLI's output that says something (its error). */
const lastLine = (t) => (String(t || "").trim().split("\n").filter((l) => l.trim()).pop() || "").trim();
/** A job offered to run here, as offers.json keeps it (`remote watch --jobs`): id, title, repo.url, base, branch, prompt, finish. */
const isOffer = (o) => !!o && typeof o.id === "string" && !!o.repo && typeof o.repo.url === "string" && typeof o.prompt === "string";
/** owner/name of a repository URL (https://host/owner/name.git, git@host:owner/name.git, a path): its last 2 parts. */
const repoName = (u) => txt(u).replace(/[\\/]+$/, "").replace(/\.git$/i, "").split(/[\\/:]+/).filter(Boolean).slice(-2).join("/") || txt(u);
const FINISH_TEXT = {
  merge: "merge: ticket merge into the clone's branch, then ticket done",
  pr: "pr: push the branch and open a pull request (not merged)",
  "push-branch": "push-branch: push the branch (not merged)",
};

function onLines(stream, fn) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (s) => {
    buf += s;
    const parts = buf.split(/\r?\n/);
    buf = parts.pop();
    for (const l of parts) if (l.trim()) fn(l);
  });
  stream.on("end", () => buf.trim() && fn(buf));
}

/** The rows under an expanded job: `vixtab remote show <id> --json` (docs/remote-protocol.md, GET jobs/<id>). */
function jobRows(x) {
  const k = (s) => `rjob:${txt(x.id)}:${s}`;
  const list = (v) => (Array.isArray(v) ? v.filter((e) => e && typeof e === "object") : []);
  const rows = [];
  if (x.reason) rows.push(node("Reason", { id: k("reason"), icon: "info", description: txt(x.reason), tooltip: txt(x.reason) }));
  const summary = txt(x.summary).trim(), lines = summary.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  rows.push(
    node("Summary", {
      id: k("summary"), icon: "note", description: lines[0] || "none", tooltip: summary || undefined, collapsed: true,
      children: lines.length > 1 ? lines.map((l, i) => node(l, { id: k(`summary:${i}`), tooltip: l })) : undefined,
    }),
  );
  const commits = list(x.commits);
  rows.push(
    node("Commits", {
      id: k("commits"), icon: "git-commit", description: commits.length ? `${commits.length}` : "none",
      children: commits.length
        ? commits.map((c, i) => {
            const files = Array.isArray(c.files) ? c.files.map(txt) : [];
            const n = Array.isArray(c.files) ? files.length : Number(c.files) || 0;
            return node(`${txt(c.sha).slice(0, 7)}  ${txt(c.title)}`, {
              id: k(`commit:${i}:${txt(c.sha)}`), icon: "git-commit", collapsed: true,
              description: `${plural(n, "file")} · +${count(c.added)} −${count(c.deleted)}`,
              tooltip: [txt(c.sha), txt(c.title), ...files].filter(Boolean).join("\n"),
              children: files.length ? files.map((f, j) => node(f, { id: k(`commit:${i}:file:${j}`), icon: "file" })) : undefined,
            });
          })
        : undefined,
    }),
  );
  const pr = x.pr && typeof x.pr === "object" ? x.pr : null, prUrl = pr && webUrl(pr.url);
  rows.push(
    node("Pull request", {
      id: k("pr"), icon: "git-pull-request", description: pr && pr.url ? `${pr.number ? `#${txt(pr.number)} · ` : ""}${txt(pr.url)}` : "none",
      tooltip: prUrl ? `${prUrl}\nClick to open it in the browser.` : undefined, command: prUrl ? "vscode.open" : undefined, args: prUrl ? [vscode.Uri.parse(prUrl)] : [],
    }),
  );
  const t = x.tokens && typeof x.tokens === "object" ? x.tokens : null;
  rows.push(
    node("Tokens", {
      id: k("tokens"), icon: "symbol-numeric",
      description: t ? `input ${count(t.input)} · output ${count(t.output)} · cache write ${count(t.cacheCreation)} · cache read ${count(t.cacheRead)} · ${count(t.turns)} turns` : "unknown",
    }),
  );
  const started = Date.parse(txt(x.startedAt)), finished = Date.parse(txt(x.finishedAt));
  rows.push(
    node("Duration", {
      id: k("duration"), icon: "watch",
      description: Number.isFinite(started) ? (Number.isFinite(finished) ? duration(finished - started) : `${JOB_ACTIVE.has(x.state) ? "running for" : "started"} ${duration(Date.now() - started)}${JOB_ACTIVE.has(x.state) ? "" : " ago"}`) : "not started",
      tooltip: [Number.isFinite(started) ? `Started: ${when(started)}` : "", Number.isFinite(finished) ? `Finished: ${when(finished)}` : ""].filter(Boolean).join("\n") || undefined,
    }),
  );
  const sessions = list(x.sessions);
  rows.push(
    node("Sessions", {
      id: k("sessions"), icon: "comment-discussion", description: sessions.length ? `${sessions.length}` : "none", collapsed: true,
      children: sessions.length
        ? sessions.map((s, i) =>
            node(txt(s.role) || "work", {
              id: k(`session:${i}`), icon: "comment", description: [txt(s.model), s.transcript === true ? "transcript kept" : ""].filter(Boolean).join(" · "),
              tooltip: [
                `Session ${txt(s.id)}`,
                s.sessionId ? `On the runner: ${txt(s.sessionId)}` : "",
                s.transcript === true ? "The runner keeps its transcript: Open result opens the tab on this session (its history, on your account)." : "",
              ].filter(Boolean).join("\n"),
            }),
          )
        : undefined,
    }),
  );
  const decisions = list(x.decisions);
  rows.push(
    node("Decisions", {
      id: k("decisions"), icon: "law", description: decisions.length ? `${decisions.length}` : "none", collapsed: true,
      children: decisions.length ? decisions.map((d, i) => node(txt(d.text), { id: k(`decision:${i}`), icon: "circle-small", description: d.at ? when(d.at) : "", tooltip: txt(d.text) })) : undefined,
    }),
  );
  return rows;
}

class Remote {
  constructor(changed) {
    this.changed = changed; // refreshes the panel
    this.status = null; // the last `vixtab remote status --json`, or { error } when the CLI gave none (an older CLI)
    this.file = path.join(CACHE, "remote", "jobs.json"); // the jobs cache; `status.cache` says where the CLI keeps it
    this.cache = null; // { url, cursor, lastCall, lastError, jobs } as last read
    this.text = null; // that file's text as last read
    this.seen = null; // { url, keys: Map id → "state|result" }: the changes this window has seen; the first read notifies nothing
    this.offersFile = path.join(CACHE, "remote", "offers.json"); // the jobs offered to run here; `status.offersFile` says where
    this.offered = null; // { url, lastError, offers } as last read (newest first)
    this.offersText = null;
    this.offerSeen = null; // { url, ids: Set }: the offers this window has handled (notified, or left to another window)
    this.child = null; // this window's `remote watch`
    this.childStarted = 0;
    this.backoff = 0;
    this.retry = null;
    this.idleChecks = 0; // checks in a row that found no watch running (a ticket window leaves the first one to main windows)
    this.checkedAt = 0;
    this.details = new Map(); // job id → { key, at, job } or { key, at, error }
    this.logs = new Map(); // job id → { channel, proc }
    this.opening = new Set(); // job ids whose remote open, accept or decline runs
    this.disposed = false;
  }
  start() {
    this.watchFile();
    this.watchOffers();
    this.timer = setInterval(() => void this.check(), 30000);
    this.cleanMarks();
    return this.check(true);
  }
  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
    if (this.retry) clearTimeout(this.retry);
    fs.unwatchFile(this.file);
    fs.unwatchFile(this.offersFile);
    this.stopWatch();
    for (const l of this.logs.values()) {
      if (l.proc) l.proc.kill();
      l.channel.dispose();
    }
    this.logs.clear();
  }
  // The cache is replaced by a rename on every change: polling its mtime works on every file system (fs.watch does not).
  // `remote connect` writes it too: a window that was not connected asks the CLI at once.
  watchFile() {
    fs.watchFile(this.file, { interval: 2000 }, () => (this.status && this.status.connected ? this.read() : void this.check(true)));
  }
  // offers.json: rewritten by the watch after every jobs/next call, and by remote accept and decline.
  watchOffers() {
    fs.watchFile(this.offersFile, { interval: 2000 }, () => this.readOffers());
  }
  // Every 30 s while connected; every 2 min otherwise (or at once when forced): each window runs the CLI for it.
  async check(force = false) {
    if (this.checking || this.disposed) return;
    if (!force && this.status && !this.status.connected && Date.now() - this.checkedAt < 120000) return;
    this.checking = true;
    this.checkedAt = Date.now();
    try {
      const r = await runCli(["remote", "status", "--json"], undefined, true);
      let s = null;
      try {
        s = JSON.parse(r.stdout);
      } catch {}
      if (!s || typeof s.connected !== "boolean") {
        if (!this.status || !this.status.error) log(`remote: vixtab remote status --json gave no answer (exit ${r.code}): ${lastLine(r.text)}`);
        this.status = { error: lastLine(r.text) || `exit ${r.code}` };
        return;
      }
      if (s.cache && s.cache !== this.file) {
        fs.unwatchFile(this.file);
        this.file = s.cache;
        this.text = null;
        this.watchFile();
      }
      if (s.offersFile && s.offersFile !== this.offersFile) {
        fs.unwatchFile(this.offersFile);
        this.offersFile = s.offersFile;
        this.offersText = null;
        this.watchOffers();
      }
      const was = this.status;
      this.status = s;
      if (!s.connected) {
        this.stopWatch();
        Object.assign(this, { cache: null, text: null, seen: null, offered: null, offersText: null, offerSeen: null });
        this.details.clear();
      } else {
        this.idleChecks = s.watch ? 0 : this.idleChecks + 1;
        if (!s.watch && !this.child && !this.retry && (!isTicketWindow() || this.idleChecks >= 2)) this.startWatch();
        this.read();
        this.readOffers();
      }
      const pid = (x) => (x && x.watch ? x.watch.pid : 0);
      if (!was || was.error || was.connected !== s.connected || was.url !== s.url || pid(was) !== pid(s) || was.lastError !== s.lastError) this.changed();
    } finally {
      this.checking = false;
    }
  }
  startWatch() {
    // --jobs: also the jobs offered to run here (jobs/next), listed in offers.json; the watch starts none of them.
    const args = ["remote", "watch", "--json", "--jobs", "--parent", String(process.pid)];
    const p = spawn(cliPath(), args, { cwd: os.homedir(), env: { ...process.env }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    this.child = p;
    this.childStarted = Date.now();
    log(`remote: started vixtab ${args.join(" ")}${p.pid ? ` (pid ${p.pid})` : ""}`);
    onLines(p.stdout, (l) => {
      let it = null;
      try {
        it = JSON.parse(l);
      } catch {}
      // The watch writes the cache (a job's change) or offers.json ({"type":"job"}: a job offered here) before it prints the line.
      if (it && it.type === "job") {
        log(`remote: ${txt(it.id)} offered to run here — ${txt(it.title)} (${repoName(it.repo && it.repo.url)})`);
        return this.readOffers();
      }
      log(`remote: ${it && it.id ? `${it.id} ${jobState(it)}${it.title ? ` — ${it.title}` : ""}` : l}`);
      this.read();
    });
    onLines(p.stderr, (l) => log(/^remote watch/.test(l) ? l : `remote watch: ${l}`));
    let over = false;
    const ended = (code, signal, err) => {
      if (over) return;
      over = true;
      if (this.child === p) this.child = null;
      if (this.disposed) return;
      if (code === 5) {
        log("remote: another process runs remote watch: this window reads its cache");
        this.backoff = 0;
      } else {
        if (Date.now() - this.childStarted > 120000) this.backoff = 0; // it ran a while: not a crash loop
        this.backoff = this.backoff ? Math.min(300000, this.backoff * 2) : 5000;
        log(`remote: remote watch ${err ? `could not start (${err.message})` : `ended (${signal || `exit ${code}`})`} — checking again in ${this.backoff / 1000} s`);
        this.retry = setTimeout(() => {
          this.retry = null;
          void this.check(true);
        }, this.backoff);
      }
      this.changed();
    };
    p.on("error", (e) => ended(null, null, e));
    p.on("exit", (code, signal) => ended(code, signal));
    setTimeout(() => this.child === p && void this.check(true), 2000); // the panel shows who holds the watch once it has the lock
  }
  stopWatch() {
    const p = this.child;
    this.child = null;
    if (p) {
      log(`remote: stopping remote watch (pid ${p.pid})`);
      try {
        p.kill();
      } catch {}
    }
  }
  read() {
    const s = this.status;
    if (!s || !s.connected || this.disposed) return;
    let text = "";
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (e) {
      if (!e || e.code !== "ENOENT") return; // being replaced (Windows): the next change or check reads it
    }
    if (text === this.text) return;
    let o = null;
    try {
      o = text ? JSON.parse(text) : null;
    } catch {
      return;
    }
    this.text = text;
    const mine = o && o.url === s.url && Array.isArray(o.jobs);
    this.cache = { ...(mine ? o : { url: s.url, cursor: null, lastCall: null, lastError: null }), jobs: mine ? o.jobs.filter((j) => j && typeof j.id === "string" && typeof j.state === "string") : [] };
    this.notice(this.cache);
    this.changed();
  }
  // offers.json of the connected job source. Every offer not yet handled by this window is notified (a marker file per offer
  // lets one window do it, once per machine): an offer waits for the developer's decision, so the first read notifies too.
  readOffers() {
    const s = this.status;
    if (!s || !s.connected || this.disposed) return;
    let text = "";
    try {
      text = fs.readFileSync(this.offersFile, "utf8");
    } catch (e) {
      if (!e || e.code !== "ENOENT") return; // being replaced (Windows): the next change or check reads it
    }
    if (text === this.offersText) return;
    let o = null;
    try {
      o = text ? JSON.parse(text) : null;
    } catch {
      return;
    }
    this.offersText = text;
    const mine = o && o.url === s.url && Array.isArray(o.offers);
    const next = { url: s.url, lastError: (mine && o.lastError) || null, offers: mine ? o.offers.filter(isOffer) : [] };
    // The watch rewrites the file after every jobs/next call (lastCall): the panel changes only when the offers or the error do.
    const shown = (x) => (x ? `${x.offers.map((f) => f.id).join(" ")}|${x.lastError || ""}` : "");
    const was = this.offered;
    this.offered = next;
    if (!this.offerSeen || this.offerSeen.url !== next.url) this.offerSeen = { url: next.url, ids: new Set() };
    for (const f of next.offers) {
      if (this.offerSeen.ids.has(f.id)) continue;
      this.offerSeen.ids.add(f.id);
      this.notifyOffer(next.url, f);
    }
    if (shown(was) !== shown(next)) this.changed();
  }
  offers() {
    return (this.offered && this.offered.offers) || [];
  }
  // What changed since the last read. The first read of a connection only records the jobs (they are not news), and so does
  // every read until the cache has a cursor (connect has made its first call).
  notice(c) {
    const key = (j) => `${j.state}|${j.result || ""}`;
    if (!this.seen || this.seen.url !== c.url || this.seen.cursor === null) {
      this.seen = { url: c.url, cursor: c.cursor === undefined ? null : c.cursor, keys: new Map(c.jobs.map((j) => [j.id, key(j)])) };
      return;
    }
    this.seen.cursor = c.cursor;
    for (const j of c.jobs) {
      const k = key(j);
      if (this.seen.keys.get(j.id) === k) continue;
      this.seen.keys.set(j.id, k);
      this.details.delete(j.id);
      if (notable(j)) this.notify(c.url, j);
    }
  }
  marks() {
    return path.join(path.dirname(this.file), "notified");
  }
  /** Creates the marker file of a notification; false when it exists (another window, or an earlier run, showed it). */
  mark(parts, text) {
    return markNotified(this.marks(), parts, text);
  }
  // Every window sees the change; the one that creates its marker file first shows it. A window that is not focused waits
  // 3 s, longer than a focused window takes to see the change (the cache is polled every 2 s).
  notify(url, j) {
    if (!vscode.workspace.getConfiguration("vixtab").get("remote.notify", true)) return;
    setTimeout(
      () => {
        if (this.disposed || !this.mark([url, j.id, j.state, j.result || "", j.at], `${j.id} ${jobState(j)}\n`)) return;
        log(`remote: notification for ${j.id} ${jobState(j)}`);
        const open = "Open result", web = "Open on the web";
        const text = `VixTab: job ${j.id} ${jobState(j)}${j.title ? ` — ${j.title}` : ""}${j.reason ? `. ${j.reason}` : ""}`;
        const show = j.state === "failed" || j.result === "needs-answer" ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
        void show(text, open, ...(webUrl(j.url) ? [web] : [])).then((a) => (a === open ? this.openResult(j) : a === web ? this.openWeb(j) : undefined));
      },
      vscode.window.state.focused ? 0 : 3000,
    );
  }
  // A job offered to run here: Open (remote accept), Later (it stays in the panel), Decline (remote decline, a reason if any).
  notifyOffer(url, o) {
    if (!vscode.workspace.getConfiguration("vixtab").get("remote.notify", true)) return;
    setTimeout(
      () => {
        if (this.disposed || !this.offers().some((x) => x.id === o.id)) return; // accepted or declined meanwhile
        if (!this.mark([url, "offer", o.id], `${o.id} offered\n`)) return;
        log(`remote: notification for ${o.id}, offered to run here`);
        const open = "Open", later = "Later", no = "Decline";
        const text = `VixTab: job ${o.id} is offered to run on this machine — ${o.title || "(no title)"} (${repoName(o.repo.url)}). Open starts it in a new tab, its prompt ready to send.`;
        void vscode.window.showInformationMessage(text, open, later, no).then((a) => {
          if (a === open) return this.accept(o);
          if (a === no) return this.decline(o);
          if (a === later) log(`remote: ${o.id} left for later (VixTab panel ▸ Remote jobs)`);
        });
      },
      vscode.window.state.focused ? 0 : 3000,
    );
  }
  cleanMarks() {
    try {
      for (const f of fs.readdirSync(this.marks())) {
        const p = path.join(this.marks(), f);
        if (Date.now() - fs.statSync(p).mtimeMs > 14 * 86400000) fs.unlinkSync(p);
      }
    } catch {}
  }
  jobs() {
    return (this.cache && this.cache.jobs) || [];
  }

  // ── The panel's group ──
  section() {
    const s = this.status;
    if (!s || s.error || !s.connected) return null;
    const offers = this.offers(), offered = new Set(offers.map((o) => o.id));
    const jobs = this.jobs().filter((j) => !offered.has(j.id)); // an offered job shows once, as an offer, until accepted or declined
    const w = s.watch, mine = !!(w && this.child && w.pid === this.child.pid);
    const err = this.cache ? this.cache.lastError : s.lastError, lastCall = (this.cache && this.cache.lastCall) || s.lastCall;
    const offerErr = this.offered && this.offered.lastError;
    const active = jobs.filter((j) => JOB_ACTIVE.has(j.state)).length, asking = jobs.filter((j) => j.result === "needs-answer").length;
    const tooltip = [
      `Job source: ${s.url}`,
      `remote watch: ${w ? `pid ${w.pid}${mine ? ", started by this window" : ""}, since ${when(w.since)}` : "not running (a VS Code window starts it within 30 s)"}`,
      `Last call: ${lastCall ? when(lastCall) : "none yet"}${err ? ` — failed: ${err}` : ""}`,
      `Jobs offered to run on this machine: ${offers.length ? `${offers.length}, at the top` : "none"}${offerErr ? ` (jobs/next failed: ${offerErr})` : ""} (${this.offersFile}).`,
      `The jobs of the last 14 days, newest first (${this.file}).`,
      s.repos && s.repos.length ? `Allowed clones: ${s.repos.join(", ")}` : "No clone allowed yet: Open result and Open ask for one (vixtab remote repo add <folder>).",
      "Right-click an offered job: Open (runs it here in a new tab), Decline. A job: Open result, Open on the web, Show log.",
    ].join("\n");
    const rows = [...offers.map((o) => this.offerNode(o)), ...jobs.map((j) => this.jobNode(j))];
    return node("Remote jobs", {
      id: "remote", icon: err ? "warning" : offers.length ? "bell-dot" : "cloud", color: err ? "charts.yellow" : undefined, tooltip,
      description: [offers.length ? `${offers.length} offered` : "", plural(jobs.length, "job"), active ? `${active} active` : "", asking ? `${asking} asking` : "", err ? "job source unreachable" : w ? "" : "watch not running"].filter(Boolean).join(" · "),
      children: rows.length ? rows : [node("No job in the last 14 days", { id: "remote:none", icon: "info" })],
    });
  }
  // A job offered to run here (offers.json): what accept would do, read from the offer itself (no CLI call).
  offerNode(o) {
    const k = (s) => `roffer:${o.id}:${s}`;
    const at = Date.parse(o.at), prompt = o.prompt.trim(), lines = prompt.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const branch = `${o.branch || `vixtab/${o.id}`} from ${o.base || "the clone's branch"}`;
    const t = node(`${o.id}  ${o.title || "(no title)"}`, {
      id: `roffer:${o.id}`, icon: "bell-dot", color: "charts.yellow", collapsed: true,
      context: webUrl(o.url) ? "vixtab.remoteOffer.web" : "vixtab.remoteOffer",
      description: ["offered", o.label, repoName(o.repo.url), o.finish, Number.isFinite(at) ? `${duration(Date.now() - at)} ago` : ""].filter(Boolean).join(" · "),
      tooltip:
        [
          `${o.id}  ${o.title}`,
          "Offered to run on this machine, with your Claude account.",
          `Repository: ${o.repo.url}`,
          `Branch: ${branch}`,
          `Finish: ${FINISH_TEXT[o.finish] || o.finish}`,
          o.url ? `Web: ${o.url}` : "",
          Number.isFinite(at) ? `Offered: ${when(at)}` : "",
        ].filter(Boolean).join("\n") + "\n\nOpen: a ticket and a worktree in the allowed clone, then a new tab with the prompt ready to send (not sent). Decline: the job source hears you will not run it.",
      children: [
        node("Repository", { id: k("repo"), icon: "repo", description: o.repo.url, tooltip: o.repo.url }),
        node("Branch", { id: k("branch"), icon: "git-branch", description: branch }),
        node("Finish", { id: k("finish"), icon: "check-all", description: FINISH_TEXT[o.finish] || txt(o.finish) }),
        node("Prompt", {
          id: k("prompt"), icon: "comment", description: lines[0] || "(empty)", tooltip: prompt || undefined, collapsed: true,
          children: lines.length > 1 ? lines.map((l, i) => node(l, { id: k(`prompt:${i}`), tooltip: l })) : undefined,
        }),
      ],
    });
    t.offer = o;
    return t;
  }
  jobNode(j) {
    const [icon, color] = jobIcon(j);
    const changed = Date.parse(j.at);
    const t = node(`${j.id}  ${j.title || "(no title)"}`, {
      id: `rjob:${j.id}`, icon, color, collapsed: true, children: [],
      context: webUrl(j.url) ? "vixtab.remoteJob.web" : "vixtab.remoteJob",
      description: [jobState(j), j.branch, Number.isFinite(changed) ? `${duration(Date.now() - changed)} ago` : ""].filter(Boolean).join(" · "),
      tooltip:
        [
          `${j.id}  ${j.title}`,
          `State: ${jobState(j)}`,
          j.reason ? `Reason: ${j.reason}` : "",
          j.branch ? `Branch: ${j.branch}` : "",
          j.url ? `Web: ${j.url}` : "",
          Number.isFinite(changed) ? `Changed: ${when(changed)}` : "",
        ].filter(Boolean).join("\n") + "\n\nExpand: summary, commits, pull request, tokens, duration, sessions, decisions.",
    });
    t.job = j;
    t.lazy = () => this.jobChildren(j);
    return t;
  }
  async jobChildren(j) {
    const d = await this.detail(j);
    if (d.error) return [node("Could not read the job", { id: `rjob:${j.id}:error`, icon: "warning", color: "charts.yellow", description: d.error, tooltip: d.error })];
    return jobRows(d.job);
  }
  // A job's detail, read again when the job changed, and every 30 s while it is active (tokens, log, commits grow).
  async detail(j) {
    const key = `${j.at}|${jobState(j)}`, had = this.details.get(j.id);
    if (had && had.key === key && ((!had.error && !JOB_ACTIVE.has(j.state)) || Date.now() - had.at < 30000)) return had;
    const r = await runCli(["remote", "show", j.id, "--json"], undefined, true);
    let job = null;
    try {
      job = JSON.parse(r.stdout);
    } catch {}
    const d = job && typeof job === "object" ? { key, at: Date.now(), job } : { key, at: Date.now(), error: lastLine(r.text) || `exit ${r.code}` };
    this.details.set(j.id, d);
    return d;
  }

  // ── Commands: a tree item (right-click), a job (notification buttons), an id, or nothing (a quick pick) ──
  async jobOf(arg, what) {
    if (arg && arg.job) return arg.job;
    if (arg && arg.offer) return arg.offer; // Open on the web of an offered job
    if (arg && typeof arg === "object" && typeof arg.id === "string") return arg;
    const jobs = this.jobs();
    if (typeof arg === "string") return jobs.find((j) => j.id === arg) || { id: arg, state: "", url: null };
    if (!jobs.length) {
      vscode.window.showInformationMessage(this.status && this.status.connected ? "VixTab: no remote job in the last 14 days." : "VixTab: not connected to a job source (vixtab remote connect <url> in a terminal).");
      return null;
    }
    const p = await vscode.window.showQuickPick(
      jobs.map((j) => ({ label: `${j.id}  ${j.title}`, description: [jobState(j), j.branch].filter(Boolean).join(" · "), j })),
      { placeHolder: `${what}: which job?` },
    );
    return p ? p.j : null;
  }
  // `remote open` or `remote accept`: the tab opens in a window of the clone (its own folder), not necessarily this one. The
  // CLI stops when no clone of the job's repository is allowed (exit 2: choose one), Claude Code does not trust the clone
  // yet (exit 3: ask, then --trust), or the resource gate is closed (exit 6, NOT OPENED: ask, then --no-gate — the developer
  // asked for this one tab, as with Start orchestrator). Its result once it ran (code 0 or an error), or null when the
  // developer stopped.
  async inClone(args, what) {
    let trust = false, noGate = false;
    for (;;) {
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `VixTab: opening ${what}…` }, () =>
        runCli([...args, ...(trust ? ["--trust"] : []), ...(noGate ? ["--no-gate"] : [])]),
      );
      // The gate's refusal: "NOT OPENED: sessions=… — CPU 86% > 85%", or "… resource gate closed — …" (an opener ahead waits).
      const gate = r.code === 6 && !noGate ? /^NOT OPENED: (?:(sessions=.*?) — (.+)|.*?resource gate closed — (.+?)(?: \(the opener ahead.*)?)$/m.exec(r.text) : null;
      if (gate) {
        const yes = "Open anyway";
        const why = gate[2] || gate[3];
        const ans = await vscode.window.showWarningMessage(
          `VixTab: ${what} did not open: the resource gate is closed (${why}).\n\nThe gate keeps an orchestrator from opening more tabs than this machine can carry. Open this one tab anyway?`,
          { modal: true },
          yes,
        );
        if (ans !== yes) return null;
        noGate = true;
        continue;
      }
      if (r.code === 3 && !trust && /^trust:/m.test(r.text)) {
        const yes = "Trust folder and continue";
        const folder = (/trust (.+?) yet/.exec(r.text) || [])[1] || "the clone";
        const ans = await vscode.window.showWarningMessage(
          `Claude Code has not been told to trust this folder yet:\n${folder}\n\n${what[0].toUpperCase()}${what.slice(1)} opens there in a Claude session, so Claude Code asks once whether you trust the files in this folder (its settings may run commands). Trust it?`,
          { modal: true },
          yes,
        );
        if (ans !== yes) return null;
        trust = true;
        continue;
      }
      const clone = /no allowed clone of (\S+)/.exec(r.text);
      if (r.code === 2 && clone) {
        const allow = "Choose a clone…";
        if ((await vscode.window.showWarningMessage(`VixTab: ${what} opens in a local clone of ${clone[1]}, and none is allowed on this machine yet. Choose one (vixtab remote repo add).`, allow)) !== allow) return null;
        const here = (vscode.workspace.workspaceFolders || [])[0];
        const dir = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: "Allow this clone", defaultUri: here ? here.uri : undefined });
        if (!dir || !dir.length) return null;
        const a = await runCli(["remote", "repo", "add", dir[0].fsPath]);
        if (a.code !== 0) {
          out.show(true);
          vscode.window.showErrorMessage(`VixTab: ${lastLine(a.text)}`);
          return null;
        }
        void this.check(true); // the panel's tooltip lists the allowed clones
        continue;
      }
      return r;
    }
  }
  async openResult(arg) {
    const j = await this.jobOf(arg, "Open result");
    if (!j) return;
    if (this.opening.has(j.id)) return void vscode.window.setStatusBarMessage(`VixTab: the result of ${j.id} is opening…`, 5000);
    this.opening.add(j.id);
    try {
      const r = await this.inClone(["remote", "open", j.id], `the result of ${j.id}`);
      if (!r) return;
      if (r.code === 0) {
        const m = /^worktree=(.+?) branch=(\S*)/m.exec(r.stdout) || [];
        const note = /^transcript: (session .+? imported)/m.exec(r.stdout) ? " on the job's own session" : "";
        vscode.window.setStatusBarMessage(`VixTab: ${j.id} is open${note}${m[1] ? ` — worktree ${m[1]}, branch ${m[2]}` : ""}`, 15000);
        return;
      }
      out.show(true);
      vscode.window.showErrorMessage(`VixTab: could not open the result of ${j.id} (exit ${r.code}): ${lastLine(r.text)}`);
    } finally {
      this.opening.delete(j.id);
    }
  }

  // ── Jobs offered to run on this machine: a tree item, an offer (notification buttons), an id, or nothing (a quick pick) ──
  async offerOf(arg, what) {
    if (arg && arg.offer) return arg.offer;
    if (isOffer(arg)) return arg;
    const offers = this.offers();
    if (typeof arg === "string") return offers.find((o) => o.id === arg) || { id: arg, title: "" };
    if (!offers.length) {
      vscode.window.showInformationMessage(this.status && this.status.connected ? "VixTab: no job is offered to run on this machine." : "VixTab: not connected to a job source (vixtab remote connect <url> in a terminal).");
      return null;
    }
    const p = await vscode.window.showQuickPick(
      offers.map((o) => ({ label: `${o.id}  ${o.title}`, description: `${repoName(o.repo.url)} · ${o.finish}`, o })),
      { placeHolder: `${what}: which offered job?` },
    );
    return p ? p.o : null;
  }
  // Open: `vixtab remote accept <id>` — ticket, worktree on the job's branch, a tab labelled <prefix>-<id> with the job's prompt
  // in its input box (not sent); the job source hears `opened`. The tab's progress is reported by the watch.
  async accept(arg) {
    const o = await this.offerOf(arg, "Open");
    if (!o) return;
    if (this.opening.has(o.id)) return void vscode.window.setStatusBarMessage(`VixTab: job ${o.id} is opening…`, 5000);
    this.opening.add(o.id);
    try {
      const r = await this.inClone(["remote", "accept", o.id], `job ${o.id}`);
      if (!r) return;
      if (r.code === 0) {
        const m = /^worktree=(.+?) branch=(\S*)/m.exec(r.stdout) || [];
        vscode.window.setStatusBarMessage(`VixTab: job ${o.id} is open in a new tab, its prompt ready to send${m[1] ? ` — worktree ${m[1]}, branch ${m[2]}` : ""}`, 15000);
        return;
      }
      out.show(true);
      vscode.window.showErrorMessage(`VixTab: could not open job ${o.id} (exit ${r.code}): ${lastLine(r.text)}`);
    } finally {
      this.opening.delete(o.id);
      this.readOffers(); // accept drops the offer from offers.json
    }
  }
  // Decline: an optional reason (Escape keeps the offer), then `vixtab remote decline <id>`, which tells the job source once.
  async decline(arg) {
    const o = await this.offerOf(arg, "Decline");
    if (!o) return;
    if (this.opening.has(o.id)) return void vscode.window.setStatusBarMessage(`VixTab: job ${o.id} is being handled…`, 5000);
    const input = await vscode.window.showInputBox({
      title: `Decline job ${o.id}${o.title ? ` — ${o.title}` : ""}`,
      prompt: "The job source hears that you will not run it on this machine. A reason is optional (one line, it sees it). Escape keeps the offer.",
      placeHolder: "Reason (optional)",
      ignoreFocusOut: true,
    });
    if (input === undefined) return;
    const reason = input.replace(/\s+/g, " ").trim();
    this.opening.add(o.id);
    try {
      const r = await runCli(["remote", "decline", o.id, ...(reason ? [`--reason=${reason}`] : [])]);
      if (r.code === 0) return void vscode.window.setStatusBarMessage(`VixTab: declined job ${o.id}${reason ? ` (${reason})` : ""}`, 10000);
      out.show(true);
      vscode.window.showErrorMessage(`VixTab: could not decline job ${o.id} (exit ${r.code}): ${lastLine(r.text)}`);
    } finally {
      this.opening.delete(o.id);
      this.readOffers(); // decline drops the offer from offers.json
    }
  }
  async openWeb(arg) {
    const j = await this.jobOf(arg, "Open on the web");
    if (!j) return;
    const u = webUrl(j.url);
    if (!u) return void vscode.window.showInformationMessage(`VixTab: the job source gives no web page for ${j.id}.`);
    await vscode.env.openExternal(vscode.Uri.parse(u));
  }
  // An output channel per job, fed by `vixtab remote log <id>` (--follow while the job is active: until it has ended).
  async showLog(arg) {
    const j = await this.jobOf(arg, "Show log");
    if (!j) return;
    const now = this.jobs().find((x) => x.id === j.id) || j;
    let l = this.logs.get(j.id);
    if (!l) this.logs.set(j.id, (l = { channel: vscode.window.createOutputChannel(`VixTab: ${j.id}`), proc: null }));
    l.channel.show(true);
    if (l.proc) return; // already streaming
    l.channel.clear();
    const follow = JOB_ACTIVE.has(now.state);
    const args = ["remote", "log", j.id, ...(follow ? ["--follow"] : [])];
    const p = spawn(cliPath(), args, { cwd: os.homedir(), env: { ...process.env }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    l.proc = p;
    log(`$ vixtab ${args.join(" ")}`);
    const write = (s) => l.channel.append(s);
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    p.stdout.on("data", write);
    p.stderr.on("data", write);
    let over = false;
    const ended = (code, e) => {
      if (over) return;
      over = true;
      if (l.proc === p) l.proc = null;
      if (!this.disposed) l.channel.appendLine(e ? `(could not run vixtab: ${e.message})` : `— ${follow ? "following stopped" : "end of the log"}${code ? ` (exit ${code})` : ""}; Show log reads it again.`);
    };
    p.on("error", (e) => ended(null, e));
    p.on("close", (code) => ended(code));
  }
}

class Panel {
  constructor() {
    this.changed = new vscode.EventEmitter();
    this.onDidChangeTreeData = this.changed.event;
    this.usage = null; // { at, o } — o: the last `vixtab usage --json` ({ error } when unknown)
    this.board = null; // { at, folder, ok, tickets, error }
    this.tabs = null; // last `vixtab tabs --json`, or { error }
    this.loads = null; // { at, windows: { [extension host pid]: load }, busiest } from the last `vixtab tabs --json --load`
    this.running = {};
  }
  refresh(full) {
    if (full) this.board = null;
    this.changed.fire();
  }
  // A cheap read (load = false) or one that samples renderer load for a few seconds; one of each at a time.
  async fetchTabs(load) {
    const k = load ? "load" : "tabs";
    if (this.running[k]) return false;
    this.running[k] = true;
    try {
      const folder = ((vscode.workspace.workspaceFolders || [])[0] || {}).uri;
      const r = await runCli(["tabs", "--json", ...(load ? ["--load"] : [])], folder ? folder.fsPath : undefined, true);
      let o = null;
      try {
        o = JSON.parse(r.stdout);
      } catch {}
      if (o && o.summary) {
        if (load) this.loads = { at: Date.now(), windows: Object.fromEntries(o.windows.filter((w) => w.load).map((w) => [w.pid, w.load])), busiest: o.summary.busiestRenderer };
        if (!this.tabs || this.tabs.error || o.at >= this.tabs.at) this.tabs = o;
      } else if (!this.tabs || this.tabs.error) this.tabs = { error: r.text.split("\n")[0] || "vixtab tabs gave no answer" };
      return true;
    } finally {
      this.running[k] = false;
    }
  }
  pollTabs(load) {
    void this.fetchTabs(load).then((done) => done && this.changed.fire());
  }
  getTreeItem(e) {
    return e;
  }
  // Every window shows the same account: the CLI shares one reading (4 min) between windows and projects.
  async loadUsage(fresh) {
    if (!fresh && this.usage && Date.now() - this.usage.at < 240000) return this.usage.o;
    const r = await runCli(["usage", "--json", "--max-age", fresh ? "0" : "240"], undefined, true);
    let o = null;
    try {
      o = JSON.parse(r.stdout);
    } catch {}
    this.usage = { at: Date.now(), o: o || { error: r.text.split("\n")[0] || "vixtab usage gave no answer" } };
    return this.usage.o;
  }
  async loadBoard(folder) {
    if (this.board && this.board.folder === folder && Date.now() - this.board.at < 60000) return this.board;
    const r = await runCli(["ticket", "list", "--json"], folder, true);
    let tickets = null;
    try {
      tickets = JSON.parse(r.stdout);
    } catch {}
    this.board = { at: Date.now(), folder, ok: r.code === 0 && Array.isArray(tickets), tickets: tickets || [], error: r.text.split("\n")[0] };
    return this.board;
  }
  async getChildren(e) {
    if (e) return e.lazy ? e.lazy() : e.children || [];
    const folder = ((vscode.workspace.workspaceFolders || [])[0] || {}).uri;
    const dir = folder ? folder.fsPath : null;
    const version = ctx.extension.packageJSON.version;
    const claude = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
    const proj = dir ? skillVersion(path.join(dir, ".claude", "skills", "vixtab-orchestrate", "SKILL.md")) : null;
    const glob = skillVersion(path.join(claude, "skills", "vixtab-orchestrate", "SKILL.md"));
    const ready = !needsSetup() && (proj || glob);
    const rows = [node("Start orchestrator", { icon: "rocket", command: "vixtab.orchestrate", tooltip: "Open an Orchestrator tab for this folder" })];
    if (!dir) rows.push(node("Open a folder (a git repository) to use VixTab", { icon: "folder-opened", command: "vscode.openFolder" }));
    else if (ready)
      rows.push(node("This project can use VixTab", { icon: "pass-filled", color: "testing.iconPassed", description: proj ? `own skills v${proj}` : `skills for every project v${glob}`, command: "vixtab.status", tooltip: "Show every version (vixtab status)" }));
    else
      rows.push(node("Not set up for this project", { icon: "warning", color: "charts.yellow", description: "click to set it up", command: "vixtab.enableHere", tooltip: needsSetup() ? "Installs the vixtab command and the Claude Code skills" : "Adds the Claude Code skills for this project" }));
    if (dir && !needsSetup()) {
      const b = await this.loadBoard(dir);
      if (b.ok && b.tickets.length) {
        const open = b.tickets.filter((t) => !/^✅/.test(t.status)).length;
        rows.push(
          node("Board", {
            icon: "checklist",
            description: `${b.tickets.length} ticket(s) · ${open} not done`,
            children: b.tickets.map((t) => {
              const [, icon, color] = TICKET_ICON.find(([re]) => re.test(t.status)) || [null, "circle-large-outline"];
              return node(`${t.id}  ${t.title}`, { icon, color, description: t.status.replace(/^\S+\s*/, ""), command: "vixtab.showTicket", args: [t.id], tooltip: `${t.status}${t.after && t.after.length ? ` · after ${t.after.join(", ")}` : ""}` });
            }),
          }),
        );
      } else rows.push(node("Board", { icon: "checklist", description: b.ok ? "empty" : "none yet — the orchestrator creates it", tooltip: b.ok ? "" : b.error }));
    }
    const jobs = remote && remote.section(); // only while a job source is connected
    if (jobs) rows.push(jobs);
    rows.push(usageSection(await this.loadUsage(false)));
    if (!this.tabs) await this.fetchTabs(false);
    rows.push(tabsSection(this.tabs, this.loads));
    rows.push(
      node("Versions", { icon: "versions", description: `extension v${version}`, command: "vixtab.status", tooltip: "CLI, extension in each window, skills, board (vixtab status)" }),
      node("Create playground", { icon: "beaker", command: "vixtab.createPlayground", tooltip: "A sandbox with five sample tickets" }),
      node("Run doctor", { icon: "pulse", command: "vixtab.doctor" }),
      node("Settings", { icon: "gear", description: `${scope() === "global" ? "skills: every project" : "skills: chosen projects"} · usage limit ${(this.usage && this.usage.o && this.usage.o.limit) || usageLimitSetting() || 96} %`, command: "workbench.action.openSettings", args: [SETTINGS] }),
    );
    return rows;
  }
}

async function enableHere(panel) {
  const folder = await pickFolder();
  if (!folder) return;
  if (needsSetup() && !(await setup(true))) return;
  const r = await runCli(scope() === "global" ? ["skills", "install", "--global"] : ["skills", "install"], folder);
  if (r.code !== 0) {
    out.show(true);
    vscode.window.showErrorMessage(`VixTab: could not set up ${folder} — see the VixTab output.`);
  } else vscode.window.setStatusBarMessage("VixTab: this project can use VixTab now.", 8000);
  panel.refresh(true);
}

// repo: the ticket's project when it is not this window's (a tab of another project in the Tabs section).
async function showTicket(id, repo) {
  const folder = ((vscode.workspace.workspaceFolders || [])[0] || {}).uri;
  const r = await runCli(["ticket", "show", id], repo || (folder ? folder.fsPath : undefined), true);
  const doc = await vscode.workspace.openTextDocument({ language: "markdown", content: r.code === 0 ? r.stdout : `Could not read ${id}:\n\n${r.text}` });
  await vscode.window.showTextDocument(doc, { preview: true });
}

// ── Activation ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// The old phanthaitrung.vixtab in the same window would register the same commands and answer the same bridge files: remove
// it, and leave the window to it until it is reloaded.
async function retireLegacy() {
  try {
    await vscode.commands.executeCommand("workbench.extensions.uninstallExtension", LEGACY_ID);
  } catch (e) {
    log(`could not uninstall ${LEGACY_ID}: ${e && e.message ? e.message : e}`); // another window did it already, or VS Code refused
  }
  const reload = "Reload Window";
  const a = await vscode.window.showInformationMessage(`VixTab is now vixagent.vixtab: the old extension (${LEGACY_ID}) has been removed. Reload this window to switch to the new one.`, reload);
  if (a === reload) await vscode.commands.executeCommand("workbench.action.reloadWindow");
}

function activate(context) {
  out = vscode.window.createOutputChannel("VixTab");
  context.subscriptions.push(out);
  if (vscode.extensions.getExtension(LEGACY_ID)) {
    log(`${LEGACY_ID} is still loaded in window ${process.pid}: removing it, inactive until the window is reloaded`);
    void retireLegacy();
    return;
  }
  ctx = context;
  fs.mkdirSync(COMMANDS, { recursive: true });
  registerWindow(context);
  watchTabs(context);
  watchTicketWindow(context);
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => registerWindow(context)));
  const w = fs.watch(COMMANDS, (_e, f) => f && void handle(String(f)));
  const poll = setInterval(scan, 2000); // fs.watch can miss events on network and remote file systems
  context.subscriptions.push({ dispose: () => (w.close(), clearInterval(poll)) });
  scan();

  const panel = new Panel();
  remote = new Remote(() => panel.refresh(false));
  context.subscriptions.push({ dispose: () => remote && remote.dispose() });
  void remote.start();
  const view = vscode.window.createTreeView("vixtab.panel", { treeDataProvider: panel });
  const timeline = new Timeline();
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("vixtab.timeline", timeline),
    { dispose: () => timeline.dispose() },
    vscode.commands.registerCommand("vixtab.openTimeline", () => timeline.open()),
    vscode.commands.registerCommand("vixtab.toggleTimelineOrientation", () => timeline.setOrientation(timelineOrientation() === "rows" ? "columns" : "rows")),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("vixtab.timeline.orientation") && timeline.post({ type: "orientation", value: timelineOrientation() })),
  );
  const tick = setInterval(() => view.visible && panel.refresh(true), 60000); // the board changes while sessions work
  // Tabs: a cheap read every 5 s while the panel is visible; renderer load (it samples for seconds) at most once a minute.
  const tabsTick = setInterval(() => {
    if (!view.visible) return;
    panel.pollTabs(false);
    if (!panel.loads || Date.now() - panel.loads.at >= 60000) panel.pollTabs(true);
  }, 5000);
  context.subscriptions.push(
    view,
    { dispose: () => (clearInterval(tick), clearInterval(tabsTick)) },
    view.onDidChangeVisibility((e) => e.visible && (panel.refresh(false), panel.pollTabs(false))),
    vscode.window.onDidChangeWindowState((s) => s.focused && view.visible && panel.refresh(false)),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("vixtab") && panel.refresh(false)),
    vscode.workspace.onDidChangeWorkspaceFolders(() => panel.refresh(true)),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("vixtab.orchestrate", orchestrate),
    vscode.commands.registerCommand("vixtab.setup", () => setup(false)),
    vscode.commands.registerCommand("vixtab.doctor", doctor),
    vscode.commands.registerCommand("vixtab.status", showStatus),
    vscode.commands.registerCommand("vixtab.showProgress", showProgress),
    vscode.commands.registerCommand("vixtab.refresh", () => (panel.refresh(true), panel.pollTabs(false), panel.pollTabs(true), void remote.check(true))),
    vscode.commands.registerCommand("vixtab.clearClosedTabs", async () => {
      await runCli(["tabs", "clear"], undefined, true);
      panel.pollTabs(false);
    }),
    vscode.commands.registerCommand("vixtab.enableHere", () => enableHere(panel)),
    vscode.commands.registerCommand("vixtab.showTicket", showTicket),
    vscode.commands.registerCommand("vixtab.showUsage", async () => {
      out.show(true);
      await runCli(["usage", "--max-age", "0"]);
      panel.usage = null; // the next panel read takes the reading the CLI just made
      panel.refresh(false);
    }),
    vscode.commands.registerCommand("vixtab.openSettings", () => vscode.commands.executeCommand("workbench.action.openSettings", SETTINGS)),
    vscode.commands.registerCommand("vixtab.createPlayground", createPlayground),
    vscode.commands.registerCommand("vixtab.evenColumns", () => vscode.commands.executeCommand("workbench.action.evenEditorWidths")),
    vscode.commands.registerCommand("vixtab.remoteOpen", (arg) => remote.openResult(arg)),
    vscode.commands.registerCommand("vixtab.remoteWeb", (arg) => remote.openWeb(arg)),
    vscode.commands.registerCommand("vixtab.remoteLog", (arg) => remote.showLog(arg)),
    vscode.commands.registerCommand("vixtab.remoteAccept", (arg) => remote.accept(arg)),
    vscode.commands.registerCommand("vixtab.remoteDecline", (arg) => remote.decline(arg)),
  );

  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  item.text = "$(rocket) VixTab";
  item.command = "vixtab.orchestrate";
  const showItem = () => {
    item.tooltip = tooltip(context.extension.packageJSON.version);
    return vscode.workspace.getConfiguration("vixtab").get("statusBar") && (vscode.workspace.workspaceFolders || []).length && !isTicketWindow() ? item.show() : item.hide();
  };
  // The tooltip reads the skill files: refresh it now and then (skills can be installed or removed from a terminal).
  const refresh = setInterval(showItem, 30000);
  context.subscriptions.push({ dispose: () => clearInterval(refresh) });
  showItem();
  context.subscriptions.push(item, vscode.workspace.onDidChangeConfiguration(showItem), vscode.workspace.onDidChangeWorkspaceFolders(showItem));
  watchReturned(context);
  progressItem(context); // running merges and tests: in ticket windows too (that is where the merges run)

  // Changing the scope setting applies it at once (skills installed for every project, or removed from ~/.claude/skills).
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      // Every window gets the event; the focused one (where the setting was changed) applies it.
      if (!e.affectsConfiguration("vixtab.skillsScope") || needsSetup() || !vscode.window.state.focused) return;
      void runCli(["skills", "scope", scope()]).then((r) => (r.code === 0 ? vscode.window.setStatusBarMessage(`VixTab: skills scope = ${scope() === "global" ? "every project" : "only orchestrated repositories"}`, 8000) : out.show(true)));
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("vixtab.usageLimit") || !vscode.window.state.focused) return;
      void syncUsageLimit(true).then(() => ((panel.usage = null), panel.refresh(false))); // the panel shows the limit
    }),
  );
  void syncUsageLimit(false); // a limit set in the settings before this version, or on another machine through Settings Sync

  const key = `vixtab.setupAsked.${context.extension.packageJSON.version}`;
  if (needsSetup() && !isTicketWindow() && !context.globalState.get(key)) {
    void context.globalState.update(key, true);
    const all = "Set up for every project", some = "Only projects I choose";
    void vscode.window
      .showInformationMessage(
        "VixTab: finish setup? It installs the `vixtab` command (~/.vixtab/bin) and the Claude Code skills — for every project (any Claude Code session can then use VixTab), or only for the repositories where you click VixTab. You can change this later in Settings ▸ VixTab: Skills Scope.",
        all,
        some,
        "Not now",
      )
      .then(async (a) => {
        if (a !== all && a !== some) return;
        await vscode.workspace.getConfiguration("vixtab").update("skillsScope", a === all ? "allProjects" : "perProject", vscode.ConfigurationTarget.Global);
        await setup(false, a === all ? "global" : "project");
      });
  }
  log(`VixTab ${context.extension.packageJSON.version} active in window ${process.pid}`);
}

function deactivate() {
  if (!ctx) return; // stayed inactive (retireLegacy): the window file is the old extension's
  if (remote) remote.dispose(); // stops this window's remote watch: another window starts its own
  for (const f of [WINDOW_FILE, TABS_FILE]) {
    try {
      fs.unlinkSync(f);
    } catch {}
  }
}

// tabs, progress, timeline: for the tests
module.exports = { activate, deactivate, tabs: { closeTab }, progress: { readProgressRecords, progressLine, progressShort, progressFraction, progressBar, textBar, orderByActive, progressSummary, progressStatusText, progressTooltipLines, readReturned, returnedText, readNoRoom, noRoomText }, timeline: { revealTab, TIMELINE_SINCE } };
