// @ts-check
// In-UI References & Citation Health panel (backed by list_references, check_citations,
// search_references, search_arxiv, and add_citation).
import { $, h, api, flash, S } from "./dom.js";
import { toClipboard, uiShowCopy } from "./dialogs.js";

/** @type {{ onInsert?: (cite: string) => void }} */
export const refsHooks = {};

/** @type {{ paper: string | null, tab: "bib" | "health" | "search", refs: any[], health: any }} */
const rf = { paper: null, tab: "bib", refs: [], health: null };

/** Format authors from either `authors: string[]` or legacy `author: string`.
 *  @param {any} entry @param {number} [limit] */
function formatAuthors(entry, limit = 3) {
  if (Array.isArray(entry?.authors) && entry.authors.length) {
    const shown = entry.authors.slice(0, limit).join(", ");
    return entry.authors.length > limit ? shown + " et al." : shown;
  }
  return typeof entry?.author === "string" ? entry.author : "";
}

function insertCite(/** @type {string} */ key) {
  if (!key) return;
  const cite = "\\cite{" + key + "}";
  if (refsHooks.onInsert) refsHooks.onInsert(cite);
  else void toClipboard(cite).then(() => flash("Copied citation", 1500), () => uiShowCopy("Citation", cite));
}

/** @param {string} text */
function setRefsCount(text) {
  const el = $("#refs-count");
  if (el) el.textContent = text;
}

function renderTabs() {
  const dlg = $("#refs-dlg");
  if (!dlg) return;
  dlg.querySelectorAll("[data-rtab]").forEach((btn) => {
    const el = /** @type {HTMLButtonElement} */ (btn);
    const on = el.dataset.rtab === rf.tab;
    el.classList.toggle("on", on);
    el.setAttribute("aria-selected", String(on));
  });
  $("#refs-search-bar").hidden = rf.tab !== "search";
  $("#refs-filter-bar").hidden = rf.tab !== "bib";
  if (rf.tab === "bib") renderBibList();
  else if (rf.tab === "health") renderHealth();
  else setRefsCount("");
}

function renderBibList() {
  const body = $("#refs-body"), q = (/** @type {HTMLInputElement} */ ($("#refs-filter"))?.value || "").trim().toLowerCase();
  const list = rf.refs.filter((r) => !q || (r.key + " " + (r.title || "") + " " + formatAuthors(r, 20) + " " + (r.year || "")).toLowerCase().includes(q));
  if (!list.length) {
    setRefsCount(rf.refs.length ? "0 matching references" : "0 references");
    body.replaceChildren(h("div", { class: "small" }, rf.refs.length ? "No matching references." : "No references in your bibliography yet."));
    return;
  }
  const shown = list.length > 200 ? " (showing 200)" : "";
  const label = q ? (list.length === 1 ? "matching reference" : "matching references") : (list.length === 1 ? "reference" : "references");
  setRefsCount(list.length + " " + label + shown);
  body.replaceChildren(h("div", { class: "ref-list" }, ...list.slice(0, 200).map((r) => {
    const meta = [formatAuthors(r), r.year, r.venue].filter(Boolean).join(" · ");
    const secondary = [r.key, r.type].filter(Boolean).join(" · ");
    return h("div", { class: "ref-row" },
      h("div", { class: "ref-main" },
        h("div", { class: "ref-title", title: secondary || "" }, r.title || r.key),
        meta ? h("div", { class: "small" }, meta) : null,
        secondary ? h("div", { class: "small ref-row-meta" }, secondary) : null,
      ),
      h("div", { class: "ref-row-acts" },
        h("button", { type: "button", class: "ghost small", title: "Insert citation at cursor",
          onclick: () => insertCite(r.key) }, "Cite"),
      ),
    );
  })));
}

function renderHealth() {
  const body = $("#refs-body"), hl = rf.health;
  if (!hl) {
    setRefsCount("");
    body.replaceChildren(h("div", { class: "small" }, "Run a citation check to scan your paper."));
    return;
  }
  if (hl.raw && !hl.missing?.length && !hl.unused?.length && !hl.duplicates?.length && !hl.incomplete?.length) {
    setRefsCount("Citation report ready");
    body.replaceChildren(
      h("div", { class: "small" }, "Citation report ready."),
      h("details", { class: "adv-section" },
        h("summary", {}, "Show raw report"),
        h("pre", { class: "git-raw" }, hl.raw.slice(0, 6000)),
      ),
    );
    return;
  }
  /** @type {HTMLElement[]} */
  const parts = [];
  const block = (/** @type {string} */ title, /** @type {any[]} */ items, /** @type {string} */ cls) => {
    if (!items || !items.length) return;
    parts.push(h("h4", { class: cls }, title + " (" + items.length + ")"));
    parts.push(h("div", { class: "ref-chips" }, ...items.slice(0, 80).map((k) =>
      h("span", { class: "git-pill " + cls }, typeof k === "string" ? k : String(k?.key || "")),
    )));
  };
  block("Missing citations", hl.missing, "warn");
  block("Duplicate references", hl.duplicates, "warn");
  block("Uncited references", hl.unused, "");
  if (Array.isArray(hl.incomplete) && hl.incomplete.length) {
    parts.push(h("h4", {}, "Incomplete entries (" + hl.incomplete.length + ")"));
    parts.push(h("div", { class: "ref-list" }, ...hl.incomplete.slice(0, 40).map((/** @type {any} */ x) =>
      h("div", { class: "ref-row" },
        h("div", { class: "ref-main" }, h("b", {}, x.key || ""), " — ", (x.missing || []).join(", ")),
      ),
    )));
  }
  const total = (hl.missing?.length || 0) + (hl.duplicates?.length || 0) + (hl.unused?.length || 0) + (hl.incomplete?.length || 0);
  setRefsCount(total ? total + (total === 1 ? " item to review" : " items to review") : "All citations look healthy");
  if (!parts.length) parts.push(h("div", { class: "git-pill ok" }, "All citations look healthy!"));
  body.replaceChildren(...parts);
}

