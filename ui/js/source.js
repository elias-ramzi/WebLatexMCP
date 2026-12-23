// @ts-check
// The LaTeX panel: a paper's files, edited here and saved as you type; Compile (Ctrl+S); a jump from
// the PDF to its line and back; and a selection sent to Claude. The server keeps your edits and Claude's apart
// until they meet: a save carries what you changed since the text you started from, and comes back merged with what
// changed on disk meanwhile (src/ui/sourceFiles.ts).
import { $, h, api, flash, menuInit, menuOpen, menuClose, sideStore, ICONS } from "./dom.js";
import { isPaneVisible, revealPane, closePane } from "./layout.js";
import { chatSay } from "./chat.js";
import { selectionMessage } from "./comments.js";
import { viewerHooks, showInPdf, sourceAt } from "./viewer.js";

const SAVE_AFTER = 900, SAVE_AT_LEAST = 6000, FOLLOW = 2000;  // ms: after the last key, while typing on, looking for changes

/**
 * A file open here. `base` is its text as last saved or read, at revision `rev`; `since`, what was typed after the
 * text being saved was taken, so a change that comes back can be put in the right place.
 * @typedef {{ paper: string, path: string, sep: string, base: string, rev: string, readOnly: string, state: any, since: any,
 *   saving: Promise<boolean> | null, timer: any, dirtyAt: number, conflict: any, error: string, scroll: number, pendingLine?: number }} File
 */
/** @typedef {{ tabs: string[], open: Map<string, File>, active: string | null, line?: number }} PaperTabs */
/** @type {Map<string, PaperTabs>} */
const papers = new Map();
const src = {
  /** @type {string | null} */ paper: null,
  /** @type {{ path: string, readOnly?: boolean }[]} */ files: [],
  /** @type {PaperTabs | null} */ tabs: null,
  /** @type {File | null} */ cur: null,
  /** @type {any} */ ed: null,
  gen: 0,
  jump: 0,
  closedJump: 0,
  tabKey: "",
};
const cx = { running: false, again: false, /** @type {any[]} */ errors: [], timer: /** @type {any} */ (0) };
/** CodeMirror, loaded the first time the tab is opened. @type {any} */
let cm = null;
/** @type {any} */
let style = null;

const inSource = () => isPaneVisible("latex");

/** Restore the tab list lazily. Old versions stored just the last file and line. @param {string} paper */
function paperTabs(paper) {
  let tabs = papers.get(paper);
  if (!tabs) {
    const saved = sideStore("src-" + paper);
    const paths = Array.isArray(saved?.tabs) ? saved.tabs : [saved?.path];
    const names = [...new Set(paths.filter((/** @type {any} */ p) => typeof p === "string" && p))];
    const active = names.includes(saved?.path) ? saved.path : names[0] || null;
    tabs = { tabs: names, open: new Map(), active,
      line: active === saved?.path && Number.isInteger(saved.line) && saved.line > 0 ? saved.line : undefined };
    papers.set(paper, tabs);
  }
  return tabs;
}

/** @param {string} paper @param {PaperTabs} tabs */
function storeTabs(paper, tabs) {
  sideStore("src-" + paper, { tabs: tabs.tabs, path: tabs.active, line: tabs.line });
}

/** Another paper is shown (or none). @param {string | null} paper */
export function showSource(paper) {
  if (paper === src.paper) return;
  if (src.cur && src.ed) keep(src.cur);
  flushAll();
  src.gen++;
  src.jump++;
  src.paper = paper;
  src.files = [];
  src.tabs = paper ? paperTabs(paper) : null;
  src.cur = null;
  cx.errors = [];
  $("#cx-out").hidden = true;
  $("#cx-btn").hidden = !paper;
  if (src.ed) src.ed.setState(cm.EditorState.create({ doc: "" }));
  status();
  if (paper && inSource()) openDefault();
}

// ---- the editor
async function load() {
  if (cm) return;
  cm = await import(/** @type {string} */ ("/static/vendor/codemirror.js"));
  const t = cm.tags, c = (/** @type {string} */ v) => "var(--" + v + ")";
  style = cm.HighlightStyle.define([
    { tag: [t.tagName, t.keyword, t.standard(t.variableName)], color: c("busy") },
    { tag: [t.atom, t.string, t.special(t.variableName)], color: c("ok") },
    { tag: t.comment, color: c("muted"), fontStyle: "italic" },
    { tag: [t.number, t.meta], color: c("warn") },
    { tag: t.bracket, color: c("muted") },
    { tag: t.invalid, color: c("bad") },
  ]);
}

