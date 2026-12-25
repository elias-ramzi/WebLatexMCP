// @ts-check
// The side bar: the papers, in their groups (folders), each with its labels and the state of its
// Claude. Ported from cc-servers' session side bar (renderSide, sideBlock, sideRow, sortable,
// beginDrag): a group is what a project is there, a paper what a session is.
import { $, h, api, dot, flash, sideStore, hue, menuInit, menuOpen, menuClose, menuKeys, focusFirstMenuItem, ANCHORED, ICONS, S } from "./dom.js";
import { uiConfirm, uiPrompt, uiShowCopy, toClipboard, copyWithTick } from "./dialogs.js";
import { chat } from "./chat.js";

export const side = {
  /** @type {Set<string>} groups folded */ closed: new Set(),
  /** @type {string | null} the label the list is filtered on */ label: null,
  key: "",
  /** @type {any} */ drag: null,
  pressing: false,
  pendingRender: false,
  justDropped: false,
  /** @type {(id: string) => void} */ onOpen: () => {},
  /** @type {() => Promise<void>} */ refresh: async () => {},
  /** @type {(id: string, name: string) => void} */ resetPaper: null,
  /** @type {((p: any) => void) | null} */ openProjectSettings: null,
  /** @type {((id: string, name: string) => void) | null} */ openArchives: null,
};
(() => {
  const c = sideStore("closed");
  if (Array.isArray(c)) c.forEach((n) => side.closed.add(n));
  const savedLabel = sideStore("filter-label");
  if (typeof savedLabel === "string" && savedLabel) side.label = savedLabel;
  if (sideStore("off") === true) document.body.classList.add("side-off");
  syncSideExpanded();
})();

function syncSideExpanded() {
  const open = window.matchMedia("(max-width: 900px)").matches
    ? document.body.classList.contains("side-open")
    : !document.body.classList.contains("side-off");
  for (const sel of ["#s-fold", "#c-side-btn"]) {
    const btn = $(sel);
    if (btn) btn.setAttribute("aria-expanded", String(open));
  }
}

const NO_GROUP = "";
const STATUS_DOT = { off: "ended", idle: "idle", starting: "busy", working: "busy", waiting: "waiting" };
const STATUS_TEXT = { off: "no conversation running", idle: "idle", starting: "starting", working: "working", waiting: "waiting for you" };

/** @param {any} p */
export function paperTitle(p) { return p.title || p.id; }

/** @param {string} l */
export function labelChip(l, on, onclick) {
  const props = { class: "ap-chip" + (on ? " on" : ""), style: "--h: " + hue(l) }, color = h("i", { class: "ap-dot" });
  return onclick ? h("button", { type: "button", title: on ? "Show every paper" : "Show only " + l,
    "aria-pressed": on ? "true" : "false", ...props, onclick }, color, l) : h("span", props, color, l);
}

// ---- hover cards: a paper's details on a card of this page, beside its row, in place of the browser's
// plain tooltip. Shown after a short rest of the pointer (at once when another card was just open).
const hcard = { /** @type {any} */ el: null, /** @type {any} */ timer: 0, shownAt: 0 };
function hideCard() {
  clearTimeout(hcard.timer);
  if (hcard.el && !hcard.el.hidden) { hcard.el.hidden = true; hcard.shownAt = Date.now(); }
}
/** @param {any} el @param {() => any[]} build */
function hoverCard(el, build) {
  el.addEventListener("mouseenter", () => {
    clearTimeout(hcard.timer);
    const quick = (hcard.el && !hcard.el.hidden) || Date.now() - hcard.shownAt < 300;
    hcard.timer = setTimeout(() => showCard(el, build()), quick ? 60 : 450);
  });
  ["mouseleave", "mousedown", "dragstart"].forEach((ev) => el.addEventListener(ev, hideCard));
}
/** @param {any} el @param {any[]} content */
function showCard(el, content) {
  if (!el.isConnected || !el.matches(":hover") || side.drag || !$("#row-menu").hidden) return;
  if (!hcard.el) {
    hcard.el = h("div", { id: "hcard", role: "tooltip", hidden: true });
    document.body.append(hcard.el);
  }
  const c = hcard.el;
  c.replaceChildren(...content);
  c.hidden = false;
  c.style.animation = "none"; void c.offsetWidth; c.style.animation = "";  // its fade-in again
  const r = el.getBoundingClientRect(), w = c.offsetWidth, ht = c.offsetHeight, pad = 12;
  let x = r.right + 10, y = r.top - 4;
  if (x + w > innerWidth - pad) {  // no room on the right: under the row
    x = Math.max(pad, Math.min(r.left, innerWidth - w - pad));
    y = r.bottom + 6;
  }
  if (y + ht > innerHeight - pad) y = Math.max(pad, innerHeight - ht - pad);
  c.style.left = x + "px";
  c.style.top = y + "px";
}
addEventListener("scroll", hideCard, true);
addEventListener("blur", hideCard);
addEventListener("hashchange", hideCard);
/** A paper's card: its title, its Claude's state and its name, then where it comes from. @param {any} p */
function paperCard(p, /** @type {string} */ kind, /** @type {string[]} */ words) {
  const meta = [dot(kind)];
  words.forEach((w, i) => {
    if (i) meta.push(h("span", { class: "sep" }, "·"));
    meta.push(h("span", { class: w === STATUS_TEXT.waiting ? "attn" : null }, w));
  });
  meta.push(h("span", { class: "sep" }, "·"), h("code", {}, p.id));
  return [h("div", { class: "hc-t" }, paperTitle(p)), h("div", { class: "hc-m" }, meta),
    p.codeDir ? h("div", { class: "hc-l" }, "Code folder") : null,
    p.codeDir ? h("div", { class: "hc-p" }, p.codeDir) : null,
    p.gitUrl ? h("div", { class: "hc-l" }, "Online link") : null,
    p.gitUrl ? h("div", { class: "hc-p" }, p.gitUrl) : null].filter(Boolean);
}

