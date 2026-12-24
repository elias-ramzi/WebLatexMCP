// @ts-check
// Interactive Sync Mode (Phase 1): per-paper background Git auto-sync against Overleaf / any Git
// remote, with configurable conflict-resolution mode (`pause` / `ask`; `propose` / `auto` reserved
// for Phase 2) and optional auto-compile on clean incoming edits.
import { $, api, flash, when, S } from "./dom.js";

/** @type {{ paper: string | null, settings: any, state: any }} */
const sm = { paper: null, settings: null, state: null };

/** Exported hooks wired by `app.js` without circular imports. */
export const syncModeHooks = {
  /** @type {(() => void) | null} */
  openGit: null,
};

/** @param {string} paper */
export async function refreshSyncBadge(paper) {
  const btn = $("#c-sync-pill");
  if (!btn || !paper || paper === ".dev") return;
  try {
    const r = await api("GET", "/api/sync-mode?paper=" + encodeURIComponent(paper));
    if (S.paper !== paper) return;
    sm.paper = paper;
    sm.settings = r.settings;
    sm.state = r.state;
    updateSyncBadge(r.settings, r.state);
    if ($("#sync-dlg")?.open) renderSyncDialog(r.settings, r.state);
  } catch {
    // Keep last known badge state on transient failure.
  }
}

/** @param {any} settings @param {any} state */
function updateSyncBadge(settings, state) {
  const btn = $("#c-sync-pill");
  if (!btn) return;
  const enabled = Boolean(settings?.enabled);
  const status = state?.status || (enabled ? "idle" : "off");
  btn.classList.remove("live", "syncing", "conflict", "err");
  if (status === "conflict") {
    btn.classList.add("conflict");
    btn.textContent = "⟳ Conflict";
    btn.title = "Interactive sync paused on a same-line conflict.\nClick to inspect or choose how to resolve.";
  } else if (status === "rate-limited") {
    btn.classList.add("err");
    btn.textContent = "⟳ Wait";
    btn.title = "Rate-limited by remote; backing off automatically.\nClick for details.";
  } else if (status === "error") {
    btn.classList.add("err");
    btn.textContent = "⟳ Sync err";
    btn.title = (state?.error || "Interactive sync error.") + "\nClick for details.";
  } else if (status === "syncing") {
    btn.classList.add("syncing");
    btn.textContent = "⟳ Syncing…";
    btn.title = "Checking remote for updates…";
  } else if (enabled) {
    btn.classList.add("live");
    btn.textContent = "⟳ Live";
    const last = state?.lastSyncedAt ? " · Last update " + when(state.lastSyncedAt) : "";
    btn.title = "Interactive sync ON (" + (settings.intervalSec || 30) + " s, " +
      (settings.conflictMode || "pause") + ")" + last + "\nClick to configure.";
  } else {
    btn.textContent = "Sync";
    btn.title = "Interactive sync is off.\nClick to enable background auto-sync with Overleaf.";
  }
}

/** @param {any} settings @param {any} state */
function renderSyncDialog(settings, state) {
  const enabledEl = /** @type {HTMLInputElement | null} */ ($("#sync-enabled"));
  const intervalEl = /** @type {HTMLSelectElement | null} */ ($("#sync-interval"));
  const modeEl = /** @type {HTMLSelectElement | null} */ ($("#sync-conflict-mode"));
  const autoCompileEl = /** @type {HTMLInputElement | null} */ ($("#sync-auto-compile"));
  if (enabledEl) enabledEl.checked = Boolean(settings?.enabled);
  if (intervalEl) intervalEl.value = String(settings?.intervalSec || 30);
  if (modeEl) modeEl.value = settings?.conflictMode || "pause";
  if (autoCompileEl) autoCompileEl.checked = Boolean(settings?.autoCompile);

  const stEl = $("#sync-status-line");
  if (stEl) {
    const parts = [];
    const status = state?.status || "off";
    if (status === "conflict") parts.push("Paused on a conflict");
    else if (status === "rate-limited") parts.push("Rate-limited (backing off)");
    else if (status === "error") parts.push("Error");
    else if (status === "syncing") parts.push("Syncing now…");
    else if (settings?.enabled) parts.push("Active");
    else parts.push("Off");
    if (state?.lastCheckedAt) parts.push("checked " + when(state.lastCheckedAt));
    if (state?.lastSyncedAt) parts.push("updated " + when(state.lastSyncedAt));
    stEl.textContent = parts.join(" · ");
  }

  const errEl = $("#sync-err");
  if (errEl) {
    errEl.textContent = state?.error || "";
    errEl.hidden = !state?.error;
  }

  const conflictBox = $("#sync-conflict-box");
  const conflictPre = $("#sync-conflict-pre");
  if (conflictBox && conflictPre) {
    const hasConflict = Boolean(state?.conflictText);
    conflictBox.hidden = !hasConflict;
    conflictPre.textContent = hasConflict ? state.conflictText : "";
  }
}

