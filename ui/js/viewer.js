// @ts-check
// The live PDF beside the chat: the server's own viewer (the `viewer` tool's page), framed, as
// cc-servers frames it in its LaTeX tab. The page's colours go to it as cc-servers sends them to
// its embedded apps (`cc-theme`), once it says it is ready.
import { $, h, api, flash, menuInit, menuOpen, menuClose, menuKeys, focusFirstMenuItem, ANCHORED } from "./dom.js";
import { chat, chatSay } from "./chat.js";
import { allCommentsMessage, openComments } from "./comments.js";
import { revealPane } from "./layout.js";
import { openSource } from "./source.js";

const view = {
  /** @type {string | null} */ paper: null,
  /** @type {string | null} */ url: null,
  gen: 0,
  slow: 0,
  what: "",
  /** @type {string | null} */ rootFile: null,
  /** @type {string | null} */ rootSource: null,
  /** @type {{ path: string }[]} */ texFiles: [],
};

/** Return the currently displayed root file name, or null if none.
 *  @returns {string | null} */
export function getCurrentRoot() {
  return view.rootFile;
}

/** What the Source tab does for the PDF (source.js sets them): open the line at a point, compile, root updates. */
export const viewerHooks = {
  /** @type {((at: { page: number, x: number, y: number }) => void) | null} */ source: null,
  /** @type {(() => void) | null} */ compile: null,
  /** @type {((rootFile: string | null, rootSource: string | null) => void) | null} */ rootChanged: null,
  /** @returns {string | null} */ rootFile: () => view.rootFile,
};

/** @param {string} label @param {string} title @param {boolean} interactive */
function setWhat(label, title, interactive) {
  const btn = $("#tx-what"), lbl = $("#tx-what-label"), chev = btn.querySelector(".tx-chev");
  lbl.textContent = label;
  btn.title = title;
  btn.disabled = !interactive;
  if (chev) chev.hidden = !interactive;
}

/** @param {any} r @param {string} paper */
function applyRoot(r, paper) {
  view.rootFile = typeof r.rootFile === "string" ? r.rootFile : null;
  view.rootSource = r.rootSource === "registered" || r.rootSource === "detected" ? r.rootSource : null;
  view.what = view.rootFile ? view.rootFile : paper;
  const srcNote = view.rootSource === "registered" ? " (chosen)" : view.rootSource === "detected" ? " (automatic)" : "";
  setWhat(
    view.what,
    "Main document: " + (view.rootFile || "automatic") + srcNote + " — click to change",
    true,
  );
  if (viewerHooks.rootChanged) viewerHooks.rootChanged(view.rootFile, view.rootSource);
}

function reloadFrame() {
  const f = $("#tx-frame");
  if (view.url) { f.src = "about:blank"; setTimeout(() => { f.src = view.url; waitReady(); }, 30); }
  else if (view.paper) showViewer(view.paper);
}

/** @param {string} path */
async function ask(path) {
  const r = await fetch(path, { cache: "no-store" });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const fallback = r.status === 404
      ? "That item isn't available yet."
      : r.status === 401 || r.status === 403
        ? "Please refresh the page and try again."
        : r.status >= 500
          ? "The app ran into a problem while loading this."
          : "Could not complete that request.";
    throw new Error(data.error || fallback);
  }
  return data;
}
/** @param {string} paper @param {{ page: number, x: number, y: number }} at @returns {Promise<{ file: string, line: number }>} */
export function sourceAt(paper, at) {
  return ask("/p/" + encodeURIComponent(paper) + "/synctex/edit?page=" + at.page + "&x=" + at.x + "&y=" + at.y);
}
/** Scroll the PDF to a source line, and mark it. @param {string} paper @param {string} file @param {number} line */
export async function showInPdf(paper, file, line) {
  const at = await ask("/p/" + encodeURIComponent(paper) + "/synctex/view?file=" + encodeURIComponent(file) + "&line=" + line);
  if (view.paper !== paper || !view.url) throw new Error("The PDF preview isn't open right now.");
  $("#tx-frame").contentWindow.postMessage({ type: "wlm-goto", page: at.page, rects: at.rects }, new URL(view.url).origin);
}