/** What a paper is, besides its assistant's state: a folder on this computer, or not downloaded yet. @param {any} p */
function paperPlace(p) {
  return p.mode === "local" ? (p.cloned ? "on this computer" : "folder missing") : p.cloned ? null : "not downloaded yet";
}

/** @param {any} p */
function sideRow(p) {
  const kind = STATUS_DOT[p.status] || "ended", place = paperPlace(p);
  const words = [STATUS_TEXT[p.status] || STATUS_TEXT.off, place].filter(Boolean);
  const a = h("a", { class: "s-row" + (p.id === S.paper ? " active" : "") + (p.status === "starting" ? " starting" : ""),
    href: "#paper/" + encodeURIComponent(p.id), "aria-description": words.join(", "),
    onclick: () => document.body.classList.remove("side-open") },
  h("span", { class: "txt" }, h("div", { class: "t" }, paperTitle(p)),
    p.labels.length ? h("div", { class: "labs" }, p.labels.map((/** @type {string} */ l) => labelChip(l))) : null),
  place ? h("span", { class: "hostb" }, p.mode === "local" && p.cloned ? "local" : place) : null,
  h("span", { class: "end" }, dot(kind),
    h("button", { type: "button", class: "more", title: "Rename, group, labels…", "aria-label": "Actions for " + paperTitle(p),
      onclick: (/** @type {any} */ e) => { e.preventDefault(); e.stopPropagation(); paperMenu(p, e.currentTarget); } },
    "⋯")));
  hoverCard(a, () => paperCard(p, kind, /** @type {string[]} */ (words)));
  const li = h("li", { class: "s-li" }, a);
  sortable(a, li, "paper", p.id);
  return li;
}

/** @param {{ id: string, name: string } | null} g @param {any[]} papers @param {boolean} filtering */
function sideBlock(g, papers, filtering) {
  const gid = g ? g.id : NO_GROUP;
  const open = filtering || !side.closed.has(gid);
  const waiting = papers.filter((p) => p.status === "waiting").length;
  const working = papers.filter((p) => p.status === "working" || p.status === "starting").length;
  const cnt = waiting ? waiting + " waiting" : working ? working + " working" : String(papers.length);
  const head = h("button", { type: "button", class: "s-ph", title: g ? g.name : "Papers in no group",
    "aria-expanded": String(open),
    onclick: () => {
      if (side.closed.has(gid)) side.closed.delete(gid); else side.closed.add(gid);
      sideStore("closed", [...side.closed]);
      side.key = "";
      renderSide();
    } },
  h("span", { class: "pname" }, g ? g.name : "No group"),
  h("span", { class: "caret" + (open ? " open" : "") }, "⌄"),
  h("span", { class: "cnt" + (waiting ? " attn" : "") }, cnt));
  const kids = [h("div", { class: "s-phrow" }, head, g ? h("button", { type: "button", class: "add",
    title: "Rename or delete the group", "aria-label": "Actions for group " + g.name,
    onclick: (/** @type {any} */ e) => { e.stopPropagation(); groupMenu(g, e.currentTarget); } }, "⋯") : null)];
  const rows = open ? papers.map(sideRow) : papers.filter((p) => p.id === S.paper).map(sideRow);
  kids.push(h("ul", { class: "s-rows" }, rows));
  if (open && !papers.length) kids.push(h("div", { class: "s-none" }, "Drag a paper here"));
  const block = h("div", { class: "s-proj" + (g ? "" : " ungrouped"), "data-gid": gid }, kids);
  if (g) sortable(head, block, "group", g.id);
  return block;
}

/** @param {any} p @param {string} f */
function matches(p, f) {
  if (side.label && !p.labels.includes(side.label)) return false;
  if (!f) return true;
  return p.id.toLowerCase().includes(f) || (p.title || "").toLowerCase().includes(f) ||
    p.labels.some((/** @type {string} */ l) => l.toLowerCase().includes(f));
}

