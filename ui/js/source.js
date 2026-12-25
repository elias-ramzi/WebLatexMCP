// @ts-check
// The LaTeX panel: a paper's files, edited here and saved as you type; Compile (Ctrl+S); a jump from
// the PDF to its line and back; and a selection sent to Claude. The server keeps your edits and Claude's apart
// until they meet: a save carries what you changed since the text you started from, and comes back merged with what
// changed on disk meanwhile (src/ui/sourceFiles.ts).
import { $, h, api, flash, menuInit, menuOpen, menuClose, sideStore, ICONS } from "./dom.js";
import { isPaneVisible, revealPane, closePane } from "./layout.js";
import { chatSay } from "./chat.js";
import { selectionMessage, openComments } from "./comments.js";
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
  /** @type {any[]} */ comments: [],
  commentsGen: 0,
  tabKey: "",
};
/** Hooks wired by other UI modules (chat, references, search). */
export const sourceHooks = {
  /** @type {((text: string) => void) | null} */ askAgent: null,
  /** @type {((key?: string) => void) | null} */ openRefs: null,
  /** @type {((key: string) => void) | null} */ searchLabel: null,
};
const cx = {
  running: false,
  again: false,
  /** @type {any[]} */ errors: [],
  /** @type {any[]} */ warnings: [],
  /** @type {string[]} */ missingPackages: [],
  /** @type {any} */ lastResult: null,
  warningsOpen: false,
  timer: /** @type {any} */ (0),
};
const WARN_KINDS = [
  ["undefined-cite", "Missing citations"],
  ["undefined-ref", "Broken cross-references"],
  ["overfull", "Lines sticking into margin"],
  ["underfull", "Sparse line spacing"],
  ["rerun", "Needs one more update"],
  ["package", "Template & packages"],
  ["other", "Other notes"],
];
const SAVE_KEY = /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent || "") ? "⌘S" : "Ctrl+S";
const locLabel = (/** @type {any} */ item) => item.file + ", line " + item.line;
const escapeRe = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
  src.comments = [];
  src.commentsGen++;
  src.tabs = paper ? paperTabs(paper) : null;
  src.cur = null;
  cx.errors = [];
  cx.warnings = [];
  cx.missingPackages = [];
  cx.lastResult = null;
  cx.warningsOpen = false;
  $("#cx-out").hidden = true;
  $("#cx-out").style.background = "";
  const warnBtn = $("#cx-warn-btn");
  warnBtn.hidden = true;
  warnBtn.setAttribute("aria-expanded", "false");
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
      if (!src.files.length) listFiles().catch(() => {});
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
    loadCommentMarkers(paper);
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
      flash("Save or resolve changes in " + path + " before closing it.", 6000);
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

/** Last remote rev announced for each dirty tab so the toast fires once per remote change. */
const dirtyRemoteNoticed = new Map();

/**
 * Refresh open editor tabs after Interactive Sync lands incoming remote edits:
 * - Clean tabs silently reload in place (preserving scroll & cursor via `put`).
 * - Dirty tabs are NEVER overwritten; instead a one-shot notice warns that disk changed.
 * @param {string} paper
 */