/** The viewer comes through this page's own port, but under the other name of this machine: the browser
 *  then keeps the two apart (another origin), and no script in the viewer can read this page's token. */
function viewerOrigin() {
  const other = location.hostname === "localhost" ? "127.0.0.1" : "localhost";
  return location.protocol + "//" + other + (location.port ? ":" + location.port : "");
}

/** @param {string} url */
function embedUrl(url) {
  const u = new URL(url);
  u.searchParams.set("embed", "1");
  return u.toString();
}

/** The viewer says when its page runs (wlm-ready). Silent for 10 s, it is said why that may be. */
function waitReady() {
  clearTimeout(view.slow);
  view.slow = window.setTimeout(() => {
    const label = "The PDF preview is taking longer than expected. Try refreshing, or check that the app is still running.";
    $("#tx-what-label").textContent = label;
    $("#tx-what").title = label;
  }, 10000);
}

function updateDownloadLink(paper) {
  const dl = $("#tx-download");
  if (!dl) return;
  const ctl = $("#tx-controls");
  if (ctl) ctl.hidden = true;
  if (!paper) {
    dl.setAttribute("aria-disabled", "true");
    dl.setAttribute("tabindex", "-1");
    dl.removeAttribute("href");
    return;
  }
  const base = (view.rootFile ? view.rootFile.replace(/\.tex$/i, "") : paper).split("/").pop() || paper;
  const filename = base.toLowerCase().endsWith(".pdf") ? base : base + ".pdf";
  dl.href = "/p/" + encodeURIComponent(paper) + "/pdf";
  dl.download = filename;
  dl.title = "Download " + filename;
  dl.setAttribute("aria-label", "Download " + filename);
  dl.removeAttribute("aria-disabled");
  dl.removeAttribute("tabindex");
}

/** @param {string | null} paper */
export async function showViewer(paper) {
  const gen = ++view.gen;
  view.paper = paper;
  view.texFiles = [];
  menuClose($("#tx-root-menu"));
  menuClose($("#tx-more-menu"));
  const frame = $("#tx-frame"), none = $("#tx-none");
  clearTimeout(view.slow);
  const ctl = $("#tx-controls");
  if (ctl) ctl.hidden = true;
  if (!paper) {
    frame.hidden = true;
    frame.removeAttribute("src");
    view.url = null;
    view.rootFile = null;
    view.rootSource = null;
    view.what = "";
    setWhat("", "", false);
    updateDownloadLink(null);
    if (viewerHooks.rootChanged) viewerHooks.rootChanged(null, null);
    return;
  }
  setWhat("Loading PDF…", "", false);
  updateDownloadLink(null);
  try {
    const r = await api("GET", "/api/viewer?paper=" + encodeURIComponent(paper));
    if (gen !== view.gen) return;
    const open = viewerOrigin() + r.path, url = embedUrl(open);
    applyRoot(r, paper);
    updateDownloadLink(paper);
    $("#tx-open").href = open;
    none.hidden = true;
    frame.hidden = false;
    if (view.url !== url) { view.url = url; frame.src = url; waitReady(); }
  } catch (e) {
    if (gen !== view.gen) return;
    frame.hidden = true;
    view.url = null;
    view.rootFile = null;
    view.rootSource = null;
    view.what = "";
    setWhat("", "", false);
    updateDownloadLink(null);
    if (viewerHooks.rootChanged) viewerHooks.rootChanged(null, null);
    none.hidden = false;
    none.replaceChildren(h("b", {}, "PDF preview unavailable. "), /** @type {Error} */ (e).message);
  }
}

