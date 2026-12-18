// @ts-check
// Arrange the three permanent workspace elements without remounting the viewer or editor.
import { $, h, sideStore, menuInit, menuOpen, menuClose } from "./dom.js";

const PANES = { chat: ["Chat", "#c-main"], pdf: ["PDF", "#texv"], latex: ["LaTeX", "#srcv"] };
/** @typedef {keyof typeof PANES} Pane */
/** @typedef {{ order: Pane[], shape: string, widths: number[], heights: number[] }} Layout */
const SHAPES = [
  ["columns", "Side by side"], ["rows", "Stacked"],
  ["split-right", "Split right"], ["split-left", "Split left"],
  ["split-top", "Split top"], ["split-bottom", "Split bottom"],
];

/** @param {Pane[]} order @param {string} shape @returns {Pane[][]} */
function grid(order, shape) {
  const [a, b, c] = order;
  switch (shape) {
    case "rows": return order.map((pane) => [pane]);
    case "split-right": return [[a, b], [a, c]];
    case "split-left": return [[a, c], [b, c]];
    case "split-top": return [[a, b], [c, c]];
    case "split-bottom": return [[a, a], [b, c]];
    default: return [order];
  }
}

/** @param {number} count */
function shapes(count) { return SHAPES.slice(0, count === 3 ? 6 : count === 2 ? 2 : 1); }

/** @param {any} saved @param {number} count @returns {number[]} */
function sizes(saved, count) {
  return Array.isArray(saved) && saved.length === count && saved.every((n) => Number.isFinite(n) && n > 0)
    ? saved : Array(count).fill(1);
}

/** @returns {Layout} */
function restore() {
  const stored = sideStore("panel-layout");
  const order = stored?.order;
  if (Array.isArray(order) && order.length && order.every((p) => Object.hasOwn(PANES, p)) &&
      new Set(order).size === order.length && shapes(order.length).some(([s]) => s === stored.shape)) {
    const cells = grid(order, stored.shape);
    return { order, shape: stored.shape, widths: sizes(stored.widths, cells[0].length),
      heights: sizes(stored.heights, cells.length) };
  }
  /** @type {Pane[]} */
  const initial = ["chat"];
  if (sideStore("arts-off") !== true) initial.push(sideStore("rtab") === "src" ? "latex" : "pdf");
  if (sideStore("view-left") === true) initial.reverse();
  return { order: initial, shape: "columns", widths: sizes(null, initial.length), heights: [1] };
}

let layout = restore(), active = false;
const save = () => sideStore("panel-layout", layout);

/** @param {Pane} pane */
export function isPaneVisible(pane) { return active ? layout.order.includes(pane) : pane === "chat"; }

/** @param {Pane[]} order @param {string} shape @param {boolean} [resetSizes] */
function choose(order, shape, resetSizes = false) {
  if (resetSizes || order.length !== layout.order.length || shape !== layout.shape) {
    const cells = grid(order, shape);
    layout = { order, shape, widths: sizes(resetSizes ? null : layout.widths, cells[0].length),
      heights: sizes(resetSizes ? null : layout.heights, cells.length) };
  } else layout = { ...layout, order };
  save();
  render();
  if (!$("#layout-pop").hidden) renderMenu();
}

/** A jump from one pane to another reveals its destination beside the existing panes. @param {Pane} pane */
export function revealPane(pane) {
  if (!active || isPaneVisible(pane)) return;
  const order = [...layout.order, pane];
  choose(order, order.length === 3 && layout.shape === "columns" ? "split-right" : layout.shape);
}

/** @param {boolean} on */
export function setWorkspace(on) {
  active = on;
  $("#layout-btn").hidden = !on;
  if (!on) menuClose($("#layout-pop"));
  render();
}

/** @param {number[]} weights @param {boolean} columns */
function tracks(weights, columns) {
  const min = weights.length === 1 ? 0 : columns ? 230 : 190;
  return weights.map((weight) => "minmax(" + min + "px, " + weight + "fr)").join(" 6px ");
}

function applySizes() {
  const area = $("#work-area");
  area.style.gridTemplateColumns = tracks(active ? layout.widths : [1], true);
  area.style.gridTemplateRows = tracks(active ? layout.heights : [1], false);
}

/** Assign a rectangular pane to its grid cells, including any intervening divider tracks.
 * @param {HTMLElement} el @param {Pane[][]} cells @param {Pane} pane @param {boolean} dividers */