/** @param {File} f @param {string} text */
function newState(f, text) {
  const tex = /\.(tex|ltx|sty|cls|clo|def|cfg|tikz|pgf)$/i.test(f.path);
  return cm.EditorState.create({
    doc: text,
    extensions: [
      // only this one breaks a line: any other ending stays a character, and is saved back as it was
      cm.EditorState.lineSeparator.of(f.sep),
      cm.lineNumbers(), cm.lintGutter(), cm.highlightActiveLine(), cm.highlightActiveLineGutter(),
      cm.highlightSpecialChars(), cm.drawSelection(), cm.history(), cm.bracketMatching(), cm.EditorView.lineWrapping,
      cm.search({ top: true }), cm.highlightSelectionMatches(), cm.syntaxHighlighting(style),
      ...(tex ? [cm.StreamLanguage.define(cm.stex)] : []),
      ...(f.readOnly ? [cm.EditorState.readOnly.of(true)] : []),
      cm.keymap.of([{ key: "Mod-Enter", run: () => { toPdf(); return true; } },
        ...cm.searchKeymap, ...cm.defaultKeymap, ...cm.historyKeymap]),
      cm.EditorView.domEventHandlers({ mousedown: followInput }),
      cm.EditorView.updateListener.of((/** @type {any} */ u) => {
        if (src.cur !== f) return;
        if (u.docChanged) {
          f.since = f.since.compose(u.changes);
          if (!u.transactions.every((/** @type {any} */ x) => x.annotation(cm.Transaction.remote))) typed(f);
        }
        if (u.docChanged || u.selectionSet || u.focusChanged || u.geometryChanged) placeAsk();
      }),
    ],
  });
}

const stateOf = (/** @type {File} */ f) => (f === src.cur && src.ed ? src.ed.state : f.state);
/** Its text, line endings as in the file. @param {File} f @returns {string} */
const textOf = (f) => stateOf(f).sliceDoc();
const isDirty = (/** @type {File} */ f) => !f.readOnly && textOf(f) !== f.base;

/** @param {File} f */
function keep(f) {
  f.state = src.ed.state;
  f.scroll = src.ed.scrollDOM.scrollTop;
  remember(f);
}
/** @param {File} f */
function remember(f) {
  const tabs = papers.get(f.paper);
  if (!tabs || !tabs.tabs.includes(f.path)) return;
  const s = stateOf(f);
  tabs.active = f.path;
  tabs.line = s.doc.lineAt(s.selection.main.head).number;
  storeTabs(f.paper, tabs);
}

async function listFiles() {
  const paper = src.paper, r = await api("GET", "/api/files?paper=" + encodeURIComponent(paper || ""));
  if (paper === src.paper) src.files = r.files;
  return r;
}

async function openDefault() {
  const paper = src.paper, tabs = src.tabs, gen = src.gen;
  if (!paper || !tabs || src.cur) return;
  try {
    // Restore remembered tabs directly. The file list may be capped, so absence from it
    // is not a reason to silently close a tab at the next page load.
    if (tabs.tabs.length) {
      const pick = tabs.active && tabs.tabs.includes(tabs.active) ? tabs.active : tabs.tabs[0];
      await openSource(pick, tabs.active === pick && !tabs.open.has(pick) ? tabs.line : undefined, false);
      return;
    }
    const all = src.files.length ? src.files : (await listFiles()).files;
    if (gen !== src.gen || src.cur || tabs !== src.tabs || !inSource()) return;
    const has = (/** @type {string} */ p) => all.some((/** @type {any} */ f) => f.path === p);
    const tex = all.filter((/** @type {any} */ f) => /\.tex$/i.test(f.path)).map((/** @type {any} */ f) => f.path);
    const root = viewerHooks.rootFile();
    const pick = (root && has(root)) ? root
      : has("main.tex") ? "main.tex" : tex.find((/** @type {string} */ p) => !p.includes("/")) || tex[0];
    if (!pick) { status("This paper has no LaTeX file yet."); return; }
    await openSource(pick, undefined, false);
  } catch (e) { if (gen === src.gen) status(/** @type {Error} */ (e).message); }
}