/** Persist a new root file for the current paper, then reload the PDF viewer to follow it.
 *  @param {string | null} nextRoot */
async function pickRoot(nextRoot) {
  const paper = view.paper, gen = view.gen;
  if (!paper) return;
  const menu = $("#tx-root-menu");
  menuClose(menu);
  if (nextRoot !== null && nextRoot === view.rootFile && view.rootSource === "registered") return;
  if (nextRoot === null && view.rootSource !== "registered") return;
  try {
    const r = await api("POST", "/api/root", { paper, rootFile: nextRoot });
    if (gen !== view.gen || paper !== view.paper) return;
    const open = viewerOrigin() + r.path, url = embedUrl(open);
    applyRoot(r, paper);
    updateDownloadLink(paper);
    $("#tx-open").href = open;
    $("#tx-none").hidden = true;
    $("#tx-frame").hidden = false;
    view.url = url;
    reloadFrame();
    flash(nextRoot === null
      ? "Main document will be chosen automatically" + (view.rootFile ? " (" + view.rootFile + ")." : ".")
      : "Main document set to " + (view.rootFile || nextRoot) + " — click Recompile to refresh.", 4000);
  } catch (e) {
    if (gen === view.gen) flash("Could not change main document: " + /** @type {Error} */ (e).message, 8000);
  }
}

/** Keep the non-anchored popover fallback tethered under its trigger and inside the viewport. */
function placeRootMenu() {
  if (ANCHORED) return;
  const btn = $("#tx-what"), m = $("#tx-root-menu");
  const r = btn.getBoundingClientRect(), w = m.offsetWidth || 320, hgt = m.offsetHeight || 220;
  const left = Math.max(8, Math.min(innerWidth - w - 8, r.left));
  const below = r.bottom + 4;
  const top = below + hgt <= innerHeight - 8 ? below : Math.max(8, r.top - hgt - 4);
  m.style.left = left + "px";
  m.style.top = top + "px";
}

