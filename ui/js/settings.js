// @ts-check
// Settings (theme, font, text size) and the bars' widths, ported from cc-servers: the same
// themes, the same menus that open beside the settings, the same drag handles.
import { $, h, api, flash, sideStore, menuInit, menuOpen, menuClose, menuKeys, focusFirstMenuItem, ANCHORED, S } from "./dom.js";
import { sendTheme } from "./viewer.js";

/** Optional hook registered by app.js to refresh `/api/state` after saving/removing keys. */
export const settingsHooks = {
  /** @type {(() => Promise<void>) | null} */ onKeysChanged: null,
};

const THEMES = [["", "System", "#888", "#ccc", "#e07a55"], ["light", "Light", "#f5f6f8", "#ffffff", "#ba5737"],
  ["dark", "Dark", "#15171c", "#1e2128", "#e07a55"], ["claude-dark", "Claude dark", "#262624", "#1f1e1d", "#d97757"],
  ["claude-light", "Claude light", "#faf9f5", "#ffffff", "#ba5837"], ["claude-code", "Claude Code", "#191919",
    "#1f1f1f", "#d97757"], ["nord", "Nord", "#2e3440", "#3b4252", "#dba493"],
  ["solarized", "Solarized", "#fdf6e3", "#eee8d5", "#c24815"],
  ["midnight", "Midnight", "#000000", "#17171a", "#e07a55"]];
const FONTS = [["", "Default", "Clean sans-serif font"], ["system", "System", ""],
  ["serif", "Serif", ""], ["mono", "Monospace", ""]];
const SIZES = [13, 14, 15, 16, 17, 18];

/** @type {Map<string, string>} */
const DOCTOR_STATUS_LABELS = new Map([
  ["ok", "Ready"],
  ["ready", "Ready"],
  ["warn", "Needs setup"],
  ["warning", "Needs setup"],
  ["optional", "Optional"],
  ["missing", "Missing"],
  ["error", "Needs setup"],
  ["fail", "Needs setup"],
  ["off", "Needs setup"],
]);

/** @param {string} status */
function friendlyDoctorStatus(status) {
  return DOCTOR_STATUS_LABELS.get(String(status || "").toLowerCase()) || String(status || "");
}

