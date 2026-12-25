// @ts-check
// The page's own dialogs, copy buttons and tooltips, in place of the browser's: in the theme's
// colours. Ported from cc-servers' dialogs.js, names and behaviour kept.
import { h, topLayer } from "./dom.js";
import { CHECK_SVG } from "./md.js";

// A text's first paragraph is its heading, the rest under it. Each returns a promise: true/false for a
// question, the text typed (null when cancelled) for a prompt
const DLG_VERBS = ["Remove", "Delete", "Disconnect", "Reset", "Undo", "Discard", "Restore", "Create", "Ship", "Rename"];
const DANGER_VERBS = ["Delete", "Remove", "Disconnect", "Reset", "Undo", "Discard"];
const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
/** @param {any} o @returns {Promise<any>} */
export function uiDialog(o) {
  return new Promise((resolve) => {
    const [head, ...rest] = String(o.text || "").split("\n\n");
    const asks = o.input != null && !o.readonly;
    const input = o.input == null ? null : h("input", { type: "text", spellcheck: "false", class: "ui-dlg-in" });
    if (input) { input.value = o.input; input.readOnly = !!o.readonly; if (o.placeholder) input.placeholder = o.placeholder; }
    const ok = h("button", { type: "button", class: o.danger ? "danger-fill" : "primary" }, o.ok || "OK");
    const cancel = o.cancel === null ? null : h("button", { type: "button", class: "ghost" }, o.cancel || "Cancel");
    const dlg = h("dialog", { class: "ui-dlg" }, h("h3", {}, head),
      rest.length ? h("p", { class: "ui-dlg-text" }, rest.join("\n\n")) : null, input,
      h("div", { class: "dlg-buttons" }, cancel, ok));
    let done = false;
    const finish = (/** @type {boolean} */ yes) => {
      if (done) return;
      done = true;
      dlg.close();
      dlg.remove();
      resolve(asks ? (yes ? input.value : null) : yes);
    };
    ok.onclick = () => finish(true);
    if (cancel) cancel.onclick = () => finish(false);
    dlg.addEventListener("cancel", (/** @type {Event} */ e) => { e.preventDefault(); finish(false); });  // Esc
    // a click outside it cancels it, as the browser judges it (closedby): a click on its padding, or a selection
    // in its input that ends outside, does not
    dlg.setAttribute("closedby", "any");
    if (!("closedBy" in dlg)) {
      dlg.addEventListener("pointerdown", (/** @type {PointerEvent} */ e) => {
        const r = dlg.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) finish(false);
      });
    }
    if (input) {
      input.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
        if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); finish(true); }
      });
    }
    document.body.append(dlg);
    dlg.showModal();
    if (input) { input.focus(); input.select(); } else ok.focus();
  });
}
/** @param {string} text @param {any} [o] @returns {Promise<boolean>} */
export function uiConfirm(text, o) {
  const verb = String(text).trim().split(/\s/)[0].replace(/[?!.,…:]+$/, "");
  return uiDialog(Object.assign({ text, ok: DLG_VERBS.includes(verb) ? verb : "OK",
    danger: DANGER_VERBS.includes(verb) }, o));
}
/** @param {string} text @param {string} [value] @param {any} [o] @returns {Promise<string | null>} */
export function uiPrompt(text, value, o) { return uiDialog(Object.assign({ text, input: value || "" }, o)); }
/** The clipboard refused: the text, selected, to copy by hand. @param {string} what @param {string} text */
export function uiShowCopy(what, text) {
  return uiDialog({ text: what + "\n\nCopy it from here (" + (isMac ? "⌘C" : "Ctrl+C") + ").", input: text, readonly: true, ok: "Close",
    cancel: null });
}
/** @param {string} text @returns {Promise<void>} */
export function toClipboard(text) {
  return navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error("no clipboard"));
}
/**
 * Copies text and says so on the button itself: an icon button shows a tick in place of its icon, a word button
 * "✓ Copied", for 1.5 s; when the clipboard refuses, the text to copy by hand.
 * @param {any} btn @param {string} text @param {string} [what] its name in that dialog
 */
export function copyWithTick(btn, text, what) {
  return toClipboard(text).then(() => {
    if (btn._was === undefined) btn._was = btn.innerHTML;
    clearTimeout(btn._tick);
    btn.innerHTML = /<svg/.test(btn._was) ? CHECK_SVG : "✓ Copied";  // constant strings
    btn.classList.add("copied");
    btn._tick = setTimeout(() => {
      btn.innerHTML = btn._was; btn._was = undefined; btn.classList.remove("copied");
    }, 1500);
  }).catch(() => uiShowCopy(what || "Copy", text));
}