export function renderSide() {
  const st = S.state;
  if (!st) return;
  if (side.drag || side.pressing) { side.pendingRender = true; return; }  // not under a pressed or moved row
  const f = $("#s-filter").value.trim().toLowerCase();
  if (side.label && !st.labels.includes(side.label)) side.label = null;
  const key = JSON.stringify([st.papers, st.groups, f, side.label, S.paper, [...side.closed]]);
  if (key === side.key) return;
  side.key = key;
  $("#s-labels").replaceChildren(...st.labels.map((/** @type {string} */ l) => labelChip(l, side.label === l, () => {
    side.label = side.label === l ? null : l;
    sideStore("filter-label", side.label);
    side.key = "";
    renderSide();
  })));
  const lb = $("#legacy-banner");
  if (lb) {
    const legacy = st.legacyWorkspaceRoot;
    const dismissed = legacy && sideStore("legacy-dismissed") === legacy;
    lb.hidden = !legacy || dismissed;
    if (!lb.hidden) {
      lb.replaceChildren(
        h("div", { class: "small" }, "Older library folder found"),
        h("details", { class: "adv-section" },
          h("summary", {}, "How to move it"),
          h("div", { class: "small" }, "Folder: ", h("code", {}, legacy)),
          h("div", { class: "small" }, "Run ", h("code", {}, "web-latex-mcp migrate-workspace " + JSON.stringify(legacy)))),
        h("button", { type: "button", class: "ghost small", onclick: () => { sideStore("legacy-dismissed", legacy); lb.hidden = true; } }, "Dismiss"),
      );
    }
  }
  const filtering = !!f || !!side.label;
  const shown = st.papers.filter((/** @type {any} */ p) => matches(p, f));
  const groupIds = new Set(st.groups.map((/** @type {any} */ g) => g.id));
  const out = [];
  for (const g of st.groups) {
    const papers = shown.filter((/** @type {any} */ p) => p.group === g.id);
    if (filtering && !papers.length) continue;
    out.push(sideBlock(g, papers, filtering));
  }
  const loose = shown.filter((/** @type {any} */ p) => !p.group || !groupIds.has(p.group));
  if (loose.length || (!st.groups.length && !filtering)) {
    if (st.groups.length) out.push(sideBlock(null, loose, filtering));
    else out.push(h("ul", { class: "s-rows", "data-gid": NO_GROUP }, loose.map(sideRow)));
  }
  if (!st.papers.length) {
    out.push(h("div", { class: "s-none" }, "No papers yet. Click + Add paper to get started."));
  } else if (!shown.length) out.push(h("div", { class: "s-none" }, "No paper matches."));
  const list = $("#s-list"), top = list.scrollTop;
  list.replaceChildren(...out);
  list.scrollTop = top;
}

// ---- menus: the ⋯ of a paper or a group (cc-servers' #row-menu)
/**
 * @param {any} anchor @param {(redraw: () => void) => any[]} build
 * @param {() => any} [again] finds the anchor once the side bar has drawn it anew
 */
export function openMenu(anchor, build, again) {
  const m = $("#row-menu");
  const fill = () => m.replaceChildren(...build(fill).filter(Boolean));
  hideCard();
  fill();
  m._anchor = anchor;
  m._again = again;
  menuOpen(m, anchor, "--row-menu");
  rowWatch.disconnect();
  rowWatch.observe(document.body, { childList: true, subtree: true });
  if (!ANCHORED) {
    const r = anchor.getBoundingClientRect(), mw = m.offsetWidth, mh = m.offsetHeight;
    m.style.left = Math.max(8, Math.min(r.left, innerWidth - mw - 8)) + "px";
    m.style.top = (r.bottom + mh + 8 > innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4) + "px";
  }
  focusFirstMenuItem(m);
}
export function closeMenu() { menuClose($("#row-menu")); }
// while it is open, the element it is anchored to may be drawn again: then it moves to the new one, or it closes
// (anchored to nothing, it would show in a corner)
const rowWatch = new MutationObserver(() => {
  const m = $("#row-menu"), a = m._anchor;
  if (m.hidden || !a || a.isConnected) return;
  const b = m._again && m._again();
  if (b) { m._anchor = b; menuOpen(m, b, "--row-menu"); } else menuClose(m);
});
const rowMenuEl = $("#row-menu");
menuInit(rowMenuEl, () => rowWatch.disconnect());
const onRowMenuKey = menuKeys(rowMenuEl, {
  onClose: () => {
    const a = rowMenuEl._anchor;
    closeMenu();
    if (a && a.isConnected && typeof a.focus === "function") a.focus();
    else {
      const b = rowMenuEl._again && rowMenuEl._again();
      if (b && typeof b.focus === "function") b.focus();
    }
  },
});
rowMenuEl.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
  const t = /** @type {HTMLElement | null} */ (e.target);
  if (t && /^(INPUT|TEXTAREA)$/.test(t.tagName) && e.key !== "Escape") return;
  onRowMenuKey(e);
});
/** The ⋯ of a paper (or a group) as the side bar shows it now. @param {string} id @param {string} cls */
const moreOf = (id, cls) => () => [...document.querySelectorAll("#s-list [data-sort-id]")]
  .filter((x) => /** @type {HTMLElement} */ (x).dataset.sortId === id).map((x) => x.querySelector(cls))[0] || null;