/** Open or select a file tab, optionally jumping to a line.
 * @param {string} path @param {number} [line] @param {boolean} [focus] @param {boolean} [select] */
export async function openSource(path, line, focus = true, select = true) {
  const paper = src.paper, tabs = src.tabs;
  if (!paper || !tabs) return;
  if (!tabs.tabs.includes(path)) {
    tabs.tabs.push(path);
    storeTabs(paper, tabs);
  }
  if (select) { src.jump++; revealPane("latex"); }
  const gen = select ? ++src.gen : src.gen;
  status();
  try {
    await load();
    let f = tabs.open.get(path);
    if (!f) {
      const r = await api("GET", "/api/file?paper=" + encodeURIComponent(paper) + "&path=" + encodeURIComponent(path));
      if (!tabs.tabs.includes(path)) return;
      // Another request for the same tab may already have loaded it (and the user may be typing).
      f = tabs.open.get(path);
      if (!f) {
        const crlf = (r.text.match(/\r\n/g) || []).length, lf = (r.text.match(/\n/g) || []).length;
        f = { paper, path, sep: crlf && crlf === lf ? "\r\n" : "\n", base: r.text, rev: r.rev, readOnly: r.readOnly || "",
          state: null, since: null, saving: null, timer: 0, dirtyAt: 0, conflict: null, error: "", scroll: 0, pendingLine: line };
        f.state = newState(f, r.text);
        f.since = cm.ChangeSet.empty(f.state.doc.length);
        tabs.open.set(path, f);
      }
    }
    // A rapid second jump selects its own file, but the first file still gets its tab and buffer.
    if (!select || gen !== src.gen || tabs !== src.tabs || !tabs.tabs.includes(path)) return;
    if (src.cur !== f) {
      if (src.cur && src.ed) { keep(src.cur); save(src.cur); }
      if (!src.ed) src.ed = new cm.EditorView({ parent: $("#src-ed"), state: f.state });
      src.cur = f;
      src.ed.setState(f.state);
      src.ed.scrollDOM.scrollTop = f.scroll;
      diagnose();
    }
    const target = line ?? f.pendingLine;
    if (target) goLine(target);
    f.pendingLine = undefined;
    if (focus && inSource()) src.ed.focus();
    remember(f);
    status();
    follow();
  } catch (e) {
    if (select && gen === src.gen) { status(/** @type {Error} */ (e).message); flash(/** @type {Error} */ (e).message, 8000); }
  }
}

/** Close one file only after its edits have been saved. @param {string} path */
async function closeTab(path) {
  const paper = src.paper, tabs = src.tabs;
  if (!paper || !tabs || !tabs.tabs.includes(path)) return;
  const f = tabs.open.get(path);
  if (f && (f.saving || f.conflict || isDirty(f))) {
    const ok = await save(f);
    if (!ok || f.conflict || isDirty(f)) {
      if (tabs === src.tabs && inSource()) await openSource(path);
      flash("Save or resolve " + path + " before closing its tab.", 6000);
      return;
    }
  }
  const index = tabs.tabs.indexOf(path);
  if (index < 0) return;
  const current = tabs === src.tabs && f && src.cur === f;
  if (current) { keep(f); src.cur = null; }
  if (f) { clearTimeout(f.timer); tabs.open.delete(path); }
  tabs.tabs.splice(index, 1);
  if (tabs.active === path || !tabs.active) {
    tabs.active = tabs.tabs[Math.min(index, tabs.tabs.length - 1)] || null;
    tabs.line = undefined;
  }
  storeTabs(paper, tabs);
  if (tabs !== src.tabs) return;
  if (!tabs.tabs.length) {
    src.gen++;
    src.closedJump = src.jump;
    src.cur = null;
    if (src.ed) src.ed.setState(cm.EditorState.create({ doc: "" }));
    status();
    closePane("latex");
  } else if (current || !src.cur) {
    src.gen++;
    status();
    if (inSource()) await openSource(tabs.active || tabs.tabs[0]);
  } else status();
}

