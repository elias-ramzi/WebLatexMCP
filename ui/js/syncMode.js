// @ts-check
// Auto-sync (Interactive Sync Mode): per-paper background syncing with Overleaf or another remote
// project, with configurable handling for overlapping edits (`pause` / `ask` / `propose` / `auto`)
// and optional auto-compile on clean incoming updates.
import { $, api, flash, when, menuClose, menuKeys, focusFirstMenuItem, S } from "./dom.js";

/** @type {Map<string, string>} */
const CONFLICT_MODE_LABELS = new Map([
  ["pause", "Pauses on overlapping edits"],
  ["ask", "Asks you before combining"],
  ["propose", "Suggests a combined version"],
  ["auto", "Combines obvious overlaps"],
]);

/** @type {Map<string, string>} */
const LAST_ACTION_LABELS = new Map([
  ["pulled", "Updated with the latest changes."],
  ["rebased", "Updated with the latest changes."],
  ["cloned", "Downloaded the paper."],
  ["up-to-date", "Already up to date."],
  ["diverged", "Found differences to combine."],
  ["conflict", "Paused because of overlapping edits."],
  ["error", "Could not finish checking."],
]);

/** @param {number} sec */
function friendlyInterval(sec) {
  const s = Number(sec) || 30;
  if (s % 60 === 0) {
    const m = s / 60;
    return m === 1 ? "minute" : m + " minutes";
  }
  return s + " seconds";
}

/** @type {{ paper: string | null, settings: any, state: any }} */
const sm = { paper: null, settings: null, state: null };

/** Show sync errors inline inside `#sync-err` when `#sync-dlg` is open, else toast. @param {string} msg */
function showSyncErr(msg) {
  const dlg = $("#sync-dlg"), errEl = $("#sync-err");
  if (dlg?.open && errEl) {
    errEl.textContent = msg;
    errEl.hidden = !msg;
  } else if (msg) {
    flash(msg, 6000);
  }
}

/** Exported hooks wired by `app.js` without circular imports. */
export const syncModeHooks = {
  /** @type {(() => void) | null} */
  openGit: null,
  /** @type {((paper: string) => void) | null} */
  onSynced: null,
};

/** Last seen `lastSyncedAt` per paper, so `onSynced` fires once per clean incoming update. @type {Map<string, string>} */
const lastSyncedSeen = new Map();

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
    const syncedAt = r.state?.lastSyncedAt;
    if (typeof syncedAt === "string" && syncedAt) {
      const prev = lastSyncedSeen.get(paper);
      lastSyncedSeen.set(paper, syncedAt);
      if (prev && prev !== syncedAt && syncModeHooks.onSynced) syncModeHooks.onSynced(paper);
    }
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
    btn.textContent = "⟳ Needs review";
    btn.title = "Auto-sync paused because both sides edited the same line.\nClick to review and choose what to keep.";
  } else if (status === "rate-limited") {
    btn.classList.add("err");
    btn.textContent = "⟳ Paused briefly";
    btn.title = "Overleaf asked us to slow down. We will check again automatically in a minute.";
  } else if (status === "error") {
    btn.classList.add("err");
    btn.textContent = "⟳ Sync issue";
    btn.title = (state?.error || "Auto-sync ran into a problem.") + "\nClick to see details and retry.";
  } else if (status === "syncing") {
    btn.classList.add("syncing");
    btn.textContent = "⟳ Checking…";
    btn.title = "Checking Overleaf for updates…";
  } else if (enabled) {
    btn.classList.add("live");
    btn.textContent = "Sync details…";
    const last = state?.lastSyncedAt ? " · Last updated " + when(state.lastSyncedAt) : "";
    const modeLabel = CONFLICT_MODE_LABELS.get(settings.conflictMode || "pause") || "Pauses on overlapping edits";
    btn.title = "Auto-sync is on · Checks every " + friendlyInterval(settings.intervalSec || 30) +
      " · " + modeLabel + last;
  } else {
    btn.textContent = "Sync details…";
    btn.title = "View sync status and options.";
  }
  renderSyncMenu();
}