document.addEventListener("keydown", (e) => {  // the menu's letters
  const m = $("#row-menu"), a = document.activeElement;
  if (m.hidden || e.ctrlKey || e.metaKey || e.altKey || (a && /^(INPUT|TEXTAREA)$/.test(a.tagName))) return;
  const b = /^[a-z]$/i.test(e.key) && m.querySelector("[data-key='" + e.key.toUpperCase() + "']");
  if (b) { e.preventDefault(); b.click(); }
});

/** @param {any} body @param {string} [ok] */
export async function papersOp(body, ok) {
  try {
    await api("POST", "/api/papers", body);
    if (ok) flash(ok, 2000);
  } catch (e) { flash(/** @type {Error} */ (e).message, 6000); }
  await side.refresh();
}

/** @param {string} label @param {() => void} go @param {string} [cls] @param {string} [key] its letter */
const item = (label, go, cls, key) => h("button", { type: "button", class: cls || "", role: "menuitem", "data-key": key,
  onclick: (/** @type {Event} */ e) => { e.stopPropagation(); go(); } }, label, key ? h("span", { class: "k" }, key) : null);

/** @param {any} p @param {number} delta */
async function movePaper(p, delta) {
  const st = S.state;
  if (!st) return;
  const groupIds = new Set(st.groups.map((/** @type {any} */ g) => g.id));
  const norm = (/** @type {any} */ x) => (x.group && groupIds.has(x.group) ? x.group : NO_GROUP);
  const sibs = st.papers.filter((/** @type {any} */ x) => norm(x) === norm(p));
  const si = sibs.findIndex((/** @type {any} */ x) => x.id === p.id);
  const swap = sibs[si + delta];
  if (si < 0 || !swap) return;
  const ids = st.papers.map((/** @type {any} */ x) => x.id);
  const a = ids.indexOf(p.id), b = ids.indexOf(swap.id);
  if (a < 0 || b < 0) return;
  [ids[a], ids[b]] = [ids[b], ids[a]];
  await papersOp({ op: "order", papers: ids });
}

/** @param {string} id @param {number} delta */
async function moveGroup(id, delta) {
  const groups = (S.state?.groups || []).map((/** @type {any} */ g) => g.id);
  const i = groups.indexOf(id), j = i + delta;
  if (i < 0 || j < 0 || j >= groups.length) return;
  [groups[i], groups[j]] = [groups[j], groups[i]];
  await papersOp({ op: "order", groups });
}

/** @param {any} p @param {Element} anchor */
export function paperMenu(p, anchor) {
  let sub = "";
  openMenu(anchor, (redraw) => {
    const st = S.state;
    const groupIds = new Set(st.groups.map((/** @type {any} */ g) => g.id));
    const norm = (/** @type {any} */ x) => (x.group && groupIds.has(x.group) ? x.group : NO_GROUP);
    const sibs = st.papers.filter((/** @type {any} */ x) => norm(x) === norm(p));
    const si = sibs.findIndex((/** @type {any} */ x) => x.id === p.id);
    const rows = [
      item("Rename…", () => { closeMenu(); renamePaper(p); }, "", "R"),
      item("Move to group", () => { sub = sub === "group" ? "" : "group"; redraw(); }, "more-sub" + (sub === "group" ? " open" : "")),
    ];
    if (sub === "group") {
      rows.push(...st.groups.map((/** @type {any} */ g) => item(g.name, () => { closeMenu();
        papersOp({ op: "set", paper: p.id, group: g.id }, "Moved to " + g.name); }, "sub tick" + (p.group === g.id ? " on" : ""))),
      item("No group", () => { closeMenu(); papersOp({ op: "set", paper: p.id, group: null }); },
        "sub tick" + (!p.group ? " on" : "")),
      item("New group…", async () => {
        closeMenu();
        const name = await uiPrompt("New group", "", { ok: "Create", placeholder: "Its name" });
        if (!name || !name.trim()) return;
        try {
          const r = await api("POST", "/api/papers", { op: "group-add", name });
          await papersOp({ op: "set", paper: p.id, group: r.group.id }, "Moved to " + r.group.name);
        } catch (e) { flash(/** @type {Error} */ (e).message, 6000); }
      }, "sub"));
    }
    if (si > 0) rows.push(item("Move up", () => { closeMenu(); void movePaper(p, -1); }));
    if (si >= 0 && si < sibs.length - 1) rows.push(item("Move down", () => { closeMenu(); void movePaper(p, 1); }));
    rows.push(item("Labels", () => { sub = sub === "labels" ? "" : "labels"; redraw(); },
      "more-sub" + (sub === "labels" ? " open" : "")));
    if (sub === "labels") {
      const all = [...new Set([...st.labels, ...p.labels])].sort();
      rows.push(...all.map((l) => {
        const on = p.labels.includes(l);
        return item(l, () => {
          p.labels = on ? p.labels.filter((/** @type {string} */ x) => x !== l) : [...p.labels, l];
          papersOp({ op: "set", paper: p.id, labels: p.labels });
          redraw();
        }, "sub tick" + (on ? " on" : ""));
      }));
      const input = h("input", { type: "text", placeholder: "New label, then Enter", maxlength: "40",
        onclick: (/** @type {Event} */ e) => e.stopPropagation(),
        onkeydown: (/** @type {KeyboardEvent} */ e) => {
          const v = /** @type {HTMLInputElement} */ (e.target).value.trim();
          if (e.key !== "Enter" || !v) return;
          e.preventDefault();
          if (!p.labels.includes(v)) p.labels = [...p.labels, v];
          papersOp({ op: "set", paper: p.id, labels: p.labels });
          redraw();
        } });
      rows.push(input);
      setTimeout(() => input.focus(), 0);
    }
    rows.push(
      item(p.codeDir ? "Code folder…" : "Link code folder…", () => { closeMenu(); linkCodeRepo(p); }, "", "L"),
    );
    if (side.openProjectSettings) {
      rows.push(item("Paper settings…", () => { closeMenu(); side.openProjectSettings?.(p); }, "", "S"));
    }
    rows.push(h("hr", {}));
    if (side.openArchives) {
      rows.push(item("Past chats…", () => { closeMenu(); side.openArchives?.(p.id, paperTitle(p)); }, "", "H"));
    }
    if (side.resetPaper) {
      rows.push(item("Reset conversation…", () => { closeMenu(); side.resetPaper?.(p.id, paperTitle(p)); }, "", "N"));
    }
    rows.push(item("Copy folder ID", () => {
      closeMenu();
      toClipboard(p.id).then(() => flash("Copied: " + p.id, 1500)).catch(() => uiShowCopy("The folder ID", p.id));
    }, "", "C"));
    rows.push(item("Details", () => { closeMenu(); paperDetails(p); }, "", "I"));
    rows.push(h("hr", {}), item("Remove paper…", () => { closeMenu(); removePaper(p); }, "danger", "D"));
    return rows;
  }, anchor.closest("#s-list") ? moreOf(p.id, ".s-row .more") : undefined);
}