export async function syncOpenFiles(paper) {
  if (!paper || paper !== src.paper || !src.tabs || !cm) return;
  const open = [...src.tabs.open.values()];
  for (const f of open) {
    if (f.saving || f.conflict) continue;
    const rev = f.rev;
    try {
      const r = await api("GET", "/api/file?paper=" + encodeURIComponent(paper) + "&path=" + encodeURIComponent(f.path) + "&rev=" + rev);
      if (paper !== src.paper || f.rev !== rev) continue;
      if (r.text === undefined) continue;
      if (!isDirty(f) && !f.saving) {
        f.since = cm.ChangeSet.empty(stateOf(f).doc.length);
        put(f, f.base, r.text);
        f.base = r.text;
        f.rev = r.rev;
        if (f.error) { f.error = ""; status(); }
        flash("Updated from Overleaf: " + f.path, 2500);
      } else {
        const key = paper + ":" + f.path;
        if (dirtyRemoteNoticed.get(key) !== r.rev) {
          dirtyRemoteNoticed.set(key, r.rev);
          flash("Updated on Overleaf: " + f.path + ". Your edits here are safe — review to combine.", 6000);
        }
      }
    } catch {
      // Transient fetch failure: leave current buffer untouched.
    }
  }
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
    item.dirty ? h("span", { class: "src-tab-dirty", title: "Changes pending" }, "●") : null,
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
  at.textContent = !f ? "" : f.readOnly ? "View only" : f.conflict ? "Needs your choice" : f.error ? "Couldn't save: " + f.error
    : f.saving ? "Saving…" : isDirty(f) ? "Changes pending…" : "All changes saved";
  at.title = f ? f.readOnly || f.error : "";
  const note = $("#src-note");
  if (!f) { note.hidden = true; note.style.background = ""; note.replaceChildren(); note._for = null; return; }
  if (!f.conflict) {
    const fileComments = fileCommentMarkers(f.path);
    if (!fileComments.length) { note.hidden = true; note.style.background = ""; note.replaceChildren(); note._for = null; return; }
    const key = "comments:" + f.path + ":" + JSON.stringify(fileComments.map((c) => [c.id, c.line, c.note]));
    if (note._for === key) return;
    note._for = key;
    note.hidden = false;
    note.style.background = "var(--soft)";
    const count = fileComments.length;
    const extra = Math.max(0, count - 10);
    note.replaceChildren(
      h("details", { class: "adv-section src-comments-fold" },
        h("summary", { style: "cursor:pointer;display:flex;align-items:center;gap:8px" },
          h("span", { style: "flex:1" }, count + " annotation" + (count === 1 ? "" : "s") + " in this file"),
          h("button", { type: "button", class: "ghost", title: "Jump to the first annotation in the PDF",
            onclick: (/** @type {Event} */ e) => { e.preventDefault(); e.stopPropagation(); jumpToPdfLine(f.path, fileComments[0].line); } }, "View in PDF")),
        h("ul", { style: "margin:6px 0 0;padding:0;list-style:none" },
          ...fileComments.slice(0, 10).map((c) =>
            h("li", { style: "padding:2px 0;overflow-wrap:anywhere" },
              h("button", { type: "button", class: "ghost", style: "padding:0 5px;font:.75rem/1.5 var(--ui-font)",
                onclick: () => goLine(c.line) }, "Line " + c.line),
              " #" + c.number + " " + c.note.trim(),
              " ",
              h("button", { type: "button", class: "ghost", style: "padding:0 5px;font:.75rem/1.5 var(--ui-font)",
                title: "Open in PDF", onclick: () => jumpToPdfLine(f.path, c.line) }, "View in PDF"))),
          extra ? h("li", { class: "small", style: "padding:2px 5px;color:var(--muted)" },
            "+" + extra + " more not shown") : null)));
    return;
  }
  if (note._for === f.conflict) return;
  note._for = f.conflict;
  note.hidden = false;
  note.style.background = "";
  const c = f.conflict, more = c.conflictsOmitted
    ? h("span", { class: "small", style: "color:var(--muted)" }, "+" + c.conflictsOmitted + " more overlapping " + (c.conflictsOmitted === 1 ? "section" : "sections"))
    : null;
  note.replaceChildren(
    h("div", {}, "You and a co-author (or the assistant) changed the same lines. Nothing is lost — pick which version to keep for each overlap below."),
    ...c.conflict.map((/** @type {any} */ x) => h("div", { class: "src-sides" },
      h("div", {}, h("b", {}, "Yours"), h("pre", {}, x.mine || "(deleted)")),
      h("div", {}, h("b", {}, "Latest version (Overleaf / assistant)"), h("pre", {}, x.theirs || "(deleted)")))),
    h("div", { class: "src-btns" }, more,
      h("button", { type: "button", class: "primary", onclick: () => save(f, "mine") }, "Keep mine"),
      h("button", { type: "button", onclick: () => save(f, "theirs") }, "Use their version")));
}

