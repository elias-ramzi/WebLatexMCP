// @ts-check
// The page: the papers at the left, the conversation in the middle, the live PDF at the right.
// Routes: #paper/<id> opens a paper; no hash, the last one opened.
import { $, h, api, fillIcons, flash, sideStore, S } from "./dom.js";
import { side, renderSide, toggleSide, openAdd, newGroup, paperMenu, papersOp, paperTitle, linkCodeRepo } from "./side.js";
import { chat, openChat, wireChat, resetChat } from "./chat.js";
import { wireVoice, onChatPoll, onPaperChange } from "./voice.js";
import { showViewer, wireViewer } from "./viewer.js";
import { showSource, wireSource, flushAll } from "./source.js";
import { wireLayout, setWorkspace } from "./layout.js";
import { wireSettings, openApiKeys, openCreds, openDoctor, settingsHooks } from "./settings.js";
import { wirePhone } from "./phone.js";
import { DEV, openDev, restoreDev, updateDev, wireDev } from "./dev.js";

if (document.documentElement.classList.contains("side-off-early")) document.body.classList.add("side-off");
fillIcons();

async function refresh() {
  const wasDev = !!(S.state && S.state.dev);
  try {
    S.state = await api("GET", "/api/state");
  } catch (e) {
    // dev mode: the UI is starting again on a new build (it keeps its port and token)
    flash(wasDev ? "The UI is restarting on a new build…"
      : "The UI server does not answer: " + /** @type {Error} */ (e).message, 6000);
    return;
  }
  $("#s-version").textContent = "web-latex-mcp " + S.state.version;
  updateDev(S.state);
  if (!wasDev && S.state.dev) restoreDev();
  renderSide();
  updateHead();
  if (S.paper && S.paper !== DEV && !S.state.papers.some((/** @type {any} */ p) => p.id === S.paper)) route();
}
side.refresh = refresh;
side.resetPaper = resetChat;
settingsHooks.onKeysChanged = refresh;
chat.onPoll = onChatPoll;
chat.onPaperChange = onPaperChange;

function current() {
  return S.state && S.state.papers.find((/** @type {any} */ p) => p.id === S.paper);
}

/** Synchronize the current paper via the guarded tools. @param {"pull" | "push"} operation */
async function syncPaper(operation) {
  const p = current(), pull = $("#c-pull"), push = $("#c-push"), isPush = operation === "push";
  const btn = isPush ? push : pull, verb = isPush ? "Push" : "Pull";
  if (!p || pull.disabled || push.disabled) return;
  pull.disabled = push.disabled = true;
  const label = btn.lastChild.textContent;
  btn.lastChild.textContent = isPush ? " Pushing…" : " Pulling…";
  try {
    if (!(await flushAll())) { flash("Save or resolve the open source file before " + (isPush ? "pushing." : "pulling."), 6000); return; }
    const r = await api("POST", isPush ? "/api/push" : "/api/sync", { paper: p.id });
    if (r.action === "up-to-date") flash(paperTitle(p) + " is up to date.", 3000);
    else if (r.action === "asked-agent") flash(r.text, 5000);
    else if (["pulled", "cloned", "rebased", "pushed", "nothing-to-push"].includes(r.action)) {
      const what = isPush ? (r.text || "Push completed").replace(/\.$/, "") : r.action === "cloned" ? "Cloned " + paperTitle(p) : r.action === "rebased"
        ? "Rebased local commits onto the latest version" : "Pulled the latest version";
      flash(what + (r.compiled ? "; the PDF is recompiled." : r.compiled === false
        ? ". The compile failed: " + (r.compileText || "ask the agent to look.") : "."), r.compiled === false ? 9000 : 4000);
    } else flash(r.text || r.action, 12000);
    await refresh();
  } catch (e) {
    flash(verb + " failed: " + /** @type {Error} */ (e).message, 12000);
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
    $("#c-repo").hidden = $("#c-pull").hidden = $("#c-push").hidden = true;
    return;
  }
  const p = current();
  const repoBtn = $("#c-repo"), repoLabel = $("#c-repo-label");
  repoBtn.hidden = !p;
  if (p) {
    const dir = p.codeDir || "";
    const base = dir ? dir.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || dir : "";
    repoBtn.classList.toggle("linked", !!dir);
    repoLabel.textContent = dir ? base : "Link repo";
    repoBtn.title = dir
      ? "Linked code repo\n" + dir + "\nClick to change or unlink."
      : "Link code repo\nRun Claude/Codex in your experiment repo for this paper.";
  }
  // a local folder has no remote to pull from
  $("#c-pull").hidden = !p || p.mode === "local";
  $("#c-push").hidden = !p || p.mode === "local" || !p.cloned;
  if (!$("#c-title").isContentEditable) $("#c-title").textContent = p ? paperTitle(p) : "WebLatexMCP";
  $("#c-meta").textContent = p ? p.id : "";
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
  setWorkspace(!!id);
  if (!id) {
    $("#c-log").replaceChildren();
    $("#c-log").append(h("div", { class: "home" },
      h("h2", {}, "WebLatexMCP"),
      h("p", {}, "Edit, compile, review, and sync your LaTeX papers with your coding agent (Antigravity, Claude, Mistral Vibe, or Codex) " +
        "beside a live PDF."),
      h("div", { class: "home-actions" },
        h("button", { type: "button", class: "primary", onclick: openAdd }, "+ Add paper"),
        h("button", { type: "button", onclick: openApiKeys }, "API keys"),
        h("button", { type: "button", onclick: openCreds }, "Git credentials"),
        h("button", { type: "button", onclick: openDoctor }, "System check"))));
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
$("#s-fold").onclick = toggleSide;
$("#c-side-btn").onclick = toggleSide;
$("#s-backdrop").onclick = () => document.body.classList.remove("side-open");
$("#s-add-paper").onclick = openAdd;
$("#s-add-group").onclick = newGroup;
$("#s-filter").addEventListener("input", () => { side.key = ""; renderSide(); });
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
  const p = current();
  if (p) linkCodeRepo(p);
};
$("#c-pull").onclick = () => syncPaper("pull");
$("#c-push").onclick = () => syncPaper("push");
document.addEventListener("keydown", (e) => {
  if (e.altKey && (e.key === "s" || e.key === "S")) { e.preventDefault(); toggleSide(); }
});
window.addEventListener("hashchange", route);
// the side bar's dots and the papers: every 4 s while visible (the conversation polls on its own)
setInterval(() => { if (!document.hidden) refresh(); }, 4000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
refresh().then(route);
void chat;