/** @param {number} n */
function goLine(n) {
  const doc = src.ed.state.doc, at = doc.line(Math.max(1, Math.min(doc.lines, n)));
  src.ed.dispatch({ selection: { anchor: at.from }, effects: cm.EditorView.scrollIntoView(at.from, { y: "center" }) });
}

// ---- saving
/** @param {File} f */
function typed(f) {
  if (!f.dirtyAt) f.dirtyAt = Date.now();
  f.error = "";
  clearTimeout(f.timer);
  const wait = Math.max(0, Math.min(SAVE_AFTER, f.dirtyAt + SAVE_AT_LEAST - Date.now()));
  if (!f.conflict) f.timer = setTimeout(() => save(f), wait);
  status();
}

/** What changed between two texts, as one replaced stretch. @param {string} a @param {string} b */
function spliceOf(a, b) {
  const n = Math.min(a.length, b.length);
  let from = 0, end = 0;
  while (from < n && a[from] === b[from]) from++;
  while (end < n - from && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return { from, to: a.length - end, insert: b.slice(from, b.length - end) };
}

/** Save a file; true once the disk has what is here. @param {File} f @param {"mine" | "theirs"} [prefer]
 *  @returns {Promise<boolean>} */
async function save(f, prefer) {
  clearTimeout(f.timer);
  if (f.saving) { await f.saving; return isDirty(f) ? save(f, prefer) : true; }
  if (f.readOnly || (f.conflict && !prefer)) return !f.conflict;
  const text = textOf(f), paper = f.paper;
  if (text === f.base && !f.conflict) { f.dirtyAt = 0; status(); return true; }
  f.since = cm.ChangeSet.empty(stateOf(f).doc.length);
  f.saving = (async () => {
    try {
      const to = { paper, path: f.path, ...(prefer ? { prefer } : {}) };
      let r = await api("POST", "/api/file", { ...to, rev: f.rev, splice: spliceOf(f.base, text), length: text.length });
      if (r.needBase) r = await api("POST", "/api/file", { ...to, base: f.base, text });
      if (r.conflict) { f.conflict = r; return false; }
      const now = r.text === undefined ? text : r.text;
      f.base = now;
      f.rev = r.rev;
      f.conflict = null;
      f.error = "";
      f.dirtyAt = 0;
      put(f, text, now);
      return true;
    } catch (e) {
      f.error = /** @type {Error} */ (e).message;
      clearTimeout(f.timer);
      f.timer = setTimeout(() => save(f), 5000);
      return false;
    } finally { f.saving = null; }
  })();
  status();
  const ok = await f.saving;
  if (ok && isDirty(f)) typed(f);  // typed on meanwhile
  status();
  return ok;
}

/** Bring what changed on disk into the editor, around what was typed since: the caret and the undo history stay.
 *  @param {File} f @param {string} from the text it applies to @param {string} to */
function put(f, from, to) {
  if (from === to) return;
  const lf = (/** @type {string} */ s) => (f.sep === "\r\n" ? s.replace(/\r\n/g, "\n") : s);
  const a = lf(from), b = lf(to);
  const spec = cm.diff(a, b, { scanLimit: 500, timeout: 300 }).map((/** @type {any} */ d) =>
    ({ from: d.fromA, to: d.toA, insert: b.slice(d.fromB, d.toB) }));
  const tr = { changes: cm.ChangeSet.of(spec, a.length, "\n").map(f.since),
    annotations: [cm.Transaction.remote.of(true), cm.Transaction.addToHistory.of(false)] };
  if (f === src.cur && src.ed) src.ed.dispatch(tr);
  else f.state = f.state.update(tr).state;
}

/** Save all that is not; true once nothing is left. */
export async function flushAll() {
  return flushFiles(src.tabs ? [...src.tabs.open.values()] : []);
}

/** @returns {File[]} */
const allFiles = () => [...papers.values()].flatMap((tabs) => [...tabs.open.values()]);
/** @param {File[]} files */
async function flushFiles(files) {
  return (await Promise.all(files.map((f) => (isDirty(f) || f.saving || f.conflict ? save(f) : true)))).every(Boolean);
}

// The file shown, while it is: what Claude, a pull or another program wrote comes in
let following = false;
async function follow() {
  const f = src.cur, paper = src.paper;
  if (following || !f || !inSource() || document.hidden || f.saving || f.conflict || isDirty(f)) return;
  following = true;
  try {
    const rev = f.rev;
    const r = await api("GET", "/api/file?paper=" + encodeURIComponent(paper || "") + "&path=" + encodeURIComponent(f.path) + "&rev=" + rev);
    if (paper === src.paper && f.rev === rev && !f.saving && !isDirty(f)) {
      if (r.text !== undefined) {
        f.since = cm.ChangeSet.empty(stateOf(f).doc.length);
        put(f, f.base, r.text);
        f.base = r.text;
        f.rev = r.rev;
      }
      if (f.error) { f.error = ""; status(); }
    }
  } catch (e) {
    if (f === src.cur && !isDirty(f)) { f.error = /** @type {Error} */ (e).message; status(); }
  } finally { following = false; }
}

// ---- the file tabs
function renderTabs() {
  const tabs = src.tabs, strip = $("#src-tabs"), paths = tabs?.tabs || [];
  const selected = src.cur?.path;
  const leaf = (/** @type {string} */ path) => path.split("/").pop() || path;
  const items = paths.map((path) => {
    const f = tabs?.open.get(path);
    return { path, label: paths.filter((p) => leaf(p) === leaf(path)).length > 1 ? path : leaf(path),
      selected: path === selected, dirty: !!f && (isDirty(f) || !!f.conflict) };
  });
  const key = JSON.stringify(items);
  if (key === src.tabKey) return;
  src.tabKey = key;
  const scroll = strip.scrollLeft;
  const focused = document.activeElement;
  const focusTitle = focused && strip.contains(focused) ? focused.getAttribute("title") : null;
  strip.replaceChildren(...items.map((item) => h("div", { class: "src-tab" + (item.selected ? " on" : "") },
    h("button", { type: "button", role: "tab", "aria-selected": String(item.selected), "aria-controls": "src-ed",
      title: item.path, class: "src-tab-name", tabindex: item.selected || (!selected && item.path === paths[0]) ? "0" : "-1",
      onclick: () => openSource(item.path), onkeydown: (/** @type {KeyboardEvent} */ e) => {
        const index = paths.indexOf(item.path);
        const next = e.key === "ArrowRight" ? paths[(index + 1) % paths.length]
          : e.key === "ArrowLeft" ? paths[(index + paths.length - 1) % paths.length]
          : e.key === "Home" ? paths[0] : e.key === "End" ? paths[paths.length - 1] : null;
        if (e.key === "Delete") { e.preventDefault(); closeTab(item.path); }
        else if (next) {
          e.preventDefault();
          openSource(next, undefined, false).then(() => focusSourceTab(next));
        }
      } },
    item.dirty ? h("span", { class: "src-tab-dirty", title: "Unsaved changes" }, "●") : null,
    h("span", { class: "src-tab-label" }, item.label)),
    h("button", { type: "button", class: "ghost src-tab-close", title: "Close " + item.path,
      "aria-label": "Close " + item.path, onclick: () => closeTab(item.path) }, "×"))));
  strip.scrollLeft = scroll;
  if (focusTitle) focusSourceTab(focusTitle);
  const active = strip.querySelector(".src-tab.on");
  if (active) {
    const a = active.getBoundingClientRect(), r = strip.getBoundingClientRect();
    if (a.right > r.right) strip.scrollLeft += a.right - r.right;
    else if (a.left < r.left) strip.scrollLeft -= r.left - a.left;
  }
}

/** @param {string} title */
function focusSourceTab(title) {
  [...$("#src-tabs").querySelectorAll("button")].find((b) => b.title === title)?.focus({ preventScroll: true });
}

// ---- what the tab says
/** @param {string} [none] why no file is shown */
function status(none) {
  const f = src.cur, at = $("#src-state");
  const left = allFiles().some((x) => x.saving || x.conflict || isDirty(x));
  document.documentElement.dataset.unsaved = left ? "1" : "";
  renderTabs();
  $("#src-ed").hidden = !f;
  $("#src-none").hidden = !!f || !none;
  $("#src-none").textContent = none || "";
  $("#src-pdf").hidden = !f;
  at.classList.toggle("bad", !!f && !!(f.error || f.conflict));
  at.textContent = !f ? "" : f.readOnly ? "read-only" : f.conflict ? "not saved" : f.error ? "not saved: " + f.error
    : f.saving ? "saving…" : isDirty(f) ? "unsaved" : "saved";
  at.title = f ? f.readOnly || f.error : "";
  const note = $("#src-note");
  if (!f || !f.conflict) { note.hidden = true; note.replaceChildren(); note._for = null; return; }
  if (note._for === f.conflict) return;
  note._for = f.conflict;
  note.hidden = false;
  const c = f.conflict, more = c.conflictsOmitted ? " (and " + c.conflictsOmitted + " more)" : "";
  note.replaceChildren(
    h("div", {}, "You and Claude (or another program) changed the same lines. Nothing is saved until you choose; the rest of both is kept."),
    ...c.conflict.map((/** @type {any} */ x) => h("div", { class: "src-sides" },
      h("div", {}, h("b", {}, "Yours"), h("pre", {}, x.mine || "(removed)")),
      h("div", {}, h("b", {}, "On disk"), h("pre", {}, x.theirs || "(removed)")))),
    h("div", { class: "src-btns" }, more,
      h("button", { type: "button", class: "primary", onclick: () => save(f, "mine") }, "Keep mine"),
      h("button", { type: "button", onclick: () => save(f, "theirs") }, "Take the one on disk")));
}

// ---- Compile: the button over both tabs, Ctrl+S anywhere in the page (and in the PDF)
export async function compile() {
  const paper = src.paper, b = $("#cx-btn");
  if (!paper) return;
  if (cx.running) { cx.again = true; return; }
  cx.running = true;
  clearTimeout(cx.timer);
  b.classList.add("on");
  b.textContent = "Compiling…";
  let said = "Compile";
  try {
    if (!(await flushAll())) {
      flash("Not compiled: a file is not saved yet.", 6000);
      return;
    }
    const r = await api("POST", "/api/compile", { paper });
    if (paper !== src.paper) return;
    cx.errors = r.errors;
    results(r);
    diagnose();
    if (r.success) {
      said = "✓ Compiled";
      cx.timer = setTimeout(() => { if (!cx.running) b.textContent = "Compile"; }, 2500);
    }
    const root = viewerHooks.rootFile();
    b.title = (r.success ? "Last compile" + (root ? " (" + root + ")" : "") + ": " + (r.pages ? r.pages + " pages, " : "") + r.warnings + " warnings"
      + (r.durationSec ? ", " + r.durationSec.toFixed(1) + " s" : "") : "The last compile failed" + (root ? " (" + root + ")" : "")) + " · Ctrl+S";
  } catch (e) {
    flash("Compile: " + /** @type {Error} */ (e).message, 10000);
  } finally {
    cx.running = false;
    b.classList.remove("on");
    b.textContent = said;
    if (cx.again) { cx.again = false; compile(); }
  }
}

/** @param {any} r */
function results(r) {
  const out = $("#cx-out");
  out.hidden = r.success && !r.errors.length;
  if (out.hidden) return;
  const n = r.errors.length + r.errorsOmitted;
  out.replaceChildren(
    h("div", { class: "cx-head" }, h("b", {}, (r.success ? "Compiled, with " : "The compile failed: ") +
      (n ? n + (n === 1 ? " error" : " errors") : "no PDF, and no error in the log")),
      h("button", { type: "button", class: "ghost", title: "Ask this paper's Claude to fix them",
        onclick: () => say("The compile fails. Please find out why and fix it, then compile again.") }, "Ask Claude"),
      h("button", { type: "button", class: "ghost", "aria-label": "Hide", onclick: () => { out.hidden = true; } }, "✕")),
    ...(!n && r.hint ? [h("div", { class: "cx-hint" }, r.hint)] : []),
    h("ul", {}, ...r.errors.slice(0, 20).map((/** @type {any} */ e) => h("li", {},
      e.file && e.line
        ? h("button", { type: "button", class: "ghost", onclick: () => openSource(e.file, e.line) }, e.file + ":" + e.line)
        : null, " " + e.message))));
}

/** The compile's errors on the lines of the file shown. */
function diagnose() {
  const f = src.cur;
  if (!f || !src.ed) return;
  const doc = src.ed.state.doc;
  src.ed.dispatch(cm.setDiagnostics(src.ed.state, cx.errors
    .filter((e) => e.file === f.path && e.line >= 1 && e.line <= doc.lines)
    .map((e) => ({ from: doc.line(e.line).from, to: doc.line(e.line).to, severity: "error", message: e.message }))));
}

// ---- to the PDF, and from it
async function toPdf() {
  const f = src.cur, paper = src.paper;
  if (!f || !paper) return;
  const line = src.ed.state.doc.lineAt(src.ed.state.selection.main.head).number;
  try {
    revealPane("pdf");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await showInPdf(paper, f.path, line);
  } catch (e) { flash(/** @type {Error} */ (e).message, 5000); }
}

/** Ctrl+click on \input{…}: that file. @param {MouseEvent} e @param {any} view */
function followInput(e, view) {
  if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return false;
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  if (pos == null) return false;
  const line = view.state.doc.lineAt(pos), at = pos - line.from;
  for (const m of line.text.matchAll(/\\(?:input|include|subfile|subfileinclude|bibliography|addbibresource|usepackage|documentclass)\s*(?:\[[^\]]*\])?\{([^}]*)\}/g)) {
    if (at < m.index || at > m.index + m[0].length) continue;
    const name = m[1].trim().replace(/^\.\//, "");
    const hit = src.files.find((f) => f.path === name) || src.files.find((f) => f.path.replace(/\.\w+$/, "") === name);
    if (!hit) { flash(name + " is not a file of this paper.", 3000); return true; }
    e.preventDefault();
    openSource(hit.path);
    return true;
  }
  return false;
}

