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
  // the agent robot mark from ui/icon.svg without the braces, its eyes cut out via evenodd fill
  stop: '<svg class="crit" viewBox="11 7 26 27" aria-hidden="true">' +
    '<line x1="24" y1="13.2" x2="24" y2="17.5" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>' +
    '<circle cx="24" cy="11.6" r="2.5" fill="currentColor" stroke="none"/>' +
    '<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M19 17.5 H29 A6 6 0 0 1 35 23.5 V26.5 A6 6 0 0 1 29 32.5 H19 A6 6 0 0 1 13 26.5 V23.5 A6 6 0 0 1 19 17.5 Z M19.75 22.1 A1.55 1.55 0 0 1 21.3 23.65 V26.35 A1.55 1.55 0 0 1 18.2 26.35 V23.65 A1.55 1.55 0 0 1 19.75 22.1 Z M28.25 22.1 A1.55 1.55 0 0 1 29.8 23.65 V26.35 A1.55 1.55 0 0 1 26.7 26.35 V23.65 A1.55 1.55 0 0 1 28.25 22.1 Z"/></svg>',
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
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  slash: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/>' +
    '<path d="M14 8l-4 8"/></svg>',
  folder: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7A1.5 1.5 0 0 1 5 5.5h4.2l2 2.2H19A1.5 ' +
    '1.5 0 0 1 20.5 9.2V17A1.5 1.5 0 0 1 19 18.5H5A1.5 1.5 0 0 1 3.5 17z"/></svg>',
  tag: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 12.2V4.5a1 1 0 0 1 1-1h7.7l8.3 8.3a1.4 1.4 0 0 1 0 ' +
    '2l-6.7 6.7a1.4 1.4 0 0 1-2 0z"/><circle cx="8" cy="8" r="1.4"/></svg>',
  pen: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 19.5l1-4L16 5a2 2 0 0 1 3 3L8.5 18.5z"/>' +
    '<path d="M14 7l3 3"/></svg>',
  voice: '<svg viewBox="0 0 24 24" aria-hidden="true">' +
    '<path d="M4.5 12v4.5M8.7 9.2v10.1M12.9 12.6v3.3" stroke-linecap="round"/>' +
    '<path d="M16.8 3c.25 2.55 1.15 3.45 3.8 3.8-2.65.35-3.55 1.25-3.8 3.8-.25-2.55-1.15-3.45-3.8-3.8 2.65-.35 3.55-1.25 3.8-3.8z" fill="currentColor" stroke="none"/></svg>',
  mic: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/>' +
    '<path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6"/></svg>',
  micOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 9v2a3 3 0 0 0 5.1 2.1M15 9.3V6a3 3 0 0 0-5.4-1.8"/>' +
    '<path d="M5 11a7 7 0 0 0 11.4 5.4M19 11a7 7 0 0 1-.6 2.9M12 18v3M9 21h6M3 3l18 18"/></svg>',
  speaker: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4V5z"/>' +
    '<path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>',
  speakerOff: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4V5z"/>' +
    '<path d="M16 9l6 6M22 9l-6 6"/></svg>',
  tune: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 16a8 8 0 0 1 16 0"/><path d="M12 16l4-5"/>' +
    '<circle cx="12" cy="16" r="1.4"/></svg>',
  chevDown: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
  stopSpeak: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  expand: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>',
  collapse: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4.5 4.5"/></svg>',
  outline: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M8 12h12M8 18h12M4 12h.01M4 18h.01"/></svg>',
  book: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4.5A1.5 1.5 0 0 1 6.5 3H19v16H6.5A1.5 1.5 0 0 0 5 20.5z"/><path d="M5 20.5A1.5 1.5 0 0 0 6.5 22H19"/></svg>',
  download: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4v11m-4.5-4.5L12 15l4.5-4.5M5 19h14"/></svg>',
  more: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>',
  branch: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="5.5" r="2.2"/><circle cx="6" cy="18.5" r="2.2"/><circle cx="18" cy="7.5" r="2.2"/><path d="M6 7.7v8.6M18 9.7v1.3a4 4 0 0 1-4 4H6"/></svg>',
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

/** Calm plain-English message for a failed HTTP response. @param {number} status */
function httpErrorMessage(status) {
  if (status === 401 || status === 403) return "Access expired — please reopen the app link.";
  if (status === 404) return "That item could not be found.";
  if (status === 429) return "Too many requests — please wait a moment.";
  if (status >= 500) return "Something went wrong on the server. Please try again.";
  return "The request could not be completed. Please try again.";
}