// ---- Compile: the button over both tabs, Ctrl+S anywhere in the page (and in the PDF)
export async function compile() {
  const paper = src.paper, b = $("#cx-btn");
  if (!paper) return;
  if (cx.running) { cx.again = true; return; }
  cx.running = true;
  clearTimeout(cx.timer);
  b.classList.add("on");
  b.textContent = "Updating PDF…";
  let said = "Recompile";
  try {
    if (!(await flushAll())) {
      flash("Couldn't update the PDF — wait for your edits to finish saving.", 6000);
      return;
    }
    const r = await api("POST", "/api/compile", { paper });
    if (paper !== src.paper) return;
    cx.errors = Array.isArray(r.errors) ? r.errors : [];
    cx.warnings = Array.isArray(r.warningItems) ? r.warningItems : [];
    cx.missingPackages = Array.isArray(r.missingPackages) ? r.missingPackages : [];
    cx.lastResult = r;
    cx.warningsOpen = false;
    results(r);
    diagnose();
    if (r.success) {
      said = "✓ PDF up to date";
      cx.timer = setTimeout(() => { if (!cx.running) b.textContent = "Recompile"; }, 2500);
    }
    const root = viewerHooks.rootFile();
    const warnCount = Number.isFinite(r.warnings) ? r.warnings : 0;
    const dur = r.durationSec ? ", " + r.durationSec.toFixed(1) + " s" : "";
    b.title = (r.success
      ? (root ? root + " — " : "") + "Updated " + (r.pages ? r.pages + (r.pages === 1 ? " page" : " pages") : "PDF") +
        " (" + warnCount + (warnCount === 1 ? " warning" : " warnings") + dur + ")"
      : "Couldn't update PDF" + (root ? " (" + root + ")" : "")) + " · " + SAVE_KEY;
  } catch (e) {
    flash("Couldn't update PDF: " + /** @type {Error} */ (e).message, 10000);
  } finally {
    cx.running = false;
    b.classList.remove("on");
    b.textContent = said;
    if (cx.again) { cx.again = false; compile(); }
  }
}

/** @param {any} r @returns {string} */
function buildFixPrompt(r) {
  const missing = Array.isArray(r.missingPackages) ? r.missingPackages.filter((/** @type {any} */ p) => typeof p === "string" && p) : [];
  const errs = Array.isArray(r.errors) ? r.errors : [];
  const warns = Array.isArray(r.warningItems) ? r.warningItems : [];
  const parts = [];
  if (!r.success || errs.length) {
    parts.push("The PDF couldn't update. Please fix the error and update it again.");
  } else {
    parts.push("The PDF updated with warnings. Please review and fix them, then update the PDF again.");
  }
  if (missing.length) parts.push("Missing packages: " + missing.join(", "));
  if (errs.length) {
    const shown = errs.slice(0, 5).map((/** @type {any} */ e) => (e.file && e.line ? e.file + ":" + e.line + ": " : "") + e.message);
    parts.push("Errors:\n- " + shown.join("\n- "));
  }
  if (warns.length) {
    const total = warns.length + (Number.isFinite(r.warningsOmitted) ? r.warningsOmitted : 0);
    const shown = warns.slice(0, 5).map((/** @type {any} */ w) => (w.file && w.line ? w.file + ":" + w.line + ": " : "") + w.message);
    parts.push("Warnings (" + total + "):\n- " + shown.join("\n- "));
  }
  return parts.join("\n\n");
}

/** Toggle the compile log/warnings drawer from the header pill button. */
function toggleDiagPanel() {
  const r = cx.lastResult;
  if (!r) return;
  const out = $("#cx-out"), warnBtn = $("#cx-warn-btn");
  if (!out.hidden) {
    out.hidden = true;
    warnBtn.setAttribute("aria-expanded", "false");
    return;
  }
  cx.warningsOpen = true;
  results(r, { open: true });
}

