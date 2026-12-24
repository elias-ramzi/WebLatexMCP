// @ts-check
// The page: the papers at the left, the conversation in the middle, the live PDF at the right.
// Routes: #paper/<id> opens a paper; no hash, the last one opened.
import { $, h, api, fillIcons, flash, sideStore, S, menuInit, menuOpen, menuClose, ANCHORED } from "./dom.js";
import { copyWithTick } from "./dialogs.js";
import { side, renderSide, toggleSide, openAdd, newGroup, paperMenu, papersOp, paperTitle, linkCodeRepo } from "./side.js";
import { chat, openChat, wireChat, resetChat, reopenChat, chatSay } from "./chat.js";
import { wireVoice, onChatPoll, onPaperChange, voiceHooks } from "./voice.js";
import { showViewer, wireViewer, showInPdf, getCurrentRoot } from "./viewer.js";
import { showSource, wireSource, flushAll, openSource, sourceHooks, insertAtCursor, getActiveSource, getLastCompileErrors, syncOpenFiles } from "./source.js";
import { wireLayout, setWorkspace, setLayoutPaper, revealPane, maximizePane } from "./layout.js";
import { wireSettings, openApiKeys, openCreds, openDoctor, settingsHooks, getThemes, setTheme } from "./settings.js";
import { wirePhone } from "./phone.js";
import { DEV, openDev, restoreDev, updateDev, wireDev } from "./dev.js";
import { registerPalette, wirePalette, openPalette, openShortcuts, modLabel } from "./palette.js";
import { wireGit, refreshGitBadge, openGitDrawer } from "./git.js";
import { wireSyncMode, refreshSyncBadge, openSyncDialog, renderSyncMenu, syncModeHooks } from "./syncMode.js";
import { wireRefs, openRefs, refsHooks } from "./refs.js";
import { wireProjectSearch, openProjectSearch, openOutline, searchHooks } from "./projectSearch.js";
import { wireProjectSettings, openProjectSettings, openChatArchives } from "./projectSettings.js";

if (document.documentElement.classList.contains("side-off-early")) document.body.classList.add("side-off");
fillIcons();

// Connection resilience state: in-flight guard + exponential backoff + offline banner
let refreshInflight = false;
let refreshTimer = /** @type {any} */ (null);
let failCount = 0;
let lastGitRefresh = 0;

function setConnBanner(/** @type {boolean} */ show, /** @type {string} */ msg = "") {
  const el = $("#conn-banner");
  if (!el) return;
  el.hidden = !show;
  if (show && msg) $("#conn-msg").textContent = msg;
}

function scheduleRefresh(/** @type {number} */ delayMs) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { if (!document.hidden) refresh(); }, delayMs);
}

async function refresh() {
  if (refreshInflight) return;
  refreshInflight = true;
  const wasDev = !!(S.state && S.state.dev);
  try {
    S.state = await api("GET", "/api/state");
    if (failCount > 0) setConnBanner(false);
    failCount = 0;
  } catch (e) {
    failCount++;
    const msg = wasDev
      ? "Updating WebLatexMCP — back in a moment…"
      : (!navigator.onLine ? "You are offline. Reconnecting when back online…" : "Connection lost. Reconnecting…");
    setConnBanner(true, msg);
    if (failCount === 1) flash(msg, 5000);
    refreshInflight = false;
    scheduleRefresh(Math.min(30_000, 4000 * Math.pow(1.6, failCount - 1)));
    return;
  }
  refreshInflight = false;
  $("#s-version").textContent = "web-latex-mcp " + S.state.version;
  updateDev(S.state);
  if (!wasDev && S.state.dev) restoreDev();
  renderSide();
  updateHead();
  if (S.paper && S.paper !== DEV && !S.state.papers.some((/** @type {any} */ p) => p.id === S.paper)) route();
  if (S.paper && S.paper !== DEV && Date.now() - lastGitRefresh > 15_000) {
    lastGitRefresh = Date.now();
    refreshGitBadge(S.paper);
    refreshSyncBadge(S.paper);
  }
  scheduleRefresh(4000);
}