/** @param {string} t */
function applyTheme(t) {
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    const bg = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
    if (bg) meta.setAttribute("content", bg);
  }
  sendTheme();  // the framed viewer follows
}
export function getThemes() { return THEMES.map(([id, label]) => ({ id, label })); }
export { setTheme };
/** @param {string} t */
function setTheme(t) {
  if (t && !THEMES.some((x) => x[0] === t)) t = "";
  applyTheme(t);
  sideStore("theme", t || null);
  document.querySelectorAll("#set-theme button").forEach((b) => {
    const on = /** @type {HTMLElement} */ (b).dataset.v === (t || "");
    b.classList.toggle("on", on);
    b.setAttribute("aria-checked", on ? "true" : "false");
    const ck = b.querySelector(".ck");
    if (ck) ck.textContent = on ? "✓" : "";
  });
  $("#set-theme-cur").textContent = (THEMES.find((x) => x[0] === (t || "")) || THEMES[0])[1];
}
const canHover = () => !window.matchMedia || window.matchMedia("(hover: hover)").matches;
/** @type {Array<(o: boolean) => void>} */
const submenuSetters = [];
// each setting's choices open on the right on click (or on hover when the device has a hover pointer)
/** @param {string} head @param {string} list */
function setSection(head, list) {
  const hd = $(head), ls = $(list);
  /** @type {any} */
  let timer = null;
  const open = (/** @type {boolean} */ o) => {
    clearTimeout(timer);
    if (o) {
      for (const fn of submenuSetters) if (fn !== open) fn(false);
      ls.style.top = Math.max(0, hd.offsetTop - 7) + "px";
    }
    ls.hidden = !o;
    if (o) {
      const over = ls.getBoundingClientRect().bottom - (window.innerHeight - 8);
      if (over > 0) ls.style.top = (hd.offsetTop - 7 - over) + "px";
    }
    hd.setAttribute("aria-expanded", o ? "true" : "false");
  };
  submenuSetters.push(open);
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!hd.matches(":hover") && !ls.matches(":hover") && !ls.contains(document.activeElement)) open(false);
    }, 200);
  };
  hd.addEventListener("mouseenter", () => { if (canHover()) open(true); });
  ls.addEventListener("mouseenter", () => { if (canHover()) clearTimeout(timer); });
  hd.addEventListener("mouseleave", () => { if (canHover()) later(); });
  ls.addEventListener("mouseleave", () => { if (canHover()) later(); });
  hd.onclick = (/** @type {MouseEvent} */ e) => {
    const opening = ls.hidden;
    open(opening);
    if (opening && e.detail === 0) focusFirstMenuItem(ls);
  };
  hd.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      open(true);
      focusFirstMenuItem(ls);
    }
  });
  ls.addEventListener("keydown", menuKeys(ls, {
    onClose: () => {
      open(false);
      hd.focus();
    },
  }));
  ls.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      open(false);
      hd.focus();
    }
  });
  $("#set-btn").addEventListener("click", () => open(false));
}
/** @param {string} f */
function applyFont(f) { if (f) document.documentElement.dataset.font = f; else delete document.documentElement.dataset.font; }
/** @param {number} z */
function applySize(z) { document.documentElement.style.setProperty("--chat-size", (z || 16) / 16 + "rem"); }  // in rem: the browser's own text size scales it too
/** @param {any} list @param {any[]} rows @param {any} cur @param {(v: any) => void} pick @param {(v: any) => void} preview @param {() => void} restore */
function menuRows(list, rows, cur, pick, preview, restore) {
  list.replaceChildren(...rows.map(([v, label, sub]) => h("button", { type: "button", role: "menuitemradio",
    "data-v": String(v), "aria-checked": v === cur ? "true" : "false", onclick: () => pick(v),
    onmouseenter: () => { if (canHover()) preview(v); } }, h("span", { class: "nm" }, label, sub ? h("span", { class: "small" },
    " · " + sub) : null), h("span", { class: "ck" }, v === cur ? "✓" : ""))));
  list.onmouseleave = () => { if (canHover()) restore(); };
}
/** @param {string} f */
function setFont(f) {
  sideStore("font", f || null); applyFont(f);
  $("#set-font-cur").textContent = (FONTS.find((x) => x[0] === (f || "")) || FONTS[0])[1];
  menuRows($("#set-font"), FONTS, f || "", setFont, applyFont, () => applyFont(sideStore("font") || ""));
}
/** @param {number} z */
function setSize(z) {
  sideStore("size", z === 16 ? null : z); applySize(z);
  $("#set-size-cur").textContent = z + " px";
  menuRows($("#set-size"), SIZES.map((v) => [v, v + " px", v === 16 ? "Default" : ""]), z, setSize, applySize,
    () => applySize(sideStore("size") || 16));
}

// ---- the side bar width: drag its inner edge (kept in this browser); a double-click puts it back
/** @param {number | null} w */
function setWidth(w) {
  if (w) document.documentElement.style.setProperty("--side-w", Math.max(200, Math.min(560, Math.round(w))) + "px");
  else document.documentElement.style.removeProperty("--side-w");
}