function place(el, cells, pane, dividers) {
  const rows = [], cols = [];
  for (let r = 0; r < cells.length; r++) {
    for (let c = 0; c < cells[r].length; c++) {
      if (cells[r][c] === pane) { rows.push(r); cols.push(c); }
    }
  }
  const step = dividers ? 2 : 1;
  el.style.gridRow = (step * Math.min(...rows) + 1) + " / " + (step * Math.max(...rows) + 2);
  el.style.gridColumn = (step * Math.min(...cols) + 1) + " / " + (step * Math.max(...cols) + 2);
}

function render() {
  /** @type {Pane[][]} */
  const cells = active ? grid(layout.order, layout.shape) : [["chat"]];
  const area = $("#work-area");
  applySizes();
  for (const pane of /** @type {Pane[]} */ (Object.keys(PANES))) {
    const el = $(PANES[pane][1]);
    el.hidden = !isPaneVisible(pane);
    if (!el.hidden) place(el, cells, pane, true);
  }
  area.querySelectorAll(".pane-divider").forEach((/** @type {HTMLElement} */ el) => el.remove());
  for (let r = 0; r < cells.length; r++) {
    for (let c = 0; c < cells[r].length; c++) {
      if (c + 1 < cells[r].length && cells[r][c] !== cells[r][c + 1]) area.append(divider(true, c, r));
      if (r + 1 < cells.length && cells[r][c] !== cells[r + 1][c]) area.append(divider(false, r, c));
    }
  }
  document.dispatchEvent(new Event("workspace-layout"));
}

/** @param {boolean} columns @param {number} index @param {number} cross */
function divider(columns, index, cross) {
  const el = h("div", { class: "pane-divider " + (columns ? "vertical" : "horizontal"), role: "separator",
    tabindex: "0", "aria-orientation": columns ? "vertical" : "horizontal",
    "aria-label": columns ? "Resize panel widths" : "Resize panel heights", title: "Drag to resize · double-click to reset" });
  el.style.gridColumn = String(columns ? 2 * index + 2 : 2 * cross + 1);
  el.style.gridRow = String(columns ? 2 * cross + 1 : 2 * index + 2);
  const key = columns ? "widths" : "heights";
  const measure = () => {
    const style = getComputedStyle($("#work-area"));
    return (columns ? style.gridTemplateColumns : style.gridTemplateRows).split(" ")
      .filter((_, i) => i % 2 === 0).map(parseFloat);
  };
  /** @param {number[]} start @param {number} delta */
  const resize = (start, delta) => {
    const min = columns ? 230 : 190;
    const total = start[index] + start[index + 1];
    if (total < 2 * min) return;
    const first = Math.max(min, Math.min(total - min, start[index] + delta));
    const next = [...start];
    next[index] = first;
    next[index + 1] = total - first;
    layout[key] = next;
    applySizes();
  };
  el.addEventListener("pointerdown", (/** @type {PointerEvent} */ e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    el.classList.add("on");
    document.body.classList.add("resizing");
    document.body.classList.toggle("resizing-rows", !columns);
    const start = measure(), origin = columns ? e.clientX : e.clientY;
    const move = (/** @type {PointerEvent} */ ev) => resize(start, (columns ? ev.clientX : ev.clientY) - origin);
    const end = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("lostpointercapture", end);
      el.classList.remove("on");
      document.body.classList.remove("resizing", "resizing-rows");
      save();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("lostpointercapture", end);
  });
  el.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    const delta = e.key === (columns ? "ArrowLeft" : "ArrowUp") ? -24
      : e.key === (columns ? "ArrowRight" : "ArrowDown") ? 24 : 0;
    if (!delta) return;
    e.preventDefault();
    resize(measure(), delta);
    save();
  });
  el.ondblclick = () => { layout[key] = sizes(null, layout[key].length); applySizes(); save(); };
  return el;
}

/** @param {Pane} pane */
function togglePane(pane) {
  const order = layout.order.includes(pane) ? layout.order.filter((p) => p !== pane) : [...layout.order, pane];
  if (!order.length) return;
  const shape = shapes(order.length).some(([s]) => s === layout.shape) ? layout.shape : "columns";
  choose(order, shape);
}

/** Close a document pane directly; if it was alone, return to the conversation. @param {Pane} pane */
export function closePane(pane) {
  if (!active || !isPaneVisible(pane)) return;
  if (layout.order.length === 1) choose(["chat"], "columns");
  else togglePane(pane);
  $("#layout-btn").focus();
}