/** @param {any} r @param {{ open?: boolean }} [opts] */
function results(r, opts) {
  const out = $("#cx-out");
  const warnBtn = $("#cx-warn-btn");
  const errors = Array.isArray(r.errors) ? r.errors : [];
  const errorsOmitted = Number.isFinite(r.errorsOmitted) ? r.errorsOmitted : 0;
  const warnings = Array.isArray(r.warningItems) ? r.warningItems : [];
  const warningsOmitted = Number.isFinite(r.warningsOmitted) ? r.warningsOmitted : 0;
  const missing = Array.isArray(r.missingPackages) ? r.missingPackages.filter((/** @type {any} */ p) => typeof p === "string" && p) : [];
  const errCount = errors.length + errorsOmitted;
  const warnCount = warnings.length + warningsOmitted;
  const hasErrors = !r.success || errCount > 0;
  const hasIssues = !r.success || errCount > 0 || warnCount > 0 || missing.length > 0;
  warnBtn.hidden = !hasIssues;
  if (!hasIssues) {
    out.hidden = true;
    out.style.background = "";
    warnBtn.setAttribute("aria-expanded", "false");
    return;
  }
  warnBtn.classList.toggle("err", hasErrors || missing.length > 0);
  warnBtn.textContent = errCount && warnCount
    ? "✕ " + errCount + " · ⚠ " + warnCount
    : errCount
      ? "✕ " + errCount
      : !r.success
        ? "Needs fix"
        : missing.length && warnCount
          ? missing.length + " missing " + (missing.length === 1 ? "package" : "packages") + " · " + warnCount + (warnCount === 1 ? " warning" : " warnings")
          : missing.length
            ? missing.length + " missing " + (missing.length === 1 ? "package" : "packages")
            : warnCount + (warnCount === 1 ? " warning" : " warnings");
  const tipParts = [];
  if (errCount) tipParts.push(errCount + (errCount === 1 ? " error" : " errors"));
  else if (!r.success) tipParts.push("needs fix");
  if (missing.length) tipParts.push(missing.length + " missing " + (missing.length === 1 ? "package" : "packages"));
  if (warnCount) tipParts.push(warnCount + (warnCount === 1 ? " warning" : " warnings"));
  const tip = tipParts.join(", ") + " — click to view diagnostics";
  warnBtn.title = tip;
  warnBtn.setAttribute("aria-label", tip);

  const shouldOpen = opts?.open !== undefined ? opts.open : (hasErrors || missing.length > 0);
  out.hidden = !shouldOpen;
  warnBtn.setAttribute("aria-expanded", String(shouldOpen));
  out.style.background = hasErrors ? "" : "var(--warn-bg)";

  const title = !r.success
    ? "Couldn't update the PDF" + (errCount
      ? ": " + errCount + (errCount === 1 ? " error" : " errors") + " to fix" +
        (warnCount ? ", " + warnCount + (warnCount === 1 ? " warning" : " warnings") : "")
      : " (no details found)")
    : errCount
      ? "PDF updated, with " + errCount + (errCount === 1 ? " error" : " errors") + " to fix" +
        (warnCount ? ", " + warnCount + (warnCount === 1 ? " warning" : " warnings") : "")
      : missing.length
        ? "PDF updated, with " + missing.length + " missing formatting package" + (missing.length === 1 ? "" : "s") +
          (warnCount ? ", " + warnCount + (warnCount === 1 ? " warning" : " warnings") : "")
        : "PDF updated (" + warnCount + (warnCount === 1 ? " warning" : " warnings") + ")";

  /** @type {Map<string, any[]>} */
  const byKind = new Map();
  for (const w of warnings) {
    const k = typeof w.kind === "string" && WARN_KINDS.some(([id]) => id === w.kind) ? w.kind : "other";
    let list = byKind.get(k);
    if (!list) { list = []; byKind.set(k, list); }
    list.push(w);
  }
  const summaryParts = WARN_KINDS
    .filter(([k]) => byKind.has(k))
    .map(([k, label]) => label + ": " + (byKind.get(k)?.length || 0));
  if (warningsOmitted > 0) summaryParts.push("+" + warningsOmitted + " more not shown");

  const askFix = () => {
    const msg = buildFixPrompt(r);
    if (sourceHooks.askAgent) sourceHooks.askAgent(msg);
    else say(msg);
  };

  /** @type {any[]} */
  const children = [
    h("div", { class: "cx-head" },
      h("b", {}, title),
      warnCount ? h("button", { type: "button", class: "ghost", "aria-expanded": String(cx.warningsOpen),
        onclick: () => { cx.warningsOpen = !cx.warningsOpen; results(r, { open: true }); } },
      cx.warningsOpen ? "Hide warnings" : "Warnings (" + warnCount + ")") : null,
      h("button", { type: "button", class: "ghost", title: "Ask the assistant to fix these errors and warnings",
        onclick: askFix }, "Ask assistant to fix"),
      h("button", { type: "button", class: "ghost", "aria-label": "Hide",
        onclick: () => { out.hidden = true; warnBtn.setAttribute("aria-expanded", "false"); } }, "✕")),
  ];
  if (missing.length) {
    children.push(h("div", { class: "cx-hint", style: "font-weight:600" },
      "Missing formatting package(s): " + missing.join(", ") + " — ask the assistant to install or swap them."));
  }
  if (r.note) children.push(h("div", { class: "cx-hint" }, r.note));
  if (!errCount && !r.success && r.hint) children.push(h("div", { class: "cx-hint" }, r.hint));
  if (errors.length) {
    const moreErr = Math.max(0, errors.length - 20) + errorsOmitted;
    children.push(h("ul", {},
      ...errors.slice(0, 20).map((/** @type {any} */ e) => h("li", {},
        e.file && e.line
          ? h("button", { type: "button", class: "ghost", onclick: () => openSource(e.file, e.line) }, locLabel(e))
          : null, " " + e.message)),
      moreErr ? h("li", { style: "color:var(--muted)" }, "+" + moreErr + " more not shown") : null));
  }
  if (warnCount) {
    if (!cx.warningsOpen) {
      children.push(h("div", { class: "cx-hint" },
        h("button", { type: "button", class: "ghost", style: "padding:1px 6px;font-size:.75rem",
          onclick: () => { cx.warningsOpen = true; results(r, { open: true }); } }, summaryParts.join(" · "))));
    } else {
      for (const [k, label] of WARN_KINDS) {
        const items = byKind.get(k);
        if (!items || !items.length) continue;
        children.push(h("div", { class: "cx-hint", style: "font-weight:600;margin-top:6px" }, label + " (" + items.length + ")"));
        children.push(h("ul", {}, ...items.map((w) => h("li", {},
          w.file && w.line
            ? h("button", { type: "button", class: "ghost", style: "color:var(--warn)",
              onclick: () => openSource(w.file, w.line) }, locLabel(w))
            : null, " " + w.message))));
      }
      if (warningsOmitted > 0) {
        children.push(h("div", { class: "cx-hint", style: "color:var(--muted)" },
          "+" + warningsOmitted + " more not shown"));
      }
    }
  }
  out.replaceChildren(...children);
}