function rootMenu() {
  const paper = view.paper, btn = $("#tx-what"), m = $("#tx-root-menu"), q = $("#tx-root-find"), ul = $("#tx-root-list");
  if (!paper || btn.disabled) return;
  if (m.matches(":popover-open")) { menuClose(m); return; }
  let loading = true;
  let showAll = false;
  let otherRootCount = 0;
  let listNote = "";
  /** @type {{ path: string }[]} */
  let shownFiles = [];
  const gen = view.gen;
  let reqGen = 0;
  const loadList = () => {
    const myReq = ++reqGen;
    loading = true;
    listNote = "";
    draw();
    const filter = showAll ? "tex" : "roots";
    api("GET", "/api/files?paper=" + encodeURIComponent(paper) + "&filter=" + filter).then((r) => {
      if (gen !== view.gen || paper !== view.paper || myReq !== reqGen) return;
      loading = false;
      shownFiles = Array.isArray(r.files) ? r.files : [];
      view.texFiles = shownFiles;
      otherRootCount = typeof r.otherRootCount === "number" ? r.otherRootCount : 0;
      listNote = typeof r.note === "string" ? r.note : "";
      draw();
      placeRootMenu();
    }, (e) => {
      if (gen !== view.gen || paper !== view.paper || myReq !== reqGen) return;
      loading = false;
      ul.replaceChildren(h("div", { class: "small" }, /** @type {Error} */ (e).message));
    });
  };
  const draw = () => {
    const want = q.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const list = [...shownFiles];
    // Keep the currently active root visible even if it lives in a subfolder or lacks \documentclass.
    if (view.rootFile && !loading && !list.some((f) => f.path === view.rootFile)) {
      list.unshift({ path: view.rootFile });
    }
    const hits = list.filter((f) => want.every((w) => f.path.toLowerCase().includes(w)));
    const emptyMsg = list.length
      ? (showAll ? "No matching text file." : "No matching main document.")
      : loading
        ? "Loading…"
        : (showAll ? "No text files found." : "No main document in the top folder.");
    /** @type {any[]} */
    const rows = hits.length ? hits.map((f) => {
      const active = f.path === view.rootFile;
      return h("button", {
        type: "button",
        role: "menuitem",
        class: active ? "on" : "",
        onclick: () => pickRoot(f.path),
      }, h("span", { class: "ck", "aria-hidden": "true" }, active ? "✓" : ""), h("span", { class: "nm" }, f.path));
    }) : [h("div", { class: "small" }, emptyMsg)];
    if (listNote) rows.push(h("div", { class: "small" }, listNote));
    if (!showAll && !loading && otherRootCount > 0) {
      rows.push(h("div", { class: "small" }, otherRootCount + " other file" + (otherRootCount === 1 ? "" : "s") + " hidden (not standalone documents)."));
    }
    rows.push(h("hr", { "aria-hidden": "true" }));
    rows.push(h("button", {
      type: "button",
      role: "menuitem",
      class: "tx-auto",
      onclick: () => { showAll = !showAll; q.focus(); loadList(); },
    }, h("span", { class: "ck", "aria-hidden": "true" }, ""),
    h("span", { class: "nm" }, showAll ? "Show main documents only" : "Show all text files…")));
    if (view.rootSource === "registered") {
      rows.push(h("button", {
        type: "button",
        role: "menuitem",
        class: "tx-auto",
        onclick: () => pickRoot(null),
      }, h("span", { class: "ck", "aria-hidden": "true" }, ""), h("span", { class: "nm" }, "Choose main document automatically")));
    }
    ul.replaceChildren(...rows);
  };
  const focusable = () => [...ul.querySelectorAll("button")];
  q.value = "";
  q.oninput = draw;
  q.onkeydown = (/** @type {KeyboardEvent} */ e) => {
    const items = focusable();
    if (e.key === "Enter" && items.length) { e.preventDefault(); items[0].click(); }
    else if (e.key === "ArrowDown" && items.length) { e.preventDefault(); items[0].focus(); }
    else if (e.key === "End" && items.length) { e.preventDefault(); items[items.length - 1].focus(); }
  };
  ul.onkeydown = (/** @type {KeyboardEvent} */ e) => {
    const items = focusable();
    const i = items.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
    if (i < 0) return;
    if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (i === 0) q.focus(); else items[i - 1].focus();
    } else if (e.key === "Home") { e.preventDefault(); items[0].focus(); }
    else if (e.key === "End") { e.preventDefault(); items[items.length - 1].focus(); }
  };
  menuOpen(m, btn, "--tx-root");
  placeRootMenu();
  q.focus();
  loadList();
}

/** The page's colours, as cc-servers sends them to the apps it frames (its jobsTheme). */
export function sendTheme() {
  const frame = $("#tx-frame");
  if (!frame || !frame.contentWindow || !view.url) return;
  // each token as the page shows it (a token may be a light-dark() pair: its color in use), as #rrggbb
  const probe = h("span", { hidden: true });
  document.body.append(probe);
  const v = (/** @type {string} */ k) => {
    probe.style.color = "var(--" + k + ")";
    const c = (getComputedStyle(probe).color.match(/[\d.]+/g) || []).slice(0, 3).map(Number);
    return c.length === 3 ? "#" + c.map((x) => Math.round(x).toString(16).padStart(2, "0")).join("") : "";
  };
  const bg = v("bg"), m = bg.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i);
  const light = m ? (0.2126 * parseInt(m[1], 16) + 0.7152 * parseInt(m[2], 16) + 0.0722 * parseInt(m[3], 16)) > 140
    : !matchMedia("(prefers-color-scheme: dark)").matches;
  const vars = {
    bg,
    panel: v("card"),
    text: v("fg"),
    muted: v("muted"),
    line: v("line"),
    accent: v("accent"),
    "accent-fg": v("accent-fg"),
    "accent-fill": v("accent-fill"),
    "accent-text": v("accent-text"),
    "accent-soft": v("soft"),
    run: v("ok"),
    pend: v("warn"),
    bad: v("bad"),
    "bad-fill": v("bad-fill"),
    ok: v("ok"),
    bar: v("soft"),
    annotate: v("annotate"),
    "annotate-bg": v("annotate-bg"),
    comment: v("comment"),
    "comment-bg": v("comment-bg"),
  };
  probe.remove();
  frame.contentWindow.postMessage({ type: "cc-theme", vars, scheme: light ? "light" : "dark" }, new URL(view.url).origin);
}