// The page's tooltips: an element's title shown in the theme's colours, not by the browser. While the pointer is
// on an element, its title and those of the elements around it wait in data-tipt (so the browser shows none of
// them, even once the page's own is hidden by a click or a key), and each comes back once the pointer has left
// its element. A title on several lines: its first line is a heading, the rest a muted description (as claude.ai's)
const tip = { /** @type {any} */ el: null, /** @type {any} */ timer: null, last: 0, /** @type {Set<any>} */ held: new Set() };
/** The titles of the element under the pointer and of those around it. @param {any} from */
function tipHold(from) {
  for (let x = from; x && x.nodeType === 1; x = x.parentElement) {
    if (!x.hasAttribute("title")) continue;
    x.dataset.tipt = x.getAttribute("title");
    x.removeAttribute("title");
    tip.held.add(x);
  }
}
/** The titles of the elements the pointer is no longer on. @param {any} over where it is now */
function tipGiveBack(over) {
  for (const x of [...tip.held]) {
    if (over && x.contains(over) && x.isConnected) continue;
    if (x.dataset.tipt != null && !x.hasAttribute("title")) x.setAttribute("title", x.dataset.tipt);
    delete x.dataset.tipt;
    tip.held.delete(x);
  }
}
function tipBox() {
  let box = document.getElementById("tip");
  if (!box) {
    box = h("div", { id: "tip", role: "tooltip", hidden: true });
    /** @type {HTMLElement} */ (box).setAttribute("popover", "hint");  // (a browser without hint popovers: a manual one)
    document.body.append(/** @type {HTMLElement} */ (box));
  }
  return /** @type {HTMLElement} */ (box);
}
function tipHide() {  // (its title, and those around it, wait till the pointer leaves: see tipGiveBack)
  clearTimeout(tip.timer);
  const box = document.getElementById("tip");
  if (box && !box.hidden) { topLayer(box, false); tip.last = Date.now(); }
}
function tipShow() {
  const el = tip.el;
  if (!el || !el.isConnected) { tip.el = null; tipHide(); return; }
  if (el.hasAttribute("title")) tipHold(el);  // (set again meanwhile)
  const text = (el.dataset.tipt || "").trim();
  if (!text) return;
  const [head, ...rest] = text.split("\n");
  const box = tipBox(), more = rest.join("\n").trim();
  box.className = more ? "two" : "";
  box.replaceChildren(h("div", { class: "tip-t" }, head), more ? h("div", { class: "tip-d" }, more) : "");
  topLayer(box, true);
  const r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
  const x = Math.min(Math.max(8, r.left + r.width / 2 - b.width / 2), innerWidth - b.width - 8);
  const below = r.bottom + 6 + b.height <= innerHeight - 4, above = r.top - 6 - b.height >= 4;
  const up = el.closest(".m-acts") ? above || !below : !below;  // under an answer: above its buttons, as claude.ai
  box.style.left = x + "px";
  box.style.top = (up ? Math.max(4, r.top - 6 - b.height) : r.bottom + 6) + "px";
}
document.addEventListener("mouseover", (e) => {
  const at = /** @type {Element} */ (e.target);
  tipGiveBack(at);
  const el = at.closest && at.closest("[title], [data-tipt]");
  tipHold(at);
  if (el === tip.el) return;
  tipHide();
  tip.el = null;
  if (!el || el.matches("iframe, svg *")) return;
  tip.el = el;
  tip.timer = setTimeout(tipShow, Date.now() - tip.last < 500 ? 0 : 450);  // the next one at once, as the browser
}, true);
document.addEventListener("mouseout", (e) => {
  if (e.relatedTarget) return;  // (on another element of the page: its mouseover does the rest)
  tipHide();  // out of the page
  tip.el = null;
  tipGiveBack(null);
}, true);
document.addEventListener("focusin", (e) => {
  const at = /** @type {Element} */ (e.target);
  if (!at || !at.closest) return;
  tipGiveBack(at);
  const el = at.closest("[title], [data-tipt]");
  if (!el || el.matches("iframe, svg *")) return;
  let focusVisible = true;
  try { focusVisible = at.matches(":focus-visible"); } catch { focusVisible = true; }
  if (!focusVisible) return;
  tipHold(at);
  if (el === tip.el) return;
  tipHide();
  tip.el = el;
  tip.timer = setTimeout(tipShow, Date.now() - tip.last < 500 ? 0 : 450);
}, true);
document.addEventListener("focusout", (e) => {
  const next = /** @type {Element | null} */ (e.relatedTarget);
  if (next && tip.el && tip.el.contains(next)) return;
  if (tip.el && !tip.el.matches?.(":hover")) {
    tipHide();
    tip.el = null;
    tipGiveBack(next);
  }
}, true);
["mousedown", "keydown", "wheel", "blur"].forEach((t) => addEventListener(t, () => tipHide(), true));