// ---- a selection, to Claude
/** @param {string} text */
async function say(text) {
  try { await chatSay(text); } catch (e) { flash(/** @type {Error} */ (e).message, 6000); }
}
/** The button by the selection. */
function placeAsk() {
  const b = $("#src-ask"), view = src.ed, sel = view.state.selection.main;
  const on = !sel.empty && view.hasFocus && !$("#src-say").matches(":popover-open");
  b.hidden = !on;
  if (!on) return;
  view.requestMeasure({
    read: () => view.coordsAtPos(sel.head),
    write: (/** @type {any} */ at) => {
      const box = $("#src-ed").getBoundingClientRect();
      if (!at || at.top < box.top || at.bottom > box.bottom) { b.hidden = true; return; }
      b.style.left = Math.min(box.right - 40, at.left + 6) + "px";
      b.style.top = Math.max(box.top + 2, at.top - 30) + "px";
    },
  });
}
function askAbout() {
  const f = src.cur, s = src.ed.state, sel = s.selection.main, pop = $("#src-say"), note = $("#src-say-note");
  if (!f || sel.empty) return;
  const from = s.doc.lineAt(sel.from).number, to = s.doc.lineAt(sel.to).number;
  pop._about = { path: f.path, from, to, text: s.sliceDoc(sel.from, sel.to) };
  $("#src-say-at").textContent = f.path + ":" + from + (to > from ? "–" + to : "");
  const b = $("#src-ask").getBoundingClientRect();
  $("#src-ask").hidden = true;
  note.value = "";
  menuOpen(pop);
  pop.style.left = Math.max(8, Math.min(innerWidth - pop.offsetWidth - 8, b.left)) + "px";
  pop.style.top = Math.max(8, Math.min(innerHeight - pop.offsetHeight - 8, b.bottom + 4)) + "px";
  note.focus();
}
async function sendAbout() {
  const pop = $("#src-say"), note = $("#src-say-note").value.trim();
  if (!note) { $("#src-say-note").focus(); return; }
  menuClose(pop);
  await flushAll();  // Claude reads the lines as they are here
  await say(selectionMessage(pop._about, note));
}