export async function openSyncDialog() {
  const dlg = $("#sync-dlg");
  if (!dlg || !S.paper || S.paper === ".dev") return;
  const p = S.state?.papers?.find((/** @type {any} */ x) => x.id === S.paper);
  if (p && p.mode === "local") {
    flash("Interactive sync is available for git/Overleaf papers.", 3500);
    return;
  }
  $("#sync-title").textContent = "Interactive sync · " + (p?.title || S.paper);
  if (sm.paper === S.paper && sm.settings && sm.state) {
    renderSyncDialog(sm.settings, sm.state);
  } else {
    renderSyncDialog({ enabled: false, intervalSec: 30, conflictMode: "pause", autoCompile: false }, { status: "off" });
  }
  dlg.showModal();
  await refreshSyncBadge(S.paper);
}

async function saveSyncSettings(/** @type {Event} */ e) {
  e.preventDefault();
  if (!S.paper || S.paper === ".dev") return;
  try {
    const r = await api("POST", "/api/sync-mode", {
      paper: S.paper,
      op: "set",
      enabled: /** @type {HTMLInputElement} */ ($("#sync-enabled")).checked,
      intervalSec: Number(/** @type {HTMLSelectElement} */ ($("#sync-interval")).value),
      conflictMode: /** @type {HTMLSelectElement} */ ($("#sync-conflict-mode")).value,
      autoCompile: /** @type {HTMLInputElement} */ ($("#sync-auto-compile")).checked,
    });
    sm.paper = S.paper;
    sm.settings = r.settings;
    sm.state = r.state;
    updateSyncBadge(r.settings, r.state);
    renderSyncDialog(r.settings, r.state);
    flash(r.settings.enabled ? "Interactive sync enabled." : "Interactive sync turned off.", 3000);
    if (typeof /** @type {any} */ (window).wlmRefresh === "function") /** @type {any} */ (window).wlmRefresh();
  } catch (err) {
    const errEl = $("#sync-err");
    if (errEl) { errEl.textContent = /** @type {Error} */ (err).message; errEl.hidden = false; }
  }
}

async function syncOp(/** @type {"now" | "dismiss" | "ask"} */ op) {
  if (!S.paper || S.paper === ".dev") return;
  try {
    const r = await api("POST", "/api/sync-mode", { paper: S.paper, op });
    if (op === "ask") {
      flash("Asked the agent to help resolve the sync conflict.", 4000);
      $("#sync-dlg")?.close();
      return;
    }
    if (r.settings && r.state) {
      sm.paper = S.paper;
      sm.settings = r.settings;
      sm.state = r.state;
      updateSyncBadge(r.settings, r.state);
      renderSyncDialog(r.settings, r.state);
    }
    if (op === "now") {
      if (r.state?.status === "conflict") flash("Sync paused on a conflict — inspect it here.", 5000);
      else if (r.state?.lastAction === "up-to-date") flash("Already up to date.", 2500);
      else if (r.state?.status === "error" || r.state?.status === "rate-limited") {
        flash(r.state.error || "Sync failed.", 6000);
      } else flash("Synced: " + (r.state?.lastAction || "done") + ".", 3000);
    } else if (op === "dismiss") {
      flash("Conflict dismissed; interactive sync resumed.", 3000);
    }
  } catch (err) {
    flash(/** @type {Error} */ (err).message, 6000);
  }
}

export function wireSyncMode() {
  const pill = $("#c-sync-pill");
  if (pill) pill.onclick = openSyncDialog;
  const form = $("#sync-form");
  if (form) form.addEventListener("submit", saveSyncSettings);
  const closeBtn = $("#sync-close");
  if (closeBtn) closeBtn.onclick = () => $("#sync-dlg")?.close();
  const nowBtn = $("#sync-now");
  if (nowBtn) nowBtn.onclick = () => { void syncOp("now"); };
  const askBtn = $("#sync-conflict-ask");
  if (askBtn) askBtn.onclick = () => { void syncOp("ask"); };
  const dismissBtn = $("#sync-conflict-dismiss");
  if (dismissBtn) dismissBtn.onclick = () => { void syncOp("dismiss"); };
  const gitBtn = $("#sync-conflict-git");
  if (gitBtn) gitBtn.onclick = () => {
    $("#sync-dlg")?.close();
    if (syncModeHooks.openGit) syncModeHooks.openGit();
  };
}