/** Details: what the title does not say (its name, where it comes from) and its conversation. @param {any} p */
function paperDetails(p) {
  const rows = [], r = chat.paper === p.id ? chat.last : null;
  const add = (/** @type {string} */ k, /** @type {any} */ v) => {
    if (v !== null && v !== undefined && v !== "") rows.push(h("dt", {}, k), h("dd", {}, v));
  };
  const copied = (/** @type {string} */ text, /** @type {string} */ what) => h("span", {}, h("code", {}, text), " ",
    h("button", { type: "button", class: "ghost small", onclick: (/** @type {any} */ e) =>
      copyWithTick(e.currentTarget, text, what) }, "Copy"));
  const g = S.state.groups.find((/** @type {any} */ x) => x.id === p.group);
  add("Name", copied(p.id, "The folder ID"));
  add("Kind", p.mode === "local" ? "a folder on this computer" : "Online project (Overleaf/GitHub)");
  if (p.codeDir) add("Code folder", copied(p.codeDir, "Its code folder"));
  if (p.gitUrl) add("Online link", copied(p.gitUrl, "Its online link"));
  if (!p.cloned) add("On disk", paperPlace(p));
  add("Group", g && g.name);
  add("Labels", p.labels.join(", "));
  add("Assistant", STATUS_TEXT[/** @type {keyof typeof STATUS_TEXT} */ (p.status)]);
  if (r) {
    add("Model", r.model);
    if (r.context) add("Context", r.context.window > 0
      ? "Context used: " + Math.round(100 * r.context.tokens / r.context.window) + "%"
      : "Context used: " + r.context.tokens.toLocaleString());
    if (r.costUsd) add("Cost", "$" + r.costUsd.toFixed(2) + " this run");
  }
  $("#d-title").textContent = paperTitle(p);
  $("#d-list").replaceChildren(...rows);
  $("#d-close").onclick = () => $("#details-dlg").close();
  $("#details-dlg").showModal();
}

/** The ⋯ menu's Remove: unregister_project forgets the paper; no file is deleted. @param {any} p */
async function removePaper(p) {
  const msg = "Remove " + JSON.stringify(paperTitle(p)) + " from the list?\n\nNothing is deleted: its files" +
    (p.path ? " (" + p.path + ")" : "") + " stay on disk, and adding it again under the name " +
    JSON.stringify(p.id) + " picks them up.";
  if (!await uiConfirm(msg, { ok: "Remove", danger: true })) return;
  try {
    await api("POST", "/api/unregister", { paper: p.id });
    flash("Removed: " + p.id, 3000);
    if (location.hash === "#paper/" + encodeURIComponent(p.id)) location.hash = "";
    await side.refresh();
  } catch (e) {
    flash(/** @type {Error} */ (e).message, 6000);
  }
}

/** @param {any} p */
export async function renamePaper(p) {
  const t = await uiPrompt("Rename " + paperTitle(p) + "\n\nOnly the title shown here: its name stays " + p.id +
    ". Empty: the name is shown.", p.title || "", { ok: "Rename", placeholder: p.id });
  if (t === null) return;
  papersOp({ op: "set", paper: p.id, title: t.trim() || null });
}

/** Reusable in-app folder explorer (#repo-dlg).
 * @param {{ title: string, initial?: string, saveLabel?: string, onSave: (chosen: string) => Promise<void>, onUnlink?: () => Promise<void> }} opts */