// Cross-module hooks (zero circular imports)
side.refresh = refresh;
side.resetPaper = resetChat;
side.openProjectSettings = openProjectSettings;
side.openArchives = openChatArchives;
settingsHooks.onKeysChanged = refresh;
chat.onPoll = onChatPoll;
chat.onPaperChange = onPaperChange;
chat.onOpenFile = (file, line) => {
  if (!S.paper || S.paper === DEV) return;
  revealPane("latex");
  openSource(file, line);
  if (line) showInPdf(S.paper, file, line);
};
sourceHooks.askAgent = (text) => { chatSay(text); };
sourceHooks.openRefs = () => { openRefs("bib"); };
sourceHooks.searchLabel = (key) => {
  openProjectSearch();
  const input = /** @type {HTMLInputElement | null} */ ($("#ps-query"));
  if (input) { input.value = "\\label{" + key + "}"; $("#ps-go")?.click(); }
};
refsHooks.onInsert = (cite) => {
  revealPane("latex");
  insertAtCursor(cite);
};
searchHooks.openFile = (file, line) => {
  revealPane("latex");
  openSource(file, line);
};
searchHooks.getActive = () => getActiveSource();
searchHooks.showPdf = (file, line) => {
  if (S.paper && S.paper !== DEV) showInPdf(S.paper, file, line);
};
voiceHooks.getEditorContext = () => {
  const active = getActiveSource();
  const root = getCurrentRoot();
  const errs = getLastCompileErrors();
  return {
    ...(root ? { rootFile: root } : {}),
    ...(active?.path ? { openFile: active.path } : {}),
    compileErrors: errs,
  };
};
syncModeHooks.openGit = openGitDrawer;
syncModeHooks.onSynced = (paper) => { void syncOpenFiles(paper); };
/** @type {any} */ (window).wlmOpenSyncDialog = openSyncDialog;
/** @type {any} */ (window).wlmRefresh = refresh;
/** @type {any} */ (window).wlmReopenChat = (/** @type {string} */ paper) => reopenChat(paper);

function current() {
  return S.state && S.state.papers.find((/** @type {any} */ p) => p.id === S.paper);
}

/** Synchronize the current paper via the guarded tools. @param {"pull" | "push"} operation */
async function syncPaper(operation) {
  const p = current(), pull = $("#c-pull"), push = $("#c-push"), isPush = operation === "push";
  const btn = isPush ? push : pull;
  if (!p || pull.disabled || push.disabled) return;
  pull.disabled = push.disabled = true;
  const label = btn.lastChild.textContent;
  btn.lastChild.textContent = isPush ? " Sending…" : " Getting…";
  try {
    if (!(await flushAll())) { flash("Save your open file first.", 6000); return; }
    const r = await api("POST", isPush ? "/api/push" : "/api/sync", { paper: p.id });
    if (r.action === "up-to-date") flash(paperTitle(p) + " is up to date.", 3000);
    else if (r.action === "asked-agent") flash(r.text, 5000);
    else if (["pulled", "cloned", "rebased", "pushed", "nothing-to-push"].includes(r.action)) {
      const what = isPush ? (r.text || "Updates sent").replace(/\.$/, "") : r.action === "cloned" ? "Downloaded " + paperTitle(p) : r.action === "rebased"
        ? "Updated and kept your saved edits" : "Downloaded the latest version";
      flash(what + (r.compiled ? "; PDF updated." : r.compiled === false
        ? ". Could not update PDF: " + (r.compileText || "ask your assistant to take a look.") : "."), r.compiled === false ? 9000 : 4000);
    } else flash(r.text || r.action, 12000);
    lastGitRefresh = 0;
    await refresh();
  } catch (e) {
    flash((isPush ? "Could not send updates: " : "Could not get updates: ") + /** @type {Error} */ (e).message, 12000);
  } finally {
    pull.disabled = push.disabled = false;
    btn.lastChild.textContent = label;
  }
}