export function wireSettings() {
  $("#set-theme").replaceChildren(...THEMES.map(([id, label, bg, card, acc]) => h("button", { type: "button",
    role: "menuitemradio", "data-v": id, onclick: () => setTheme(id), onmouseenter: () => { if (canHover()) applyTheme(id); } },
  h("span", { class: "sw", style: id ? "background: linear-gradient(90deg, " + bg + " 50%, " + card + " 50%)"
    : "background: linear-gradient(90deg, #f5f6f8 50%, #15171c 50%)" }, h("i", { style: "background: " + acc })),
  h("span", { class: "nm" }, label), h("span", { class: "ck" }))));
  $("#set-theme").addEventListener("mouseleave", () => { if (canHover()) applyTheme(sideStore("theme") || ""); });
  setSection("#set-theme-head", "#set-theme");
  setFont(sideStore("font") || "");
  setSize(sideStore("size") || 16);
  setSection("#set-font-head", "#set-font");
  setSection("#set-size-head", "#set-size");
  setTheme(sideStore("theme") || "");
  const pop = $("#set-pop"), btn = $("#set-btn");
  const popItemSel = ":scope > .set-sec:not([disabled]):not([hidden])";
  menuInit(pop, () => {
    btn.setAttribute("aria-expanded", "false");
    for (const fn of submenuSetters) fn(false);
    if (!document.querySelector("dialog[open]") && (pop.contains(document.activeElement) || document.activeElement === document.body)) {
      btn.focus({ preventScroll: true });
    }
  });
  pop.addEventListener("keydown", menuKeys(pop, {
    selector: popItemSel,
    onClose: () => {
      menuClose(pop);
      btn.focus({ preventScroll: true });
    },
  }));
  // the press that closes it (a click outside, as the browser judges it) must not open it again
  let wasOpen = false;
  btn.addEventListener("pointerdown", () => { wasOpen = !pop.hidden; });
  btn.onclick = (/** @type {MouseEvent} */ e) => {
    e.stopPropagation();
    const close = !pop.hidden || (wasOpen && e.detail > 0);
    wasOpen = false;
    if (close) { menuClose(pop); return; }
    menuOpen(pop, btn);
    btn.setAttribute("aria-expanded", "true");
    if (e.detail === 0) focusFirstMenuItem(pop, popItemSel);
    if (ANCHORED) return;
    const r = btn.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(r.right - 260, window.innerWidth - 308)) + "px";
    pop.style.bottom = (window.innerHeight - r.top + 6) + "px";
  };

  setWidth(sideStore("side-w"));
  const el = $("#side-rs"), bar = $("#c-side");
  el.addEventListener("pointerdown", (/** @type {PointerEvent} */ e) => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    el.classList.add("on"); document.body.classList.add("resizing");
    const r = bar.getBoundingClientRect();
    const move = (/** @type {PointerEvent} */ ev) => setWidth(ev.clientX - r.left);
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("lostpointercapture", up);
      el.classList.remove("on"); document.body.classList.remove("resizing");
      sideStore("side-w", Math.round(bar.getBoundingClientRect().width));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("lostpointercapture", up);
  });
  el.addEventListener("dblclick", () => { sideStore("side-w", null); setWidth(null); });
  el.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    const delta = e.key === "ArrowLeft" ? -24 : e.key === "ArrowRight" ? 24 : 0;
    if (!delta) return;
    e.preventDefault();
    const next = Math.max(200, Math.min(560, Math.round(bar.getBoundingClientRect().width) + delta));
    setWidth(next);
    sideStore("side-w", next);
  });
  window.addEventListener("storage", (e) => {
    if (e.key === "wlm-side-theme") setTheme(sideStore("theme") || "");
    else if (e.key === "wlm-side-font") setFont(sideStore("font") || "");
    else if (e.key === "wlm-side-size") setSize(sideStore("size") || 16);
    else if (e.key === "wlm-side-side-w") setWidth(sideStore("side-w"));
  });

  wireApiKeys();
  wireCredentials();
  wireDoctor();
}