async function runSearch() {
  const input = /** @type {HTMLInputElement} */ ($("#refs-query"));
  const src = /** @type {HTMLSelectElement} */ ($("#refs-src")).value;
  const q = input.value.trim();
  if (!q || !rf.paper) return;
  const body = $("#refs-body");
  setRefsCount("Searching…");
  body.replaceChildren(h("div", { class: "small" }, "Searching academic databases…"));
  try {
    const r = await api("POST", "/api/references/search", { paper: rf.paper, query: q, source: src });
    const items = Array.isArray(r.results) ? r.results : [];
    if (!items.length) {
      setRefsCount("0 results");
      body.replaceChildren(h("div", { class: "small" }, r.text || "No results found."));
      return;
    }
    setRefsCount(items.length === 1 ? "1 result" : items.length + " results");
    body.replaceChildren(h("div", { class: "ref-list" }, ...items.map((/** @type {any} */ it) => {
      const addKey = (typeof it.key === "string" && it.key.trim())
        || (typeof it.doi === "string" && it.doi.trim())
        || "";
      const actionBtn = addKey ? h("button", {
        type: "button", class: "primary small",
        onclick: async (/** @type {any} */ e) => {
          const btn = e.currentTarget;
          btn.disabled = true; btn.textContent = "Adding…";
          try {
            const prevKeys = new Set(rf.refs.map((x) => x.key));
            const add = await api("POST", "/api/references/add", {
              paper: rf.paper,
              key: addKey,
              ...(it.doi ? { doi: it.doi } : {}),
            });
            flash(add.text || "Reference added.", 4000);
            btn.textContent = "Added";
            await loadRefs();
            const textMatch = typeof add.text === "string"
              ? add.text.match(/^added (\S+) to /i) || add.text.match(/^(\S+) is already in /i)
              : null;
            const addedKey = (typeof add.key === "string" && add.key)
              || (textMatch && textMatch[1])
              || rf.refs.find((x) => x.key && !prevKeys.has(x.key))?.key
              || "";
            if (addedKey && refsHooks.onInsert && !btn.parentElement?.querySelector(".ref-cite-now")) {
              btn.after(h("button", {
                type: "button", class: "ghost small ref-cite-now",
                title: "Insert citation at cursor",
                onclick: () => insertCite(addedKey),
              }, "Cite"));
            }
          } catch (err) {
            btn.disabled = false; btn.textContent = "Add";
            flash(/** @type {Error} */ (err).message, 7000);
          }
        },
      }, "Add") : it.arxivId ? h("button", {
        type: "button", class: "ghost small", disabled: true,
        title: "No DOI on this arXiv record — search Papers to add verified BibTeX",
      }, "Add") : null;
      return h("div", { class: "ref-row" },
        h("div", { class: "ref-main" },
          h("div", { class: "ref-title" }, it.title || "(untitled)"),
          h("div", { class: "small" }, [
            formatAuthors(it),
            it.year, it.venue, it.doi ? "DOI: " + it.doi : it.arxivId ? "arXiv: " + it.arxivId : "",
          ].filter(Boolean).join(" · ")),
        ),
        actionBtn ? h("div", { class: "ref-row-acts" }, actionBtn) : null,
      );
    })));
  } catch (e) {
    setRefsCount("");
    body.replaceChildren(h("div", { class: "dlg-err" }, /** @type {Error} */ (e).message));
  }
}

async function loadRefs() {
  if (!S.paper || S.paper === ".dev") return;
  rf.paper = S.paper;
  const body = $("#refs-body");
  if (rf.tab !== "search") body.replaceChildren(h("div", { class: "small" }, "Loading references…"));
  try {
    const r = await api("GET", "/api/references?paper=" + encodeURIComponent(rf.paper));
    rf.refs = Array.isArray(r.entries) ? r.entries : [];
    rf.health = r.health || null;
    renderTabs();
  } catch (e) {
    setRefsCount("");
    body.replaceChildren(h("div", { class: "dlg-err" }, /** @type {Error} */ (e).message));
  }
}

export function openRefs(/** @type {"bib" | "health" | "search"} */ tab = "bib") {
  const dlg = $("#refs-dlg");
  if (!dlg || !S.paper || S.paper === ".dev") return;
  rf.tab = tab;
  if (!dlg.open) dlg.showModal();
  loadRefs();
}

export function wireRefs() {
  const dlg = $("#refs-dlg");
  if (!dlg) return;
  $("#refs-close").onclick = () => dlg.close();
  $("#refs-refresh").onclick = loadRefs;
  dlg.querySelectorAll("[data-rtab]").forEach((btn) => {
    const el = /** @type {HTMLButtonElement} */ (btn);
    el.onclick = () => { rf.tab = /** @type {any} */ (el.dataset.rtab); renderTabs(); };
  });
  $("#refs-filter").addEventListener("input", renderBibList);
  $("#refs-search-go").onclick = runSearch;
  $("#refs-query").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); runSearch(); }
  });
}