function updateHead() {
  if (S.paper === DEV) {
    $("#c-title").textContent = "Improve WebLatexMCP";
    $("#c-meta").textContent = (S.state && S.state.dev && S.state.dev.repo) || "";
    document.title = "Improve WebLatexMCP";
    $("#c-repo").hidden = $("#c-git").hidden = $("#c-sync-pill").hidden = $("#c-peers").hidden = $("#c-pull").hidden = $("#c-push").hidden = true;
    return;
  }
  const p = current();
  const repoBtn = $("#c-repo"), repoLabel = $("#c-repo-label");
  repoBtn.hidden = !p;
  if (p) {
    const dir = p.codeDir || "";
    const base = dir ? dir.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || dir : "";
    repoBtn.classList.toggle("linked", !!dir);
    repoLabel.textContent = dir ? base : "Link code folder";
    repoBtn.title = dir
      ? "Linked code folder\n" + dir + "\nClick to change or unlink."
      : "Connect a folder of scripts or data for this paper";
  }
  const isGit = !!p && p.mode !== "local" && !!p.cloned;
  $("#c-git").hidden = !p || !p.cloned;
  $("#c-sync-pill").hidden = !isGit;
  $("#c-pull").hidden = !p || p.mode === "local";
  $("#c-push").hidden = !isGit;
  updateSyncMenuBtn();
  if (!$("#c-title").isContentEditable) $("#c-title").textContent = p ? paperTitle(p) : "WebLatexMCP";
  $("#c-meta").textContent = "";
  document.title = p ? paperTitle(p) + " · WebLatexMCP" : "WebLatexMCP";
}

/** The dev chat in the main view (#dev): its permission cards and questions are answered here. */
function routeDev() {
  if (S.paper === DEV) return;
  S.paper = DEV;
  document.body.classList.remove("homing");
  side.key = "";
  renderSide();
  updateHead();
  openDev(false);
  openChat(DEV);
  showViewer(null);
  showSource(null);
  setLayoutPaper(null);
  setWorkspace(false);
  $("#tx-none").hidden = false;
  $("#tx-none").textContent = "The dev chat has no PDF: pick a paper at the left to see one.";
}