/** @param {string} path @returns {any[]} */
function fileCommentMarkers(path) {
  return src.comments.filter((c) => c.file === path && Number.isInteger(c.line) && c.line > 0);
}

/** Fetch open PDF comments for a paper and refresh inline markers.
 *  @param {string | null} [paper] */
export async function loadCommentMarkers(paper = src.paper) {
  if (!paper) return [];
  const gen = ++src.commentsGen;
  try {
    const r = await fetch("/p/" + encodeURIComponent(paper) + "/comments", { cache: "no-store" });
    if (!r.ok || paper !== src.paper || gen !== src.commentsGen) return [];
    const list = openComments(await r.json());
    if (paper !== src.paper || gen !== src.commentsGen) return [];
    src.comments = list;
    diagnose();
    status();
    return list;
  } catch {
    return [];
  }
}

/** @param {string} path @param {number} line */
async function jumpToPdfLine(path, line) {
  const paper = src.paper;
  if (!paper) return;
  try {
    revealPane("pdf");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    await showInPdf(paper, path, line);
  } catch (e) { flash(/** @type {Error} */ (e).message, 5000); }
}

/** The compile's errors, warnings, and open PDF comments on the lines of the file shown. */
function diagnose() {
  const f = src.cur;
  if (!f || !src.ed) return;
  const doc = src.ed.state.doc;
  /** @type {any[]} */
  const items = [];
  for (const e of cx.errors) {
    if (e.file === f.path && e.line >= 1 && e.line <= doc.lines) {
      const ln = doc.line(e.line);
      items.push({ from: ln.from, to: ln.to, severity: "error", message: e.message });
    }
  }
  for (const w of cx.warnings) {
    if (w.file === f.path && w.line >= 1 && w.line <= doc.lines) {
      const ln = doc.line(w.line);
      const kindEntry = w.kind && w.kind !== "other" ? WARN_KINDS.find(([id]) => id === w.kind) : null;
      const prefix = kindEntry ? kindEntry[1] + ": " : "";
      items.push({ from: ln.from, to: ln.to, severity: "warning", message: prefix + w.message });
    }
  }
  for (const c of fileCommentMarkers(f.path)) {
    if (c.line >= 1 && c.line <= doc.lines) {
      const ln = doc.line(c.line);
      items.push({
        from: ln.from,
        to: ln.to,
        severity: "info",
        message: "PDF comment #" + c.number + ": " + c.note.trim(),
        actions: [{
          name: "View in PDF",
          apply: () => { jumpToPdfLine(f.path, c.line); },
        }],
      });
    }
  }
  src.ed.dispatch(cm.setDiagnostics(src.ed.state, items));
}