/** The viewer asks to send comments. The host reads stored notes and builds the agent message.
 *  @param {any} m */
async function sendComments(m) {
  const frame = $("#tx-frame"), paper = view.paper, url = view.url, to = new URL(url || location.href).origin;
  const answer = (/** @type {object} */ a) => view.url === url && frame.contentWindow && frame.contentWindow.postMessage(
    { type: "wlm-sent", ...a }, to);
  try {
    if (!paper || chat.paper !== paper) throw new Error("This paper's chat isn't open.");
    const doc = typeof m.document === "string" ? m.document : null;
    const r = await fetch("/p/" + encodeURIComponent(paper) + (doc ? "/doc/comments?path=" + encodeURIComponent(doc) : "/comments"),
      { cache: "no-store" });
    if (!r.ok) throw new Error("Couldn't read the comments.");
    const comments = openComments(await r.json());
    if (!comments.length) throw new Error("No open comments.");
    if (chat.paper !== paper || view.url !== url) throw new Error("This document's chat is no longer open.");
    await chatSay(allCommentsMessage(comments, doc));
    answer({ ids: comments.map((c) => c.id), ok: true });
  } catch (e) { answer({ ok: false, error: /** @type {Error} */ (e).message }); }
}

/** Send a merged-toolbar command to the embedded viewer iframe. @param {string} cmd @param {any} [value] */
function sendCmd(cmd, value) {
  const frame = $("#tx-frame");
  if (!frame || !frame.contentWindow || !view.url) return;
  frame.contentWindow.postMessage({ type: "wlm-cmd", cmd, value }, new URL(view.url).origin);
}

/** Reflect live state reported by the embedded PDF viewer in the merged host toolbar. @param {any} d */
function applyPdfState(d) {
  const ctl = $("#tx-controls");
  if (ctl) ctl.hidden = false;
  const dot = $("#tx-dot");
  if (dot && typeof d.dot === "string" && /^#[0-9a-fA-F]{3,8}$/.test(d.dot)) {
    dot.style.background = d.dot;
  }
  const outlineBtn = $("#tx-outline");
  if (outlineBtn) {
    const on = !!d.outlineOpen;
    outlineBtn.classList.toggle("on", on);
    outlineBtn.setAttribute("aria-expanded", String(on));
  }
  const findBtn = $("#tx-find");
  if (findBtn) {
    const on = !!d.findOpen;
    findBtn.classList.toggle("on", on);
    findBtn.setAttribute("aria-expanded", String(on));
  }
  const cBtn = $("#tx-comments"), cCount = $("#tx-ccount");
  const n = Number.isFinite(d.comments) ? Math.max(0, Math.trunc(d.comments)) : 0;
  if (cCount) cCount.textContent = String(n);
  if (cBtn) {
    cBtn.classList.toggle("has-comments", n > 0);
    cBtn.classList.toggle("on", !!d.commentsOpen);
    cBtn.setAttribute("aria-expanded", String(!!d.commentsOpen));
    cBtn.setAttribute("aria-label", "Annotations, " + n);
  }
  const sBtn = $("#tx-shared"), sCount = $("#tx-scount");
  const sn = Number.isFinite(d.sharedComments) ? Math.max(0, Math.trunc(d.sharedComments)) : 0;
  if (sCount) sCount.textContent = String(sn);
  if (sBtn) {
    sBtn.classList.toggle("has-comments", sn > 0);
    sBtn.classList.toggle("on", !!d.sharedOpen);
    sBtn.setAttribute("aria-expanded", String(!!d.sharedOpen));
    sBtn.setAttribute("aria-label", "Shared comments, " + sn);
  }
  const sendBtn = $("#tx-send");
  if (sendBtn) sendBtn.disabled = !d.canSend;
  const pageIn = /** @type {HTMLInputElement | null} */ ($("#tx-page")), totalEl = $("#tx-total");
  const total = Number.isFinite(d.total) ? Math.max(0, Math.trunc(d.total)) : 0;
  if (pageIn && totalEl) {
    if (!total) {
      pageIn.value = "";
      pageIn.disabled = true;
      totalEl.textContent = "/ —";
    } else {
      pageIn.disabled = false;
      pageIn.max = String(total);
      if (document.activeElement !== pageIn && Number.isFinite(d.page) && d.page > 0) {
        pageIn.value = String(Math.trunc(d.page));
      }
      totalEl.textContent = "/ " + total;
    }
  }
  const zlvl = $("#tx-zlvl");
  if (zlvl) zlvl.textContent = Number.isFinite(d.zoom) && d.zoom > 0 ? Math.round(d.zoom) + "%" : "—";
}