/** @param {string} method @param {string} path @param {any} [body] @param {{ timeoutMs?: number, signal?: AbortSignal }} [extra] @returns {Promise<any>} */
export async function api(method, path, body, extra) {
  const timeoutMs = extra?.timeoutMs ?? (/\/api\/(compile|sync|push|register|doctor|voice|references)/.test(path) ? 180_000 : 30_000);
  const ctrl = new AbortController();
  const onOuterAbort = () => ctrl.abort(extra?.signal?.reason);
  if (extra?.signal) {
    if (extra.signal.aborted) ctrl.abort(extra.signal.reason);
    else extra.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = timeoutMs > 0 ? setTimeout(() => ctrl.abort(new DOMException("Request timed out.", "TimeoutError")), timeoutMs) : null;
  /** @type {RequestInit & { headers: Record<string, string> }} */
  const opts = { method, cache: "no-store", signal: ctrl.signal, headers: { "X-WLM-Token": TOKEN } };
  if (body !== undefined) { opts.headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(body); }
  try {
    const r = await fetch(path, opts);
    let data = null;
    try { data = await r.json(); } catch { data = null; }
    if (!r.ok) throw new Error((data && typeof data.error === "string" && data.error) || httpErrorMessage(r.status));
    return data;
  } catch (e) {
    if (
      e instanceof DOMException &&
      (e.name === "TimeoutError" || (e.name === "AbortError" && ctrl.signal.reason?.name === "TimeoutError"))
    ) {
      throw new Error("This is taking longer than expected. Please try again.", { cause: e });
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
    if (extra?.signal) extra.signal.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * Read an SSE response body and invoke `onEvent(eventName, dataStr)` for each complete event.
 * Handles split CRLF (`\r\n`) boundaries and comment keepalives cleanly.
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader
 * @param {(event: string, data: string) => void} onEvent
 * @param {() => boolean} [shouldStop]
 */
export async function readSseStream(reader, onEvent, shouldStop) {
  const decoder = new TextDecoder("utf-8");
  let buf = "";
  let trailingCr = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (shouldStop && shouldStop()) {
      reader.cancel().catch(() => {});
      return;
    }
    let chunk = decoder.decode(value, { stream: true });
    if (trailingCr) {
      chunk = chunk.startsWith("\n") ? chunk.slice(1) : chunk;
      trailingCr = false;
    }
    if (chunk.endsWith("\r")) {
      trailingCr = true;
      chunk = chunk.slice(0, -1) + "\n";
    }
    buf = (buf + chunk).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let eventName = "message";
      /** @type {string[]} */
      const dataLines = [];
      for (const line of block.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
      }
      if (dataLines.length) onEvent(eventName, dataLines.join("\n"));
    }
  }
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

const DEFAULT_MENU_SEL = "button:not([disabled]):not([hidden]), [role^='menuitem']:not([disabled]):not([hidden])";

/** @param {any} el @param {string} selector @returns {HTMLElement[]} */
function menuItems(el, selector) {
  if (!el) return [];
  return /** @type {HTMLElement[]} */ ([...el.querySelectorAll(selector)]).filter((item) => {
    if (item.hidden || item.hasAttribute("disabled") || item.getAttribute("aria-disabled") === "true") return false;
    if (item.closest("[hidden]")) return false;
    return item.offsetParent !== null || !item.hidden;
  });
}

/**
 * Focus the first visible enabled item inside a menu or popover.
 * @param {any} el
 * @param {string} [selector]
 * @returns {boolean}
 */
export function focusFirstMenuItem(el, selector = DEFAULT_MENU_SEL) {
  const first = menuItems(el, selector)[0];
  if (!first) return false;
  first.focus();
  return true;
}

/**
 * Return a roving-focus keydown handler for menus and popovers (ArrowDown, ArrowUp, Home, End, Escape).
 * @param {any} el
 * @param {{ selector?: string, onClose?: () => void, loop?: boolean }} [opts]
 * @returns {(e: KeyboardEvent) => void}
 */
export function menuKeys(el, { selector = DEFAULT_MENU_SEL, onClose, loop = true } = {}) {
  return (e) => {
    if (e.key === "Escape") {
      if (onClose) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const t = /** @type {HTMLElement | null} */ (e.target);
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable) && (e.key === "Home" || e.key === "End")) {
      return;
    }
    const items = menuItems(el, selector);
    if (!items.length) return;
    const cur = items.indexOf(/** @type {HTMLElement} */ (document.activeElement));
    let next = cur;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "ArrowDown") next = cur < 0 ? 0 : cur + 1 < items.length ? cur + 1 : loop ? 0 : items.length - 1;
    else if (e.key === "ArrowUp") next = cur < 0 ? items.length - 1 : cur - 1 >= 0 ? cur - 1 : loop ? items.length - 1 : 0;
    e.preventDefault();
    e.stopPropagation();
    items[next].focus();
  };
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