// ---- the files' menu
function fileMenu() {
  const m = $("#src-menu"), q = $("#src-find"), ul = $("#src-list");
  const draw = () => {
    const want = q.value.trim().toLowerCase().split(/\s+/);
    const hits = src.files.filter((f) => want.every((/** @type {string} */ w) => f.path.toLowerCase().includes(w)));
    ul.replaceChildren(...(hits.length ? hits.map((f) => h("button", { type: "button", role: "menuitem",
      class: src.cur && src.cur.path === f.path ? "on" : "", onclick: () => { menuClose(m); openSource(f.path); } },
      h("span", {}, f.path), f.readOnly ? h("span", { class: "small" }, "read-only") : null))
      : [h("div", { class: "small" }, src.files.length ? "No file matches." : "Loading…")]));
  };
  q.value = "";
  q.oninput = draw;
  q.onkeydown = (/** @type {KeyboardEvent} */ e) => {
    if (e.key === "Enter" || e.key === "ArrowDown") {
      e.preventDefault();
      const first = ul.querySelector("button");
      if (first) { if (e.key === "Enter") first.click(); else first.focus(); }
    }
  };
  ul.onkeydown = (/** @type {KeyboardEvent} */ e) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const at = document.activeElement, next = at && (e.key === "ArrowDown" ? at.nextElementSibling : at.previousElementSibling);
    if (next) /** @type {HTMLElement} */ (next).focus(); else if (e.key === "ArrowUp") q.focus();
  };
  draw();
  menuOpen(m, $("#src-file"), "--src-file");
  q.focus();
  listFiles().then((r) => { draw(); if (r.note) ul.append(h("div", { class: "small" }, r.note)); },
    (e) => ul.replaceChildren(h("div", { class: "small" }, e.message)));
}