function renderMenu() {
  const pop = $("#layout-pop");
  const focused = document.activeElement?.getAttribute("data-layout-control");
  const panels = h("div", { class: "layout-panels" }, Object.entries(PANES).map(([id, [label]]) => {
    const pane = /** @type {Pane} */ (id), selected = layout.order.includes(pane);
    return h("button", { type: "button", "aria-pressed": String(selected), disabled: selected && layout.order.length === 1,
      "data-layout-control": pane, onclick: () => togglePane(pane) }, label);
  }));
  const presets = h("div", { class: "layout-presets" }, shapes(layout.order.length).map(([shape, label]) => {
    const cells = grid(layout.order, shape);
    const preview = h("span", { class: "layout-preview", "aria-hidden": "true" });
    preview.style.gridTemplateColumns = "repeat(" + cells[0].length + ", 1fr)";
    preview.style.gridTemplateRows = "repeat(" + cells.length + ", 1fr)";
    for (const pane of layout.order) {
      const tile = h("span", { class: "layout-tile " + pane }, pane === "latex" ? "TeX" : PANES[pane][0]);
      place(tile, cells, pane, false);
      preview.append(tile);
    }
    return h("button", { type: "button", class: "layout-preset", "aria-pressed": String(shape === layout.shape),
      "data-layout-control": shape, onclick: () => choose(layout.order, shape) }, preview,
    layout.order.length === 1 ? "Full panel" : label);
  }));
  const order = h("div", { class: "layout-order" }, layout.order.map((pane, index) => {
    const select = h("select", { "aria-label": "Panel " + (index + 1), "data-layout-control": "order-" + index,
      onchange: () => {
        const next = [...layout.order], other = next.indexOf(select.value);
        [next[index], next[other]] = [next[other], next[index]];
        choose(next, layout.shape);
      } }, layout.order.map((p) => h("option", { value: p, selected: p === pane }, PANES[p][0])));
    return h("label", {}, h("span", {}, String(index + 1)), select);
  }));
  pop.replaceChildren(h("h2", {}, "Visible panels"), panels, h("h2", {}, "Arrangement"), presets,
    ...(layout.order.length > 1 ? [h("h2", {}, "Panel order"), order] : []),
    h("button", { type: "button", class: "ghost layout-reset", onclick: () => {
      layout.widths = sizes(null, layout.widths.length); layout.heights = sizes(null, layout.heights.length);
      applySizes(); save();
    } }, "Reset panel sizes"),
    h("div", { class: "layout-quick" },
      h("button", { type: "button", "data-layout-control": "default", title: "Chat on the left, PDF on the right",
        onclick: () => choose(["chat", "pdf"], "columns", true) }, "Default"),
      h("button", { type: "button", "data-layout-control": "overleaf", title: "LaTeX on the left, PDF on the right",
        onclick: () => choose(["latex", "pdf"], "columns", true) }, "Overleaf")));
  if (focused) pop.querySelector('[data-layout-control="' + focused + '"]')?.focus();
}

export function wireLayout() {
  const pop = $("#layout-pop"), btn = $("#layout-btn");
  $("#pdf-close").onclick = () => closePane("pdf");
  $("#latex-close").onclick = () => closePane("latex");
  menuInit(pop, () => btn.setAttribute("aria-expanded", "false"));
  // Native light dismissal is document-local; a press inside the embedded PDF does not
  // bubble to this page. Close on outside presses and on focus moving into that frame.
  document.addEventListener("pointerdown", (e) => {
    const target = /** @type {Node} */ (e.target);
    if (!pop.hidden && !pop.contains(target) && !btn.contains(target)) menuClose(pop);
  }, true);
  window.addEventListener("blur", () => {
    if (!pop.hidden) setTimeout(() => {
      if (!pop.hidden && document.activeElement === $("#tx-frame")) menuClose(pop);
    }, 0);
  });
  let wasOpen = false;
  btn.addEventListener("pointerdown", () => { wasOpen = !pop.hidden; });
  btn.onclick = (/** @type {MouseEvent} */ e) => {
    const close = !pop.hidden || (wasOpen && e.detail > 0);
    wasOpen = false;
    if (close) { menuClose(pop); return; }
    renderMenu();
    btn.focus({ preventScroll: true });
    const r = btn.getBoundingClientRect();
    pop.style.top = (r.bottom + 6) + "px";
    menuOpen(pop, btn);
    pop.style.left = Math.max(8, Math.min(r.right - pop.offsetWidth, innerWidth - pop.offsetWidth - 8)) + "px";
    btn.setAttribute("aria-expanded", "true");
  };
  document.addEventListener("keydown", (e) => {
    if (active && e.altKey && e.key.toLowerCase() === "a") { e.preventDefault(); btn.click(); }
  });
  setWorkspace(false);
}