/** @param {any} data */
function renderApiKeys(data) {
  const list = $("#ak-list");
  const storage = $("#ak-storage");
  if (!list) return;
  if (data.storageDir) {
    storage.replaceChildren(
      h("details", { class: "adv-section" },
        h("summary", {}, "Storage details"),
        h("span", {}, "Stored securely on this computer at: " + data.storageDir)),
    );
  } else {
    storage.textContent = data.storage || "";
  }
  const keys = Array.isArray(data.keys) ? data.keys : [];
  list.replaceChildren(
    ...keys.map((/** @type {any} */ k) => {
      const inputId = "ak-in-" + k.id;
      const input = h("input", {
        type: "password",
        id: inputId,
        placeholder: k.hasVaultKey ? "Paste a new key to replace the saved one" : "Paste your " + k.label + " key (hidden once saved)",
        autocomplete: "off",
        spellcheck: "false",
        "aria-label": k.label,
      });
      const saveBtn = h("button", { type: "submit" }, k.hasVaultKey ? "Replace" : "Save key");
      input.addEventListener("input", () => {
        saveBtn.classList.toggle("primary", input.value.trim().length > 0);
      });
      const removeBtn = k.hasVaultKey
        ? h("button", {
            type: "button",
            class: "danger",
            onclick: async () => {
              removeBtn.disabled = true;
              saveBtn.disabled = true;
              $("#ak-err").textContent = "";
              $("#ak-ok").hidden = true;
              try {
                const r = await api("POST", "/api/keys", { op: "delete", id: k.id });
                if (S.state && r.voice) S.state.voice = r.voice;
                renderApiKeys(r.status);
                $("#ak-ok").textContent = k.label + " removed from secure storage on this computer.";
                $("#ak-ok").hidden = false;
                flash(k.label + " removed", 3000);
                if (settingsHooks.onKeysChanged) void settingsHooks.onKeysChanged();
              } catch (err) {
                $("#ak-err").textContent = /** @type {Error} */ (err).message;
              } finally {
                removeBtn.disabled = false;
                saveBtn.disabled = false;
              }
            },
          }, "Remove")
        : null;

      const form = h("form", {
        class: "ak-form",
        onsubmit: async (/** @type {Event} */ e) => {
          e.preventDefault();
          const value = input.value.trim();
          $("#ak-err").textContent = "";
          $("#ak-ok").hidden = true;
          if (!value) {
            $("#ak-err").textContent = "Paste an API key for " + k.label + " first.";
            input.focus();
            return;
          }
          saveBtn.disabled = true;
          if (removeBtn) removeBtn.disabled = true;
          try {
            const r = await api("POST", "/api/keys", { op: "set", id: k.id, value });
            input.value = "";
            if (S.state && r.voice) S.state.voice = r.voice;
            renderApiKeys(r.status);
            $("#ak-ok").textContent = k.label + " saved to secure storage on this computer (active immediately, no restart needed).";
            $("#ak-ok").hidden = false;
            flash(k.label + " saved securely", 3500);
            if (settingsHooks.onKeysChanged) void settingsHooks.onKeysChanged();
          } catch (err) {
            $("#ak-err").textContent = /** @type {Error} */ (err).message;
          } finally {
            saveBtn.disabled = false;
            if (removeBtn) removeBtn.disabled = false;
          }
        },
      }, input, saveBtn, removeBtn);

      const badgeCls = k.source === "vault" ? "ok" : k.source === "env" ? "busy" : "idle";
      const badgeText = k.source === "vault"
        ? "Saved · " + (k.maskedPreview || "••••")
        : k.source === "env"
          ? "Configured on this computer · " + (k.maskedPreview || "••••")
          : "Not set";

      return h("div", { class: "ak-card" },
        h("div", { class: "ak-head" },
          h("label", { for: inputId, class: "ak-name" }, k.label),
          h("span", { class: "badge " + badgeCls }, badgeText)),
        h("div", { class: "ak-meta" },
          h("span", { class: "ak-uses" }, "Powers: " + (k.usedBy || []).join(" · ")),
          k.helpUrl ? h("a", { href: k.helpUrl, target: "_blank", rel: "noopener noreferrer" }, "Get key ↗") : null),
        h("p", { class: "ak-desc" }, k.description),
        form);
    }),
  );
}

async function loadApiKeys() {
  const list = $("#ak-list");
  $("#ak-err").textContent = "";
  list.replaceChildren(h("p", { class: "small" }, "Checking saved keys…"));
  try {
    const data = await api("GET", "/api/keys");
    renderApiKeys(data);
  } catch (err) {
    list.replaceChildren();
    $("#ak-err").textContent = /** @type {Error} */ (err).message;
  }
}

export function openApiKeys() {
  menuClose($("#set-pop"));
  $("#ak-err").textContent = "";
  $("#ak-ok").hidden = true;
  $("#ak-ok").textContent = "";
  $("#keys-dlg").showModal();
  void loadApiKeys();
}

function wireApiKeys() {
  $("#set-keys").onclick = openApiKeys;
  $("#ak-close").onclick = () => $("#keys-dlg").close();
  // Never leave unsaved password input text in the DOM after closing the dialog.
  $("#keys-dlg").addEventListener("close", () => {
    document.querySelectorAll("#keys-dlg input[type='password']").forEach((el) => {
      /** @type {HTMLInputElement} */ (el).value = "";
    });
    document.querySelectorAll("#keys-dlg .ak-form button[type='submit'].primary").forEach((el) => {
      el.classList.remove("primary");
    });
  });
}

export function openCreds() {
  menuClose($("#set-pop"));
  $("#cr-err").textContent = "";
  $("#cr-ok").hidden = true;
  $("#cr-ok").textContent = "";
  $("#cr-token").value = "";
  $("#creds-dlg").showModal();
  $("#cr-token").focus();
}

