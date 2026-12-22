// @ts-check
// Settings (theme, font, text size) and the bars' widths, ported from cc-servers: the same
// themes, the same menus that open beside the settings, the same drag handles.
import { $, h, api, flash, sideStore, menuInit, menuOpen, menuClose, ANCHORED } from "./dom.js";
import { sendTheme } from "./viewer.js";

const THEMES = [["", "System", "#888", "#ccc", "#e07a55"], ["light", "Light", "#f5f6f8", "#ffffff", "#ba5737"],
  ["dark", "Dark", "#15171c", "#1e2128", "#e07a55"], ["claude-dark", "Claude dark", "#262624", "#1f1e1d", "#d97757"],
  ["claude-light", "Claude light", "#faf9f5", "#ffffff", "#ba5837"], ["claude-code", "Claude Code", "#191919",
    "#1f1f1f", "#d97757"], ["nord", "Nord", "#2e3440", "#3b4252", "#dba493"],
  ["solarized", "Solarized", "#fdf6e3", "#eee8d5", "#c24815"],
  ["midnight", "Midnight", "#000000", "#17171a", "#e07a55"]];
const FONTS = [["", "Claude", "claude.ai/code's sans (Anthropic Sans, else the system's)"], ["system", "System", ""],
  ["serif", "Serif", ""], ["mono", "Monospace", ""]];
const SIZES = [13, 14, 15, 16, 17, 18];

/** @param {string} t */
function applyTheme(t) {
  if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  sendTheme();  // the framed viewer follows
}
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
// each setting's choices open on the right while the pointer is over its row or them
/** @param {string} head @param {string} list */
function setSection(head, list) {
  const hd = $(head), ls = $(list);
  /** @type {any} */
  let timer = null;
  const open = (/** @type {boolean} */ o) => {
    clearTimeout(timer);
    if (o) ls.style.top = Math.max(0, hd.offsetTop - 7) + "px";
    ls.hidden = !o;
    if (o) {
      const over = ls.getBoundingClientRect().bottom - (window.innerHeight - 8);
      if (over > 0) ls.style.top = (hd.offsetTop - 7 - over) + "px";
    }
    hd.setAttribute("aria-expanded", o ? "true" : "false");
  };
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (!hd.matches(":hover") && !ls.matches(":hover") && !ls.contains(document.activeElement)) open(false);
    }, 200);
  };
  hd.addEventListener("mouseenter", () => open(true));
  ls.addEventListener("mouseenter", () => clearTimeout(timer));
  hd.addEventListener("mouseleave", later);
  ls.addEventListener("mouseleave", later);
  hd.onclick = () => open(ls.hidden);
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
    onmouseenter: () => preview(v) }, h("span", { class: "nm" }, label, sub ? h("span", { class: "small" },
    " · " + sub) : null), h("span", { class: "ck" }, v === cur ? "✓" : ""))));
  list.onmouseleave = restore;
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
  menuRows($("#set-size"), SIZES.map((v) => [v, v + " px", v === 16 ? "claude.ai's" : ""]), z, setSize, applySize,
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
    role: "menuitemradio", "data-v": id, onclick: () => setTheme(id), onmouseenter: () => applyTheme(id) },
  h("span", { class: "sw", style: id ? "background: linear-gradient(90deg, " + bg + " 50%, " + card + " 50%)"
    : "background: linear-gradient(90deg, #f5f6f8 50%, #15171c 50%)" }, h("i", { style: "background: " + acc })),
  h("span", { class: "nm" }, label), h("span", { class: "ck" }))));
  $("#set-theme").addEventListener("mouseleave", () => applyTheme(sideStore("theme") || ""));
  setSection("#set-theme-head", "#set-theme");
  setFont(sideStore("font") || "");
  setSize(sideStore("size") || 16);
  setSection("#set-font-head", "#set-font");
  setSection("#set-size-head", "#set-size");
  setTheme(sideStore("theme") || "");
  const pop = $("#set-pop"), btn = $("#set-btn");
  menuInit(pop, () => btn.setAttribute("aria-expanded", "false"));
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

  wireCredentials();
  wireDoctor();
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
    if (!host) { $("#cr-err").textContent = "Enter a host (for example git.overleaf.com)."; return; }
    if (!token) { $("#cr-err").textContent = "Paste a token first."; return; }
    $("#cr-save").disabled = true;
    try {
      const r = await api("POST", "/api/credentials", { host, token, ...(username ? { username } : {}) });
      $("#cr-token").value = "";
      $("#cr-ok").textContent = r.message || "Credential saved.";
      $("#cr-ok").hidden = false;
      flash(r.persisted ? "Credential saved to keychain" : "Credential sent (check helper status)", 4000);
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
  body.replaceChildren(h("p", { class: "small" }, "Checking toolchain and agents…"));
  try {
    const r = await api("GET", "/api/doctor");
    const kids = [];
    const agents = Object.entries(r.agents || {});
    if (agents.length) {
      kids.push(h("div", { class: "doc-sec" }, "Agents"));
      kids.push(h("ul", { class: "doc-list" }, ...agents.map(([, info]) => {
        const a = /** @type {any} */ (info);
        return h("li", { class: "doc-row" },
          h("span", { class: "doc-st " + (a.ok ? "ok" : "warn") }, a.ok ? "ok" : "off"),
          h("span", { class: "doc-nm" }, a.label || ""),
          h("span", { class: "doc-dt" }, a.ok ? "Ready" : a.error || "Unavailable"));
      })));
    }
    const checks = Array.isArray(r.checks) ? r.checks : [];
    if (checks.length) {
      kids.push(h("div", { class: "doc-sec" }, "LaTeX & Git toolchain"));
      kids.push(h("ul", { class: "doc-list" }, ...checks.map((/** @type {any} */ c) =>
        h("li", { class: "doc-row" },
          h("span", { class: "doc-st " + c.status }, c.status),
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