export function wireSource() {
  let wasVisible = false;
  document.addEventListener("workspace-layout", () => {
    const visible = inSource();
    if (visible) {
      if (!wasVisible) {
        // Defer opening the default so a jump from the PDF can finish opening its own file.
        const gen = src.gen;
        requestAnimationFrame(() => { if (gen === src.gen && inSource()) openDefault(); });
      }
      src.ed?.requestMeasure();
    } else {
      if (wasVisible) src.jump++;
      $("#src-ask").hidden = true;
      menuClose($("#src-menu"));
      menuClose($("#src-say"));
    }
    wasVisible = visible;
  });
  $("#cx-btn").onclick = compile;
  $("#src-file").onclick = fileMenu;
  $("#src-pdf").onclick = toPdf;
  menuInit($("#src-menu"));
  menuInit($("#src-say"));
  const ask = $("#src-ask");
  ask.innerHTML = ICONS.send;
  ask.addEventListener("mousedown", (/** @type {Event} */ e) => e.preventDefault());  // the selection stays
  ask.onclick = askAbout;
  $("#src-say-go").innerHTML = ICONS.send;
  $("#src-say-go").onclick = sendAbout;
  $("#src-say-note").onkeydown = (/** @type {KeyboardEvent} */ e) => {
    if (e.key === "Enter" && !e.isComposing && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendAbout(); }
  };
  document.addEventListener("keydown", (e) => {
    if (e.key.toLowerCase() !== "s" || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    e.preventDefault();
    compile();
  });
  document.addEventListener("visibilitychange", () => { if (document.hidden) flushFiles(allFiles()); else follow(); });
  // leaving: what is typed goes out with the page, and the browser asks when it did not go yet
  window.addEventListener("beforeunload", (e) => {
    if (src.cur && src.ed) remember(src.cur);
    if (allFiles().some((f) => f.saving || isDirty(f) || f.conflict)) { flushFiles(allFiles()); e.preventDefault(); }
  });
  setInterval(follow, FOLLOW);
  viewerHooks.compile = compile;
  viewerHooks.rootChanged = (rootFile) => {
    const b = $("#cx-btn");
    if (!cx.running) {
      b.title = rootFile ? "Save and compile " + rootFile + " (Ctrl+S)" : "Save and compile (Ctrl+S)";
    }
  };
  viewerHooks.source = async (at) => {
    const paper = src.paper, tabs = src.tabs, jump = ++src.jump;
    if (!paper) return;
    try {
      const hit = await sourceAt(paper, at);
      if (tabs !== src.tabs || jump <= src.closedJump) return;
      if (src.files.length === 0) await listFiles();
      if (tabs !== src.tabs || jump <= src.closedJump) return;
      if (!src.files.some((f) => f.path === hit.file)) throw new Error(hit.file + " is not a file of this paper");
      await openSource(hit.file, hit.line, true, jump === src.jump);
    } catch (e) { flash("No source line there: " + /** @type {Error} */ (e).message, 4000); }
  };
}