function route() {
  if (location.hash === "#dev" && S.state && S.state.dev && S.state.dev.chat) { routeDev(); return; }
  const m = location.hash.match(/^#paper\/(.+)$/);
  let id = m ? decodeURIComponent(m[1]) : sideStore("last");
  if (S.state && id && !S.state.papers.some((/** @type {any} */ p) => p.id === id)) id = null;
  if (!id && S.state && S.state.papers.length) id = S.state.papers[0].id;
  if (id === S.paper) return;
  S.paper = id || null;
  if (id) sideStore("last", id);
  document.body.classList.toggle("homing", !id);
  side.key = "";
  renderSide();
  updateHead();
  openChat(S.paper);
  showViewer(S.paper);
  showSource(S.paper);
  setLayoutPaper(S.paper);
  setWorkspace(!!id);
  lastGitRefresh = 0;
  if (S.paper) { lastGitRefresh = Date.now(); refreshGitBadge(S.paper); refreshSyncBadge(S.paper); }
  if (!id) {
    $("#c-log").replaceChildren();
    $("#c-log").append(h("div", { class: "home" },
      h("h2", {}, "WebLatexMCP"),
      h("p", {}, "Write, update, review, and sync your LaTeX papers with your assistant beside a live PDF."),
      h("div", { class: "home-actions" },
        h("button", { type: "button", class: "primary", onclick: openAdd }, "+ Add paper")),
      h("div", { class: "home-setup" },
        h("button", { type: "button", class: "ghost small", onclick: openApiKeys }, "Voice service keys"),
        h("button", { type: "button", class: "ghost small", onclick: openCreds }, "Overleaf & GitHub accounts"),
        h("button", { type: "button", class: "ghost small", onclick: openDoctor }, "Setup check"))));
  }
}

wireLayout();
wireSettings();
wirePhone();
wireViewer();
wireSource();
wireChat();
wireVoice();
wireDev();
wireGit();
wireSyncMode();
wireRefs();
wireProjectSearch();
wireProjectSettings();
wirePalette();

const hasPaper = () => !!S.paper && S.paper !== DEV;
// Friendly platform-aware shortcut hints for static controls
if ($("#cx-btn")) $("#cx-btn").title = "Save & update PDF (" + modLabel("Mod+S") + ")";
if ($("#src-outline")) $("#src-outline").title = "Document outline (" + modLabel("Mod+Shift+O") + ")";
if ($("#src-pdf")) $("#src-pdf").title = "Show this line in the PDF (" + modLabel("Mod+Enter") + ")";
if ($("#src-say-note")) $("#src-say-note").placeholder = "What should the assistant do with it? (" + modLabel("Mod+Enter") + " sends)";
registerPalette([
  { id: "compile", group: "Paper", label: "Recompile", shortcut: "Mod+S", when: hasPaper, run: () => $("#cx-btn")?.click() },
  { id: "pull", group: "Paper", label: "Get updates", when: () => { const p = current(); return !!p && p.mode !== "local"; }, run: () => syncPaper("pull") },
  { id: "push", group: "Paper", label: "Send updates", when: () => { const p = current(); return !!p && p.mode !== "local" && !!p.cloned; }, run: () => syncPaper("push") },
  { id: "git", group: "Paper", label: "History (changes, saved versions & drafts)", when: hasPaper, run: openGitDrawer },
  { id: "sync-mode", group: "Paper", label: "Auto-sync…", when: () => { const p = current(); return !!p && p.mode !== "local" && !!p.cloned; }, run: openSyncDialog },
  { id: "refs", group: "Paper", label: "Bibliography & citation health", when: hasPaper, run: () => openRefs("bib") },
  { id: "search", group: "Paper", label: "Find in paper", shortcut: "Mod+Shift+F", when: hasPaper, run: openProjectSearch },
  { id: "outline", group: "Paper", label: "Document outline", shortcut: "Mod+Shift+O", when: hasPaper, run: openOutline },
  { id: "pset", group: "Paper", label: "Paper settings…", when: hasPaper, run: () => { const p = current(); if (p) openProjectSettings(p); } },
  { id: "arch", group: "Paper", label: "Past chats…", when: hasPaper, run: () => { const p = current(); if (p) openChatArchives(p.id, paperTitle(p)); } },
  { id: "add", group: "Workspace", label: "Add paper…", run: openAdd },
  { id: "side", group: "Workspace", label: "Toggle sidebar", shortcut: "Alt+S", run: toggleSide },
  { id: "layout", group: "Workspace", label: "Arrange panels", shortcut: "Alt+A", when: hasPaper, run: () => $("#layout-btn")?.click() },
  { id: "max-chat", group: "Workspace", label: "Maximize / restore Chat", when: hasPaper, run: () => maximizePane("chat") },
  { id: "max-pdf", group: "Workspace", label: "Maximize / restore PDF", when: hasPaper, run: () => maximizePane("pdf") },
  { id: "max-latex", group: "Workspace", label: "Maximize / restore LaTeX", when: hasPaper, run: () => maximizePane("latex") },
  { id: "voice", group: "Workspace", label: "Toggle Voice mode", shortcut: "Alt+V", when: hasPaper, run: () => $("#c-voice-btn")?.click() },
  { id: "keys", group: "Settings", label: "Voice service keys…", run: openApiKeys },
  { id: "creds", group: "Settings", label: "Overleaf & GitHub accounts…", run: openCreds },
  { id: "doctor", group: "Settings", label: "Setup check…", run: openDoctor },
  { id: "feedback", group: "Settings", label: "Send feedback…", run: openFeedback },
  { id: "shortcuts", group: "Settings", label: "Keyboard shortcuts", shortcut: "?", run: openShortcuts },
  ...getThemes().map((t) => ({ id: "theme:" + t.id, group: "Theme", label: "Theme: " + t.label, run: () => setTheme(t.id) })),
], [
  { keys: "Mod+K", label: "Open quick jump" },
  { keys: "?", label: "Show keyboard shortcuts" },
  { keys: "Mod+S", label: "Save and update PDF" },
  { keys: "Mod+Shift+F", label: "Find in paper" },
  { keys: "Mod+Shift+O", label: "Open document outline" },
  { keys: "Mod+Enter", label: "Show current line in PDF" },
  { keys: "Alt+S", label: "Toggle papers sidebar" },
  { keys: "Alt+A", label: "Arrange workspace panels" },
  { keys: "Alt+V", label: "Toggle Voice mode" },
  { keys: "Space", label: "Hold to talk (when Push-to-talk is on)" },
]);

$("#s-fold").onclick = toggleSide;
$("#c-side-btn").onclick = toggleSide;
$("#s-backdrop").onclick = () => document.body.classList.remove("side-open");
$("#s-add-paper").onclick = openAdd;
$("#s-add-group").onclick = newGroup;
const savedFilter = sideStore("filter-text");
if (typeof savedFilter === "string" && savedFilter) $("#s-filter").value = savedFilter;
$("#s-filter").addEventListener("input", () => {
  sideStore("filter-text", $("#s-filter").value || null);
  side.key = "";
  renderSide();
});
const retryBtn = $("#conn-retry");
if (retryBtn) retryBtn.onclick = () => { failCount = 0; refresh(); };
window.addEventListener("online", () => { failCount = 0; setConnBanner(false); refresh(); });
window.addEventListener("offline", () => { setConnBanner(true, "You are offline. Reconnecting when back online…"); });

// Toolbar buttons inside #srcv
const srcSearch = $("#src-search");
if (srcSearch) srcSearch.onclick = openProjectSearch;
const srcOutline = $("#src-outline");
if (srcOutline) srcOutline.onclick = openOutline;
const srcRefs = $("#src-refs");
if (srcRefs) srcRefs.onclick = () => openRefs("bib");

// the title is renamed in place: Enter or a click elsewhere keeps it, Esc does not; empty, the name is shown
function editTitle() {
  const el = $("#c-title"), p = current();
  if (!p || el.isContentEditable) return;
  el.contentEditable = "plaintext-only";
  if (!el.isContentEditable) el.contentEditable = "true";
  el.focus();
  getSelection()?.selectAllChildren(el);
  const end = (/** @type {boolean} */ keep) => {
    el.onblur = el.onkeydown = null;
    el.contentEditable = "false";
    el.blur();
    const t = el.textContent.replace(/\s+/g, " ").trim();
    if (keep && t !== paperTitle(p)) papersOp({ op: "set", paper: p.id, title: t && t !== p.id ? t : null });
    else el.textContent = paperTitle(p);
  };
  el.onblur = () => end(true);
  el.onkeydown = (/** @type {KeyboardEvent} */ e) => {
    e.stopPropagation();
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); end(true); }
    if (e.key === "Escape") { e.preventDefault(); end(false); }
  };
}
$("#c-title").onclick = editTitle;
$("#c-title").addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
  if (e.key === "Enter" && !$("#c-title").isContentEditable) { e.preventDefault(); editTitle(); }
});
$("#c-more").onclick = (/** @type {MouseEvent} */ e) => {
  e.stopPropagation();
  const p = current();
  if (p) paperMenu(p, /** @type {Element} */ (e.currentTarget));
};
$("#c-repo").onclick = () => {
  menuClose($("#c-sync-menu"));
  const p = current();
  if (p) linkCodeRepo(p);
};
$("#c-pull").onclick = () => { menuClose($("#c-sync-menu")); syncPaper("pull"); };
$("#c-push").onclick = () => { menuClose($("#c-sync-menu")); syncPaper("push"); };
$("#c-sync-pill").addEventListener("click", () => menuClose($("#c-sync-menu")));
$("#c-git").addEventListener("click", () => menuClose($("#c-sync-menu")));

