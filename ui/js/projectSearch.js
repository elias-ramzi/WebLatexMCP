// @ts-check
// Project-wide source search (backed by search_files with excludeComments) & active-file LaTeX outline.
import { $, h, api, S } from "./dom.js";

/** @type {{ openFile?: (path: string, line?: number) => void, getActive?: () => { path: string, text: string } | null, showPdf?: (path: string, line: number) => void }} */
export const searchHooks = {};

/** Parse headings, environments with captions/labels, and \label{}s from raw LaTeX text.
 * @param {string} text
 * @returns {Array<{ kind: string, label: string, line: number, level: number }>} */
export function extractLatexOutline(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  /** @type {Array<{ kind: string, label: string, line: number, level: number }>} */
  const out = [];
  const levels = { part: 0, chapter: 0, section: 1, subsection: 2, subsubsection: 3, paragraph: 4 };
  let env = "";
  for (let i = 0; i < lines.length; i++) {
    // Strip unescaped % comments
    let ln = lines[i];
    const pct = ln.search(/(?<!\\)%/);
    if (pct >= 0) ln = ln.slice(0, pct);
    if (!ln.trim()) continue;
    const hm = ln.match(/\\(part|chapter|section|subsection|subsubsection|paragraph)\*?(?:\[[^\]]*\])?\{([^}]+)\}/);
    if (hm) {
      const k = /** @type {keyof typeof levels} */ (hm[1]);
      out.push({ kind: "heading", label: hm[2].trim(), line: i + 1, level: levels[k] ?? 1 });
      continue;
    }
    const bm = ln.match(/\\begin\{(figure|table|algorithm|theorem|lemma|proposition|definition)\*?\}/);
    if (bm) { env = bm[1]; out.push({ kind: env, label: env[0].toUpperCase() + env.slice(1), line: i + 1, level: 2 }); continue; }
    const em = ln.match(/\\end\{(figure|table|algorithm|theorem|lemma|proposition|definition)\*?\}/);
    if (em) { env = ""; continue; }
    const cm = env && ln.match(/\\caption(?:\[[^\]]*\])?\{([^}]+)\}/);
    if (cm && out.length) {
      const prev = out[out.length - 1];
      if (prev.kind === env && !prev.label.includes(":")) prev.label += ": " + cm[1].trim().slice(0, 60);
    }
    const lm = ln.match(/\\label\{([^}]+)\}/);
    if (lm && !env) {
      out.push({ kind: "label", label: lm[1].trim(), line: i + 1, level: 3 });
    }
  }
  return out;
}

export function openProjectSearch() {
  const dlg = $("#search-dlg");
  if (!dlg || !S.paper || S.paper === ".dev") return;
  if (!dlg.open) dlg.showModal();
  const input = /** @type {HTMLInputElement} */ ($("#ps-query"));
  input.focus();
  input.select();
}

async function runProjectSearch() {
  const paper = S.paper;
  if (!paper || paper === ".dev") return;
  const query = (/** @type {HTMLInputElement} */ ($("#ps-query")).value || "").trim();
  const regex = /** @type {HTMLInputElement} */ ($("#ps-regex")).checked;
  const caseSensitive = /** @type {HTMLInputElement} */ ($("#ps-case")).checked;
  const excludeComments = /** @type {HTMLInputElement} */ ($("#ps-nocom")).checked;
  const body = $("#ps-results");
  if (!query) { body.replaceChildren(h("div", { class: "small" }, "Enter a search query.")); return; }
  body.replaceChildren(h("div", { class: "small" }, "Searching project files…"));
  try {
    const r = await api("POST", "/api/search", { paper, query, regex, caseSensitive, excludeComments });
    const hits = Array.isArray(r.matches) ? r.matches : [];
    if (!hits.length) {
      body.replaceChildren(h("div", { class: "small" },
        "No matches found" + (r.commentMatches ? " (" + r.commentMatches + " hidden in % comments)." : ".")));
      return;
    }
    /** @type {Map<string, any[]>} */
    const grouped = new Map();
    for (const m of hits) {
      const k = m.path || m.file || "?";
      if (!grouped.has(k)) grouped.set(k, []);
      grouped.get(k)?.push(m);
    }
    /** @type {HTMLElement[]} */
    const els = [];
    if (r.commentMatches) els.push(h("div", { class: "small" }, r.commentMatches + " match(es) hidden in % comments."));
    for (const [file, items] of grouped) {
      els.push(h("div", { class: "ps-file" }, file + " (" + items.length + ")"));
      for (const it of items) {
        const line = typeof it.line === "number" ? it.line : undefined;
        els.push(h("button", {
          type: "button", class: "ps-hit",
          onclick: () => { $("#search-dlg").close(); searchHooks.openFile?.(file, line); },
        },
        line ? h("span", { class: "ps-ln" }, String(line)) : null,
        h("span", { class: "ps-txt" }, String(it.text ?? it.match ?? "").trim())));
      }
    }
    body.replaceChildren(...els);
  } catch (e) {
    body.replaceChildren(h("div", { class: "dlg-err" }, /** @type {Error} */ (e).message));
  }
}

export function openOutline() {
  const dlg = $("#outline-dlg");
  if (!dlg) return;
  const active = searchHooks.getActive?.();
  if (!active) return;
  const items = extractLatexOutline(active.text);
  $("#ol-title").textContent = "Outline · " + active.path;
  const body = $("#ol-body");
  if (!items.length) {
    body.replaceChildren(h("div", { class: "small" }, "No sections, figures, tables, or labels found in this file."));
  } else {
    body.replaceChildren(...items.map((it) =>
      h("div", { class: "ol-row ol-lv" + it.level },
        h("button", {
          type: "button", class: "ghost ol-jump",
          onclick: () => { dlg.close(); searchHooks.openFile?.(active.path, it.line); },
        },
        h("span", { class: "ol-kind" }, it.kind === "heading" ? "§" : it.kind === "label" ? "#" : it.kind[0].toUpperCase()),
        h("span", { class: "ol-lbl" }, it.label),
        h("span", { class: "ps-ln" }, String(it.line))),
        searchHooks.showPdf ? h("button", {
          type: "button", class: "ghost small", title: "Jump to PDF",
          onclick: () => { dlg.close(); searchHooks.showPdf?.(active.path, it.line); },
        }, "PDF") : null,
      ),
    ));
  }
  if (!dlg.open) dlg.showModal();
}

export function wireProjectSearch() {
  const sd = $("#search-dlg");
  if (sd) {
    $("#ps-close").onclick = () => sd.close();
    $("#ps-go").onclick = runProjectSearch;
    $("#ps-query").addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); runProjectSearch(); }
    });
  }
  const od = $("#outline-dlg");
  if (od) $("#ol-close").onclick = () => od.close();
}