export function renderSyncMenu() {
  const wrap = $("#sm-inline");
  if (!wrap) return;
  const p = S.state && S.state.papers.find((/** @type {any} */ x) => x.id === S.paper);
  const isGit = !!p && p.mode !== "local" && !!p.cloned;
  wrap.hidden = !isGit;
  if (!isGit) return;
  const st = sm.paper === S.paper && sm.settings ? sm.settings : { enabled: !!p.syncEnabled, intervalSec: 30, conflictMode: "pause" };
  const toggle = $("#sm-inline-toggle"), stateLbl = $("#sm-inline-state"), opts = $("#sm-inline-opts");
  if (toggle) toggle.setAttribute("aria-checked", String(!!st.enabled));
  if (stateLbl) stateLbl.textContent = st.enabled ? "On" : "Off";
  if (opts) opts.hidden = !st.enabled;
  wrap.querySelectorAll("[data-sm-mode]").forEach((/** @type {Element} */ el) => {
    const on = el.getAttribute("data-sm-mode") === (st.conflictMode || "pause");
    el.setAttribute("aria-checked", String(on));
    const ck = el.querySelector(".sm-ck");
    if (ck) ck.textContent = on ? "✓" : "";
  });
  wrap.querySelectorAll("[data-sm-int]").forEach((/** @type {Element} */ el) => {
    const on = Number(el.getAttribute("data-sm-int")) === Number(st.intervalSec || 30);
    el.classList.toggle("on", on);
    const role = el.getAttribute("role");
    if (role === "menuitemradio" || role === "radio" || role === "checkbox" || role === "menuitemcheckbox") {
      el.setAttribute("aria-checked", String(on));
      el.removeAttribute("aria-pressed");
    } else {
      el.setAttribute("aria-pressed", String(on));
    }
  });
}

async function patchSyncSettings(/** @type {Record<string, any>} */ patch) {
  if (!S.paper || S.paper === ".dev") return;
  try {
    const r = await api("POST", "/api/sync-mode", { paper: S.paper, op: "set", ...patch });
    sm.paper = S.paper;
    sm.settings = r.settings;
    sm.state = r.state;
    updateSyncBadge(r.settings, r.state);
    if ($("#sync-dlg")?.open) renderSyncDialog(r.settings, r.state);
    if (typeof patch.enabled === "boolean") flash(r.settings.enabled ? "Auto-sync turned on." : "Auto-sync turned off.", 2500);
    if (typeof /** @type {any} */ (window).wlmRefresh === "function") /** @type {any} */ (window).wlmRefresh();
  } catch (err) {
    showSyncErr(/** @type {Error} */ (err).message);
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
    if (status === "conflict") parts.push("Paused because of overlapping edits");
    else if (status === "rate-limited") parts.push("Paused briefly — Overleaf asked us to slow down");
    else if (status === "error") parts.push("Could not finish checking");
    else if (status === "syncing") parts.push("Checking Overleaf now…");
    else if (settings?.enabled) parts.push("Auto-sync is on");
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
    flash("Auto-sync is only available for papers connected to Overleaf or a remote project.", 3500);
    return;
  }
  $("#sync-title").textContent = "Auto-sync · " + (p?.title || S.paper);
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
  const errEl = $("#sync-err");
  if (errEl) { errEl.textContent = ""; errEl.hidden = true; }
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
    flash(r.settings.enabled ? "Auto-sync turned on." : "Auto-sync turned off.", 3000);
    if (typeof /** @type {any} */ (window).wlmRefresh === "function") /** @type {any} */ (window).wlmRefresh();
  } catch (err) {
    showSyncErr(/** @type {Error} */ (err).message);
  }
}

