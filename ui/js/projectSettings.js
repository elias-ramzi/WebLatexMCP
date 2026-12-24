// @ts-check
// Per-paper project settings sheet (compile defaults, rewrite mode, git config)
// and archived conversation browser & restore.
import { $, h, api, flash, when, S } from "./dom.js";
import { uiConfirm } from "./dialogs.js";

/** @type {string | null} */
let activePaper = null;

/** @param {any} p */
export async function openProjectSettings(p) {
  const dlg = $("#pset-dlg");
  if (!dlg || !p) return;
  activePaper = p.id;
  $("#pset-title").textContent = "Project settings · " + (p.title || p.id);
  $("#pset-err").textContent = "";
  $("#pset-ok").hidden = true;
  const gitSec = $("#pset-git-sec");
  gitSec.hidden = p.mode === "local";
  /** @type {HTMLSelectElement} */ ($("#pset-rewrite")).value = p.rewriteMode || "direct";
  /** @type {HTMLSelectElement} */ ($("#pset-compiler")).value = "";
  /** @type {HTMLInputElement} */ ($("#pset-engine")).value = "";
  /** @type {HTMLInputElement} */ ($("#pset-timeout")).value = "";
  /** @type {HTMLInputElement} */ ($("#pset-branch")).value = p.branch || "";
  /** @type {HTMLInputElement} */ ($("#pset-token-env")).value = p.tokenEnv || "";
  /** @type {HTMLInputElement} */ ($("#pset-username")).value = p.username || "";
  dlg.showModal();
  try {
    const r = await api("GET", "/api/project-settings?paper=" + encodeURIComponent(p.id));
    if (r.rewriteMode) /** @type {HTMLSelectElement} */ ($("#pset-rewrite")).value = r.rewriteMode;
    if (r.compileDefaults) {
      if (r.compileDefaults.compiler) /** @type {HTMLSelectElement} */ ($("#pset-compiler")).value = r.compileDefaults.compiler;
      if (r.compileDefaults.engine) /** @type {HTMLInputElement} */ ($("#pset-engine")).value = r.compileDefaults.engine;
      if (r.compileDefaults.timeoutSec) /** @type {HTMLInputElement} */ ($("#pset-timeout")).value = String(r.compileDefaults.timeoutSec);
    }
    if (r.branch) /** @type {HTMLInputElement} */ ($("#pset-branch")).value = r.branch;
    if (r.tokenEnv) /** @type {HTMLInputElement} */ ($("#pset-token-env")).value = r.tokenEnv;
    if (r.username) /** @type {HTMLInputElement} */ ($("#pset-username")).value = r.username;
  } catch (e) {
    $("#pset-err").textContent = /** @type {Error} */ (e).message;
  }
}

async function saveProjectSettings(/** @type {Event} */ e) {
  e.preventDefault();
  if (!activePaper) return;
  const errEl = $("#pset-err"), okEl = $("#pset-ok");
  errEl.textContent = ""; okEl.hidden = true;
  const timeoutVal = Number((/** @type {HTMLInputElement} */ ($("#pset-timeout")).value || "").trim());
  const payload = {
    paper: activePaper,
    rewriteMode: /** @type {HTMLSelectElement} */ ($("#pset-rewrite")).value,
    compiler: /** @type {HTMLSelectElement} */ ($("#pset-compiler")).value || null,
    engine: /** @type {HTMLInputElement} */ ($("#pset-engine")).value.trim() || null,
    timeoutSec: Number.isFinite(timeoutVal) && timeoutVal > 0 ? timeoutVal : null,
    branch: /** @type {HTMLInputElement} */ ($("#pset-branch")).value.trim() || null,
    tokenEnv: /** @type {HTMLInputElement} */ ($("#pset-token-env")).value.trim() || null,
    username: /** @type {HTMLInputElement} */ ($("#pset-username")).value.trim() || null,
  };
  try {
    await api("POST", "/api/project-settings", payload);
    okEl.hidden = false;
    okEl.textContent = "Saved project settings.";
    if (typeof /** @type {any} */ (window).wlmRefresh === "function") /** @type {any} */ (window).wlmRefresh();
  } catch (err) {
    errEl.textContent = /** @type {Error} */ (err).message;
  }
}

/** @param {string} paper @param {string} [label] */
export async function openChatArchives(paper, label) {
  const dlg = $("#arch-dlg"), body = $("#arch-body");
  if (!dlg || !body) return;
  $("#arch-title").textContent = "Previous conversations · " + (label || paper);
  body.replaceChildren(h("div", { class: "small" }, "Loading archives…"));
  dlg.showModal();
  try {
    const r = await api("GET", "/api/chat/history?paper=" + encodeURIComponent(paper));
    const list = Array.isArray(r.archives) ? r.archives : [];
    if (!list.length) {
      body.replaceChildren(h("div", { class: "small" }, "No archived conversations for this paper yet."));
      return;
    }
    body.replaceChildren(h("div", { class: "ref-list" }, ...list.map((/** @type {any} */ a) =>
      h("div", { class: "ref-row" },
        h("div", { class: "ref-main" },
          h("div", { class: "ref-title" }, a.preview || "(empty conversation)"),
          h("div", { class: "small" }, [when(a.updatedAt), Math.max(1, Math.round((a.size || 0) / 1024)) + " KB"].filter(Boolean).join(" · ")),
        ),
        h("button", {
          type: "button", class: "ghost small",
          onclick: async () => {
            if (!(await uiConfirm("Restore this conversation?\n\nYour current conversation will be archived (not deleted)."))) return;
            try {
              await api("POST", "/api/chat/restore", { paper, stamp: a.stamp });
              flash("Conversation restored.", 3000);
              dlg.close();
              if (S.paper === paper && typeof /** @type {any} */ (window).wlmReopenChat === "function") {
                /** @type {any} */ (window).wlmReopenChat(paper);
              }
            } catch (err) {
              flash(/** @type {Error} */ (err).message, 6000);
            }
          },
        }, "Restore"),
      ),
    )));
  } catch (e) {
    body.replaceChildren(h("div", { class: "dlg-err" }, /** @type {Error} */ (e).message));
  }
}

export function wireProjectSettings() {
  const form = $("#pset-form"), dlg = $("#pset-dlg");
  if (form && dlg) {
    form.addEventListener("submit", saveProjectSettings);
    $("#pset-close").onclick = () => dlg.close();
  }
  const syncOpen = $("#pset-sync-open");
  if (syncOpen) {
    syncOpen.onclick = () => {
      dlg?.close();
      if (typeof /** @type {any} */ (window).wlmOpenSyncDialog === "function") {
        /** @type {any} */ (window).wlmOpenSyncDialog();
      }
    };
  }
  const ad = $("#arch-dlg");
  if (ad) $("#arch-close").onclick = () => ad.close();
}