function openFolderPicker(opts) {
  const dlg = $("#repo-dlg"), pathIn = $("#rp-path"), filterIn = $("#rp-filter"), hiddenChk = $("#rp-hidden");
  const list = $("#rp-list"), curEl = $("#rp-cur"), errEl = $("#rp-err");
  const upBtn = $("#rp-up"), homeBtn = $("#rp-home"), goBtn = $("#rp-go");
  const unlinkBtn = $("#rp-unlink"), cancelBtn = $("#rp-cancel"), saveBtn = $("#rp-save");
  $("#rp-title").textContent = opts.title;
  saveBtn.textContent = opts.saveLabel || "Select folder";
  unlinkBtn.hidden = !opts.onUnlink;
  filterIn.value = "";
  errEl.textContent = "";
  let current = opts.initial || "";
  /** @type {string | null} */
  let parent = null;
  let home = "";
  /** @type {{ name: string, path: string, isGit: boolean }[]} */
  let dirs = [];
  let truncated = false;
  let reqGen = 0;

  const renderCur = () => {
    curEl.textContent = current || "";
    upBtn.disabled = !parent;
    saveBtn.disabled = !current;
  };
  const draw = () => {
    const want = filterIn.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const hits = dirs.filter((d) => want.every((w) => d.name.toLowerCase().includes(w)));
    if (!hits.length) {
      list.replaceChildren(h("div", { class: "small" }, dirs.length ? "No subfolder matches." : "No subfolders here."));
      return;
    }
    const rows = hits.map((d) => {
      const ic = h("span", { class: "rp-ic", "aria-hidden": "true" });
      ic.innerHTML = ICONS.folder;
      return h("button", { type: "button", role: "listitem", title: d.path, onclick: () => browse(d.path) },
        ic,
        h("span", { class: "rp-nm" }, d.name),
        h("span", { class: "rp-go", "aria-hidden": "true" }, "›"));
    });
    if (truncated) rows.push(h("div", { class: "small" }, "Showing the first " + dirs.length + " folders."));
    list.replaceChildren(...rows);
  };
  /** @param {string} target @param {boolean} [fallbackHome] */
  const browse = async (target, fallbackHome = false) => {
    const myGen = ++reqGen;
    errEl.textContent = "";
    list.replaceChildren(h("div", { class: "small" }, "Loading…"));
    try {
      const qs = new URLSearchParams();
      if (target) qs.set("path", target);
      if (hiddenChk.checked) qs.set("hidden", "1");
      const r = await api("GET", "/api/dirs?" + qs.toString());
      if (myGen !== reqGen) return;
      current = r.path;
      parent = r.parent || null;
      home = r.home || home;
      dirs = Array.isArray(r.dirs) ? r.dirs : [];
      truncated = !!r.truncated;
      pathIn.value = current;
      filterIn.value = "";
      renderCur();
      draw();
    } catch (e) {
      if (myGen !== reqGen) return;
      if (fallbackHome && target) { browse("", false); return; }
      errEl.textContent = /** @type {Error} */ (e).message;
      draw();
    }
  };
  const close = () => { if (dlg.open) dlg.close(); };
  upBtn.onclick = () => { if (parent) browse(parent); };
  homeBtn.onclick = () => browse(home || "");
  goBtn.onclick = () => browse(pathIn.value.trim());
  pathIn.onkeydown = (/** @type {KeyboardEvent} */ e) => {
    if (e.key === "Enter") { e.preventDefault(); browse(pathIn.value.trim()); }
  };
  filterIn.oninput = draw;
  hiddenChk.onchange = () => browse(current);
  cancelBtn.onclick = close;
  unlinkBtn.onclick = async () => {
    close();
    if (opts.onUnlink) await opts.onUnlink();
  };
  saveBtn.onclick = async () => {
    const chosen = (pathIn.value.trim() || current).trim();
    if (!chosen) return;
    saveBtn.disabled = true;
    errEl.textContent = "";
    try {
      await opts.onSave(chosen);
      close();
    } catch (e) {
      errEl.textContent = /** @type {Error} */ (e).message;
    } finally {
      saveBtn.disabled = false;
    }
  };
  if (!dlg.open) dlg.showModal();
  pathIn.focus();
  browse(current, true);
}

/** Open the in-app folder explorer to link (or unlink) a paper's code folder. @param {any} p */
export function linkCodeRepo(p) {
  openFolderPicker({
    title: "Link code folder for " + paperTitle(p),
    initial: p.codeDir || "",
    saveLabel: "Link this folder",
    onUnlink: p.codeDir ? () => papersOp({ op: "set", paper: p.id, codeDir: null }, "Unlinked code folder") : undefined,
    onSave: async (chosen) => {
      if (chosen === (p.codeDir || null)) return;
      await api("POST", "/api/papers", { op: "set", paper: p.id, codeDir: chosen });
      flash("Linked code folder (used on the next reply)", 3500);
      await side.refresh();
    },
  });
}

