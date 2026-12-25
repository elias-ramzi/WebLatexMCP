// @ts-check
// Command Palette (Ctrl/Cmd+K) & centralized shortcut cheat sheet (?).
import { $, h, S } from "./dom.js";

/** @typedef {{ id: string, group: string, label: string, hint?: string, shortcut?: string, when?: () => boolean, run: () => any }} Command */

/** @type {Command[]} */
let commands = [];
/** @type {Array<{ keys: string, label: string }>} */
let shortcuts = [];
let activeIdx = 0;
/** @type {Command[]} */
let filtered = [];

const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
export const modLabel = (/** @type {string} */ k) =>
  k.replace(/Mod\+/g, isMac ? "⌘" : "Ctrl+").replace(/Alt\+/g, isMac ? "⌥" : "Alt+").replace(/Shift\+/g, isMac ? "⇧" : "Shift+");

/** @param {Command[]} cmds @param {Array<{ keys: string, label: string }>} sc */
export function registerPalette(cmds, sc) {
  commands = cmds;
  shortcuts = sc;
}

function allCommands() {
  const out = commands.filter((c) => !c.when || c.when());
  if (S.state && Array.isArray(S.state.papers)) {
    for (const p of S.state.papers) {
      const title = p.title || p.id;
      out.push({
        id: "paper:" + p.id,
        group: "Papers",
        label: title,
        hint: p.mode === "local" ? "on this computer" : "online",
        run: () => { location.hash = "#paper/" + encodeURIComponent(p.id); },
      });
    }
  }
  return out;
}

function score(/** @type {Command} */ c, /** @type {string} */ q) {
  if (!q) return 1;
  const hay = (c.group + " " + c.label + " " + (c.hint || "")).toLowerCase();
  const label = c.label.toLowerCase();
  if (label.startsWith(q)) return 4;
  if (label.includes(q)) return 3;
  if (hay.includes(q)) return 2;
  // subsequence fuzzy match
  let qi = 0;
  for (let i = 0; i < hay.length && qi < q.length; i++) if (hay[i] === q[qi]) qi++;
  return qi === q.length ? 1 : 0;
}

function renderList() {
  const list = $("#pal-list"), input = /** @type {HTMLInputElement} */ ($("#pal-input"));
  const q = input.value.trim().toLowerCase();
  filtered = allCommands()
    .map((c) => ({ c, s: score(c, q) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 60)
    .map((x) => x.c);
  if (activeIdx >= filtered.length) activeIdx = Math.max(0, filtered.length - 1);
  const countEl = $("#pal-count");
  if (countEl) {
    countEl.textContent = filtered.length
      ? filtered.length + (filtered.length === 1 ? " result" : " results")
      : "No matching results";
  }
  if (!filtered.length) {
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren(h("div", { class: "pal-empty" }, "No matching papers or actions."));
    return;
  }
  let lastGroup = "";
  /** @type {HTMLElement[]} */
  const els = [];
  filtered.forEach((c, i) => {
    if (!q && c.group !== lastGroup) {
      lastGroup = c.group;
      els.push(h("div", { class: "pal-group", role: "presentation" }, c.group));
    }
    const row = h("button", {
      type: "button",
      id: "pal-opt-" + i,
      class: "pal-item" + (i === activeIdx ? " on" : ""),
      role: "option",
      "aria-selected": String(i === activeIdx),
      onmouseenter: () => { activeIdx = i; highlight(); },
      onclick: () => runAt(i),
    },
    h("span", { class: "pal-lbl" }, c.label),
    c.hint ? h("span", { class: "pal-hint" }, c.hint) : null,
    c.shortcut ? h("kbd", { class: "pal-kbd" }, modLabel(c.shortcut)) : null);
    els.push(row);
  });
  list.replaceChildren(...els);
  input.setAttribute("aria-activedescendant", "pal-opt-" + activeIdx);
  const activeEl = list.querySelector(".pal-item.on");
  if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
}

function highlight() {
  const rows = $("#pal-list").querySelectorAll(".pal-item");
  rows.forEach((el, i) => {
    el.classList.toggle("on", i === activeIdx);
    el.setAttribute("aria-selected", String(i === activeIdx));
  });
  const input = /** @type {HTMLInputElement | null} */ ($("#pal-input"));
  if (input) {
    if (rows.length && activeIdx >= 0 && activeIdx < rows.length) {
      input.setAttribute("aria-activedescendant", "pal-opt-" + activeIdx);
    } else {
      input.removeAttribute("aria-activedescendant");
    }
  }
}

function runAt(/** @type {number} */ i) {
  const cmd = filtered[i];
  if (!cmd) return;
  closePalette();
  try { cmd.run(); } catch (e) { console.error(e); }
}

export function openPalette(/** @type {string} */ initial = "") {
  const dlg = $("#pal-dlg");
  if (!dlg) return;
  if (dlg.open) { closePalette(); return; }
  const input = /** @type {HTMLInputElement} */ ($("#pal-input"));
  input.value = initial;
  activeIdx = 0;
  renderList();
  dlg.showModal();
  input.setAttribute("aria-expanded", "true");
  input.focus();
  input.select();
}

export function closePalette() {
  const dlg = $("#pal-dlg");
  if (dlg && dlg.open) dlg.close();
  const input = /** @type {HTMLInputElement | null} */ ($("#pal-input"));
  input?.setAttribute("aria-expanded", "false");
  input?.removeAttribute("aria-activedescendant");
}

export function openShortcuts() {
  const dlg = $("#sc-dlg");
  if (!dlg) return;
  if (dlg.open) { dlg.close(); return; }
  const list = $("#sc-list");
  list.replaceChildren(
    ...shortcuts.flatMap((s) => [
      h("dt", {}, h("kbd", {}, modLabel(s.keys))),
      h("dd", {}, s.label),
    ]),
  );
  dlg.showModal();
}

export function wirePalette() {
  const dlg = $("#pal-dlg"), input = /** @type {HTMLInputElement | null} */ ($("#pal-input"));
  if (!dlg || !input) return;
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", "pal-list");
  input.setAttribute("aria-expanded", "false");
  dlg.addEventListener("close", () => {
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  });
  input.addEventListener("input", () => { activeIdx = 0; renderList(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); activeIdx = Math.min(filtered.length - 1, activeIdx + 1); highlight(); $("#pal-list").querySelector(".pal-item.on")?.scrollIntoView({ block: "nearest" }); }
    else if (e.key === "ArrowUp") { e.preventDefault(); activeIdx = Math.max(0, activeIdx - 1); highlight(); $("#pal-list").querySelector(".pal-item.on")?.scrollIntoView({ block: "nearest" }); }
    else if (e.key === "Enter") { e.preventDefault(); runAt(activeIdx); }
    else if (e.key === "Escape") { e.preventDefault(); closePalette(); }
  });
  dlg.addEventListener("click", (e) => { if (e.target === dlg) closePalette(); });
  const scClose = $("#sc-close");
  if (scClose) scClose.onclick = () => $("#sc-dlg").close();
  document.addEventListener("keydown", (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && !e.shiftKey && !e.altKey && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      openPalette();
      return;
    }
    if (!mod && !e.altKey && e.key === "?") {
      const t = /** @type {HTMLElement | null} */ (e.target);
      const typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || !!t.closest(".cm-editor"));
      if (!typing) { e.preventDefault(); openShortcuts(); }
    }
  });
  window.addEventListener("blur", () => {
    setTimeout(() => { if (dlg.open && document.activeElement === $("#tx-frame")) closePalette(); }, 0);
  });
}