function updateSyncMenuBtn() {
  const btn = $("#c-sync-menu-btn"), lbl = $("#c-sync-menu-label");
  if (!btn || !lbl) return;
  const hasAny = ["#c-pull", "#c-push", "#c-sync-pill", "#c-git", "#c-repo"].some((id) => !$(id).hidden);
  btn.hidden = !hasAny || S.paper === DEV;
  const sep = $("#c-sync-menu-sep");
  if (sep) sep.hidden = $("#c-repo").hidden || ["#c-pull", "#c-push", "#c-sync-pill", "#c-git"].every((id) => $(id).hidden);
  const pill = $("#c-sync-pill"), git = $("#c-git");
  const states = ["conflict", "err", "syncing", "live"];
  for (const s of states) btn.classList.toggle(s, !pill.hidden && pill.classList.contains(s));
  const gitDirty = !git.hidden && (git.classList.contains("dirty") || git.classList.contains("ahead") || git.classList.contains("warn"));
  btn.classList.toggle("dirty", gitDirty && !pill.classList.contains("conflict") && !pill.classList.contains("err"));
  lbl.textContent = !pill.hidden && pill.classList.contains("conflict") ? "Needs review"
    : !pill.hidden && pill.classList.contains("err") ? "Sync issue"
      : !pill.hidden && pill.classList.contains("syncing") ? "Checking…"
        : !pill.hidden && pill.classList.contains("live") ? "Synced"
          : "Sync";
}