function wireCredentials() {
  $("#set-creds").onclick = openCreds;
  $("#cr-close").onclick = () => $("#creds-dlg").close();
  document.querySelectorAll("#creds-dlg .cred-presets button").forEach((b) => {
    /** @type {HTMLButtonElement} */ (b).onclick = () => {
      $("#cr-host").value = /** @type {HTMLElement} */ (b).dataset.host || "";
      $("#cr-token").focus();
    };
  });
  $("#cr-form").onsubmit = async (/** @type {Event} */ e) => {
    e.preventDefault();
    const host = $("#cr-host").value.trim(), token = $("#cr-token").value.trim(), username = $("#cr-user").value.trim();
    $("#cr-err").textContent = "";
    $("#cr-ok").hidden = true;
    if (!host) { $("#cr-err").textContent = "Choose Overleaf or GitHub (or enter a server address)."; return; }
    if (!token) { $("#cr-err").textContent = "Paste your access token first."; return; }
    $("#cr-save").disabled = true;
    try {
      const r = await api("POST", "/api/credentials", { host, token, ...(username ? { username } : {}) });
      $("#cr-token").value = "";
      $("#cr-ok").textContent = r.message || "Sign-in saved.";
      $("#cr-ok").hidden = false;
      flash(r.persisted ? "Sign-in saved to your computer's keychain" : "Sign-in sent — your computer's keychain may need setup.", 4000);
    } catch (err) {
      $("#cr-err").textContent = /** @type {Error} */ (err).message;
    } finally {
      $("#cr-save").disabled = false;
    }
  };
}

async function loadDoctor() {
  const body = $("#doc-body");
  $("#doc-err").textContent = "";
  body.replaceChildren(h("p", { class: "small" }, "Checking LaTeX, syncing, and assistants…"));
  try {
    const r = await api("GET", "/api/doctor");
    const kids = [];
    const agents = Object.entries(r.agents || {});
    if (agents.length) {
      kids.push(h("div", { class: "doc-sec" }, "Assistants"));
      kids.push(h("ul", { class: "doc-list" }, ...agents.map(([, info]) => {
        const a = /** @type {any} */ (info);
        return h("li", { class: "doc-row" },
          h("span", { class: "doc-st " + (a.ok ? "ok" : "warn") }, a.ok ? "Ready" : "Needs setup"),
          h("span", { class: "doc-nm" }, a.label || ""),
          h("span", { class: "doc-dt" }, a.ok ? "Ready" : a.error || "Not available"));
      })));
    }
    const checks = Array.isArray(r.checks) ? r.checks : [];
    const voiceMap = (r.voice && r.voice.providers) || {};
    const voiceRows = Object.values(voiceMap);
    if (voiceRows.length) {
      kids.push(h("div", { class: "doc-sec" }, "Voice mode"));
      kids.push(h("ul", { class: "doc-list" }, ...voiceRows.map((/** @type {any} */ v) => {
        const tech = [v.protocol, v.model].filter(Boolean).join(" · ");
        return h("li", { class: "doc-row" },
          h("span", { class: "doc-st " + (v.ok ? "ok" : "warn") }, v.ok ? "Ready" : "Optional"),
          h("span", { class: "doc-nm" }, v.label || v.id),
          h("span", { class: "doc-dt" }, ...(v.ok
            ? [
                v.protocol === "webrtc" ? "Live conversation" : "Speak & listen",
                tech
                  ? h("details", { class: "adv-section" },
                      h("summary", {}, "Technical details"),
                      h("span", {}, tech))
                  : null,
              ]
            : [v.error || "Optional — not configured"])));
      })));
    }
    if (checks.length) {
      kids.push(h("div", { class: "doc-sec" }, "PDF & Overleaf tools"));
      kids.push(h("ul", { class: "doc-list" }, ...checks.map((/** @type {any} */ c) =>
        h("li", { class: "doc-row" },
          h("span", { class: "doc-st " + c.status }, friendlyDoctorStatus(c.status)),
          h("span", { class: "doc-nm" }, c.name),
          h("span", { class: "doc-dt" }, c.detail)))));
    }
    const hints = Array.isArray(r.hints) ? r.hints : [];
    if (hints.length) {
      kids.push(h("div", { class: "doc-sec" }, "Hints"));
      kids.push(h("ul", { class: "doc-hints" }, ...hints.map((/** @type {string} */ x) => h("li", {}, x))));
    }
    body.replaceChildren(...(kids.length ? kids : [h("p", { class: "small" }, r.text || "No details reported.")]));
  } catch (err) {
    body.replaceChildren();
    $("#doc-err").textContent = /** @type {Error} */ (err).message;
  }
}

export function openDoctor() {
  menuClose($("#set-pop"));
  $("#doctor-dlg").showModal();
  void loadDoctor();
}

function wireDoctor() {
  $("#set-doctor").onclick = openDoctor;
  $("#doc-close").onclick = () => $("#doctor-dlg").close();
  $("#doc-refresh").onclick = () => { void loadDoctor(); };
}