async function syncOp(/** @type {"now" | "dismiss" | "ask" | "propose" | "auto"} */ op) {
  if (!S.paper || S.paper === ".dev") return;
  const errEl = $("#sync-err");
  if (errEl) { errEl.textContent = ""; errEl.hidden = true; }
  try {
    const r = await api("POST", "/api/sync-mode", { paper: S.paper, op });
    if (op === "ask" || op === "propose" || op === "auto") {
      const msg = op === "propose"
        ? "Asked your assistant to suggest a combined version."
        : op === "auto"
          ? "Asked your assistant to combine obvious overlapping edits."
          : "Asked your assistant to help resolve the overlapping edits.";
      flash(msg, 4000);
      $("#sync-dlg")?.close();
      return;
    }
    if (r.settings && r.state) {
      sm.paper = S.paper;
      sm.settings = r.settings;
      sm.state = r.state;
      updateSyncBadge(r.settings, r.state);
      renderSyncDialog(r.settings, r.state);
      const syncedAt = r.state?.lastSyncedAt;
      if (typeof syncedAt === "string" && syncedAt) {
        const prev = lastSyncedSeen.get(S.paper);
        lastSyncedSeen.set(S.paper, syncedAt);
        if (prev && prev !== syncedAt && syncModeHooks.onSynced) syncModeHooks.onSynced(S.paper);
      }
    }
    if (op === "now") {
      if (r.state?.status === "conflict") flash("Auto-sync paused because of overlapping edits — review below.", 5000);
      else if (r.state?.lastAction === "up-to-date") flash("Already up to date.", 2500);
      else if (r.state?.status === "error" || r.state?.status === "rate-limited") {
        flash(r.state.error || "Could not finish checking.", 6000);
      } else flash(LAST_ACTION_LABELS.get(r.state?.lastAction) || "Finished checking.", 3000);
    } else if (op === "dismiss") {
      flash("Overlapping edits dismissed; auto-sync resumed.", 3000);
    }
  } catch (err) {
    showSyncErr(/** @type {Error} */ (err).message);
  }
}

export function wireSyncMode() {
  const syncMenu = $("#c-sync-menu"), syncMenuBtn = $("#c-sync-menu-btn");
  if (syncMenu) {
    syncMenu.addEventListener("keydown", menuKeys(syncMenu, {
      selector: "button:not([disabled]):not([hidden])",
      onClose: () => {
        menuClose(syncMenu);
        syncMenuBtn?.focus();
      },
    }));
    syncMenu.addEventListener("toggle", (/** @type {any} */ e) => {
      const open = e.newState === "open";
      syncMenuBtn?.setAttribute("aria-expanded", String(open));
      if (open) focusFirstMenuItem(syncMenu, "button:not([disabled]):not([hidden])");
    });
  }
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
  const proposeBtn = $("#sync-conflict-propose");
  if (proposeBtn) proposeBtn.onclick = () => { void syncOp("propose"); };
  const autoBtn = $("#sync-conflict-auto");
  if (autoBtn) autoBtn.onclick = () => { void syncOp("auto"); };
  const dismissBtn = $("#sync-conflict-dismiss");
  if (dismissBtn) dismissBtn.onclick = () => { void syncOp("dismiss"); };
  const gitBtn = $("#sync-conflict-git");
  if (gitBtn) gitBtn.onclick = () => {
    $("#sync-dlg")?.close();
    if (syncModeHooks.openGit) syncModeHooks.openGit();
  };
  const inToggle = $("#sm-inline-toggle");
  if (inToggle) inToggle.onclick = () => {
    const cur = sm.paper === S.paper && sm.settings ? !!sm.settings.enabled : false;
    void patchSyncSettings({ enabled: !cur });
  };
  document.querySelectorAll("[data-sm-mode]").forEach((el) => {
    /** @type {HTMLElement} */ (el).onclick = () => {
      const mode = el.getAttribute("data-sm-mode");
      if (mode) void patchSyncSettings({ conflictMode: mode });
    };
  });
  document.querySelectorAll("[data-sm-int]").forEach((el) => {
    /** @type {HTMLElement} */ (el).onclick = () => {
      const n = Number(el.getAttribute("data-sm-int"));
      if (Number.isFinite(n)) void patchSyncSettings({ intervalSec: n });
    };
  });
}
