// @ts-check
// The live PDF beside the chat: the server's own viewer (the `viewer` tool's page), framed, as
// cc-servers frames it in its LaTeX tab. The page's colours go to it as cc-servers sends them to
// its embedded apps (`cc-theme`), once it says it is ready.
import { $, h, api, sideStore } from "./dom.js";
import { chat, chatSay } from "./chat.js";
import { commentsMessage, pickComments } from "./comments.js";

const view = { /** @type {string | null} */ paper: null, /** @type {string | null} */ url: null, gen: 0, slow: 0, what: "" };

/** What the Source tab does for the PDF (source.js sets them): open the line at a point, compile. */
export const viewerHooks = {
  /** @type {((at: { page: number, x: number, y: number }) => void) | null} */ source: null,
  /** @type {(() => void) | null} */ compile: null,
};

/** @param {string} path */
async function ask(path) {
  const r = await fetch(path, { cache: "no-store" });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "HTTP " + r.status);
  return data;
}
/** @param {string} paper @param {{ page: number, x: number, y: number }} at @returns {Promise<{ file: string, line: number }>} */
export function sourceAt(paper, at) {
  return ask("/p/" + encodeURIComponent(paper) + "/synctex/edit?page=" + at.page + "&x=" + at.x + "&y=" + at.y);
}
/** Scroll the PDF to a source line, and mark it. @param {string} paper @param {string} file @param {number} line */
export async function showInPdf(paper, file, line) {
  const at = await ask("/p/" + encodeURIComponent(paper) + "/synctex/view?file=" + encodeURIComponent(file) + "&line=" + line);
  if (view.paper !== paper || !view.url) throw new Error("the PDF is not shown");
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
    $("#tx-what").textContent = "No answer yet from " + new URL(view.url || location.href).host +
      ", where the PDF comes from: the browser has to reach both localhost and 127.0.0.1";
  }, 10000);
}

/** @param {string | null} paper */
export async function showViewer(paper) {
  const gen = ++view.gen;
  view.paper = paper;
  const frame = $("#tx-frame"), none = $("#tx-none");
  clearTimeout(view.slow);
  if (!paper) { frame.hidden = true; frame.removeAttribute("src"); view.url = null; return; }
  $("#tx-what").textContent = "Starting the viewer…";
  try {
    const r = await api("GET", "/api/viewer?paper=" + encodeURIComponent(paper));
    if (gen !== view.gen) return;
    const open = viewerOrigin() + r.path, url = embedUrl(open);
    view.what = r.rootFile ? r.rootFile : paper;
    $("#tx-what").textContent = view.what;
    $("#tx-what").title = "The viewer follows " + (r.rootFile || "the detected root file") + "; it reloads on each compile";
    $("#tx-open").href = open;
    none.hidden = true;
    frame.hidden = false;
    if (view.url !== url) { view.url = url; frame.src = url; waitReady(); }
  } catch (e) {
    if (gen !== view.gen) return;
    frame.hidden = true;
    view.url = null;
    $("#tx-what").textContent = "";
    none.hidden = false;
    none.replaceChildren(h("b", {}, "No viewer for this paper. "), /** @type {Error} */ (e).message);
  }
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
  const vars = { bg, panel: v("card"), text: v("fg"), muted: v("muted"), line: v("line"), accent: v("accent"),
    "accent-soft": v("soft"), run: v("ok"), pend: v("warn"), bad: v("bad"), ok: v("ok"), bar: v("soft") };
  probe.remove();
  frame.contentWindow.postMessage({ type: "cc-theme", vars, scheme: light ? "light" : "dark" }, new URL(view.url).origin);
}

/** A comment's Claude button was pressed in the viewer: it names comments, and this page reads them and words
 *  the message. A script in the viewer can then have a comment sent, but not say anything of its own.
 *  @param {any} m */
async function sendComments(m) {
  const frame = $("#tx-frame"), paper = view.paper, to = new URL(view.url || location.href).origin;
  const answer = (/** @type {object} */ a) => frame.contentWindow && frame.contentWindow.postMessage(
    { type: "wlm-sent", ids: m.ids, ...a }, to);
  try {
    if (!paper || chat.paper !== paper) throw new Error("this paper's chat is not open");
    const doc = typeof m.document === "string" ? m.document : null;
    const r = await fetch("/p/" + encodeURIComponent(paper) + (doc ? "/doc/comments?path=" + encodeURIComponent(doc) : "/comments"),
      { cache: "no-store" });
    if (!r.ok) throw new Error("the comments could not be read");
    const picked = pickComments(await r.json(), m.ids);
    if (!picked.length) throw new Error("no longer open");
    if (chat.paper !== paper) throw new Error("this paper's chat is not open");
    await chatSay(commentsMessage(picked, doc));
    answer({ ids: picked.map((c) => c.id), ok: true });
  } catch (e) { answer({ ok: false, error: /** @type {Error} */ (e).message }); }
}

export function wireViewer() {
  window.addEventListener("message", (e) => {
    const frame = $("#tx-frame");
    if (frame && e.source === frame.contentWindow && view.url && e.origin === new URL(view.url).origin &&
        e.data && e.data.type === "wlm-send") { sendComments(e.data); return; }
    if (frame && e.source === frame.contentWindow && view.url && e.origin === new URL(view.url).origin && e.data) {
      const { type, page, x, y } = e.data;
      if (type === "wlm-source" && viewerHooks.source && [page, x, y].every(Number.isFinite)) viewerHooks.source({ page, x, y });
      if (type === "wlm-compile" && viewerHooks.compile) viewerHooks.compile();
    }
    if (frame && e.source === frame.contentWindow && e.data &&
        (e.data.type === "wlm-ready" || e.data.type === "jz-ready")) {
      clearTimeout(view.slow);
      if (view.url) $("#tx-what").textContent = view.what;
      sendTheme();
      if (view.url) frame.contentWindow.postMessage({ type: "wlm-host", claude: true, source: !!viewerHooks.source }, new URL(view.url).origin);
    }
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => setTimeout(sendTheme, 50));
  $("#tx-reload").onclick = () => {
    const f = $("#tx-frame");
    if (view.url) { f.src = "about:blank"; setTimeout(() => { f.src = view.url; waitReady(); }, 30); }
    else if (view.paper) showViewer(view.paper);
  };
  const setLeft = (/** @type {boolean} */ on) => { document.body.classList.toggle("view-left", on); sideStore("view-left", on); };
  if (sideStore("view-left") === true) document.body.classList.add("view-left");
  $("#tx-swap").onclick = () => setLeft(!document.body.classList.contains("view-left"));
  const toggle = () => {
    document.body.classList.toggle("arts-on");
    sideStore("arts-off", !document.body.classList.contains("arts-on"));
  };
  if (sideStore("arts-off") === true) document.body.classList.remove("arts-on");
  $("#a-close").onclick = toggle;
  $("#c-arts-btn").onclick = toggle;
  document.addEventListener("keydown", (e) => {
    if (e.altKey && (e.key === "a" || e.key === "A")) { e.preventDefault(); toggle(); }
  });
}
