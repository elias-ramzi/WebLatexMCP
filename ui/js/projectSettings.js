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
  $("#pset-title").textContent = "Paper settings · " + (p.title || p.id);
  $("#pset-err").textContent = "";
  $("#pset-ok").hidden = true;
  const gitSec = $("#pset-git-sec");
  gitSec.hidden = p.mode === "local";
  const gitAdv = $("#pset-git-adv");
  if (gitAdv) gitAdv.hidden = p.mode === "local";
  /** @type {HTMLSelectElement} */ ($("#pset-rewrite")).value = p.rewriteMode || "off";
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
  const rawTimeout = (/** @type {HTMLInputElement} */ ($("#pset-timeout")).value || "").trim();
  let timeoutSec = null;
  if (rawTimeout) {
    const parsed = Number(rawTimeout);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      errEl.textContent = "Timeout must be a positive whole number of seconds.";
      return;
    }
    timeoutSec = parsed;
  }
  const payload = {
    paper: activePaper,
    rewriteMode: /** @type {HTMLSelectElement} */ ($("#pset-rewrite")).value,
    compiler: /** @type {HTMLSelectElement} */ ($("#pset-compiler")).value || null,
    engine: /** @type {HTMLInputElement} */ ($("#pset-engine")).value.trim() || null,
    timeoutSec,
    branch: /** @type {HTMLInputElement} */ ($("#pset-branch")).value.trim() || null,
    tokenEnv: /** @type {HTMLInputElement} */ ($("#pset-token-env")).value.trim() || null,
    username: /** @type {HTMLInputElement} */ ($("#pset-username")).value.trim() || null,
  };
  try {
    await api("POST", "/api/project-settings", payload);
    okEl.hidden = false;
    okEl.textContent = "Paper settings saved.";
    if (typeof /** @type {any} */ (window).wlmRefresh === "function") /** @type {any} */ (window).wlmRefresh();
  } catch (err) {
    errEl.textContent = /** @type {Error} */ (err).message;
  }
}

/** @param {string} paper @param {string} [label] */
export async function openChatArchives(paper, label) {
  const dlg = $("#arch-dlg"), body = $("#arch-body");
  if (!dlg || !body) return;
  const errEl = $("#arch-err");
  if (errEl) { errEl.textContent = ""; errEl.hidden = true; }
  $("#arch-title").textContent = "Past chats · " + (label || paper);
  body.replaceChildren(h("div", { class: "small" }, "Loading past chats…"));
  dlg.showModal();
  try {
    const r = await api("GET", "/api/chat/history?paper=" + encodeURIComponent(paper));
    const list = Array.isArray(r.archives) ? r.archives : [];
    if (!list.length) {
      body.replaceChildren(h("div", { class: "small" }, "No past chats yet."));
      return;
    }
    body.replaceChildren(h("div", { class: "ref-list" }, ...list.map((/** @type {any} */ a) =>
      h("div", { class: "ref-row" },
        h("div", { class: "ref-main" },
          h("div", { class: "ref-title" }, a.preview || "(empty chat)"),
          h("div", { class: "small" }, when(a.updatedAt) || ""),
        ),
        h("button", {
          type: "button", class: "ghost small",
          onclick: async () => {
            const curErr = $("#arch-err");
            if (curErr) { curErr.textContent = ""; curErr.hidden = true; }
            if (!(await uiConfirm("Restore this chat?\n\nYour current chat will be saved in Past chats.", { ok: "Restore", danger: true }))) return;
            try {
              await api("POST", "/api/chat/restore", { paper, stamp: a.stamp });
              flash("Chat restored.", 3000);
              dlg.close();
              if (S.paper === paper && typeof /** @type {any} */ (window).wlmReopenChat === "function") {
                /** @type {any} */ (window).wlmReopenChat(paper);
              }
            } catch (err) {
              const msg = /** @type {Error} */ (err).message;
              const archErr = $("#arch-err");
              if (archErr) {
                archErr.textContent = msg;
                archErr.hidden = false;
              } else {
                flash(msg, 6000);
              }
            }
          },
        }, "Restore"),
      ),
    )));
  } catch (e) {
    const msg = /** @type {Error} */ (e).message;
    const archErr = $("#arch-err");
    if (archErr) {
      body.replaceChildren();
      archErr.textContent = msg;
      archErr.hidden = false;
    } else {
      body.replaceChildren(h("div", { class: "dlg-err" }, msg));
    }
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