/** @param {any} g @param {Element} anchor */
function groupMenu(g, anchor) {
  openMenu(anchor, () => {
    const groups = S.state?.groups || [];
    const gi = groups.findIndex((/** @type {any} */ x) => x.id === g.id);
    const rows = [
      item("Rename…", async () => {
        closeMenu();
        const name = await uiPrompt("Rename group", g.name, { ok: "Rename" });
        if (name && name.trim() && name !== g.name) papersOp({ op: "group-rename", id: g.id, name });
      }, "", "R"),
    ];
    if (gi > 0) rows.push(item("Move up", () => { closeMenu(); void moveGroup(g.id, -1); }));
    if (gi >= 0 && gi < groups.length - 1) rows.push(item("Move down", () => { closeMenu(); void moveGroup(g.id, 1); }));
    rows.push(h("hr", {}), item("Delete group…", async () => {
      closeMenu();
      if (await uiConfirm("Delete group " + JSON.stringify(g.name) + "?\n\nIts papers stay, in no group.", { ok: "Delete", danger: true })) {
        papersOp({ op: "group-delete", id: g.id });
      }
    }, "danger", "D"));
    return rows;
  }, moreOf(g.id, ".s-phrow .add"));
}

export async function newGroup() {
  const name = await uiPrompt("New group", "", { ok: "Create", placeholder: "Its name" });
  if (!name || !name.trim()) return;
  await papersOp({ op: "group-add", name }, "Group added: drag papers onto it");
}

