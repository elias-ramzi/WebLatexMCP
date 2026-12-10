// @ts-check
// The page's small helpers, ported from cc-servers (h, the icons, dot, api, flash): the same names
// and behaviour, so code moves between the two as is.

/** The page's token: in its address (`web-latex-mcp ui` prints it), sent with every call. */
export const TOKEN = new URLSearchParams(location.search).get("token") || "";

/** @param {string} s @returns {any} */
export const $ = (s) => document.querySelector(s);

/**
 * An element: `h("a", { class: "x", href, onclick }, ...children)`. Text children are text nodes,
 * never markup.
 * @param {string} tag @param {Record<string, any> | null} [props] @param {...any} kids
 * @returns {any}
 */
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

// Icons, as SVG (static markup: no data goes in)
/** @type {Record<string, string>} */
export const ICONS = {
  enter: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 5v7a3 3 0 0 1-3 3H6M10 11l-4 4 4 4"/></svg>',
  // the Claude Code creature (as the tab's icon), its eyes cut out: the orange button shows through them
  stop: '<svg class="crit" viewBox="0 -3 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M2 0h12v4h2v2h-2v2H2' +
    'V6H0V4h2zM4 2v2h1V2zM11 2v2h1V2zM3 8h1v2H3zM5 8h1v2H5zM10 8h1v2h-1zM12 8h1v2h-1z"/></svg>',
  sidebar: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2.5"/>' +
    '<path d="M9 5v14"/></svg>',
  gear: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 ' +
    '.3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 ' +
    '0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 ' +
    '2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9' +
    'a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1' +
    '.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  wrench: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0 5 5L20.5 12a5.5 5.5 0 0 1-7.2 ' +
    '1.6l-6.1 6.1a2 2 0 0 1-2.9-2.9l6.1-6.1A5.5 5.5 0 0 1 12 3.5l.7.8a4 4 0 0 0 2 2z"/></svg>',
  // Claude's spark, as in the viewer's Claude buttons
  spark: '<svg class="spark" viewBox="0 0 24 24" aria-hidden="true"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  slash: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/>' +
    '<path d="M14 8l-4 8"/></svg>',
  folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7A1.5 1.5 0 0 1 5 5.5h4.2l2 2.2H19A1.5 ' +
    '1.5 0 0 1 20.5 9.2V17A1.5 1.5 0 0 1 19 18.5H5A1.5 1.5 0 0 1 3.5 17z"/></svg>',
  tag: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 12.2V4.5a1 1 0 0 1 1-1h7.7l8.3 8.3a1.4 1.4 0 0 1 0 ' +
    '2l-6.7 6.7a1.4 1.4 0 0 1-2 0z"/><circle cx="8" cy="8" r="1.4"/></svg>',
  pen: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 19.5l1-4L16 5a2 2 0 0 1 3 3L8.5 18.5z"/>' +
    '<path d="M14 7l3 3"/></svg>',
};
export function fillIcons(root = document) {
  root.querySelectorAll("[data-icon]").forEach((el) => {
    const e = /** @type {HTMLElement} */ (el);
    e.innerHTML = ICONS[e.dataset.icon || ""] || "";
  });
}

// A status dot as SVG: crisp at any display scaling, where a CSS circle of 8 px lands between pixels.
const SVGNS = "http://www.w3.org/2000/svg";
/** @param {string} kind @param {boolean} [square] */
export function dot(kind, square) {
  const svg = document.createElementNS(SVGNS, "svg");
  svg.setAttribute("viewBox", "0 0 10 10");
  svg.setAttribute("class", "dot " + kind);
  svg.setAttribute("aria-hidden", "true");
  /** @param {string} tag @param {Record<string, any>} attrs */
  const add = (tag, attrs) => {
    const el = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  };
  if (kind === "waiting") add("circle", { cx: 5, cy: 5, r: 5, class: "halo" });
  if (square) add("rect", { x: 1.2, y: 1.2, width: 7.6, height: 7.6, rx: 2 });
  else if (kind === "busy") {  // a ring round a dot: busy is not idle by its color only
    add("circle", { cx: 5, cy: 5, r: 4.2, class: "ring" });
    add("circle", { cx: 5, cy: 5, r: 2 });
  } else add("circle", { cx: 5, cy: 5, r: kind === "waiting" ? 3.2 : 4 });
  return svg;
}

/** @param {string} method @param {string} path @param {any} [body] @returns {Promise<any>} */
export async function api(method, path, body) {
  /** @type {RequestInit & { headers: Record<string, string> }} */
  const opts = { method, cache: "no-store", headers: { "X-WLM-Token": TOKEN } };
  if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  const r = await fetch(path, opts);
  let data = null;
  try { data = await r.json(); } catch (e) { data = { error: "HTTP " + r.status }; }
  if (!r.ok || data.error) throw new Error(data.error || ("HTTP " + r.status));
  return data;
}

