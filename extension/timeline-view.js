// The Timeline page: a Gantt chart of the project's ticket tabs, drawn from the model `vixtab timeline --json` prints
// (src/core/timeline.ts). The extension shows it in the Timeline view under the VixTab tree and in the editor tab of
// "VixTab: Open Timeline". timelineHtml(model, options) is a pure function from the model to a whole page (strict CSP, one
// nonce, no external scripts or fonts); the page draws itself with client() below and redraws when the extension posts a new
// model. Above the chart, a "Running now" strip (the model's `running`, hidden when it is empty): one real bar per running
// operation (filled: the fraction done; hatched: the rest up to its estimate), its label, %, counts and eta; a thin bar per part
// of a split step; a wait in line shows its place instead of a bar.
// Two orientations: "rows" (one ticket per row, time across) and "columns" (one ticket per column, time down). Labels
// and the time axis stay in view while scrolling; a "now" line; it follows now unless the user scrolled back. Colours come
// from the VS Code theme (charts.*), with validated fallbacks for light and dark outside VS Code (tests, screenshots).
"use strict";

const RANGES = ["1h", "6h", "24h", "all"];

const CSS = `
:root { color-scheme: light dark; }
body {
  --c-test: #338ced; --c-lock: #e76624; --c-push: #9887ef; --c-ask: #d28e05; --c-fail: #eb6263; --c-fg: #cccccc; --c-bg: #1e1e1e; --c-accent: #3794ff;
  --p1: #338ced; --p2: #e76624; --p3: #00a888; --p4: #d28e05; --p5: #e24d8b; --p6: #0aac23; --p7: #9887ef; --p8: #eb6263;
}
body.vscode-light, body.vscode-high-contrast-light {
  --c-test: #257de0; --c-lock: #f47230; --c-push: #6a4ce2; --c-ask: #f2a600; --c-fail: #ec4647; --c-fg: #191919; --c-bg: #ffffff; --c-accent: #005fb8;
  --p1: #257de0; --p2: #f47230; --p3: #00b894; --p4: #f2a600; --p5: #ee7fac; --p6: #008a17; --p7: #6a4ce2; --p8: #ec4647;
}
body {
  --fg: var(--vscode-foreground, var(--c-fg));
  --bg: var(--vscode-editor-background, var(--c-bg));
  --muted: color-mix(in srgb, var(--fg) 62%, transparent);
  --grid: color-mix(in srgb, var(--fg) 9%, transparent);
  --stripe: color-mix(in srgb, var(--fg) 3.5%, transparent);
  --test: var(--vscode-charts-blue, var(--c-test));
  --lock: var(--vscode-charts-orange, var(--c-lock));
  --push: var(--vscode-charts-purple, var(--c-push));
  --ask: var(--vscode-charts-yellow, var(--c-ask));
  --fail: var(--vscode-charts-red, var(--c-fail));
  --wait: color-mix(in srgb, var(--fg) 45%, transparent);
  --work: color-mix(in srgb, var(--fg) 20%, transparent);
  --accent: var(--vscode-focusBorder, var(--c-accent));
  margin: 0; padding: 0; height: 100vh; overflow: hidden; background: var(--bg); color: var(--fg);
  font-family: var(--vscode-font-family, system-ui, -apple-system, "Segoe UI", sans-serif); font-size: 12px;
}
body.in-view { --bg: var(--vscode-sideBar-background, var(--c-bg)); }
#app { display: flex; flex-direction: column; height: 100vh; }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 4px 8px; border-bottom: 1px solid var(--grid); }
.seg { display: inline-flex; }
.seg button + button { margin-left: -1px; }
button { font: inherit; font-size: 11px; color: var(--vscode-button-secondaryForeground, var(--fg)); background: var(--vscode-button-secondaryBackground, transparent);
  border: 1px solid var(--vscode-button-border, var(--grid)); padding: 1px 7px; border-radius: 2px; cursor: pointer; line-height: 16px; }
button:hover { background: var(--vscode-button-secondaryHoverBackground, var(--grid)); }
button[aria-pressed="true"] { color: var(--vscode-button-foreground, var(--bg)); background: var(--vscode-button-background, var(--accent)); }
button:focus-visible { outline: 1px solid var(--accent); outline-offset: 1px; }
.legend { display: flex; flex-wrap: wrap; gap: 2px 10px; padding: 3px 8px; color: var(--muted); font-size: 11px; border-bottom: 1px solid var(--grid); }
.legend span { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.sw { display: inline-block; width: 14px; height: 9px; border-radius: 2px; position: relative; }
/* Running now: a bar per running operation (filled: done; hatched: the rest up to the estimate; faint: no estimate), its text. */
.running { flex: none; display: grid; grid-template-columns: clamp(56px, 32%, 200px) minmax(0, 1fr); gap: 3px 8px; align-items: center; padding: 4px 8px 5px;
  max-height: 38vh; overflow: auto; border-bottom: 1px solid var(--grid); }
.running[hidden] { display: none; }
.run-head { grid-column: 1 / -1; color: var(--muted); font-size: 11px; }
.run-bar { position: relative; height: 10px; border-radius: 2px; overflow: hidden; cursor: pointer;
  background: color-mix(in srgb, var(--fg) 7%, transparent); box-shadow: inset 0 0 0 1px var(--grid); }
.run-bar.part { height: 4px; border-radius: 1px; margin-left: 12px; }
.run-fill { position: absolute; left: 0; top: 0; bottom: 0; background: var(--test); }
.run-fill.k-merge { background: var(--lock); }
.run-fill.k-push { background: var(--push); }
.run-fill.k-ask { background: var(--ask); }
.run-fill.k-wait, .run-fill.k-lock-wait, .run-fill.k-other, .run-fill.k-stopped { background: var(--wait); }
.run-fill.k-fail { background: var(--fail); }
.run-rest { position: absolute; top: 0; bottom: 0; right: 0; }
.run-rest.eta { background: repeating-linear-gradient(45deg, color-mix(in srgb, var(--fg) 24%, transparent) 0 2px, transparent 2px 5px); }
.run-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; cursor: pointer; }
.run-text b { font-weight: 600; }
.run-text .m { color: var(--muted); }
.run-text.part { font-size: 10px; color: var(--muted); padding-left: 12px; }
.run-words { font-size: 11px; font-style: italic; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; cursor: pointer; }
.scroll { flex: 1; overflow: auto; position: relative; }
/* The top row (time axis, or the column labels) sticks to the top, the side strip (row labels, or the time axis) to the left:
   each inside a full-width or full-height parent, so it can follow the scroll all the way. */
.canvas { position: relative; }
.toprow { position: sticky; top: 0; z-index: 4; display: flex; }
.mainrow { display: flex; }
.corner { position: sticky; left: 0; z-index: 5; flex: none; background: var(--bg); color: var(--muted); font-size: 11px; padding: 5px 8px; box-sizing: border-box;
  overflow: hidden; white-space: nowrap; box-shadow: 1px 1px 0 var(--grid); }
.strip { position: relative; flex: none; background: var(--bg); box-shadow: 0 1px 0 var(--grid); }
.side { position: sticky; left: 0; z-index: 3; flex: none; background: var(--bg); box-shadow: 1px 0 0 var(--grid); }
.body { position: relative; z-index: 0; flex: none; overflow: hidden; } /* its own stacking context: bars and markers stay under the side strip */
.tick { position: absolute; color: var(--muted); font-size: 10px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.rows .tick { top: 5px; transform: translateX(-50%); }
.cols .tick { left: 4px; transform: translateY(-50%); }
.tick.now { color: var(--accent); font-weight: 600; }
.gl { position: absolute; background: var(--grid); }
.stripe { position: absolute; background: var(--stripe); }
.lab { position: absolute; display: flex; align-items: center; gap: 5px; overflow: hidden; white-space: nowrap; box-sizing: border-box; cursor: pointer; }
.rows .lab { padding: 0 6px 0 8px; }
.cols .lab { justify-content: center; padding: 0 2px; font-size: 11px; }
.lab b { font-weight: 600; }
.lab .t { color: var(--muted); overflow: hidden; text-overflow: ellipsis; }
.lab.group { color: var(--muted); font-size: 11px; cursor: default; }
.cols .lab.group { align-items: center; }
.dot { flex: none; width: 7px; height: 7px; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--muted); }
.dot.on { box-shadow: none; background: var(--accent); }
.bar { position: absolute; box-sizing: border-box; border-radius: 3px; cursor: pointer; }
.f-work { background: var(--work); }
.f-test { background: var(--test); }
.f-merge { background: var(--lock); }
.f-push { background: var(--push); }
.f-ask { background: repeating-linear-gradient(135deg, var(--ask) 0 2px, transparent 2px 5px); box-shadow: inset 0 0 0 1px var(--ask); } /* a wait for a person */
.f-other { background: var(--wait); }
.f-wait { background: repeating-linear-gradient(45deg, var(--wait) 0 2px, transparent 2px 5px); box-shadow: inset 0 0 0 1px var(--wait); }
.f-lock-wait { background: repeating-linear-gradient(45deg, var(--lock) 0 2px, transparent 2px 5px); box-shadow: inset 0 0 0 1px var(--lock); }
.bar.approx { opacity: .42; }
.bar.bad { outline: 2px solid var(--fail); outline-offset: 0; z-index: 1; }
.bar.live { z-index: 1; }
.rows .bar.live::after, .cols .bar.live::after { content: ""; position: absolute; background: var(--fg); opacity: .8; animation: pulse 1.6s ease-in-out infinite; }
.rows .bar.live::after { right: 0; top: 0; bottom: 0; width: 2px; }
.cols .bar.live::after { left: 0; right: 0; bottom: 0; height: 2px; }
@keyframes pulse { 50% { opacity: .15; } }
@media (prefers-reduced-motion: reduce) { .bar.live::after { animation: none; } }
.step { position: absolute; border-radius: 1px; background: color-mix(in srgb, var(--bg) 55%, transparent); pointer-events: none; }
.step.cached { background: color-mix(in srgb, var(--bg) 85%, transparent); }
.step.bad { background: var(--fail); }
.hold { position: absolute; box-sizing: border-box; border-radius: 2px; cursor: pointer; overflow: hidden; color: #fff; font-size: 10px; line-height: 1; display: flex; align-items: center; justify-content: center; white-space: nowrap; }
.mk { position: absolute; width: 13px; height: 13px; margin: -7px 0 0 -7px; border-radius: 50%; background: var(--bg); box-shadow: 0 0 0 1px currentColor;
  display: flex; align-items: center; justify-content: center; font-size: 9px; line-height: 1; z-index: 2; cursor: default; font-weight: 700; }
.m-ask, .m-answered { color: var(--ask); }
.m-handed-over, .m-merged, .m-pushed { color: var(--push); }
.m-failed, .m-returned, .m-main-red { color: var(--fail); }
.m-done, .m-main-green { color: var(--fg); }
.m-session, .m-released, .m-closed, .m-gone, .m-exit, .m-claimed { color: var(--muted); }
.nowline { position: absolute; background: var(--accent); z-index: 2; pointer-events: none; }
.livelab { position: absolute; font-size: 10px; color: var(--fg); white-space: nowrap; pointer-events: none; z-index: 2; font-variant-numeric: tabular-nums; }
.empty { padding: 16px; color: var(--muted); line-height: 1.5; }
.tip { position: fixed; z-index: 10; display: none; max-width: 420px; padding: 6px 8px; border-radius: 3px; font-size: 11px; line-height: 1.45; pointer-events: none;
  color: var(--vscode-editorHoverWidget-foreground, var(--fg)); background: var(--vscode-editorHoverWidget-background, var(--bg));
  border: 1px solid var(--vscode-editorHoverWidget-border, var(--grid)); box-shadow: 0 2px 8px rgba(0,0,0,.25); white-space: pre-wrap; }
.tip b { font-weight: 600; }
`;

