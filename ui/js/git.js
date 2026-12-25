// @ts-check
// Version history, inline changes, save version, undo changes, and saved drafts drawer for the active paper.
import { $, h, api, flash, S } from "./dom.js";
import { uiConfirm, uiPrompt } from "./dialogs.js";

/** @type {Map<string, string>} */
const SCOPE_LABELS = new Map([
  ["conflict", "Needs review"],
  ["yours", "Your edits"],
  ["peer", "Other window"],
  ["external", "Outside edit"],
  ["untracked", "New file"],
  ["changed", "Edited"],
]);

/** @type {Map<string, string>} */
const OP_FLASH = new Map([
  ["commit", "Saved version."],
  ["shelve", "Draft saved."],
  ["unshelve", "Draft restored."],
  ["discard", "Changes undone."],
]);

/** @type {{ paper: string | null, data: any, loading: boolean, diffPath: string | null, diffText: string }} */
const g = { paper: null, data: null, loading: false, diffPath: null, diffText: "" };

/** @param {string} msg */
function setGitErr(msg) {
  const el = $("#git-err");
  if (el) { el.textContent = msg; el.hidden = !msg; }
  else if (msg) flash(msg, 6000);
}

/** @param {string} paper */
export async function refreshGitBadge(paper) {
  const btn = $("#c-git");
  if (!btn || !paper || paper === ".dev") return;
  try {
    const r = await api("GET", "/api/git?paper=" + encodeURIComponent(paper));
    if (S.paper !== paper) return;
    g.data = r;
    g.paper = paper;
    updateBadge(r);
  } catch {
    if (S.paper === paper) {
      btn.textContent = "History";
      btn.classList.remove("dirty", "warn", "ahead");
    }
  }
}

/** @param {any} r */
function updateBadge(r) {
  const btn = $("#c-git");
  if (!btn) return;
  const parts = [];
  if (r.ahead > 0) parts.push("↑" + r.ahead);
  if (r.behind > 0) parts.push("↓" + r.behind);
  const dirty = (r.changedCount || 0);
  if (dirty > 0) parts.push("●" + dirty);
  const conflicts = (r.conflictCount || 0);
  if (conflicts > 0) parts.push("!" + conflicts);
  const peers = (r.livePeers || 0);
  if (peers > 0) parts.push("👥" + peers);
  btn.textContent = parts.length ? parts.join(" ") : "Up to date";
  btn.classList.toggle("dirty", dirty > 0);
  btn.classList.toggle("warn", conflicts > 0 || r.behind > 0);
  btn.classList.toggle("ahead", r.ahead > 0);
  btn.title = [
    r.ahead ? r.ahead + " unsent" : "",
    r.behind ? r.behind + " new" : "",
    dirty ? dirty + " edited file(s)" : "Up to date",
    conflicts ? conflicts + " overlapping" : "",
    peers ? peers + " active" : "",
  ].filter(Boolean).join(" · ") + "\nClick to see changes, saved versions, and drafts.";
  // Header active/overlapping pill
  const pill = $("#c-peers");
  if (pill) {
    const show = peers > 0 || conflicts > 0;
    pill.hidden = !show;
    pill.classList.toggle("conflict", conflicts > 0);
    pill.textContent = conflicts > 0 ? conflicts + " overlapping"
      : peers + " active";
  }
}

function renderDiff(/** @type {string} */ text) {
  const box = $("#git-diff");
  if (!box) return;
  if (!text) { box.hidden = true; box.replaceChildren(); return; }
  box.hidden = false;
  const lines = text.split("\n").slice(0, 600);
  box.replaceChildren(
    h("div", { class: "git-diff-head" }, h("span", {}, g.diffPath || "Changes"),
      h("button", { type: "button", class: "ghost small", onclick: () => { g.diffPath = null; g.diffText = ""; renderDiff(""); } }, "Close")),
    h("pre", { class: "git-diff-pre" }, ...lines.map((ln) => {
      const cls = ln.startsWith("+++") || ln.startsWith("---") ? "df-meta"
        : ln.startsWith("@@") ? "df-hunk"
          : ln.startsWith("+") ? "df-add"
            : ln.startsWith("-") ? "df-del" : "df-ctx";
      return h("div", { class: cls }, ln || " ");
    })),
  );
}

async function showDiff(/** @type {string} */ filePath = "") {
  if (!g.paper) return;
  setGitErr("");
  try {
    const r = await api("GET", "/api/git?paper=" + encodeURIComponent(g.paper) + "&diff=1" +
      (filePath ? "&path=" + encodeURIComponent(filePath) : ""));
    g.diffPath = filePath || "All changes";
    g.diffText = r.diff || "(No differences to show)";
    renderDiff(g.diffText);
  } catch (e) {
    setGitErr(/** @type {Error} */ (e).message);
  }
}

async function gitAction(/** @type {string} */ op, /** @type {Record<string, any>} */ extra = {}) {
  if (!g.paper) return;
  setGitErr("");
  try {
    const r = await api("POST", "/api/git", { paper: g.paper, op, ...extra });
    flash(OP_FLASH.get(op) || r.text || "Done.", 4000);
    g.diffPath = null; g.diffText = "";
    await loadGitDrawer();
    if (typeof /** @type {any} */ (window).wlmRefresh === "function") /** @type {any} */ (window).wlmRefresh();
  } catch (e) {
    setGitErr(/** @type {Error} */ (e).message);
  }
}