/**
 * The tooltip and the flash are popovers, shown in the top layer: above an open <dialog> too, which no z-index
 * reaches. `hidden` still says whether they show.
 * @param {any} el @param {boolean} on
 */
export function topLayer(el, on) {
  if (on) el.hidden = false;
  if (el.popover) {
    try { if (on) el.showPopover(); else el.hidePopover(); } catch (e) { /* already so, or out of the page */ }
  }
  if (!on) el.hidden = true;
}

// Menus are popovers placed by CSS anchors (app.css, the last rules); a browser without anchor positioning gets the
// coordinates the code computes. `hidden` follows each one. onClosed: what a menu closed by the browser leaves behind
export const ANCHORED = !!(window.CSS && CSS.supports("anchor-name: --a"));
/** @param {any} el @param {() => void} [onClosed] */
export function menuInit(el, onClosed) {
  el.setAttribute("popover", "auto");
  el.addEventListener("toggle", (/** @type {any} */ e) => {  // (a close then an open at once: this comes once it is open again)
    if (e.newState === "closed" && !el.matches(":popover-open")) {
      el.hidden = true;
      menuUnanchor(el);
      if (onClosed) onClosed();
    }
  });
}
/** @param {any} x */
function dropAnchor(x) { x.style.removeProperty("anchor-name"); delete x.dataset.anchored; }
// what a menu is anchored to keeps that name while it is open (and stays shown: a row's ⋯, shown on hover, would
// leave the menu anchored to nothing once the pointer is on the menu: app.css [data-anchored])
/** @param {any} el */
function menuUnanchor(el) {
  if (el._anchorName) document.querySelectorAll("[data-anchored='" + el._anchorName + "']").forEach(dropAnchor);
}
/**
 * @param {any} el @param {any} [source] the element it belongs to (its button, or the menu it opens from)
 * @param {string} [anchor] the CSS anchor name it is placed by, given to that element
 */
export function menuOpen(el, source, anchor) {
  if (anchor && source) {
    el._anchorName = anchor;
    document.querySelectorAll("[data-anchored='" + anchor + "']").forEach((x) => { if (x !== source) dropAnchor(x); });
    source.style.setProperty("anchor-name", anchor);
    source.dataset.anchored = anchor;
  }
  el.hidden = false;
  if (!el.matches(":popover-open")) el.showPopover(source ? { source } : undefined);
}
/** @param {any} el */
export function menuClose(el) {
  if (el.matches(":popover-open")) el.hidePopover();
  el.hidden = true;
  menuUnanchor(el);
}

/** A scroll the page makes itself: smooth, unless less motion is asked for. @returns {ScrollBehavior} */
export function smooth() { return matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth"; }

/** @type {any} */
let flashTimer = null;
/** @param {string} msg @param {number} [ms] */
export function flash(msg, ms) {
  const el = $("#flash");
  el.textContent = msg;
  topLayer(el, true);
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => topLayer(el, false), ms || 4000);
}

/** This browser's memory of the page (cc-servers' sideStore, under `wlm-side-`). */
export function sideStore(/** @type {string} */ key, /** @type {any} */ value) {
  try {
    if (value === undefined) return JSON.parse(localStorage.getItem("wlm-side-" + key) || "null");
    localStorage.setItem("wlm-side-" + key, JSON.stringify(value));
  } catch (e) { /* no storage: defaults */ }
  return null;
}

/** @param {string | number} t */
export function ago(t) {
  const d = new Date(t).getTime();
  if (isNaN(d)) return "";
  const s = Math.max(0, (Date.now() - d) / 1000);
  if (s < 45) return "just now";
  if (s < 90) return "a minute ago";
  if (s < 3600) return Math.round(s / 60) + " minutes ago";
  if (s < 5400) return "an hour ago";
  if (s < 86400) return Math.round(s / 3600) + " hours ago";
  if (s < 172800) return "yesterday";
  return Math.round(s / 86400) + " days ago";
}

/** @param {string} t */
export function when(t) {
  if (!t) return "";
  const d = new Date(t);
  return isNaN(d.getTime()) ? "" : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** A label's colour, the same each time (cc-servers' apHue). @param {string} s */
export function hue(s) {
  let x = 0;
  for (const c of s) x = (x * 31 + (c.codePointAt(0) || 0)) % 360;
  return x;
}

/** The app's shared state: what /api/state answered, and the paper open. */
export const S = {
  /** @type {any} */ state: null,
  /** @type {string | null} */ paper: null,
};