/**
 * The whole page. model: vixtab timeline --json (null: not read yet). Options: nonce and cspSource (from the webview),
 * orientation ("rows" | "columns"), range ("1h" | "6h" | "24h" | "all"), inView (the side view: an "Open in editor" button),
 * theme ("light" | "dark": body class outside VS Code, which sets it itself), frozen (draw at the model's now, not the clock:
 * screenshots and tests).
 */
function timelineHtml(model, o = {}) {
  const nonce = String(o.nonce || "vixtab-timeline").replace(/[^A-Za-z0-9+/=_-]/g, "");
  const src = o.cspSource ? `${o.cspSource} ` : "";
  const csp = [`default-src 'none'`, `style-src ${src}'nonce-${nonce}'`, `script-src 'nonce-${nonce}'`, `img-src ${src}data:`, `font-src ${src || "'none'"}`.trim()].join("; ");
  const init = {
    model: model || null,
    orientation: o.orientation === "columns" ? "columns" : "rows",
    range: RANGES.includes(o.range) ? o.range : "6h",
    inView: !!o.inView,
    frozen: !!o.frozen,
  };
  const json = JSON.stringify(init).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const cls = [o.theme === "light" || o.theme === "dark" ? `vscode-${o.theme}` : "", o.inView ? "in-view" : ""].filter(Boolean).join(" ");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VixTab Timeline</title>
<style nonce="${nonce}">${CSS}</style>
</head><body class="${cls}"><div id="app"></div>
<script nonce="${nonce}">(${client.toString()})(${json});</script>
</body></html>`;
}

/** Runs in the page: draws the chart from init.model and from each { type: "model" } message. Uses nothing outside itself. */
function client(init) {
  const api = typeof acquireVsCodeApi === "function" ? acquireVsCodeApi() : null;
  const saved = (api && api.getState()) || {};
  const S = {
    model: init.model, error: "", orientation: init.orientation, range: saved.range || init.range, zoom: saved.zoom || 1, follow: true, frozen: init.frozen,
    legend: saved.legend !== undefined ? saved.legend : !init.inView, // the narrow side view starts without it
  };
  if (init.inView) document.body.classList.add("in-view");
  const RANGE_MS = { "1h": 3600e3, "6h": 6 * 3600e3, "24h": 24 * 3600e3, all: null };
  const FAMILY = { work: "work", test: "tests", wait: "wait (slot, gate, batch)", "lock-wait": "lock wait", merge: "lock held (merge)", push: "push", ask: "asking", other: "other" };
  const GLYPH = { session: "▸", claimed: "•", ask: "?", answered: "✓", "handed-over": "⇢", merged: "↑", pushed: "↗", failed: "✕", returned: "↩", done: "●", released: "○", exit: "■", closed: "⊘", gone: "⊘", "main-red": "!", "main-green": "✓" };
  const BAD = { fail: 1, timeout: 1, conflict: 1 };
  const post = (m) => api && api.postMessage(m);
  const keep = () => api && api.setState({ range: S.range, zoom: S.zoom, legend: S.legend });
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const ms = (s) => Date.parse(s);
  const now = () => (S.frozen && S.model ? ms(S.model.now) : Date.now());
  const pad2 = (n) => String(n).padStart(2, "0");
  const hm = (t) => {
    const d = new Date(t);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  };
  const when = (t) => {
    const d = new Date(t);
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm(t)}:${pad2(d.getSeconds())}`;
  };
  const dur = (x) => {
    const s = Math.max(0, Math.round(x / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60), r = s % 60;
    if (m < 60) return r ? `${m}m${pad2(r)}s` : `${m}m`;
    return `${Math.floor(m / 60)}h${pad2(m % 60)}m`;
  };
  const short = (r) => r.id || r.label;

  // ── Toolbar and legend ──
  const app = document.getElementById("app");
  const tools = el("div", "toolbar"), legend = el("div", "legend"), runBox = el("div", "running"), scroll = el("div", "scroll"), tip = el("div", "tip");
  runBox.hidden = true;
  app.append(tools, legend, runBox, scroll);
  document.body.append(tip);
  const button = (text, title, on) => {
    const b = el("button", "", text);
    b.title = title;
    b.addEventListener("click", on);
    return b;
  };
  const orient = el("span", "seg"), ranges = el("span", "seg"), zoom = el("span", "seg");
  const bRows = button("Rows", "One ticket per row, time across", () => setOrientation("rows"));
  const bCols = button("Columns", "One ticket per column, time down", () => setOrientation("columns"));
  orient.append(bRows, bCols);
  const rangeButtons = Object.keys(RANGE_MS).map((r) => {
    const b = button(r, r === "all" ? "Everything logged" : `The last ${r} in view (scroll back for more)`, () => {
      S.range = r;
      S.zoom = 1;
      S.follow = true;
      keep();
      post({ type: "range", value: r });
      render();
    });
    b.dataset.range = r;
    return b;
  });
  ranges.append(...rangeButtons);
  zoom.append(button("−", "Zoom out", () => zoomBy(1 / 1.5)), button("+", "Zoom in (Ctrl + wheel)", () => zoomBy(1.5)));
  const bNow = button("Now", "Follow now", () => {
    S.follow = true;
    render();
  });
  const bLegend = button("Legend", "Show or hide the legend", () => {
    S.legend = !S.legend;
    keep();
    render();
  });
  tools.append(orient, ranges, zoom, bNow, bLegend);
  if (init.inView) tools.append(button("Open in editor", "Open the timeline in a wide editor tab", () => post({ type: "openEditor" })));
  const setOrientation = (o) => {
    if (o === S.orientation) return;
    S.orientation = o;
    S.follow = true;
    S.fresh = true;
    post({ type: "orientation", value: o });
    render();
  };

  function drawLegend(m) {
    legend.textContent = "";
    const item = (sw, text, title) => {
      const s = el("span");
      s.append(sw, document.createTextNode(text));
      if (title) s.title = title;
      legend.append(s);
    };
    const swatch = (cls) => el("i", `sw ${cls}`);
    for (const f of ["work", "test", "wait", "lock-wait", "merge", "push", "ask"]) item(swatch(`f-${f}`), FAMILY[f]);
    const bad = swatch("f-test");
    bad.style.outline = "2px solid var(--fail)";
    item(bad, "failed phase", "Red outline: the phase failed, timed out or hit a conflict");
    const ap = swatch("f-test");
    ap.style.opacity = ".42";
    item(ap, "approximate", "From merged.timings of a merge before the phase log");
    for (const [k, t] of [["ask", "question"], ["handed-over", "handed over"], ["merged", "merged"], ["returned", "returned by the merge worker"], ["failed", "merge failed"], ["done", "done"]]) {
      const g = el("i", `mk m-${k}`, GLYPH[k]);
      g.style.position = "static";
      g.style.margin = "0";
      item(g, t);
    }
    for (const p of m ? m.machine.projects : []) {
      const s = el("i", "sw");
      s.style.background = projectColour(m, p.project);
      item(s, p.own ? `${p.name} (this project)` : p.name, `heavy slots held by ${p.project}`);
    }
  }
  function projectColour(m, project) {
    const list = m.machine.projects, own = list.findIndex((p) => p.own);
    const order = own >= 0 ? [list[own], ...list.filter((_, i) => i !== own)] : list;
    const i = order.findIndex((p) => p.project === project);
    return i >= 0 && i < 8 ? `var(--p${i + 1})` : "var(--wait)";
  }

  // ── Hover and clicks ──
  let hits = [];
  const hit = (node, lines, target) => {
    node.dataset.k = String(hits.length);
    hits.push({ lines, target });
  };
  const showTip = (e) => {
    const n = e.target.closest && e.target.closest("[data-k]");
    const h = n && hits[Number(n.dataset.k)];
    if (!h) return void (tip.style.display = "none");
    tip.textContent = "";
    h.lines.forEach((l, i) => {
      const line = i === 0 ? el("b", "", l) : document.createTextNode(l);
      tip.append(line, document.createTextNode(i < h.lines.length - 1 ? "\n" : ""));
    });
    tip.style.display = "block";
    const w = tip.offsetWidth, ht = tip.offsetHeight;
    tip.style.left = `${Math.max(4, Math.min(e.clientX + 12, window.innerWidth - w - 4))}px`;
    tip.style.top = `${e.clientY + 14 + ht > window.innerHeight ? Math.max(4, e.clientY - ht - 8) : e.clientY + 14}px`;
  };
  for (const area of [scroll, runBox]) {
    area.addEventListener("mousemove", showTip);
    area.addEventListener("mouseleave", () => (tip.style.display = "none"));
    area.addEventListener("click", (e) => {
      const n = e.target.closest && e.target.closest("[data-k]");
      const h = n && hits[Number(n.dataset.k)];
      if (h && h.target) post({ type: "reveal", id: h.target.id, label: h.target.label });
    });
  }

  // ── Running now: one row per running operation above the Gantt, hidden when nothing runs ──
  const width = (f) => `${Math.round(Math.max(0, Math.min(1, f)) * 1000) / 10}%`;
  const percent = (f) => `${Math.min(99, Math.round(f * 100))}%`; // never 100 % while it runs
  /** A part's name without its step (unit#2 → #2; a bare number gets a #). */
  const partName = (n) => (/#\d+$/.test(n) ? n.slice(n.lastIndexOf("#")) : /^\d+$/.test(n) ? `#${n}` : n);
  /** A bar filled to f; the rest hatched up to the estimate when there is one (eta), else faint. */
  const meter = (f, family, eta, part) => {
    const b = el("div", `run-bar${part ? " part" : ""}`), fill = el("div", `run-fill k-${family}`), rest = el("div", `run-rest${eta ? " eta" : ""}`);
    fill.style.width = width(f);
    rest.style.left = width(f);
    b.append(fill, rest);
    return b;
  };
  function drawRunning(m) {
    runBox.textContent = "";
    const list = (m && Array.isArray(m.running) && m.running) || []; // a model of an older vixtab has none
    runBox.hidden = !list.length;
    if (!list.length) return;
    runBox.append(el("div", "run-head", `Running now · ${list.length}`));
    for (const r of list) {
      const target = r.id ? { id: r.id, label: r.label } : null, hasBar = typeof r.fraction === "number";
      const counts = r.total ? `${r.done === null || r.done === undefined ? 0 : r.done}/${r.total}${r.unit ? ` ${r.unit}` : ""}` : "";
      const time = r.overMs ? `longer than usual (+${dur(r.overMs)})` : r.etaMs !== null && r.etaMs !== undefined ? `eta ${dur(r.etaMs)}` : dur(r.elapsedMs);
      const cell = hasBar ? meter(r.fraction, r.family, r.etaMs !== null && r.etaMs !== undefined, false) : el("div", "run-words", r.words || r.detail || `${r.wait ? "waiting" : "running"} ${dur(r.elapsedMs)}`);
      const text = el("div", "run-text");
      text.append(el("b", "", r.label), document.createTextNode(` ${r.phase} `), el("span", "m", (hasBar ? [r.overMs ? "" : percent(r.fraction), counts, time] : [counts, dur(r.elapsedMs)]).filter(Boolean).join(" · ")));
      const parts = (r.parts || []).map((p) => `  ${p.name} ${p.total ? `${p.done === null ? 0 : p.done}/${p.total} ` : ""}${p.state}`);
      const lines = [`${r.label}${r.title ? ` — ${r.title}` : ""}`, r.line, r.detail, ...parts, target ? "Click: show its tab (or the ticket)" : ""].filter(Boolean);
      hit(cell, lines, target);
      hit(text, lines, target);
      runBox.append(cell, text);
      for (const p of r.parts || []) {
        const name = partName(p.name), f = typeof p.fraction === "number" ? p.fraction : 0;
        const family = p.state === "fail" ? "fail" : p.state === "stopped" ? "stopped" : r.family;
        const pc = meter(f, family, p.etaMs !== null && p.etaMs !== undefined, true);
        const pt = el("div", "run-text part", [name, p.total ? `${p.done === null ? 0 : p.done}/${p.total}` : typeof p.fraction === "number" && p.state === "running" && !p.overMs ? percent(f) : "", p.state === "running" ? "" : p.state].filter(Boolean).join(" "));
        hit(pc, lines, target);
        hit(pt, lines, target);
        runBox.append(pc, pt);
      }
    }
  }

  // ── Scrolling, zoom, follow ──
  let autoAt = 0, view = null;
  scroll.addEventListener("scroll", () => {
    if (performance.now() - autoAt < 150 || !view) return;
    const cols = view.cols;
    const pos = cols ? scroll.scrollTop + scroll.clientHeight : scroll.scrollLeft + scroll.clientWidth;
    const end = cols ? scroll.scrollHeight : scroll.scrollWidth;
    S.follow = end - pos < 24;
  });
  scroll.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.25 : 1 / 1.25, e);
  }, { passive: false });
  function zoomBy(f, e) {
    if (!view) return;
    const cols = view.cols, rect = scroll.getBoundingClientRect();
    const offset = e ? (cols ? e.clientY - rect.top : e.clientX - rect.left) - view.side : ((cols ? scroll.clientHeight : scroll.clientWidth) - view.side) / 2;
    const at = view.t0 + ((cols ? scroll.scrollTop : scroll.scrollLeft) + offset) / view.px;
    S.zoom = Math.max(0.05, Math.min(200, S.zoom * f));
    keep();
    render(at, offset);
  }

  // ── Drawing ──
  function render(anchorT, anchorOffset) {
    const m = S.model;
    bRows.setAttribute("aria-pressed", String(S.orientation === "rows"));
    bCols.setAttribute("aria-pressed", String(S.orientation === "columns"));
    rangeButtons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.range === S.range)));
    bNow.setAttribute("aria-pressed", String(S.follow));
    bLegend.setAttribute("aria-pressed", String(S.legend));
    legend.style.display = S.legend ? "" : "none";
    drawLegend(m);
    hits = [];
    drawRunning(m);
    // A new orientation starts at the first row or column; otherwise the view stays where it was.
    const keepPos = S.fresh ? { l: 0, t: 0 } : { l: scroll.scrollLeft, t: scroll.scrollTop };
    S.fresh = false;
    scroll.textContent = "";
    if (!m) {
      scroll.append(el("div", "empty", S.error || "Reading the timeline…"));
      return;
    }
    const cols = S.orientation === "columns";
    // side: the left column (rows: labels; columns: time axis); top: the top row (rows: time axis; columns: labels).
    const nLanes = m.machine.lanes.length;
    const T = cols
      ? { row: 46, lane: Math.max(12, Math.ceil(40 / Math.max(1, nLanes))), gap: 8, top: 30, side: 52, endPad: 22 }
      : { row: 22, lane: Math.max(9, Math.ceil(18 / Math.max(1, nLanes))), gap: 8, top: 24, side: Math.round(Math.min(250, Math.max(120, scroll.clientWidth * 0.36))), endPad: 150 };
    if (!cols) T.endPad = Math.round(Math.min(150, Math.max(48, (scroll.clientWidth - T.side) * 0.3))); // room for the live labels after now
    // Tracks along the cross axis: running tickets, finished ones, other operations, the lock, the machine's slots.
    const groups = [];
    const rows = m.rows;
    for (const [name, list] of [["running", rows.filter((r) => r.id && r.running)], ["finished", rows.filter((r) => r.id && !r.running)], ["other", rows.filter((r) => !r.id)]])
      if (list.length) groups.push({ name, tracks: list.map((r) => ({ type: "row", r, size: T.row })) });
    groups.push({ name: "lock", tracks: [{ type: "lock", size: T.row }] });
    if (m.machine.lanes.length) groups.push({ name: "band", tracks: m.machine.lanes.map((l) => ({ type: "lane", l, size: T.lane })) });
    let off = 0;
    groups.forEach((g, i) => {
      if (i) off += T.gap;
      g.start = off;
      for (const t of g.tracks) {
        t.off = off;
        off += t.size;
      }
      g.end = off;
    });
    const total = off;
    // Time: the range fills the view; everything read stays reachable by scrolling back.
    const to = now(), from = Math.min(ms(m.from), to - 60e3);
    const span = RANGE_MS[S.range] || Math.max(60e3, to - from);
    const viewLen = Math.max(120, (cols ? scroll.clientHeight - T.top : scroll.clientWidth - T.side) - T.endPad);
    const px = (viewLen / span) * S.zoom;
    const t0 = Math.min(from, to - viewLen / px);
    const timeLen = (to - t0) * px + T.endPad;
    const P = (t) => (t - t0) * px;
    view = { cols, t0, px, side: cols ? T.top : T.side };
    const place = (node, a, b, c0, c1) => {
      const s = node.style, x = P(a), w = Math.max(2, P(b) - x);
      if (cols) [s.top, s.height, s.left, s.width] = [`${x}px`, `${w}px`, `${c0}px`, `${c1 - c0}px`];
      else [s.left, s.width, s.top, s.height] = [`${x}px`, `${w}px`, `${c0}px`, `${c1 - c0}px`];
      return node;
    };
    const at = (node, t, c) => {
      const s = node.style;
      if (cols) [s.top, s.left] = [`${P(t)}px`, `${c}px`];
      else [s.left, s.top] = [`${P(t)}px`, `${c}px`];
      return node;
    };

    const canvas = el("div", `canvas ${cols ? "cols" : "rows"}`), toprow = el("div", "toprow"), mainrow = el("div", "mainrow");
    const corner = el("div", "corner"), strip = el("div", "strip"), side = el("div", "side"), body = el("div", "body");
    const size = (node, w, h) => ([node.style.width, node.style.height] = [`${w}px`, `${h}px`]);
    const across = cols ? total : timeLen, down = cols ? timeLen : total;
    size(canvas, T.side + across, T.top + down);
    size(corner, T.side, T.top);
    size(strip, across, T.top);
    size(side, T.side, down);
    size(body, across, down);
    toprow.append(corner, strip);
    mainrow.append(side, body);
    canvas.append(toprow, mainrow);
    const axis = cols ? side : strip, labels = cols ? strip : side;
    const nTickets = rows.filter((r) => r.id).length;
    corner.textContent = cols ? "" : `${nTickets} ticket${nTickets === 1 ? "" : "s"} · ${S.range === "all" ? "all" : `last ${S.range}`}`;
    corner.title = `${nTickets} ticket(s); range ${S.range}`;
    scroll.append(canvas);

    // Axis ticks and grid lines.
    const STEPS = [60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3, 21600e3, 43200e3, 86400e3, 172800e3, 604800e3];
    const minGap = cols ? 34 : 70;
    const step = STEPS.find((s) => s * px >= minGap) || STEPS[STEPS.length - 1];
    const tz = new Date(t0).getTimezoneOffset() * 60e3;
    const long = to - t0 > 20 * 3600e3;
    for (let t = Math.ceil((t0 - tz) / step) * step + tz; t <= to; t += step) {
      const d = new Date(t);
      const label = long && d.getHours() === 0 && d.getMinutes() === 0 ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` : hm(t);
      if (P(to) - P(t) >= minGap * 0.6 && P(t) >= 16) axis.append(at(el("div", "tick", label), t, 0)); // not under "now", not cut at the start
      const g = el("div", "gl");
      if (cols) [g.style.top, g.style.left, g.style.right, g.style.height] = [`${P(t)}px`, "0", "0", "1px"];
      else [g.style.left, g.style.top, g.style.bottom, g.style.width] = [`${P(t)}px`, "0", "0", "1px"];
      body.append(g);
    }
    const nowTick = at(el("div", "tick now", "now"), to, 0);
    nowTick.title = when(to);
    axis.append(nowTick);
    const line = el("div", "nowline");
    if (cols) [line.style.top, line.style.left, line.style.right, line.style.height] = [`${P(to)}px`, "0", "0", "1px"];
    else [line.style.left, line.style.top, line.style.bottom, line.style.width] = [`${P(to)}px`, "0", "0", "1px"];
    body.append(line);

    // Labels: one per ticket row and for the lock; one for the whole slot band.
    const label = (c0, size, node) => {
      const s = node.style;
      if (cols) [s.left, s.width, s.top, s.height] = [`${c0}px`, `${size}px`, "0", `${T.top}px`];
      else [s.top, s.height, s.left, s.width] = [`${c0}px`, `${size}px`, "0", `${T.side}px`];
      labels.append(node);
      return node;
    };
    let stripe = 0;
    for (const g of groups) {
      if (g.name === "band") {
        const n = el("div", "lab group", cols ? "slots" : `heavy slots (machine) · ${g.tracks.reduce((k, t) => k + t.l.holds.filter((h) => h.live).length, 0)} held`);
        hit(label(g.start, g.end - g.start, n), ["heavy slots of this machine", "One lane per slot, every project's runs; colours: projects (legend)."]);
      }
      for (const t of g.tracks) {
        if (t.type === "lane") continue;
        if (t.type === "row") {
          const r = t.r;
          const n = el("div", "lab");
          if (r.running) n.append(el("i", "dot on"));
          else n.append(el("i", "dot"));
          if (cols) n.append(el("b", "", short(r)));
          else n.append(el("b", "", r.label), el("span", "t", r.title));
          hit(label(t.off, t.size, n), [`${r.label}${r.title ? ` — ${r.title}` : ""}`, `${r.state}`, r.id ? "Click: show its tab (or the ticket)" : ""].filter(Boolean), r.id ? { id: r.id, label: r.label } : null);
        } else {
          const held = m.lock.find((h) => h.live);
          const n = el("div", "lab");
          n.append(el("i", held ? "dot on" : "dot"), el("b", "", cols ? "lock" : "merge-main lock"));
          if (!cols) n.append(el("span", "t", held ? `held by ${held.label}` : "free"));
          hit(label(t.off, t.size, n), ["merge-main lock", held ? `held by ${held.label} since ${when(ms(held.start))}` : "free now", `${m.lock.length} hold(s) in this range`]);
        }
        if (stripe++ % 2 === 0) body.append(place(el("div", "stripe"), t0, to + T.endPad / px, t.off, t.off + t.size));
      }
    }

    // Bars, steps, markers.
    const inset = (t, f) => {
      const p = Math.max(2, Math.round(t.size * f));
      return [t.off + p, t.off + t.size - p];
    };
    for (const g of groups)
      for (const t of g.tracks) {
        if (t.type === "row") {
          const r = t.r, target = r.id ? { id: r.id, label: r.label } : null;
          for (const b of r.bars) {
            const end = b.live ? to : ms(b.end);
            const [c0, c1] = b.family === "work" ? inset(t, 0.36) : inset(t, 0.14);
            const n = place(el("div", `bar f-${b.family}${b.approx ? " approx" : ""}${b.result && BAD[b.result] ? " bad" : ""}${b.live ? " live" : ""}`), ms(b.start), end, c0, c1);
            const lines = [
              `${r.label} · ${b.phase}${b.approx ? " (approximate)" : ""}`,
              `${b.kind === "ticket" ? (b.family === "ask" ? "waiting for an answer" : "working on the ticket") : b.kind} · ${FAMILY[b.family]}`,
              `${when(ms(b.start))} → ${b.live ? "now" : when(end)} (${dur(end - ms(b.start))})`,
            ];
            if (b.live && b.line) lines.push(b.line);
            if (b.result) lines.push(`result: ${b.result}`);
            if (b.detail) lines.push(b.detail);
            if (b.approx) lines.push("Derived from merged.timings (a merge before the phase log).");
            if (b.steps.length) {
              const c = b.steps.filter((s) => s.result === "cached").length, f = b.steps.filter((s) => BAD[s.result]).length;
              lines.push(`${b.steps.length} step(s)${c ? `, ${c} cached` : ""}${f ? `, ${f} failed` : ""}:`);
              for (const s of b.steps.slice(-12)) lines.push(`  ${s.name} ${dur(ms(s.end) - ms(s.start))} ${s.result}`);
            }
            hit(n, lines, target);
            body.append(n);
            if (b.steps.length && b.family !== "work") {
              const thick = Math.max(2, Math.round((c1 - c0) * 0.22));
              for (const s of b.steps) {
                const k = place(el("div", `step${s.result === "cached" ? " cached" : BAD[s.result] ? " bad" : ""}`), ms(s.start), Math.max(ms(s.start) + 1, ms(s.end) - 1 / px), c1 - thick - 1, c1 - 1);
                body.append(k);
              }
            }
            if (b.live && b.family !== "work") {
              const text = b.pct !== null ? (cols ? `${b.pct}%` : `${b.phase} ${b.pct}%${b.etaMs !== null ? `, eta ${dur(b.etaMs)}` : ""}`) : cols ? dur(to - ms(b.start)) : `${b.phase} ${dur(to - ms(b.start))}`;
              const lab = el("div", "livelab", text);
              if (cols) [lab.style.top, lab.style.left] = [`${P(to) + 3}px`, `${t.off + 3}px`];
              else [lab.style.left, lab.style.top] = [`${P(to) + 5}px`, `${t.off + t.size / 2 - 7}px`];
              body.append(lab);
            }
          }
          for (const mk of r.markers) {
            if (mk.type === "claimed") continue; // the work bar starts there
            const n = at(el("div", `mk m-${mk.type}`, GLYPH[mk.type] || "•"), ms(mk.at), t.off + t.size / 2);
            hit(n, [`${r.label} · ${mk.type}`, when(ms(mk.at)), mk.text], target);
            body.append(n);
          }
        } else if (t.type === "lock") {
          const [c0, c1] = inset(t, 0.14);
          for (const h of m.lock) {
            const end = h.live ? to : ms(h.end);
            const n = place(el("div", `hold f-merge${h.approx ? " approx" : ""}${h.result && BAD[h.result] ? " bad" : ""}${h.live ? " live bar" : ""}`), ms(h.start), end, c0, c1);
            if (!cols && P(end) - P(ms(h.start)) > 46) n.textContent = h.id || h.label;
            hit(n, [`merge-main held by ${h.label}${h.approx ? " (approximate)" : ""}`, `${when(ms(h.start))} → ${h.live ? "now" : when(end)} (${dur(end - ms(h.start))})`, `phases: ${h.phases.join(", ")}`, h.result ? `result: ${h.result}` : ""].filter(Boolean), h.id ? { id: h.id, label: h.label } : null);
            body.append(n);
          }
        } else {
          for (const h of t.l.holds) {
            const end = h.live ? to : ms(h.end);
            const n = place(el("div", "hold"), ms(h.start), end, t.off + 1, t.off + t.size - 1);
            n.style.background = projectColour(m, h.project);
            const name = (h.project || "?").split(/[\\/]/).filter(Boolean).pop() || h.project;
            hit(n, [`${t.l.slot} · ${name}${h.own ? " (this project)" : ""}`, `${when(ms(h.start))} → ${h.live ? "now" : when(end)} (${dur(end - ms(h.start))})`, `CPUs: ${h.cpus === null ? "?" : `${h.cpus}${h.declared ? "" : " (default)"}`}`, h.note]);
            body.append(n);
          }
        }
      }
    if (!rows.length && !m.lock.length && !m.machine.lanes.length) {
      const e = el("div", "empty", "Nothing logged in this range yet. Ticket tabs, merges (tests, waits for a slot or the lock, push), vixtab heavy runs and gate waits appear here as they run.");
      [e.style.position, e.style.left, e.style.top] = ["absolute", "0", "0"];
      body.append(e);
    }

    // Scroll: follow now, keep a zoom anchor, or stay where the user was.
    autoAt = performance.now();
    if (anchorT !== undefined && !S.follow) {
      const p = P(anchorT) - anchorOffset;
      if (cols) scroll.scrollTop = p;
      else scroll.scrollLeft = p;
    } else if (S.follow) {
      if (cols) scroll.scrollTop = scroll.scrollHeight;
      else scroll.scrollLeft = scroll.scrollWidth;
      if (cols) scroll.scrollLeft = keepPos.l;
      else scroll.scrollTop = keepPos.t;
    } else {
      scroll.scrollLeft = keepPos.l;
      scroll.scrollTop = keepPos.t;
    }
  }

  window.addEventListener("message", (e) => {
    const msg = e.data || {};
    if (msg.type === "model") {
      S.model = msg.model;
      S.error = "";
      render();
    } else if (msg.type === "error") {
      S.error = msg.text || "";
      if (!S.model) render();
    } else if (msg.type === "orientation" && (msg.value === "rows" || msg.value === "columns") && msg.value !== S.orientation) {
      S.orientation = msg.value;
      S.follow = true;
      S.fresh = true;
      render();
    }
  });
  window.addEventListener("resize", () => render());
  if (!S.frozen) setInterval(() => S.model && S.model.rows.some((r) => r.bars.some((b) => b.live)) && render(), 2000);
  render();
  post({ type: "ready", range: S.range });
}

module.exports = { timelineHtml, client, RANGES };