// ---- the order of the side bar, which a drag changes (cc-servers' sortable and beginDrag)
const LONG_PRESS = 350;  // ms a finger holds a row before it can be moved (a mouse just drags it)
/** @param {any} handle @param {any} item @param {string} kind @param {string} id */
function sortable(handle, item, kind, id) {
  item.dataset.sortId = id;
  handle.draggable = false;
  handle.addEventListener("dragstart", (/** @type {Event} */ e) => e.preventDefault());
  /** @type {any} */
  let timer = null;
  /** @type {any} */
  let start = null;
  const pre = (/** @type {PointerEvent} */ e) => {
    if (!start || side.drag) return;
    const d = Math.hypot(e.clientX - start.x, e.clientY - start.y);
    if (start.mouse && (e.buttons & 1) && d > 5) { const s0 = start; stop(); beginDrag(e, item, kind, s0.y); }
    else if (!start.mouse && d > 8) stop();  // a finger that moves scrolls
  };
  const stop = () => {
    clearTimeout(timer);
    timer = null;
    start = null;
    window.removeEventListener("pointermove", pre);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
  };
  handle.addEventListener("pointerdown", (/** @type {PointerEvent} */ e) => {
    if (e.button !== 0 || /** @type {Element} */ (e.target).closest("button.more, button.add")) return;
    start = { x: e.clientX, y: e.clientY, mouse: e.pointerType === "mouse" };
    side.pressing = true;
    window.addEventListener("pointermove", pre);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    if (!start.mouse) {
      timer = setTimeout(() => {
        if (start) { const s0 = start; stop(); beginDrag(e, item, kind, s0.y); }
      }, LONG_PRESS);
    }
  });
  handle.addEventListener("contextmenu", (/** @type {Event} */ e) => { if (timer || side.drag) e.preventDefault(); });
  handle.addEventListener("click", (/** @type {Event} */ e) => {  // the click that ends a move opens nothing
    if (side.justDropped) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
}

// The row follows the pointer, and moves in the list as soon as its middle passes another's. A paper
// can move into another group: past its rows, or onto its header (an empty group too).
/** @param {PointerEvent} e @param {any} item @param {string} kind @param {number} pressY */
function beginDrag(e, item, kind, pressY) {
  const siblings = () => (kind === "group" ? [...$("#s-list").querySelectorAll(".s-proj[data-sort-id]")] :
    [...$("#s-list").querySelectorAll("li.s-li")]);
  const r0 = item.getBoundingClientRect(), grab = pressY - r0.top;
  const fromGroup = kind === "paper" ? groupOf(item) : null;
  side.drag = { item, kind, before: siblings() };
  hideCard();
  item.classList.add("dragging");
  document.body.classList.add("reordering");
  /** @type {any} */
  let target = null;  // a group header the paper is over
  let y = e.clientY, x = e.clientX;
  /** @type {any} */
  let frame = null;
  const place = () => {
    frame = null;
    const list = $("#s-list"), lr = list.getBoundingClientRect();
    if (y < lr.top + 30) list.scrollTop -= 10;
    else if (y > lr.bottom - 30) list.scrollTop += 10;
    item.style.transform = "";
    if (kind === "paper") {
      const over = document.elementsFromPoint(x, y).find((el) => el.classList.contains("s-phrow"));
      const block = over ? over.closest(".s-proj") : null;
      if (target && target !== block) target.classList.remove("drop-on");
      target = block;
      if (target) target.classList.add("drop-on");
    }
    if (!target) {
      const mid = y - grab + r0.height / 2, others = siblings().filter((o) => o !== item);
      const next = others.find((o) => { const b = o.getBoundingClientRect(); return mid < b.top + b.height / 2; });
      if (next) { if (item.nextElementSibling !== next) next.parentElement.insertBefore(item, next); }
      else if (others.length) {
        const last = others[others.length - 1];
        if (last.nextElementSibling !== item) last.parentElement.insertBefore(item, last.nextSibling);
      }
    }
    item.style.transform = "translateY(" + (y - grab - item.getBoundingClientRect().top) + "px)";
    if (y < lr.top + 30 || y > lr.bottom - 30) frame = requestAnimationFrame(place);
  };
  const move = (/** @type {PointerEvent} */ ev) => {
    ev.preventDefault();
    y = ev.clientY; x = ev.clientX;
    if (!frame) frame = requestAnimationFrame(place);
  };
  const end = async () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    if (frame) { cancelAnimationFrame(frame); place(); }
    item.style.transform = "";
    item.classList.remove("dragging");
    document.body.classList.remove("reordering");
    side.justDropped = true;
    setTimeout(() => { side.justDropped = false; }, 300);
    const d = side.drag;
    side.drag = null;
    side.pressing = false;
    const id = item.dataset.sortId;
    try {
      if (kind === "group") {
        const now = siblings();
        if (now.some((o, i) => o !== d.before[i])) {
          await api("POST", "/api/papers", { op: "order", groups: now.map((o) => o.dataset.sortId) });
        }
      } else {
        const into = target ? target.dataset.gid : groupOf(item);
        if (target) {
          target.classList.remove("drop-on");
          target.querySelector(".s-rows").append(item);  // at the end of the group it was dropped on
        }
        if (into !== fromGroup) await api("POST", "/api/papers", { op: "set", paper: id, group: into || null });
        const now = siblings();
        if (now.some((o, i) => o !== d.before[i])) {
          // the whole list in its new order: the papers hidden by a filter keep their place after
          const shown = now.map((o) => o.dataset.sortId);
          const rest = S.state.papers.map((/** @type {any} */ p) => p.id).filter((/** @type {string} */ p) => !shown.includes(p));
          await api("POST", "/api/papers", { op: "order", papers: [...shown, ...rest] });
        }
      }
    } catch (err) { flash(/** @type {Error} */ (err).message, 6000); }
    side.key = "";
    await side.refresh();
  };
  window.addEventListener("pointermove", move, { passive: false });
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
}

/** @param {Element} li */
function groupOf(li) {
  const block = li.closest("[data-gid]");
  return block ? /** @type {HTMLElement} */ (block).dataset.gid || "" : "";
}

window.addEventListener("pointerup", sideReleased);  // before the click that follows: it may redraw
window.addEventListener("pointercancel", sideReleased);
function sideReleased() {
  side.pressing = false;
  if (side.pendingRender && !side.drag) { side.pendingRender = false; side.key = ""; renderSide(); }
}

export function toggleSide() {
  if (window.matchMedia("(max-width: 900px)").matches) {
    document.body.classList.toggle("side-open");
  } else {
    document.body.classList.toggle("side-off");
    sideStore("off", document.body.classList.contains("side-off"));
  }
  syncSideExpanded();
}

// ---- + Add paper: register_project, through the server
export function openAdd() {
  const dlg = $("#add-dlg");
  let kind = "git";
  const seg = dlg.querySelectorAll(".seg button");
  const setKind = (/** @type {string} */ k) => {
    kind = k;
    seg.forEach((/** @type {HTMLElement} */ b) => {
      b.classList.toggle("on", b.dataset.kind === k);
      b.setAttribute("aria-selected", String(b.dataset.kind === k));
    });
    $("#add-git-row").hidden = k !== "git";
    $("#add-branch-row").hidden = k !== "git";
    $("#add-path-row").hidden = k !== "local";
  };
  seg.forEach((/** @type {HTMLElement} */ b) => { b.onclick = () => setKind(b.dataset.kind || "git"); });
  setKind("git");
  ["#add-git", "#add-path", "#add-branch", "#add-id", "#add-root"].forEach((s) => { $(s).value = ""; });
  $("#add-browse").onclick = () => {
    openFolderPicker({
      title: "Choose a paper folder",
      initial: $("#add-path").value.trim(),
      saveLabel: "Use this folder",
      onSave: async (chosen) => { $("#add-path").value = chosen; $("#add-path").focus(); },
    });
  };
  $("#add-err").textContent = "";
  $("#add-cancel").onclick = () => dlg.close();
  $("#add-form").onsubmit = async (/** @type {Event} */ e) => {
    e.preventDefault();
    if ($("#add-go").disabled) return;
    const body = {
      ...(kind === "git" ? { gitUrl: $("#add-git").value, branch: $("#add-branch").value } : { path: $("#add-path").value }),
      project: $("#add-id").value, rootFile: $("#add-root").value,
    };
    $("#add-go").disabled = true;
    $("#add-err").textContent = "";
    try {
      const r = await api("POST", "/api/register", body);
      dlg.close();
      flash("Added" + (r.project ? ": " + r.project : ""), 3000);
      await side.refresh();
      if (r.project) location.hash = "#paper/" + encodeURIComponent(r.project);
    } catch (e) {
      $("#add-err").textContent = /** @type {Error} */ (e).message;
    } finally { $("#add-go").disabled = false; }
  };
  dlg.showModal();
  setTimeout(() => (kind === "git" ? $("#add-git") : $("#add-path")).focus(), 0);
}