/** Insert text at the active editor cursor (replacing selection).
 *  @param {string} text @returns {boolean} */
export function insertAtCursor(text) {
  const f = src.cur, view = src.ed;
  if (!f || !view || f.readOnly || typeof text !== "string") return false;
  const sel = view.state.selection.main;
  view.dispatch({
    changes: { from: sel.from, to: sel.to, insert: text },
    selection: { anchor: sel.from + text.length },
    scrollIntoView: true,
  });
  view.focus();
  return true;
}

/** The active file's path and current text, or null if none is open.
 *  @returns {{ path: string, text: string } | null} */
export function getActiveSource() {
  const f = src.cur;
  if (!f) return null;
  return { path: f.path, text: textOf(f) };
}

/** Formatted error messages from the last compile.
 *  @returns {string[]} */
export function getLastCompileErrors() {
  return cx.errors.map((e) => {
    const loc = e.file ? e.file + (e.line ? ":" + e.line : "") + ": " : "";
    return loc + (e.message || "");
  });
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

/** Given a regex match ending in `{key1,key2}`, return the key under `at`.
 *  @param {RegExpMatchArray} m @param {number} at @returns {string} */
function keyAtOffset(m, at) {
  const full = m[0], list = m[1];
  const listStart = (m.index || 0) + full.length - 1 - list.length;
  const rel = Math.max(0, Math.min(list.length, at - listStart));
  const parts = list.split(",");
  let cursor = 0;
  for (const part of parts) {
    if (rel <= cursor + part.length) return part.trim();
    cursor += part.length + 1;
  }
  return parts[0].trim();
}

/** Jump to a citation key in the paper's .bib files, or open References. @param {string} key */
async function followCite(key) {
  const paper = src.paper, gen = src.gen;
  if (!paper || !key) return;
  if (!src.files.length) {
    try { await listFiles(); } catch { /* fall through */ }
    if (paper !== src.paper || gen !== src.gen) return;
  }
  const bibs = src.files.filter((f) => /\.bib$/i.test(f.path));
  const needle = new RegExp("^\\s*@\\w+\\s*\\{\\s*" + escapeRe(key) + "\\s*,", "im");
  const lineOf = (/** @type {string} */ text, /** @type {RegExpMatchArray} */ hit) =>
    text.slice(0, hit.index).split(/\r?\n/).length;
  for (const bib of bibs) {
    const open = src.tabs?.open.get(bib.path);
    if (!open) continue;
    const text = textOf(open);
    const hit = text.match(needle);
    if (hit) { await openSource(bib.path, lineOf(text, hit)); return; }
  }
  for (const bib of bibs) {
    if (src.tabs?.open.has(bib.path)) continue;
    try {
      const r = await api("GET", "/api/file?paper=" + encodeURIComponent(paper) + "&path=" + encodeURIComponent(bib.path));
      if (paper !== src.paper || gen !== src.gen) return;
      const hit = typeof r.text === "string" ? r.text.match(needle) : null;
      if (hit) { await openSource(bib.path, lineOf(r.text, hit)); return; }
    } catch { /* try next bib file */ }
  }
  if (paper !== src.paper || gen !== src.gen) return;
  if (sourceHooks.openRefs) sourceHooks.openRefs(key);
  else flash("Couldn't find citation “" + key + "” in your references.", 3500);
}

/** Ctrl+click on \input{…}, \cite{…}, or \ref{…}. @param {MouseEvent} e @param {any} view */
function followInput(e, view) {
  if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return false;
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  if (pos == null) return false;
  const line = view.state.doc.lineAt(pos), at = pos - line.from;
  for (const m of line.text.matchAll(/\\(?:input|include|subfile|subfileinclude|bibliography|addbibresource|usepackage|documentclass)\s*(?:\[[^\]]*\])?\{([^}]*)\}/g)) {
    if (at < m.index || at > m.index + m[0].length) continue;
    const name = m[1].trim().replace(/^\.\//, "");
    const hit = src.files.find((f) => f.path === name) || src.files.find((f) => f.path.replace(/\.\w+$/, "") === name);
    if (!hit) { flash("Couldn't find “" + name + "” in this paper.", 3000); return true; }
    e.preventDefault();
    openSource(hit.path);
    return true;
  }
  for (const m of line.text.matchAll(/\\(?:cite|citep|citet|parencite|autocite)\*?(?:\s*\[[^\]]*\])*\s*\{([^}]*)\}/g)) {
    if (at < m.index || at > m.index + m[0].length) continue;
    const key = keyAtOffset(m, at);
    if (!key) return false;
    e.preventDefault();
    followCite(key);
    return true;
  }
  for (const m of line.text.matchAll(/\\(?:ref|eqref|cref|Cref|autoref|pageref)\*?\s*\{([^}]*)\}/g)) {
    if (at < m.index || at > m.index + m[0].length) continue;
    const key = keyAtOffset(m, at);
    if (!key) return false;
    e.preventDefault();
    const needle = new RegExp("\\\\label\\s*\\{\\s*" + escapeRe(key) + "\\s*\\}");
    for (let i = 1; i <= view.state.doc.lines; i++) {
      if (needle.test(view.state.doc.line(i).text)) { goLine(i); return true; }
    }
    if (sourceHooks.searchLabel) sourceHooks.searchLabel(key);
    else flash("Couldn't find cross-reference “" + key + "” in this file.", 3000);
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
      h("span", {}, f.path), f.readOnly ? h("span", { class: "small" }, "View only") : null))
      : [h("div", { class: "small" }, src.files.length ? "No file matches." : "Loading…")]));
  };
  const focusable = () => [...ul.querySelectorAll("button")];
  q.value = "";
  q.oninput = draw;
  q.onkeydown = (/** @type {KeyboardEvent} */ e) => {
    const items = focusable();
    if (e.key === "Enter" && items.length) { e.preventDefault(); items[0].click(); }
    else if (e.key === "ArrowDown" && items.length) { e.preventDefault(); items[0].focus(); }
    else if (e.key === "End" && items.length) { e.preventDefault(); items[items.length - 1].focus(); }
  };
  ul.onkeydown = (/** @type {KeyboardEvent} */ e) => {
    const items = focusable();
    const i = items.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
    if (i < 0) return;
    if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (i === 0) q.focus(); else items[i - 1].focus();
    } else if (e.key === "Home") { e.preventDefault(); items[0].focus(); }
    else if (e.key === "End") { e.preventDefault(); items[items.length - 1].focus(); }
  };
  draw();
  menuOpen(m, $("#src-file"), "--src-file");
  $("#src-file").setAttribute("aria-expanded", "true");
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
  $("#cx-warn-btn").onclick = toggleDiagPanel;
  const srcFileBtn = $("#src-file"), srcMenu = $("#src-menu");
  srcFileBtn.setAttribute("aria-expanded", "false");
  srcFileBtn.onclick = fileMenu;
  $("#src-pdf").onclick = toPdf;
  menuInit(srcMenu, () => { srcFileBtn.setAttribute("aria-expanded", "false"); });
  srcMenu.addEventListener("toggle", (/** @type {any} */ e) => {
    srcFileBtn.setAttribute("aria-expanded", e.newState === "open" ? "true" : "false");
  });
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
      b.title = rootFile ? "Update PDF for " + rootFile + " (" + SAVE_KEY + ")" : "Update PDF (" + SAVE_KEY + ")";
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
    } catch (e) { flash("No matching source line found: " + /** @type {Error} */ (e).message, 4000); }
  };
}