/** Tell the embedded viewer what this host supports (agent + source jumps + merged toolbar). */
function sendHost() {
  const frame = $("#tx-frame");
  if (!frame || !frame.contentWindow || !view.url) return;
  frame.contentWindow.postMessage({ type: "wlm-host", claude: true, source: true, mergedBar: true }, new URL(view.url).origin);
}

export function wireViewer() {
  window.addEventListener("message", (e) => {
    const frame = $("#tx-frame");
    if (frame && e.source === frame.contentWindow && view.url && e.origin === new URL(view.url).origin &&
        e.data && e.data.type === "wlm-send") { sendComments(e.data); return; }
    if (frame && e.source === frame.contentWindow && view.url && e.origin === new URL(view.url).origin && e.data) {
      const { type, page, x, y, file, line } = e.data;
      if (type === "wlm-source" && viewerHooks.source && [page, x, y].every(Number.isFinite)) viewerHooks.source({ page, x, y });
      if (type === "wlm-open-source" && typeof file === "string" && file && Number.isInteger(line) && line > 0) {
        revealPane("latex");
        openSource(file, line);
      }
      if (type === "wlm-compile" && viewerHooks.compile) viewerHooks.compile();
      if (type === "wlm-state") applyPdfState(e.data);
    }
    if (frame && e.source === frame.contentWindow && e.data &&
        (e.data.type === "wlm-ready" || e.data.type === "jz-ready")) {
      clearTimeout(view.slow);
      if (view.url) $("#tx-what-label").textContent = view.what;
      sendTheme();
      sendHost();
    }
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => setTimeout(sendTheme, 50));
  const menu = $("#tx-root-menu"), btn = $("#tx-what");
  menuInit(menu, () => { btn.setAttribute("aria-expanded", "false"); });
  menu.addEventListener("toggle", (/** @type {any} */ e) => {
    btn.setAttribute("aria-expanded", e.newState === "open" ? "true" : "false");
  });
  btn.onclick = rootMenu;
  btn.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (e.key === "ArrowDown" && !menu.matches(":popover-open")) { e.preventDefault(); rootMenu(); }
  });
  const moreBtn = $("#tx-more"), moreMenu = $("#tx-more-menu");
  const placeMoreMenu = () => {
    if (ANCHORED) return;
    const r = moreBtn.getBoundingClientRect(), w = moreMenu.offsetWidth || 180, hgt = moreMenu.offsetHeight || 88;
    moreMenu.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + "px";
    const below = r.bottom + 4;
    moreMenu.style.top = (below + hgt > innerHeight - 8 ? Math.max(8, r.top - hgt - 4) : below) + "px";
  };
  const moreItemSel = "button:not([disabled]):not([hidden]), a[href]:not([hidden])";
  menuInit(moreMenu, () => { moreBtn.setAttribute("aria-expanded", "false"); });
  moreMenu.addEventListener("toggle", (/** @type {any} */ e) => {
    moreBtn.setAttribute("aria-expanded", e.newState === "open" ? "true" : "false");
  });
  moreMenu.addEventListener("keydown", menuKeys(moreMenu, {
    selector: moreItemSel,
    onClose: () => { menuClose(moreMenu); moreBtn.focus(); },
  }));
  const openMoreMenu = (/** @type {boolean} */ viaKeyboard) => {
    menuOpen(moreMenu, moreBtn, "--tx-more");
    moreBtn.setAttribute("aria-expanded", "true");
    placeMoreMenu();
    if (viaKeyboard) focusFirstMenuItem(moreMenu, moreItemSel);
  };
  moreBtn.onclick = (/** @type {MouseEvent} */ e) => {
    if (moreMenu.matches(":popover-open")) { menuClose(moreMenu); return; }
    openMoreMenu(e.detail === 0);
  };
  moreBtn.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (e.key === "ArrowDown" && !moreMenu.matches(":popover-open")) {
      e.preventDefault();
      openMoreMenu(true);
    }
  });
  $("#tx-reload").onclick = () => { menuClose(moreMenu); reloadFrame(); };
  $("#tx-open").addEventListener("click", () => { menuClose(moreMenu); });
  const ctlOutline = $("#tx-outline"), ctlFind = $("#tx-find"), ctlComments = $("#tx-comments"), ctlShared = $("#tx-shared"), ctlSend = $("#tx-send");
  if (ctlOutline) ctlOutline.onclick = () => sendCmd("outline");
  if (ctlFind) ctlFind.onclick = () => sendCmd("find");
  if (ctlComments) ctlComments.onclick = () => {
    const next = !ctlComments.classList.contains("on");
    ctlComments.classList.toggle("on", next);
    ctlComments.setAttribute("aria-expanded", String(next));
    if (next && ctlShared) {
      ctlShared.classList.remove("on");
      ctlShared.setAttribute("aria-expanded", "false");
    }
    sendCmd("comments");
  };
  if (ctlShared) ctlShared.onclick = () => {
    const next = !ctlShared.classList.contains("on");
    ctlShared.classList.toggle("on", next);
    ctlShared.setAttribute("aria-expanded", String(next));
    if (next && ctlComments) {
      ctlComments.classList.remove("on");
      ctlComments.setAttribute("aria-expanded", "false");
    }
    sendCmd("sharedComments");
  };
  if (ctlSend) ctlSend.onclick = () => sendCmd("send");
  const ctlZout = $("#tx-zout"), ctlZin = $("#tx-zin"), ctlFit = $("#tx-fit");
  if (ctlZout) ctlZout.onclick = () => sendCmd("zoomOut");
  if (ctlZin) ctlZin.onclick = () => sendCmd("zoomIn");
  if (ctlFit) ctlFit.onclick = () => sendCmd("fit");
  const ctlPage = /** @type {HTMLInputElement | null} */ ($("#tx-page"));
  if (ctlPage) {
    const jump = () => {
      const n = Math.trunc(Number(ctlPage.value));
      if (Number.isFinite(n) && n > 0) sendCmd("page", n);
    };
    ctlPage.addEventListener("change", jump);
    ctlPage.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); jump(); ctlPage.blur(); }
      else if (e.key === "Escape") { e.preventDefault(); ctlPage.blur(); }
    });
    ctlPage.addEventListener("focus", () => ctlPage.select());
  }
}