const syncMenuBtn = $("#c-sync-menu-btn"), syncMenu = $("#c-sync-menu");
if (syncMenuBtn && syncMenu) {
  const placeSyncMenu = () => {
    if (ANCHORED) return;
    const r = syncMenuBtn.getBoundingClientRect(), w = syncMenu.offsetWidth || 220, hgt = syncMenu.offsetHeight || 200;
    syncMenu.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + "px";
    const below = r.bottom + 4;
    syncMenu.style.top = (below + hgt > innerHeight - 8 ? Math.max(8, r.top - hgt - 4) : below) + "px";
  };
  menuInit(syncMenu, () => syncMenuBtn.setAttribute("aria-expanded", "false"));
  syncMenu.addEventListener("toggle", (/** @type {any} */ e) => {
    syncMenuBtn.setAttribute("aria-expanded", e.newState === "open" ? "true" : "false");
  });
  syncMenuBtn.onclick = () => {
    if (syncMenu.matches(":popover-open")) { menuClose(syncMenu); return; }
    renderSyncMenu();
    menuOpen(syncMenu, syncMenuBtn, "--c-sync-menu");
    placeSyncMenu();
  };
  const mo = new MutationObserver(updateSyncMenuBtn);
  for (const id of ["#c-sync-pill", "#c-git", "#c-pull", "#c-push", "#c-repo"]) {
    mo.observe($(id), { attributes: true, attributeFilter: ["class", "hidden"] });
  }
}

function openFeedback() {
  const dlg = $("#feedback-dlg"), runBtn = $("#fb-run"), note = $("#fb-note");
  if (!dlg) return;
  const canChat = !!chat.paper && chat.paper !== DEV;
  runBtn.disabled = !canChat;
  note.hidden = canChat;
  if (!canChat) note.textContent = "Open a paper to run this in chat, or copy the command to paste into your assistant.";
  dlg.showModal();
}
$("#dev-btn").onclick = openFeedback;
$("#fb-close").onclick = () => $("#feedback-dlg").close();
$("#fb-copy").onclick = (/** @type {MouseEvent} */ e) => copyWithTick(e.currentTarget, "/session-feedback", "Copy /session-feedback");
$("#fb-run").onclick = async () => {
  const dlg = $("#feedback-dlg");
  dlg.close();
  try {
    await chatSay("/session-feedback");
    flash("Asked your assistant to prepare a feedback report.");
  } catch (e) {
    flash("Could not run feedback: " + /** @type {Error} */ (e).message, 6000);
  }
};
document.addEventListener("keydown", (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (e.altKey && (e.key === "s" || e.key === "S")) { e.preventDefault(); toggleSide(); }
  else if (mod && e.shiftKey && (e.key === "f" || e.key === "F") && hasPaper()) { e.preventDefault(); openProjectSearch(); }
  else if (mod && e.shiftKey && (e.key === "o" || e.key === "O") && hasPaper()) { e.preventDefault(); openOutline(); }
});
window.addEventListener("hashchange", route);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
refresh().then(route);
void openPalette;