async function loadGitDrawer() {
  const dlg = $("#git-dlg"), body = $("#git-body");
  if (!dlg || !body || !S.paper || S.paper === ".dev") return;
  g.paper = S.paper;
  setGitErr("");
  body.replaceChildren(h("div", { class: "small" }, "Checking your changes…"));
  renderDiff("");
  try {
    const r = await api("GET", "/api/git?paper=" + encodeURIComponent(g.paper));
    g.data = r;
    updateBadge(r);
    /** @type {HTMLElement[]} */
    const sections = [];
    // Summary bar
    const summaryParts = [];
    if (r.ahead > 0) summaryParts.push(h("span", { class: "git-pill ahead" }, r.ahead + " unsent"));
    if (r.behind > 0) summaryParts.push(h("span", { class: "git-pill warn" }, r.behind + " new"));
    if (r.clean) summaryParts.push(h("span", { class: "git-pill ok" }, "Up to date"));
    if (summaryParts.length) sections.push(h("div", { class: "git-summary" }, ...summaryParts));
    if (r.statusText && !r.files?.length && !r.shelves?.length && !r.sessions?.length) {
      sections.push(h("pre", { class: "git-raw" }, r.statusText.slice(0, 4000)));
    }
    // Changed files
    const files = Array.isArray(r.files) ? r.files : [];
    if (files.length) {
      sections.push(h("h4", {}, "Changes (" + files.length + ")"));
      sections.push(h("div", { class: "git-list" }, ...files.map((/** @type {any} */ f) =>
        h("div", { class: "git-row" + (f.conflict ? " conflict" : "") },
          h("span", { class: "git-scope" }, SCOPE_LABELS.get(f.scope) || f.scope || ""),
          h("button", { type: "button", class: "ghost git-path", onclick: () => showDiff(f.path) }, f.path),
          f.stat ? h("span", { class: "git-stat small" }, f.stat) : null,
          h("button", { type: "button", class: "ghost small", onclick: () => showDiff(f.path) }, "Changes"),
          h("button", { type: "button", class: "ghost small danger", onclick: async () => {
            if (await uiConfirm("Undo your changes to " + f.path + " and restore the last saved version?", { ok: "Undo", danger: true })) gitAction("discard", { paths: [f.path] });
          } }, "Undo changes"),
        ),
      )));
    }
    // Saved drafts (shelves)
    const shelves = Array.isArray(r.shelves) ? r.shelves : [];
    if (shelves.length) {
      sections.push(h("h4", {}, "Saved drafts (" + shelves.length + ")"));
      sections.push(h("div", { class: "git-list" }, ...shelves.map((/** @type {any} */ sh) =>
        h("div", { class: "git-row" },
          h("span", { class: "git-path" }, sh.name || sh.id),
          h("span", { class: "small" }, sh.files ? sh.files.length + " file(s)" : ""),
          h("button", { type: "button", class: "ghost small", onclick: () => gitAction("unshelve", { shelf: sh.id || sh.name }) }, "Restore draft"),
        ),
      )));
    }
    // Advanced technical details (branch & other open windows)
    const sessions = Array.isArray(r.sessions) ? r.sessions : [];
    /** @type {HTMLElement[]} */
    const advKids = [];
    if (r.branch) {
      advKids.push(h("div", { class: "git-summary" }, h("span", { class: "git-pill" }, "Branch: " + r.branch)));
    }
    if (sessions.length) {
      advKids.push(h("h4", {}, "Other open windows (" + sessions.length + ")"));
      advKids.push(h("div", { class: "git-list" }, ...sessions.map((/** @type {any} */ s) =>
        h("div", { class: "git-row" },
          h("span", { class: "git-pill " + (s.live ? "ok" : "") }, s.live ? "active" : "inactive"),
          h("span", { class: "git-path" }, s.id),
          h("span", { class: "small" }, Array.isArray(s.changes) ? s.changes.length + " file(s)" : ""),
        ),
      )));
    }
    if (advKids.length) {
      sections.push(h("details", { class: "adv-section" },
        h("summary", {}, "Advanced"),
        ...advKids));
    }
    body.replaceChildren(...sections);
  } catch (e) {
    const msg = /** @type {Error} */ (e).message;
    if ($("#git-err")) { body.replaceChildren(); setGitErr(msg); }
    else body.replaceChildren(h("div", { class: "dlg-err" }, msg));
  }
}

export function openGitDrawer() {
  const dlg = $("#git-dlg");
  if (!dlg || !S.paper || S.paper === ".dev") return;
  setGitErr("");
  if (!dlg.open) dlg.showModal();
  loadGitDrawer();
}

export function wireGit() {
  const btn = $("#c-git"), dlg = $("#git-dlg");
  if (btn) btn.onclick = openGitDrawer;
  const peers = $("#c-peers");
  if (peers) peers.onclick = openGitDrawer;
  if (!dlg) return;
  $("#git-close").onclick = () => dlg.close();
  $("#git-refresh").onclick = loadGitDrawer;
  $("#git-diff-all").onclick = () => showDiff("");
  $("#git-commit").onclick = async () => {
    const msg = await uiPrompt("Save a version (short note)", "", { ok: "Save version", placeholder: "Describe your changes" });
    if (msg && msg.trim()) gitAction("commit", { message: msg.trim() });
  };
  $("#git-shelve").onclick = async () => {
    const label = await uiPrompt("Save draft (optional name)", "", { ok: "Save draft", placeholder: "intro-draft" });
    if (label !== null) gitAction("shelve", label.trim() ? { label: label.trim() } : {});
  };
}
