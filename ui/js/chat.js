// @ts-check
// A paper's conversation with its agent (Claude, Mistral, … — /api/state's `agents` says which
// run): the items (cc-servers' addItem, stepsGroup, toolInput, userBubble), the working line, the
// cards the agent asks with (questions, plans, permissions), the message box with its command
// picker, and the agent, model, effort and mode pills. Ported from cc-servers' chat view; what
// differs is the source: /api/chat of web-latex-mcp ui, fed by the UI's agent backends, instead of
// a transcript and a terminal.
import { $, h, api, flash, ICONS, ago, when, sideStore, smooth, menuInit, menuOpen, menuClose, focusFirstMenuItem, ANCHORED,
  S, TOKEN, readSseStream } from "./dom.js";
import { uiConfirm, copyWithTick, toClipboard, uiShowCopy } from "./dialogs.js";
import { md, mdInline, linkNodes, COPY_SVG } from "./md.js";

export const chat = {
  /** @type {string | null} */ paper: null,
  offset: 0,
  /** @type {string | null} */ epoch: null,
  /** @type {Map<string, any>} */ tools: new Map(),
  /** @type {any} */ last: null,
  /** @type {any} */ timer: null,
  /** @type {AbortController | null} */ streamAbort: null,
  /** @type {any} */ streamRetryTimer: null,
  streamBackoff: 0,
  streamActive: false,
  liveText: "",
  liveThinking: "",
  /** @type {number | null} */ liveRaf: null,
  gen: 0,
  /** @type {Array<{ text: string, el: any }>} */ pending: [],
  /** @type {string | null} */ spin: null,
  spinAt: 0,
  spinFor: 0,
  stick: true,
  askKey: "",
  /** @type {any[] | null} */ commands: null,
  picker: { on: false, sel: 0, /** @type {any[]} */ rows: [] },
  /** @type {((paper: string, r: any, items: any[], first: boolean) => void) | null} */ onPoll: null,
  /** @type {((paper: string | null) => void) | null} */ onPaperChange: null,
  /** @type {((file: string, line?: number) => void) | null} */ onOpenFile: null,
};

const VIEW = { stepsOpen: sideStore("steps-open") === true };

// ---- plain-English tool labels (internal branching stays on canonical tool names)
/** @type {Record<string, [string, string, string]>} [label, active, plural] */
const TOOL_LABEL = {
  edit_file: ["Edited file", "Editing", "Edited files"],
  Edit: ["Edited file", "Editing", "Edited files"],
  MultiEdit: ["Edited file", "Editing", "Edited files"],
  NotebookEdit: ["Edited notebook", "Editing", "Edited notebooks"],
  write_file: ["Updated file", "Updating", "Updated files"],
  Write: ["Updated file", "Updating", "Updated files"],
  delete_file: ["Deleted file", "Deleting", "Deleted files"],
  read_file: ["Read file", "Reading", "Read files"],
  Read: ["Read file", "Reading", "Read files"],
  search_files: ["Searched paper", "Searching", "Searched paper"],
  Grep: ["Searched paper", "Searching", "Searched paper"],
  Glob: ["Listed files", "Listing files", "Listed files"],
  list_files: ["Listed files", "Listing files", "Listed files"],
  compile: ["Updated PDF", "Updating PDF", "Updated PDF"],
  project_sync: ["Synced with Overleaf", "Syncing with Overleaf", "Synced with Overleaf"],
  push: ["Sent to Overleaf", "Sending to Overleaf", "Sent to Overleaf"],
  commit: ["Saved version", "Saving version", "Saved versions"],
  revert: ["Undid version", "Undoing version", "Undid versions"],
  reset_to_remote: ["Restored Overleaf version", "Restoring Overleaf version", "Restored Overleaf version"],
  discard: ["Discarded changes", "Discarding changes", "Discarded changes"],
  status: ["Checked status", "Checking status", "Checked status"],
  diff: ["Reviewed changes", "Reviewing changes", "Reviewed changes"],
  log: ["Checked history", "Checking history", "Checked history"],
  shelve: ["Set draft aside", "Setting draft aside", "Set drafts aside"],
  unshelve: ["Restored draft", "Restoring draft", "Restored drafts"],
  add_asset: ["Added figure/file", "Adding figure/file", "Added figures/files"],
  search_references: ["Searched references", "Searching references", "Searched references"],
  search_arxiv: ["Searched references", "Searching references", "Searched references"],
  verify_citations: ["Checked citations", "Checking citations", "Checked citations"],
  list_references: ["Listed references", "Listing references", "Listed references"],
  add_citation: ["Added citation", "Adding citation", "Added citations"],
  render_pages: ["Checked PDF", "Checking PDF", "Checked PDF"],
  extract_text: ["Checked PDF", "Checking PDF", "Checked PDF"],
  pdf_geometry: ["Checked PDF", "Checking PDF", "Checked PDF"],
  list_comments: ["Reviewed comments", "Reviewing comments", "Reviewed comments"],
  resolve_comments: ["Reviewed comments", "Reviewing comments", "Reviewed comments"],
  Bash: ["Ran a check", "Running a check", "Ran checks"],
  WebFetch: ["Checked web source", "Checking web source", "Checked web sources"],
  WebSearch: ["Checked web source", "Checking web source", "Checked web sources"],
  set_rewrite_mode: ["Changed editing style", "Changing editing style", "Changed editing style"],
  set_compile_defaults: ["Changed PDF settings", "Changing PDF settings", "Changed PDF settings"],
  register_project: ["Added paper", "Adding paper", "Added papers"],
  unregister_project: ["Removed paper", "Removing paper", "Removed papers"],
  list_projects: ["Listed papers", "Listing papers", "Listed papers"],
  server_info: ["Checked setup", "Checking setup", "Checked setup"],
};

/** @param {string} name @param {"label" | "active" | "plural"} [form] */
function friendlyTool(name, form = "label") {
  const entry = name && Object.hasOwn(TOOL_LABEL, name) ? TOOL_LABEL[name] : null;
  if (!entry) return name ? name.replace(/[_-]+/g, " ") : "Action";
  return form === "active" ? entry[1] : form === "plural" ? entry[2] : entry[0];
}

/** @param {string} name @param {string} [summary] */
function activeToolPhrase(name, summary) {
  const active = friendlyTool(name, "active");
  const isTargetVerb = active === "Editing" || active === "Updating" || active === "Deleting" ||
    active === "Reading" || active === "Searching";
  if (isTargetVerb) {
    const clean = (summary || "").trim();
    if (clean && !clean.includes("\n") && clean.length <= 60) return active + " " + clean + "…";
    return active + (active === "Searching" ? " paper…" : " file…");
  }
  return active + "…";
}

// ---- items
function stepsGroup() {
  const log = $("#c-log"), last = log.lastElementChild;
  if (last && last.classList.contains("m-steps")) return last._g;
  const g = { n: 0, names: new Map(), errors: 0, touched: false, sum: h("summary", {}), body: h("div", { class: "steps" }),
    /** @type {any} */ el: null };
  g.el = h("details", { class: "m-steps", open: VIEW.stepsOpen }, g.sum, g.body);
  g.el._g = g;
  g.el.addEventListener("click", (/** @type {Event} */ e) => { if (e.target === g.sum) g.touched = true; });
  log.append(g.el);
  return g;
}
/** @param {any} g */
function stepsLabel(g) {
  /** @type {Map<string, { label: string, plural: string, count: number }>} */
  const grouped = new Map();
  for (const [n, c] of g.names) {
    const label = friendlyTool(n, "label");
    const plural = friendlyTool(n, "plural");
    const prev = grouped.get(label);
    if (prev) prev.count += c;
    else grouped.set(label, { label, plural, count: c });
  }
  const names = [...grouped.values()].map((x) => (x.count > 1 ? x.plural : x.label)).join(" · ");
  const issueText = g.errors ? " (" + g.errors + (g.errors === 1 ? " issue)" : " issues)") : "";
  g.sum.textContent = (names || "Working notes") + issueText;
}
function closeSteps() {
  const last = $("#c-log").lastElementChild;
  if (last && last.classList.contains("m-steps") && !last._g.touched && !VIEW.stepsOpen) last.open = false;
}

const RETRY_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/>' +
  '<path d="M3 3v5h5"/></svg>';

/** @param {number} ms */
function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60000) return (ms / 1000).toFixed(1) + " s";
  return fmtElapsed(ms);
}

/** @param {any} it */
function answerActs(it) {
  const copy = h("button", { type: "button", title: "Copy", "aria-label": "Copy",
    onclick: () => copyWithTick(copy, it.text, "The answer") });
  copy.innerHTML = COPY_SVG;  // constant SVG
  const exact = it.t ? new Date(it.t).toLocaleString() : "";
  const assistantName = it.agent ? agentLabel(it.agent) : "";
  const friendlyModel = it.model ? modelLabel(it.model) : "";
  const modelTip = friendlyModel
    ? (it.model && it.model !== friendlyModel ? friendlyModel + " (" + it.model + ")" : friendlyModel)
    : "";
  const tip = [assistantName, modelTip].filter(Boolean).join(" · ");
  const shown = assistantName || friendlyModel;
  return h("div", { class: "m-acts" }, copy,
    shown ? h("span", { class: "ago", title: tip }, shown) : null,
    it.t ? h("span", { class: "ago", "data-t": it.t, title: exact }, ago(it.t)) : null);
}
/** Put text into the message box ready to edit and send. @param {string} text */
function loadIntoInput(text) {
  const box = $("#c-input");
  box.value = text;
  growInput();
  updateSendBtn();
  pickerUpdate();
  saveDraft();
  box.focus();
  try { box.setSelectionRange(text.length, text.length); } catch { /* not selectable */ }
}
/** Under each of your messages, on hover as on claude.ai: copy, edit & resend, or retry. @param {any} it */
function userActs(it) {
  const copy = h("button", { type: "button", title: "Copy", "aria-label": "Copy",
    onclick: () => copyWithTick(copy, it.text, "The message") });
  copy.innerHTML = COPY_SVG;  // constant SVG
  const edit = h("button", { type: "button", title: "Edit & resend", "aria-label": "Edit & resend",
    onclick: () => loadIntoInput(it.text) });
  edit.innerHTML = ICONS.pen;  // constant SVG
  const retry = h("button", { type: "button", title: "Retry", "aria-label": "Retry",
    onclick: () => { void chatSay(it.text).catch((e) => flash(/** @type {Error} */ (e).message, 8000)); } });
  retry.innerHTML = RETRY_SVG;  // constant SVG
  return h("div", { class: "m-acts m-uacts" }, edit, retry, copy);
}
setInterval(() => {
  if (document.hidden) return;
  document.querySelectorAll(".m-acts .ago[data-t]").forEach((e) => {
    e.textContent = ago(/** @type {HTMLElement} */ (e).dataset.t || "");
  });
}, 30000);

/** @param {string} text @param {string} whenText @param {boolean} [pending] @param {boolean} [viaVoice] */
function userBubble(text, whenText, pending, viaVoice) {
  let mark = null;
  if (viaVoice) {
    mark = h("span", { class: "m-voice-mark", title: "Sent by voice mode", "aria-label": "Sent by voice mode" });
    mark.innerHTML = ICONS.voice;
  }
  return h("div", { class: "m-user" + (pending ? " pending" : "") + (viaVoice ? " from-voice" : "") },
    mark, linkNodes(text, true), h("span", { class: "when" }, whenText));
}

/** @param {any} it */
function addItem(it) {
  let log = $("#c-log");
  if (it.k === "user") {  // the message the page showed while it was being sent
    const i = chat.pending.findIndex((x) => x.text === it.text.trim());
    if (i >= 0) {
      const el = chat.pending[i].el;
      chat.pending.splice(i, 1);
      if (el.isConnected) {
        if (el === log.lastElementChild) closeSteps();
        const b = userBubble(it.text, when(it.t), false, it.viaVoice === true);
        if (el.classList.contains("arrive")) {
          b.classList.add("arrive");
          b.style.animationDelay = (70 - (performance.now() - el._t0)) + "ms";
          b.addEventListener("animationend", () => b.classList.remove("arrive"), { once: true });
        }
        el.replaceWith(b, userActs(it));
        return;
      }
      el.remove();
    }
  }
  if (it.k === "tool" && it.name === "ExitPlanMode") {  // Claude's plan: in the conversation, not among its steps
    closeSteps();
    const state = h("span", { class: "tstate run" }, "…");
    const body = h("div", { class: "m-text plan-md" });
    body.innerHTML = md(String((it.input && it.input.plan) || ""));
    const el = h("details", { class: "m-plan", open: true }, h("summary", {}, h("span", { class: "tname" }, "Plan"),
      state), body);
    if (it.id) chat.tools.set(it.id, { el, state, body, plan: true });
    log.append(el);
    return;
  }
  const parentTool = it.parentToolUseId ? chat.tools.get(it.parentToolUseId) : null;
  if (parentTool) {
    if (!parentTool.nested) {
      parentTool.nested = h("div", { class: "nested-steps" });
      Object.assign(parentTool.nested.style, {
        marginLeft: "10px", paddingLeft: "10px", borderLeft: "2px solid var(--line)",
        display: "flex", flexDirection: "column", gap: "6px",
      });
      parentTool.body.append(parentTool.nested);
    }
    log = parentTool.nested;
  } else if (it.k === "tool" || it.k === "thinking") {
    const g = stepsGroup();
    g.n++;
    if (it.k === "tool") g.names.set(it.name, (g.names.get(it.name) || 0) + 1);
    stepsLabel(g);
    log = g.body;
  } else if (it.k !== "result") closeSteps();
  if (it.k === "user") {
    log.append(userBubble(it.text, when(it.t), false, it.viaVoice === true), userActs(it));
  } else if (it.k === "text") {
    const el = h("div", { class: "m-text" });
    el.innerHTML = md(it.text);  // md() escapes all of the text: see esc()
    log.append(el);
    log.append(answerActs(it));
  } else if (it.k === "thinking") {
    log.append(h("details", { class: "m-think" }, h("summary", {}, "Working notes"),
      h("div", { class: "tbody" }, h("pre", {}, it.text))));
  } else if (it.k === "tool") {
    const showDur = typeof it.durationMs === "number" && it.durationMs >= 1000;
    const dur = showDur ? h("span", { class: "tsum", style: "flex:none" }, fmtDuration(it.durationMs)) : null;
    const state = h("span", { class: "tstate run" }, "…");
    const tname = h("span", { class: "tname" }, activeToolPhrase(it.name, it.name === "Bash" ? "" : it.summary));
    const headSum = it.name === "Bash"
      ? (it.input && it.input.description ? String(it.input.description) : "")
      : (it.summary || "");
    const advDur = h("div", { class: "lbl", hidden: typeof it.durationMs !== "number" },
      typeof it.durationMs === "number" ? "Duration: " + fmtDuration(it.durationMs) : "");
    const adv = buildAdvSection(it, typeof it.durationMs === "number" ? it.durationMs : undefined, advDur);
    const primary = toolPrimaryView(it);
    const body = h("div", { class: "tbody" }, ...primary, adv);
    const el = h("details", { class: "m-tool" },
      h("summary", {}, tname, h("span", { class: "tsum" }, headSum), dur, state), body);
    if (it.id) chat.tools.set(it.id, { el, tname, state, body, dur, advDur, it });
    log.append(el);
  } else if (it.k === "result") {
    const t = chat.tools.get(it.id);
    if (!t) return;
    t.done = true;
    if (t.tname && t.it?.name) t.tname.textContent = friendlyTool(t.it.name);
    if (typeof it.durationMs === "number") {
      if (t.advDur) {
        t.advDur.textContent = "Duration: " + fmtDuration(it.durationMs);
        t.advDur.hidden = false;
      }
      if (it.durationMs >= 1000) {
        if (t.dur) t.dur.textContent = fmtDuration(it.durationMs);
        else {
          t.dur = h("span", { class: "tsum", style: "flex:none" }, fmtDuration(it.durationMs));
          t.state.before(t.dur);
        }
      } else if (t.dur) {
        t.dur.remove();
        t.dur = null;
      }
    }
    if (t.plan) {
      const text = it.text || "", ok = !it.error;
      t.state.className = "tstate " + (ok ? "ok" : "bad");
      t.state.textContent = ok ? "✓ approved" : "changes asked";
      if (!ok) {
        t.el.open = false;
        if (text) t.el.append(h("div", { class: "pc-said" }, text));
      }
      return;
    }
    t.state.className = "tstate " + (it.error ? "bad" : "ok");
    const g = t.el.closest(".m-steps");
    if (it.error && g && !t.it?.parentToolUseId) { g._g.errors++; stepsLabel(g._g); }
    t.state.textContent = it.error ? "✗ issue" : "✓";
    const resultNodes = [h("div", { class: "lbl" }, it.error ? "Issue" : "Result"),
      h("pre", { class: it.error ? "err" : "" }, it.text ? linkNodes(it.text) : "(no output)")];
    const advEl = t.body.querySelector(":scope > details.adv-section");
    if (advEl) advEl.before(...resultNodes);
    else t.body.append(...resultNodes);
  } else if (it.k === "cmd") {
    log.append(h("div", { class: "m-cmd" }, it.text));
  } else if (it.k === "note") {
    const el = h("div", { class: "m-note" });
    el.innerHTML = mdInline(it.text);  // escaped by mdInline: see esc()
    log.append(el);
  }
}

/** CodeMirror module, loaded lazily for unified diffs. @type {any} */
let cmDiffMod = null;
/** @type {Promise<any> | null} */
let cmDiffLoading = null;
function ensureCmDiff() {
  if (cmDiffMod) return Promise.resolve(cmDiffMod);
  if (!cmDiffLoading) {
    cmDiffLoading = import(/** @type {string} */ ("/static/vendor/codemirror.js"))
      .then((m) => { cmDiffMod = m; return m; })
      .catch(() => { cmDiffLoading = null; return null; });
  }
  return cmDiffLoading;
}

/** @param {string} s @returns {number[]} */
function lineStarts(s) {
  const out = [0];
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) out.push(i + 1);
  return out;
}
/** @param {number[]} starts @param {number} pos @returns {number} */
function lineAt(starts, pos) {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** @param {any} pre @param {string} a @param {string} b @param {any} cm */
function renderUnifiedDiff(pre, a, b, cm) {
  const CTX = 2;
  const changes = cm.diff(a, b, { scanLimit: 500, timeout: 300 });
  if (!changes || !changes.length) {
    pre.append(h("span", { class: "ctx" }, "  (no changes)\n"));
    return;
  }
  const aLines = a.split("\n"), bLines = b.split("\n");
  const aStarts = lineStarts(a), bStarts = lineStarts(b);
  /** @type {Array<{ sA: number, eA: number, sB: number, eB: number }>} */
  const raw = changes.map((/** @type {any} */ d) => ({
    sA: lineAt(aStarts, d.fromA),
    eA: Math.min(aLines.length, lineAt(aStarts, d.toA) + 1),
    sB: lineAt(bStarts, d.fromB),
    eB: Math.min(bLines.length, lineAt(bStarts, d.toB) + 1),
  }));
  /** @type {Array<{ sA: number, eA: number, sB: number, eB: number }>} */
  const merged = [];
  for (const r of raw) {
    const prev = merged[merged.length - 1];
    if (prev && (r.sA <= prev.eA || r.sB <= prev.eB)) {
      prev.eA = Math.max(prev.eA, r.eA);
      prev.eB = Math.max(prev.eB, r.eB);
    } else merged.push({ ...r });
  }
  // Trim unchanged boundary lines from each merged span so pure inserts/deletes stay crisp.
  const trimmed = [];
  for (const r of merged) {
    while (r.sA < r.eA && r.sB < r.eB && aLines[r.sA] === bLines[r.sB]) { r.sA++; r.sB++; }
    while (r.eA > r.sA && r.eB > r.sB && aLines[r.eA - 1] === bLines[r.eB - 1]) { r.eA--; r.eB--; }
    if (r.sA < r.eA || r.sB < r.eB) trimmed.push(r);
  }
  if (!trimmed.length) {
    pre.append(h("span", { class: "ctx" }, "  (no changes)\n"));
    return;
  }
  // Group changed spans separated by at most 2*CTX unchanged lines into unified hunks.
  /** @type {Array<Array<{ sA: number, eA: number, sB: number, eB: number }>>} */
  const hunks = [[trimmed[0]]];
  for (let i = 1; i < trimmed.length; i++) {
    const cur = trimmed[i], group = hunks[hunks.length - 1], prev = group[group.length - 1];
    if (cur.sA - prev.eA <= CTX * 2 && cur.sB - prev.eB <= CTX * 2) group.push(cur);
    else hunks.push([cur]);
  }
  for (const group of hunks) {
    const first = group[0], last = group[group.length - 1];
    const startA = Math.max(0, first.sA - CTX), endA = Math.min(aLines.length, last.eA + CTX);
    const startB = Math.max(0, first.sB - CTX);
    pre.append(h("span", { class: "hunk" }, "Line " + (startB + 1) + "\n"));
    let posA = startA;
    for (const r of group) {
      while (posA < r.sA) {
        pre.append(h("span", { class: "ctx" }, "  " + aLines[posA] + "\n"));
        posA++;
      }
      for (let i = r.sA; i < r.eA; i++) pre.append(h("span", { class: "del" }, "- " + aLines[i] + "\n"));
      for (let i = r.sB; i < r.eB; i++) pre.append(h("span", { class: "add" }, "+ " + bLines[i] + "\n"));
      posA = r.eA;
    }
    while (posA < endA) {
      pre.append(h("span", { class: "ctx" }, "  " + aLines[posA] + "\n"));
      posA++;
    }
  }
}

/** A diff of two texts, as unified hunks via CodeMirror diff (with a simple fallback until loaded). @param {any} pre */
function diffLines(pre, oldS, newS) {
  const a = String(oldS ?? ""), b = String(newS ?? "");
  if (cmDiffMod && typeof cmDiffMod.diff === "function") {
    renderUnifiedDiff(pre, a, b, cmDiffMod);
    return;
  }
  const chunk = h("span", {});
  for (const l of a.split("\n")) chunk.append(h("span", { class: "del" }, "- " + l + "\n"));
  for (const l of b.split("\n")) chunk.append(h("span", { class: "add" }, "+ " + l + "\n"));
  pre.append(chunk);
  void ensureCmDiff().then((cm) => {
    if (!cm || typeof cm.diff !== "function" || !chunk.isConnected) return;
    const next = h("span", {});
    renderUnifiedDiff(next, a, b, cm);
    chunk.replaceWith(next);
  });
}

/** Primary human-readable input view for a tool card or permission card (diffs/content only). @param {any} it */
function toolPrimaryView(it) {
  const inp = it.input || {};
  if ((it.name === "Edit" || it.name === "MultiEdit") && (inp.old_string != null || inp.edits)) {
    const pre = h("pre", {});
    const edits = Array.isArray(inp.edits) ? inp.edits : [{ old_string: inp.old_string, new_string: inp.new_string }];
    for (const e of edits) diffLines(pre, e.old_string, e.new_string);
    return [inp.file_path ? h("div", { class: "lbl" }, inp.file_path) : null, pre].filter(Boolean);
  }
  if (it.name === "edit_file" && Array.isArray(inp.edits)) {
    const pre = h("pre", {});
    for (const e of inp.edits) {
      if (!e || typeof e !== "object") continue;
      if (e.startLine != null) pre.append(h("span", { class: "hunk" }, "Line " + e.startLine + (e.endLine != null && e.endLine !== e.startLine ? "–" + e.endLine : "") + "\n"));
      diffLines(pre, e.oldString ?? "", e.newString);
    }
    return [inp.path ? h("div", { class: "lbl" }, inp.path) : null, pre].filter(Boolean);
  }
  if ((it.name === "Write" || it.name === "write_file") && inp.content != null) {
    return [h("div", { class: "lbl" }, inp.file_path || inp.path || ""), h("pre", {}, String(inp.content))];
  }
  if (it.name === "Bash" && inp.description) {
    return [h("div", { class: "lbl" }, inp.description)];
  }
  if (it.name === "WebFetch") {
    return [inp.url ? h("div", { class: "path" }, String(inp.url)) : null,
      inp.prompt ? h("div", { class: "desc" }, String(inp.prompt)) : null].filter(Boolean);
  }
  return [];
}

/** Technical details tucked under a collapsed "Show details" section. @param {any} it @param {number} [durationMs] @param {any} [durEl] */
function buildAdvSection(it, durationMs, durEl) {
  const inp = it.input || {};
  /** @type {any[]} */
  const kids = [h("div", { class: "lbl" }, "Tool: " + String(it.name || ""))];
  if (durEl) kids.push(durEl);
  else if (typeof durationMs === "number") kids.push(h("div", { class: "lbl" }, "Duration: " + fmtDuration(durationMs)));
  if (it.name === "Bash" && inp.command) {
    kids.push(h("pre", {}, linkNodes("$ " + inp.command)));
  } else if (Object.keys(inp).length) {
    kids.push(h("pre", {}, JSON.stringify(inp, null, 2)));
  }
  return h("details", { class: "adv-section" }, h("summary", {}, "Show details"), ...kids);
}

// ---- the cards: Claude's questions, its plan, and the calls it asks to make
const ASK_VERB = {
  Bash: "run a system command", Edit: "edit a file", MultiEdit: "edit a file", Write: "update a file",
  NotebookEdit: "edit a notebook", WebFetch: "check a web page", WebSearch: "search the web", Read: "read a file",
  Glob: "list files", Grep: "search your paper",
  read_file: "read a file", search_files: "search your paper", list_files: "list files",
  write_file: "update a file", edit_file: "edit a file", delete_file: "delete a file", add_asset: "add a figure or file",
  compile: "update the PDF", commit: "save a version", push: "upload to Overleaf", discard: "discard uncommitted changes",
  revert: "undo a version", reset_to_remote: "restore the Overleaf version", project_sync: "sync with Overleaf",
  add_citation: "add a citation", shelve: "set changes aside", unshelve: "restore set-aside changes",
  set_rewrite_mode: "change editing style", set_compile_defaults: "change PDF build settings",
  register_project: "add a paper", unregister_project: "remove a paper",
};

/** @param {string} id @param {any} body @returns {Promise<void>} */
export async function answerAsk(id, body) {
  return sendAnswer(id, body);
}

/** @param {string} id @param {any} body @returns {Promise<void>} */
async function sendAnswer(id, body) {
  try {
    await api("POST", "/api/answer", { paper: chat.paper, id, ...body });
    chat.askKey = "";
    $("#c-ask").hidden = true;
    syncNeeds();
  } catch (e) { flash(/** @type {Error} */ (e).message, 6000); }
  pollSoon();
}

// Claude's questions (AskUserQuestion), as claude.ai shows them: one at a time, the question in the card's head
// with "‹ 1 of 3 ›" to go between them, its options one per row (a round tick for one answer, a square one for
// several, what an option means under it), "Other" last (a line to type in, once ticked), then Skip and Next, or
// Send on the last one (Ctrl+Enter). 1-9 tick that option while the card has the focus.
/** @param {any} a @param {any} more @returns {{ kids: any[], keys: (e: KeyboardEvent) => void }} */
function askQuestions(a, more) {
  /** @type {any[]} */
  const qs = (a.input && a.input.questions) || [];
  const n = qs.length, steps = n > 1;
  let sending = false, cur = 0;  // cur: the question shown
  /** @type {Set<string>[]} */
  const picks = qs.map(() => new Set());
  const others = qs.map(() => ""), otherOn = qs.map(() => false);
  const answered = (/** @type {number} */ i) => picks[i].size > 0 || (otherOn[i] && others[i].trim() !== "");
  const answerOf = (/** @type {number} */ i) => {
    const chosen = (qs[i].options || []).map((/** @type {any} */ o) => o.label).filter((/** @type {string} */ l) => picks[i].has(l));
    if (otherOn[i] && others[i].trim()) chosen.push(others[i].trim());
    return chosen.join(", ");
  };
  const qtext = h("div", { class: "qt" }), count = h("span", { class: "qcount" });
  const prev = h("button", { type: "button", class: "ghost ico", "aria-label": "Previous question",
    title: "Previous question", onclick: () => go(cur - 1) }, "‹");
  const nextArrow = h("button", { type: "button", class: "ghost ico", "aria-label": "Next question",
    title: "Next question", onclick: () => go(cur + 1) }, "›");
  const nav = h("span", { class: "qnav", hidden: !steps }, prev, count, nextArrow);
  const isMac = typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  const main = h("button", { type: "button", class: "primary" }, h("span", { class: "lbl" }),
    isMac ? h("kbd", {}, "⌘", h("span", {}, "⏎")) : h("kbd", {}, "Ctrl", h("span", {}, "⏎")));
  const skip = h("button", { type: "button", class: "skip", title: "Answer none of them: " + agentLabel(curAgent(chat.last)) + " goes on",
    onclick: () => sendAnswer(a.id, { decision: "deny" }) }, "Skip");
  const left = h("span", { class: "qleft" });
  const tick = (/** @type {any} */ row, /** @type {boolean} */ on) => row.classList.toggle("on", on);
  const blocks = qs.map((q, i) => {
    const name = "ask-" + a.id + "-" + i, multi = !!q.multiSelect, type = multi ? "checkbox" : "radio";
    const otherText = h("input", { type: "text", placeholder: "Type your answer", "aria-label": "Other answer", hidden: true });
    const otherBox = h("input", { type, name, value: "\u0000other" });
    const otherRow = h("label", { class: "opt other" }, otherBox, h("span", { class: "ot" }, "Other", otherText));
    const rows = (q.options || []).map((/** @type {any} */ o) => {
      const box = h("input", { type, name, value: o.label });
      const row = h("label", { class: "opt" }, box, h("span", { class: "ot" }, o.label,
        o.description && o.description !== o.label ? h("span", { class: "d" }, o.description) : null));
      box.addEventListener("change", () => {
        if (!multi) { picks[i].clear(); otherOn[i] = false; otherText.hidden = true; tick(otherRow, false); }
        if (box.checked) picks[i].add(o.label); else picks[i].delete(o.label);
        rows.slice(0, -1).forEach((/** @type {any} */ x) => tick(x, x.querySelector("input").checked));
        draw();
      });
      return row;
    });
    otherBox.addEventListener("change", () => {
      otherOn[i] = otherBox.checked;
      if (!multi && otherBox.checked) {
        picks[i].clear();
        rows.forEach((/** @type {any} */ x) => tick(x, false));
      }
      tick(otherRow, otherBox.checked);
      otherText.hidden = !otherBox.checked;
      if (otherBox.checked) otherText.focus();
      draw();
    });
    otherText.addEventListener("input", () => { others[i] = otherText.value; draw(); });
    otherText.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
      if (e.key !== "Enter" || e.isComposing || e.shiftKey || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      if (otherText.value.trim()) main.click();
    });
    rows.push(otherRow);
    return h("div", { class: "q", hidden: i !== 0, role: steps ? "group" : null, "aria-label": q.question },
      multi ? h("div", { class: "qnote" }, "Pick as many as you like") : null, h("div", { class: "qopts" }, ...rows));
  });
  /** @param {number} i */
  function go(i) {
    cur = Math.max(0, Math.min(n - 1, i));
    blocks.forEach((b, j) => { b.hidden = j !== cur; });
    draw();
    // the next question's head in sight (a long one above a narrow window was left scrolled away)
    const head = qtext.parentElement;
    if (head && head.getBoundingClientRect().top < $("#c-scroll").getBoundingClientRect().top) {
      head.scrollIntoView({ block: "start", behavior: smooth() });
    }
  }
  function draw() {
    const last = cur === n - 1, todo = qs.filter((_q, i) => !answered(i)).length;
    qtext.textContent = qs[cur] ? qs[cur].question : "";
    count.textContent = (cur + 1) + " of " + n;
    prev.disabled = cur === 0;
    nextArrow.disabled = last;
    main.querySelector(".lbl").textContent = sending ? "Sending…" : last ? "Send" : "Next";
    main.disabled = sending || (last && todo > 0);
    skip.disabled = sending;
    const who = agentLabel(curAgent(chat.last));
    main.title = sending ? who + " is given your answers"
      : main.disabled ? (n > 1 ? "Answer every question first (" + todo + " left)" : "Pick an answer first")
        : last ? "Send your answers to " + who : "The next question";
    left.textContent = last && todo > 0 && n > 1 ? todo + (todo > 1 ? " questions" : " question") + " not answered" : "";
  }
  main.onclick = () => {
    if (main.disabled) return;
    if (cur < n - 1) { go(cur + 1); return; }
    /** @type {Record<string, string>} */
    const answers = {};
    qs.forEach((q, i) => { answers[q.question] = answerOf(i); });
    sending = true;
    draw();
    sendAnswer(a.id, { decision: "allow", answers }).finally(() => { sending = false; draw(); });
  };
  draw();
  return {
    kids: [h("div", { class: "qhead" }, qtext, nav), h("div", { class: "qbody" }, ...blocks),
      h("div", { class: "btns" }, more, left, h("span", { class: "grow" }), skip, main)],
    keys: (e) => {  // keys while the focus is in the card
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) { e.preventDefault(); main.click(); return; }
      if (/** @type {Element} */ (e.target).matches("input[type=text], textarea") || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = Number(e.key), boxes = blocks[cur] ? blocks[cur].querySelectorAll(".opt > input") : [];
      if (k >= 1 && k <= boxes.length) { e.preventDefault(); boxes[k - 1].click(); boxes[k - 1].focus(); }
    },
  };
}

const PLAN_MODES = [["acceptEdits", "Approve & apply edits"], ["default", "Approve (ask before each edit)"],
  ["auto", "Approve & continue automatically"]];
/** @param {any} a @param {any} more */
function planCard(a, more) {
  const body = h("div", { class: "m-text plan-md" });
  body.innerHTML = md(String((a.input && a.input.plan) || ""));
  const note = h("textarea", { placeholder: "What should change in the plan? (Keep planning sends it to " + agentLabel(curAgent(chat.last)) + ")" });
  return [h("div", { class: "ah" }, agentLabel(curAgent(chat.last)) + "'s plan", more), body,
    h("div", { class: "btns" }, ...PLAN_MODES.map(([mode, label], i) => h("button", { type: "button",
      class: i === 0 ? "primary" : "", onclick: () => sendAnswer(a.id, { decision: "allow", mode }) }, label))),
    note,
    h("div", { class: "btns" }, h("button", { type: "button", onclick: () =>
      sendAnswer(a.id, { decision: "deny", message: note.value.trim() || undefined }) }, "Keep planning"))];
}

const CLIPPED_RE = /… \(\d+ more characters not shown\)/;
/** @param {any} v @param {number} [depth] @returns {boolean} */
function inputLooksClipped(v, depth = 0) {
  if (depth > 4 || v == null) return false;
  if (typeof v === "string") return CLIPPED_RE.test(v);
  if (Array.isArray(v)) return v.some((x) => inputLooksClipped(x, depth + 1));
  if (typeof v === "object") return Object.values(v).some((x) => inputLooksClipped(x, depth + 1));
  return false;
}

/** @param {any} a @param {any} more */
function permCard(a, more) {
  const inp = a.input || {};
  const verb = Object.hasOwn(ASK_VERB, a.tool) ? ASK_VERB[/** @type {keyof typeof ASK_VERB} */ (a.tool)] : "make a change";
  const always = a.always && a.always.length ? a.always.join(", ") : "";
  const renderPrimary = (/** @type {any} */ inputObj) =>
    toolPrimaryView({ name: a.tool, input: inputObj });
  const renderAdv = (/** @type {any} */ inputObj) => {
    /** @type {any[]} */
    const kids = [h("div", { class: "lbl" }, h("span", { class: "tool" }, a.tool))];
    if (a.blockedPath) kids.push(h("div", { class: "path" }, "Path: " + a.blockedPath));
    if (always) kids.push(h("div", { class: "lbl" }, "Always allow rule: " + always));
    if (a.tool === "Bash" && inputObj.command) {
      kids.push(h("pre", {}, linkNodes("$ " + inputObj.command)));
    } else if (Object.keys(inputObj || {}).length) {
      kids.push(h("pre", {}, JSON.stringify(inputObj, null, 2)));
    }
    return kids;
  };
  const primaryWrap = h("div", { class: "perm-details" }, ...renderPrimary(inp));
  const advBody = h("div", { class: "perm-adv-body" }, ...renderAdv(inp));
  const adv = h("details", { class: "adv-section" }, h("summary", {}, "Show details"), advBody);
  const fullBtn = inputLooksClipped(inp) && a.id && chat.paper
    ? h("button", { type: "button", class: "ghost small", onclick: async () => {
        fullBtn.disabled = true;
        fullBtn.textContent = "Loading…";
        try {
          const res = await api("GET", "/api/chat/ask-full?paper=" + encodeURIComponent(String(chat.paper)) +
            "&id=" + encodeURIComponent(String(a.id)));
          const fullInp = res && typeof res === "object" && "input" in res ? res.input : res;
          primaryWrap.replaceChildren(...renderPrimary(fullInp || {}));
          advBody.replaceChildren(...renderAdv(fullInp || {}));
          fullBtn.remove();
        } catch (e) {
          flash(/** @type {Error} */ (e).message, 6000);
          fullBtn.disabled = false;
          fullBtn.textContent = "Show full text";
        }
      } }, "Show full text")
    : null;
  const text = h("textarea", { placeholder: "Tell " + agentLabel(curAgent(chat.last)) + " what to do instead (optional)", "aria-label": "What to do instead" });
  const deny = h("div", { hidden: true }, text);
  text.addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    sendAnswer(a.id, { decision: "deny", message: text.value.trim() || undefined });
  });
  return [h("div", { class: "ah" }, agentLabel(curAgent(chat.last)) + " wants to " + verb, more),
    a.reason ? h("div", { class: "desc" }, a.reason) : null,
    a.blockedPath ? h("div", { class: "path" }, "Outside this paper's allowed folder") : null,
    primaryWrap.childNodes.length ? primaryWrap : null, fullBtn, adv, deny,
    h("div", { class: "btns" },
      h("button", { type: "button", class: "primary", onclick: () => sendAnswer(a.id, { decision: "allow" }) }, "Allow"),
      always ? h("button", { type: "button", title: "Approve and remember this choice",
        onclick: () => sendAnswer(a.id, { decision: "always" }) }, "Allow, and don't ask again") : null,
      h("button", { type: "button", class: "danger", onclick: (/** @type {any} */ e) => {
        if (deny.hidden) { deny.hidden = false; text.focus(); e.target.textContent = "Decline"; return; }
        sendAnswer(a.id, { decision: "deny", message: text.value.trim() || undefined });
      } }, "Decline…"))];
}

/** The card is the conversation's last item. @param {any} r */
function renderAsks(r) {
  const el = $("#c-ask"), asks = r.asks || [];
  const key = asks.length ? asks[0].id + ":" + asks.length : "";
  if (key === chat.askKey) return;
  // (as it is when only the number of those after it changes: what is chosen or typed in it stays)
  if (key && chat.askKey.split(":")[0] === asks[0].id) {
    const n = el.querySelector(".more");
    if (n) n.textContent = moreText(asks.length);
    chat.askKey = key;
    return;
  }
  chat.askKey = key;
  el.classList.remove("plan", "qcard");
  el.onkeydown = null;
  el.hidden = !asks.length;
  if (!asks.length) { el.replaceChildren(); return; }
  const a = asks[0], more = h("span", { class: "more" }, moreText(asks.length));
  if (a.kind === "question") {
    const card = askQuestions(a, more);
    el.classList.add("qcard");
    el.onkeydown = card.keys;
    el.replaceChildren(...card.kids);
    const first = el.querySelector(".opt > input");  // nothing else has the focus: the card takes it (1-9 work)
    if (first && document.activeElement === document.body) first.focus({ preventScroll: true });
    return;
  }
  el.classList.toggle("plan", a.kind === "plan");
  el.replaceChildren(...(a.kind === "plan" ? planCard(a, more) : permCard(a, more)).filter(Boolean));
}
/** @param {number} n */
function moreText(n) { return n > 1 ? (n - 1) + " more after this" : ""; }

/** The view stays at the conversation's end while that is where you read. */
function toEnd() { const sc = $("#c-scroll"); if (chat.stick) sc.scrollTop = sc.scrollHeight; }

// "Needs your input" under the card, and over the box while it is out of sight
function syncNeeds() {
  const card = $("#c-ask"), on = !card.hidden;
  $("#c-needs").hidden = !on;
  let seen = false;
  if (on) {
    const r = card.getBoundingClientRect(), v = $("#c-scroll").getBoundingClientRect();
    seen = r.bottom > v.top + 60 && r.top < v.bottom - 60;
  }
  $("#c-needs-jump").hidden = !on || seen;
  syncDown();
}
// Scrolled up from the end: a round button over the box goes back down, as on claude.ai; while Claude works it shows
// three dots in place of its arrow. "Needs your input ⌄" takes its place while a card waits out of sight.
function syncDown() {
  const sc = $("#c-scroll"), away = sc.scrollHeight - sc.scrollTop - sc.clientHeight > 160;
  const b = $("#c-down");
  b.hidden = !away || !$("#c-needs-jump").hidden;
  b.classList.toggle("busy", !$("#c-status").hidden);
}

// ---- polling & SSE streaming
/** @type {number[]} */
let pollSoonTimers = [];
function clearPollSoon() {
  for (const id of pollSoonTimers) clearTimeout(id);
  pollSoonTimers = [];
}
function pollSoon() {
  if (chat.streamActive) return;
  clearPollSoon();
  for (const ms of [150, 500]) {
    pollSoonTimers.push(setTimeout(() => pollChat(), ms));
  }
}

function cancelLiveRaf() {
  if (chat.liveRaf !== null) {
    cancelAnimationFrame(chat.liveRaf);
    chat.liveRaf = null;
  }
}

function renderLive() {
  cancelLiveRaf();
  const log = $("#c-log");
  let thinkEl = /** @type {HTMLDetailsElement | null} */ (log.querySelector(".m-think.live"));
  if (!chat.liveThinking) {
    if (thinkEl) thinkEl.remove();
  } else {
    if (!thinkEl) {
      thinkEl = h("details", { class: "m-think live" },
        h("summary", {}, "Working notes…"),
        h("div", { class: "tbody" }, h("pre", {})));
      log.append(thinkEl);
    }
    const pre = thinkEl.querySelector("pre");
    if (pre) pre.textContent = chat.liveThinking;
  }
  let el = log.querySelector(".m-text.live");
  if (!chat.liveText) {
    if (el) el.remove();
    if (chat.liveThinking) toEnd();
    return;
  }
  if (!el) {
    el = h("div", { class: "m-text live" });
    log.append(el);
  }
  el.innerHTML = md(chat.liveText);  // md() escapes all of the text: see esc()
  toEnd();
}

function scheduleLiveRender() {
  if (chat.liveRaf !== null) return;
  chat.liveRaf = requestAnimationFrame(renderLive);
}

/** @param {any} r */
function applyChatState(r) {
  const snap = { ...r, live: chat.liveText };
  delete snap.items;
  delete snap.next;
  delete snap.epoch;
  delete snap.restart;
  chat.last = snap;
  renderAsks(chat.last);
  renderStatus(chat.last);
  renderQueue(chat.last);
  updateHead(chat.last);
  updatePills(chat.last);
  updateSendBtn();
  updateBox(chat.last);
  toEnd();
}

/** @param {any} r @param {boolean} [first] */
function applyChatItems(r, first) {
  if (r.restart && (chat.offset > 0 || $("#c-log").children.length > 0)) {
    $("#c-log").replaceChildren();
    chat.tools.clear();
    if (first) { chat.liveText = ""; chat.liveThinking = ""; }
  }
  if (r.epoch) chat.epoch = r.epoch;
  const log = $("#c-log");
  const live = log.querySelector(".m-text.live");
  if (live) live.remove();
  const liveThink = log.querySelector(".m-think.live");
  if (liveThink) liveThink.remove();
  const items = r.items || [];
  if (items.some((/** @type {any} */ it) => it.k === "thinking")) chat.liveThinking = "";
  for (const it of items) addItem(it);
  if (typeof r.next === "number") chat.offset = r.next;
  if (chat.liveText || chat.liveThinking) renderLive();
  if (first) {
    const sc = $("#c-scroll");
    $("#c-log").scrollTop = 0;
    sc.scrollTop = sc.scrollHeight;
  }
}

function stopChatStream() {
  clearPollSoon();
  clearTimeout(chat.streamRetryTimer);
  chat.streamRetryTimer = null;
  chat.streamActive = false;
  if (chat.streamAbort) {
    const ctrl = chat.streamAbort;
    chat.streamAbort = null;
    ctrl.abort();
  }
}

/** @param {string} eventName @param {string} dataStr @param {string} paper @param {number} gen */
function handleStreamEvent(eventName, dataStr, paper, gen) {
  if (gen !== chat.gen || chat.paper !== paper) return;
  /** @type {any} */
  let data = null;
  try { data = JSON.parse(dataStr); } catch { return; }
  if (eventName === "snapshot") {
    chat.liveText = data.live || "";
    if (typeof data.liveThinking === "string") chat.liveThinking = data.liveThinking;
    else if (data.status !== "working" && data.status !== "starting") chat.liveThinking = "";
    cancelLiveRaf();
    applyChatItems(data, false);
    applyChatState(data);
    if (!chat.liveText && !chat.liveThinking) renderLive();
    if (chat.onPoll && chat.last) chat.onPoll(paper, chat.last, data.items || [], false);
    if (!data.items?.length && !chat.liveText) showIntro(data);
  } else if (eventName === "live-delta") {
    if (typeof data.delta !== "string" || !data.delta) return;
    chat.liveText += data.delta;
    if (chat.last) chat.last.live = chat.liveText;
    scheduleLiveRender();
    if (chat.last) renderStatus(chat.last);
  } else if (eventName === "thinking-delta") {
    if (typeof data.delta !== "string" || !data.delta) return;
    chat.liveThinking += data.delta;
    scheduleLiveRender();
    if (chat.last) renderStatus(chat.last);
  } else if (eventName === "live-reset") {
    chat.liveText = "";
    chat.liveThinking = "";
    if (chat.last) chat.last.live = "";
    renderLive();
    if (chat.last) renderStatus(chat.last);
  } else if (eventName === "items") {
    applyChatItems(data, false);
    toEnd();
    if (chat.onPoll && chat.last) chat.onPoll(paper, chat.last, data.items || [], false);
  } else if (eventName === "state") {
    if (data.status !== "working" && data.status !== "starting") chat.liveThinking = "";
    applyChatState(data);
    if (!chat.liveThinking) renderLive();
    if (chat.onPoll && chat.last) chat.onPoll(paper, chat.last, [], false);
  }
}

async function startChatStream() {
  const paper = chat.paper, gen = chat.gen;
  if (!paper || document.hidden || chat.streamAbort) return;
  clearTimeout(chat.streamRetryTimer);
  chat.streamRetryTimer = null;
  const ctrl = new AbortController();
  chat.streamAbort = ctrl;
  const url = "/api/chat/stream?paper=" + encodeURIComponent(paper) + "&offset=" + chat.offset +
    (chat.epoch ? "&epoch=" + encodeURIComponent(chat.epoch) : "");
  let nonRetryable = false;
  let reader = null;
  try {
    const res = await fetch(url, {
      method: "GET",
      cache: "no-store",
      headers: { "X-WLM-Token": TOKEN, Accept: "text/event-stream" },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      if (res.status === 401 || res.status === 404) nonRetryable = true;
      throw new Error("HTTP " + res.status);
    }
    if (ctrl.signal.aborted || gen !== chat.gen || chat.paper !== paper) return;
    chat.streamActive = true;
    chat.streamBackoff = 0;
    clearPollSoon();
    clearTimeout(chat.timer);
    reader = res.body.getReader();
    await readSseStream(
      reader,
      (eventName, dataStr) => handleStreamEvent(eventName, dataStr, paper, gen),
      () => ctrl.signal.aborted || gen !== chat.gen || chat.paper !== paper,
    );
  } catch {
    // handled below unless aborted
  } finally {
    if (reader) reader.cancel().catch(() => {});
    if (chat.streamAbort === ctrl) {
      chat.streamAbort = null;
      chat.streamActive = false;
    }
    if (!nonRetryable && !ctrl.signal.aborted && gen === chat.gen && chat.paper === paper && !document.hidden) {
      const working = !!chat.last && (chat.last.status === "working" || chat.last.status === "starting" ||
        chat.last.status === "waiting");
      if (!chat.pollBackoff) {
        clearTimeout(chat.timer);
        chat.timer = setTimeout(() => pollChat(), working ? 500 : 1500);
      }
      const delay = Math.min(8000, chat.streamBackoff ? chat.streamBackoff * 2 : 1000);
      chat.streamBackoff = delay;
      chat.streamRetryTimer = setTimeout(() => startChatStream(), delay);
    }
  }
}

export async function pollChat(first) {
  // `from`: polls overlap (pollSoon's two beside the timer's, slow answers while an agent starts). One that comes
  // back after another moved the offset holds the same items again, and would show them twice.
  const paper = chat.paper, gen = chat.gen, from = chat.offset;
  if (!paper) return;
  if (!first && (document.hidden || chat.streamActive)) return;
  clearTimeout(chat.timer);
  /** @type {any} */
  let r = null;
  try {
    r = await api("GET", "/api/chat?paper=" + encodeURIComponent(paper) + "&offset=" + chat.offset +
      (chat.epoch ? "&epoch=" + chat.epoch : ""));
    chat.pollBackoff = false;
  } catch (e) {
    if (gen === chat.gen && !chat.streamActive) {
      chat.pollBackoff = true;
      $("#c-badge").className = "badge bad"; $("#c-badge").textContent = "Offline — reconnecting";
      chat.timer = setTimeout(() => pollChat(), 4000);
    }
    return;
  }
  if (gen !== chat.gen || from !== chat.offset || (!first && chat.streamActive)) return;
  cancelLiveRaf();
  chat.liveText = r.live || "";
  if (typeof r.liveThinking === "string") chat.liveThinking = r.liveThinking;
  else if (r.status !== "working" && r.status !== "starting") chat.liveThinking = "";
  applyChatItems(r, first);
  applyChatState(r);
  if (!chat.liveText && !chat.liveThinking) renderLive();
  if (chat.onPoll) chat.onPoll(paper, r, r.items || [], Boolean(first));
  if ((first || r.restart) && !r.items.length && !r.live) showIntro(r);
  const working = r.status === "working" || r.status === "starting" || r.status === "waiting";
  if (!document.hidden) {
    if (!chat.streamAbort && !chat.streamRetryTimer) void startChatStream();
    else if (!chat.streamActive) chat.timer = setTimeout(() => pollChat(), working ? 500 : 1500);
  }
}
document.addEventListener("visibilitychange", () => {
  if (!chat.paper) return;
  if (document.hidden) {
    stopChatStream();
    cancelLiveRaf();
    clearTimeout(chat.timer);
  } else {
    void pollChat();
  }
});

/** The agents /api/state offers: id → { ok, label, models, efforts?, error? }. */
function agentsInfo() { return (S.state && S.state.agents) || {}; }
/** The label of an agent id, as the page names it. @param {string | undefined} id */
function agentLabel(id) { return (id && agentsInfo()[id] && agentsInfo()[id].label) || id || "Assistant"; }
/** The id of the agent this paper chats through now. @param {any} r */
function curAgent(r) { return (r && r.agent) || "antigravity"; }

/** Human-friendly label for a bundled skill slug (e.g. `verify-citations` → `Verify citations`). @param {string} name */
function skillLabel(name) {
  const words = name.split("-").map((w) => (w === "latex" ? "LaTeX" : w === "arxiv" ? "arXiv" : w));
  if (words[0]) words[0] = words[0][0].toUpperCase() + words[0].slice(1);
  return words.join(" ");
}

/** The chat's empty state: what to ask, quick-action skills, and whether the agent can run at all. @param {any} r */
function showIntro(r) {
  const st = S.state, p = st && st.papers.find((/** @type {any} */ x) => x.id === chat.paper);
  if (!p) return;
  const a = agentsInfo()[curAgent(r)];
  const off = a && !a.ok
    ? h("div", { class: "err", id: "c-sdk" }, h("span", {}, "The " + agentLabel(curAgent(r)) + " chat is off: " + a.error)) : null;
  const skillsEl = h("div", { class: "home-skills", hidden: true });
  $("#c-log").append(h("div", { class: "home" }, h("h2", {}, p.title || p.id),
    h("p", {}, "Ask " + agentLabel(curAgent(r)) + " to edit, check, or update your paper. The PDF updates beside the chat."),
    h("ul", {}, h("li", {}, "“Update the PDF and tell me what the warnings mean”"),
      h("li", {}, "“Tighten the abstract to 150 words”"),
      h("li", {}, "Pick a quick action below, or type ", h("code", {}, "/"), " for quick actions")),
    skillsEl,
    off));
  void loadCommands().then((all) => {
    if (!skillsEl.isConnected) return;
    const skills = (all || []).filter((c) => c.kind === "skill" && c.name !== "session-feedback");
    if (!skills.length) return;
    skillsEl.hidden = false;
    skillsEl.replaceChildren(
      h("div", { class: "home-skills-lbl" }, "Quick actions"),
      h("div", { class: "home-skills-grid" }, ...skills.map((s) =>
        h("button", {
          type: "button",
          class: "skill-chip",
          title: "/" + s.name + (s.description ? " — " + s.description : ""),
          onclick: () => pickCommand(s),
        }, h("span", { class: "skill-chip-name" }, skillLabel(s.name))))),
    );
  });
}

const STATUS = { off: ["idle", "Ready"], idle: ["ok", "Ready"], starting: ["busy", "Connecting…"],
  working: ["busy", "Working…"], waiting: ["warn", "Waiting for your reply"] };
/** @param {any} r */
function updateHead(r) {
  const [cls, text] = STATUS[/** @type {keyof typeof STATUS} */ (r.status)] || STATUS.off;
  $("#c-badge").className = "badge " + cls;
  $("#c-badge").textContent = text;
  $("#c-working").hidden = true;
}

// ---- the working line: one of cc-servers' animations, a new one now and then
function fmtElapsed(/** @type {number} */ ms) {
  const s = Math.max(0, Math.round(ms / 1000)), m = Math.floor(s / 60);
  return m >= 60 ? Math.floor(m / 60) + "h " + (m % 60) + "min" : m ? m + "min " + (s % 60) + "s" : s + "s";
}
const SPINS = ["dots4", "star", "bounce", "orbit", "bars", "breathe", "ripple", "comet", "square", "wave", "flip"];
function nextSpin(/** @type {number} */ now) {
  const others = SPINS.filter((x) => x !== chat.spin);
  chat.spin = others[Math.floor(Math.random() * others.length)];
  chat.spinAt = now;
  chat.spinFor = 25000 + Math.random() * 35000;
  $("#c-status .spin").className = "spin " + chat.spin;
}
/** @param {any} r */
function renderStatus(r) {
  const working = r.status === "working" || r.status === "starting";
  const el = $("#c-status");
  el.hidden = !working;
  syncDown();
  if (!working) { chat.spin = null; return; }
  const now = Date.now();
  if (!chat.spin || now - chat.spinAt > chat.spinFor) nextSpin(now);
  const parts = [];
  if (r.busySince) parts.push(fmtElapsed(now - r.busySince));
  const active = r.activeTool ? (() => {
    let sum = "";
    for (const t of chat.tools.values()) {
      if (!t.done && t.it?.name === r.activeTool && t.it.name !== "Bash" && t.it.summary) sum = String(t.it.summary);
    }
    return activeToolPhrase(r.activeTool, sum);
  })() : "";
  parts.push(r.status === "starting" ? "Connecting to " + agentLabel(curAgent(r)) + "…"
    : active ? (r.live ? "Writing · " + active : active)
      : r.live ? "Writing…" : chat.liveThinking ? "Working through notes…" : "Working…");
  $("#c-status-txt").textContent = parts.join("  ·  ");
}

/** What the message box says it is for, now. @param {any} r */
function updateBox(r) {
  const asks = r.asks || [], busy = r.status === "working" || r.status === "starting";
  const who = agentLabel(curAgent(r));
  const box = $("#c-input");
  box.placeholder = asks.length ? (asks[0].kind === "plan" ? "Approve " + who + "'s plan above, or request changes"
    : "Reply to " + who + " above first")
    : busy ? who + " is working  ·  Enter queues a follow-up"
      : r.status === "off" && !chat.offset ? "Ask " + who + " about this paper  ·  / for quick actions"
        : "Reply to " + who + "  ·  Enter sends, Shift+Enter new line, / for quick actions";
  box.setAttribute("aria-label", "Message to " + who);
}

/** @param {string} uuid */
async function removeQueued(uuid) {
  if (!chat.paper || !uuid) return;
  try {
    await api("POST", "/api/chat", { paper: chat.paper, queueOp: "remove", uuid });
    pollSoon();
  } catch (e) { flash(/** @type {Error} */ (e).message, 6000); }
}

/** @param {any} r */
function renderQueue(r) {
  const ul = $("#c-queue"), q = r.queued || [];
  ul.hidden = !q.length;
  ul.replaceChildren(...q.map((/** @type {any} */ item) => {
    const text = typeof item === "string" ? item : String(item.text || "");
    const uuid = typeof item === "object" && item && typeof item.uuid === "string" ? item.uuid : null;
    const editBtn = h("button", { type: "button", title: "Edit follow-up", "aria-label": "Edit follow-up",
      onclick: () => {
        loadIntoInput(text);
        if (uuid) void removeQueued(uuid);
      } });
    editBtn.innerHTML = ICONS.pen;  // constant SVG
    const removeBtn = uuid ? h("button", { type: "button", title: "Remove follow-up", "aria-label": "Remove follow-up",
      onclick: () => { void removeQueued(uuid); } }, "×") : null;
    return h("li", {}, h("span", { class: "q" }, "Up next"),
      h("span", { class: "txt", title: text }, text), editBtn, removeBtn);
  }));
}

// ---- sending
export async function chatSend() {
  const input = $("#c-input"), text = input.value;
  if (!text.trim() || !chat.paper) return;
  if (chat.picker.on && pickerKey({ key: "Enter", preventDefault() {} })) return;
  const working = !!chat.last && (chat.last.status === "working" || chat.last.status === "waiting");
  liftText(input);
  input.value = "";
  saveDraft();
  growInput();
  pickerClose();
  try { await postText(text, working); } catch (e) {
    if (!input.value) { input.value = text; growInput(); saveDraft(); }
    flash(/** @type {Error} */ (e).message, 8000);
  }
}

/** Send text to the paper's agent without touching the message box.
 *  @param {string} text @param {{ viaVoice?: boolean }} [opts] */
export async function chatSay(text, opts) {
  if (!chat.paper) throw new Error("no paper is open");
  await postText(text, !!chat.last && (chat.last.status === "working" || chat.last.status === "waiting"),
    opts?.viaVoice === true);
}

/** @param {string} text @param {boolean} working @param {boolean} [viaVoice] */
async function postText(text, working, viaVoice = false) {
  const isCmd = /^\/[\w:-]+(\s|$)/.test(text.trim());
  if (!isCmd) {
    const pending = userBubble(text, working ? "Follow-up sent next" : "", true, viaVoice);
    pending.classList.add("arrive");
    pending._t0 = performance.now();
    pending.addEventListener("animationend", () => pending.classList.remove("arrive"), { once: true });
    $("#c-log").append(pending);
    chat.pending.push({ text: text.trim(), el: pending });
  }
  const sc = $("#c-scroll");
  chat.stick = true;
  sc.scrollTo({ top: sc.scrollHeight, behavior: smooth() });
  try {
    await api("POST", "/api/chat", { paper: chat.paper, text, ...(viaVoice ? { viaVoice: true } : {}) });
    pollSoon();
  } catch (e) {
    const p = chat.pending.find((x) => x.text === text.trim());
    if (p) { p.el.remove(); chat.pending = chat.pending.filter((x) => x !== p); }
    throw e;
  }
}

// The text leaves the box: a copy of it, where it was typed, that rises and fades while the box empties
/** @param {any} input */
function liftText(input) {
  if (!input.value.trim() || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const r = input.getBoundingClientRect(), cs = getComputedStyle(input);
  const g = h("div", { class: "send-ghost", "aria-hidden": "true" }, input.value);
  Object.assign(g.style, { left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px",
    font: cs.font, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing,
    padding: `${cs.paddingTop} ${cs.paddingRight} ${cs.paddingBottom} ${cs.paddingLeft}` });
  document.body.append(g);
  g.scrollTop = input.scrollTop;
  input.classList.add("lifting");
  setTimeout(() => input.classList.remove("lifting"), 220);
  g.addEventListener("animationend", () => g.remove(), { once: true });
  setTimeout(() => g.remove(), 600);
}

const NATIVE_GROW = window.CSS && CSS.supports && CSS.supports("field-sizing", "content");
export function growInput() {
  if (NATIVE_GROW) return;
  const t = $("#c-input");
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight + 2, window.innerHeight * 0.4) + "px";
}

// One button for both, as in claude.ai: while Claude works and the box is empty, it stops it
function stopMode() {
  const r = chat.last;
  return !!r && !$("#c-input").value.trim() && (r.status === "working" || r.status === "starting" ||
    r.status === "waiting");
}
export function updateSendBtn() {
  const b = $("#c-send"), stop = stopMode();
  b.classList.toggle("stop", stop);
  const r = chat.last;
  // while Claude works, a screen reader waits: its answer is read once done, not every piece of it as it comes
  $("#c-log").setAttribute("aria-busy", String(!!r && r.status === "working"));
  const queues = !!r && r.status === "working";
  const who = agentLabel(curAgent(r));
  b.title = stop ? "Stop " + who
    : queues ? "Send (Enter): follow-up sent next" : "Send (Enter)";
  b.setAttribute("aria-label", stop ? "Stop " + who : "Send");
  const icon = stop ? "stop" : "enter";
  if (b.dataset.icon !== icon) { b.dataset.icon = icon; b.innerHTML = ICONS[icon]; }
}
export async function interrupt() {
  if (!chat.paper) return;
  try { await api("POST", "/api/chat", { paper: chat.paper, interrupt: true }); } catch (e) {
    flash(/** @type {Error} */ (e).message, 6000);
  }
  pollSoon();
}

// ---- drafts: what is typed in a paper's box, kept when another paper is opened (this browser)
const DRAFT = "wlm-draft-";
export function saveDraft() {
  if (!chat.paper) return;
  try {
    const v = $("#c-input").value;
    if (v.trim()) localStorage.setItem(DRAFT + chat.paper, v); else localStorage.removeItem(DRAFT + chat.paper);
  } catch (e) { /* no storage */ }
}
function loadDraft() {
  let v = "";
  try { v = (chat.paper && localStorage.getItem(DRAFT + chat.paper)) || ""; } catch (e) { /* none */ }
  $("#c-input").value = v;
  growInput();
}

// ---- the command picker: type / for bundled skills (all agents) and live agent commands
async function loadCommands() {
  if (chat.commands) return chat.commands;
  try { chat.commands = (await api("GET", "/api/commands")).commands || []; } catch (e) { chat.commands = []; }
  setTimeout(() => { chat.commands = null; }, 60000);
  return chat.commands;
}
export async function pickerUpdate() {
  const v = $("#c-input").value;
  const m = v.match(/^\/([\w:-]*)$/);
  if (!m) { pickerClose(); return; }
  const all = await loadCommands();
  const q = m[1].toLowerCase();
  const rows = (all || []).filter((c) => c.name.toLowerCase().includes(q) ||
      (c.description && c.description.toLowerCase().includes(q)))
    .sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)) ||
      Number(a.kind !== "skill") - Number(b.kind !== "skill"))
    .slice(0, 40);
  chat.picker.on = true;
  chat.picker.rows = rows;
  chat.picker.sel = Math.min(chat.picker.sel, Math.max(0, rows.length - 1));
  renderPicker();
}
function renderPicker() {
  const ul = $("#c-picker"), box = $("#c-input"), addBtn = $("#c-add"), rows = chat.picker.rows;
  ul.hidden = false;
  box.setAttribute("aria-expanded", "true");
  addBtn?.setAttribute("aria-expanded", "true");
  ul.replaceChildren(...(rows.length ? rows.map((c, i) => {
    const sel = i === chat.picker.sel;
    return h("li", {
      id: "c-picker-opt-" + i,
      role: "option",
      "aria-selected": String(sel),
      class: sel ? "sel" : "",
      onmousedown: (/** @type {Event} */ e) => { e.preventDefault(); pickCommand(c); },
    },
    h("span", { class: "cmd" }, "/" + c.name + (c.argumentHint ? " " + c.argumentHint : "")),
    c.kind === "skill" ? h("span", { class: "kind" }, "action") : null,
    h("span", { class: "desc", title: c.description || "" }, c.description || ""));
  })
    : [h("li", { class: "none", "aria-disabled": "true" }, chat.commands && chat.commands.length ? "No matching quick action" :
      "No quick actions available")]));
  if (rows.length) {
    const activeId = "c-picker-opt-" + chat.picker.sel;
    box.setAttribute("aria-activedescendant", activeId);
    const activeEl = document.getElementById(activeId);
    activeEl?.scrollIntoView?.({ block: "nearest" });
  } else {
    box.removeAttribute("aria-activedescendant");
  }
}
/** @param {any} c */
function pickCommand(c) {
  const box = $("#c-input");
  box.value = "/" + c.name + " ";
  pickerClose();
  growInput();
  updateSendBtn();
  saveDraft();
  box.focus();
}
export function pickerClose() {
  chat.picker.on = false;
  chat.picker.sel = 0;
  $("#c-picker").hidden = true;
  const box = $("#c-input");
  box.setAttribute("aria-expanded", "false");
  box.removeAttribute("aria-activedescendant");
  $("#c-add")?.setAttribute("aria-expanded", "false");
}
/** @param {{ key: string, preventDefault(): void }} e @returns {boolean} whether the picker took the key */
export function pickerKey(e) {
  if (!chat.picker.on) return false;
  const rows = chat.picker.rows;
  if (e.key === "Escape") { e.preventDefault(); pickerClose(); return true; }
  if (!rows.length) return false;
  if (e.key === "ArrowDown") chat.picker.sel = (chat.picker.sel + 1) % rows.length;
  else if (e.key === "ArrowUp") chat.picker.sel = (chat.picker.sel + rows.length - 1) % rows.length;
  else if (e.key === "Tab" || e.key === "Enter") {
    const c = rows[chat.picker.sel];
    const typed = $("#c-input").value.trim();
    if (e.key === "Enter" && typed === "/" + c.name) { pickerClose(); return false; }  // complete: send it
    e.preventDefault();
    pickCommand(c);
    return true;
  } else return false;
  e.preventDefault();
  renderPicker();
  return true;
}

// ---- assistant, model, effort and mode menus (as claude.ai's)
const pop = { /** @type {string | null} */ kind: null, /** @type {any[]} */ rows: [], hl: -1,
  /** @type {any[] | null} the active vendor/effort panel's rows, while it is open */ side: null,
  /** @type {string | null} */ sideId: null, pinned: false };
const POP_OPENERS = { context: "#c-ctx-btn", model: "#c-model-btn", mode: "#c-mode-btn" };
/** @param {string | null} kind */
const opener = (kind) => $(POP_OPENERS[/** @type {keyof typeof POP_OPENERS} */ (kind)] || "#c-input");
function popGone() {  // what the menu leaves behind once closed (by the page, or by the browser: a click outside, Esc)
  if (pop.kind) opener(pop.kind).setAttribute("aria-expanded", "false");
  pop.kind = null; pop.side = null; pop.sideId = null; pop.pinned = false;
  menuClose($("#c-pop2"));
}
export function closePop() {
  const had = [$("#c-pop"), $("#c-pop2")].some((x) => x.contains(document.activeElement)), to = opener(pop.kind);
  menuClose($("#c-pop2"));
  menuClose($("#c-pop"));
  popGone();
  if (had) to.focus();  // it closed with focus in it: focus back where it came from
}
function sideAway() {  // the submenu panel closes, unless a click pinned it
  if (pop.pinned || $("#c-pop2").hidden) return;
  menuClose($("#c-pop2")); pop.side = null; pop.sideId = null;
  document.querySelectorAll("#c-pop .row.sub-on").forEach((b) => b.classList.remove("sub-on"));
}
function closeSideToParent() {
  const prevId = pop.sideId;
  pop.pinned = false;
  sideAway();
  const back = prevId
    ? /** @type {HTMLElement | null} */ (document.querySelector(`#c-pop .row[data-side-id="${CSS.escape(prevId)}"]`))
    : null;
  back?.focus();
}
/** @param {string} kind @param {string | null} head @param {any[]} rows @param {boolean} [viaKeyboard] */
function showPop(kind, head, rows, viaKeyboard = false) {
  pop.kind = kind; pop.rows = rows; pop.hl = -1;
  const el = $("#c-pop"), kids = head ? [h("div", { class: "ph" }, head)] : [];
  rows.forEach((o, i) => {
    if (o.sep) kids.push(h("hr", {}));
    const radio = o.on !== undefined;  // a choice among others (a vendor, a mode): its state for a screen reader too
    kids.push(h("button", { type: "button", class: "row", role: radio ? "menuitemradio" : "menuitem",
      disabled: o.disabled,
      "aria-checked": radio ? String(!!o.on) : null,
      "data-side": o.side ? "1" : null,
      "data-side-id": o.sideId || null,
      onclick: (/** @type {Event} */ e) => { e.stopPropagation(); if (o.side) pop.pinned = true; o.go(); },
      onmouseenter: o.side
        ? () => {
            if (pop.sideId !== o.sideId || $("#c-pop2").hidden) {
              pop.pinned = false;
              o.go();
            }
          }
        : () => sideAway() },
    h("span", { class: o.desc ? "what col" : "what" }, o.label, o.desc ? h("span", { class: "d" }, o.desc) : null),
    o.val !== undefined ? h("span", { class: "val" }, o.val ? o.val + " ›" : "›") : null,
    h("span", { class: "ck" }, o.on ? "✓" : ""),
    h("span", { class: "num" }, o.num === undefined ? (i < 9 ? String(i + 1) : "") : o.num)));
  });
  el.replaceChildren(...kids);
  if (!ANCHORED) {  // above the pills, at their right
    const t = $(".c-tools").getBoundingClientRect();
    el.style.bottom = (innerHeight - t.top + 6) + "px";
    el.style.right = (innerWidth - t.right) + "px";
  }
  menuOpen(el, opener(kind));
  opener(kind).setAttribute("aria-expanded", "true");
  if (viaKeyboard) focusFirstMenuItem(el, ".row:not(:disabled)");
}
// the menus' keys: 1-9 pick a row, ↑ ↓ Home End and Enter go through them, → opens a submenu, ←/Esc closes it, then the menu
function popKeys(/** @type {KeyboardEvent} */ e) {
  if (!pop.kind) return;
  const side = !!pop.side;  // the submenu panel is open: the keys go to it
  const active = /** @type {HTMLElement | null} */ (document.activeElement);
  const inPop = !!active && (
    $("#c-pop").contains(active) ||
    $("#c-pop2").contains(active) ||
    active === opener(pop.kind)
  );
  const btns = /** @type {HTMLElement[]} */ ([...document.querySelectorAll(side ? "#c-pop2 .row" : "#c-pop .row:not(:disabled)")]);
  if (e.key === "Escape") {
    e.preventDefault();
    if (side) closeSideToParent(); else closePop();
    return;
  }
  if (!inPop) return;
  if (e.key === "ArrowLeft" && side) {
    e.preventDefault();
    closeSideToParent();
  } else if (e.key === "ArrowRight" && !side) {
    if (active && active.closest("#c-pop") && active.dataset.side === "1") {
      e.preventDefault();
      active.click();
      const firstSub = /** @type {HTMLElement | null} */ (document.querySelector("#c-pop2 .row"));
      firstSub?.focus();
    }
  } else if (/^[1-9]$/.test(e.key)) {
    const b = btns[Number(e.key) - 1];
    if (b && b.dataset.side !== "1") { e.preventDefault(); b.click(); }
  } else if (btns.length && (e.key === "Home" || e.key === "End")) {
    e.preventDefault();
    const i = e.key === "Home" ? 0 : btns.length - 1;
    btns.forEach((b, j) => b.classList.toggle("hl", i === j));
    btns[i].focus();
  } else if (btns.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
    e.preventDefault();
    const at = btns.indexOf(/** @type {HTMLElement} */ (active));
    const i = at < 0 ? (e.key === "ArrowDown" ? 0 : btns.length - 1)
      : (at + (e.key === "ArrowDown" ? 1 : btns.length - 1)) % btns.length;
    btns.forEach((b, j) => b.classList.toggle("hl", i === j));
    btns[i].focus();
  }
}

/** The Claude models, until /api/state's agents say which the page offers. */
const MODELS = [["", "Default", "The account's default model"], ["fable", "Fable"], ["opus", "Opus"],
  ["sonnet", "Sonnet"], ["haiku", "Haiku"]];
/** The models a given vendor offers, as [id, label, desc] rows. @param {string} vendorId */
function agentModelsFor(vendorId) {
  const m = agentsInfo()[vendorId] && agentsInfo()[vendorId].models;
  if (m && m.length) return m.map((x) => [x.id, x.label, x.desc || ""]);
  return vendorId === "claude" ? MODELS : [];
}
/** The models the current agent offers, as [id, label, desc] rows. @param {any} r */
function agentModels(r) {
  return agentModelsFor(curAgent(r));
}
/** Whether a vendor has effort levels. @param {string} vendorId */
function vendorHasEffort(vendorId) {
  const e = agentsInfo()[vendorId] && agentsInfo()[vendorId].efforts;
  return Array.isArray(e) && e.length > 0;
}
/** Whether the current agent has effort levels. @param {any} r */
function hasEffort(r) {
  return vendorHasEffort(curAgent(r));
}
const EFFORT_LABEL = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max" };
const MODE_ROWS = [
  ["auto", "Auto", "Works without asking for approval", "auto mode"],
  ["default", "Manual", "Always ask before making changes", "manual mode"],
  ["acceptEdits", "Accept edits", "Apply text edits automatically; ask for other actions", "accept edits"],
  ["plan", "Plan", "Share a plan before making changes", "plan mode"],
];

/** @param {any} patch @param {string} label */
async function setSetting(patch, label) {
  closePop();
  try {
    await api("POST", "/api/chat", { paper: chat.paper, ...patch });
    flash(label, 2500);
  } catch (e) { flash(/** @type {Error} */ (e).message, 7000); }
  pollSoon();
}

/** The model the pill names: the one set for this paper, else the one the agent runs. @param {string} [m] @param {string} [vendorId] */
function modelLabel(m, vendorId) {
  if (!m) return "Default";
  const list = vendorId ? agentModelsFor(vendorId) : agentModels(chat.last);
  const known = list.find(([id]) => id === m)
    || list.find(([id]) => id && m.toLowerCase().includes(id));
  return known ? known[1] : m;
}

/** A pill clicked: whether that closes its menu (the press may have just done so: a click outside the menu). */
function toggledOff(/** @type {string} */ kind) {
  if (pop.kind !== kind) return false;
  closePop();
  return true;
}
export function openModelPop(viaKeyboard = false) {
  if (toggledOff("model")) return;
  const r = chat.last || {};
  const cur = curAgent(r);
  const rows = Object.entries(agentsInfo()).map(([id, a]) => {
    const active = id === cur;
    if (!a.ok) {
      return {
        label: a.label || id,
        desc: a.error,
        on: active,
        num: "",
        go: () => { closePop(); flash(a.error || "That assistant cannot run.", 7000); },
      };
    }
    const curModelText = active && r.model ? modelLabel(r.model, cur) : "";
    return {
      label: a.label || id,
      on: active,
      val: curModelText && curModelText !== "Default" ? curModelText : "",
      side: true,
      sideId: id,
      num: "",
      go: () => openVendorPanel(id),
    };
  });
  showPop("model", "Assistant", rows, viaKeyboard);
}

/** Harmless alias kept for any caller referencing the old separate assistant button. @param {boolean} [viaKeyboard] */
export function openAgentPop(viaKeyboard = false) {
  openModelPop(viaKeyboard);
}

/** @param {string} vendorId */
function openVendorPanel(vendorId) {
  const r = chat.last || {}, el = $("#c-pop2");
  const cur = curAgent(r);
  const info = agentsInfo()[vendorId];
  if (!info || !info.ok) {
    pop.pinned = false;
    sideAway();
    return;
  }
  const isCurrent = vendorId === cur;
  const curModel = isCurrent ? (r.model || "") : "";
  const curEffort = isCurrent ? (r.effort || "") : "";
  const models = agentModelsFor(vendorId);
  const efforts = Array.isArray(info.efforts) ? info.efforts : [];
  const label = info.label || vendorId;
  /** @type {any[]} */
  const kids = [];
  if (models.length) {
    kids.push(h("div", { class: "sec" }, label + " · Models"));
    models.forEach(([id, mLabel, desc]) => {
      const on = isCurrent && (id ? (vendorId === "claude" ? curModel.toLowerCase().includes(id) : curModel === id) : !curModel);
      const patch = isCurrent ? { model: id } : { agent: vendorId, model: id };
      const msg = (isCurrent ? "Model: " + mLabel : label + " · " + mLabel) +
        (r.status === "working" ? " (after this turn)" : "");
      kids.push(h("button", {
        type: "button",
        class: "row",
        role: "menuitemradio",
        "aria-checked": String(on),
        onclick: () => setSetting(patch, msg),
      },
      h("span", { class: desc ? "what col" : "what" }, mLabel, desc ? h("span", { class: "d" }, desc) : null),
      h("span", { class: "ck" }, on ? "✓" : "")));
    });
  }
  if (efforts.length) {
    if (models.length) kids.push(h("hr", {}));
    kids.push(h("div", { class: "sec" }, "Depth"));
    ["", ...efforts].forEach((e) => {
      const on = isCurrent && e === curEffort;
      const eLabel = e ? EFFORT_LABEL[/** @type {keyof typeof EFFORT_LABEL} */ (e)] || e : "Default";
      const patch = isCurrent ? { effort: e } : { agent: vendorId, effort: e };
      const msg = (isCurrent ? "Depth: " + eLabel.toLowerCase() : label + " · " + eLabel) +
        (r.status === "working" ? " (after this turn)" : "");
      kids.push(h("button", {
        type: "button",
        class: "row",
        role: "menuitemradio",
        "aria-checked": String(on),
        onclick: () => setSetting(patch, msg),
      },
      h("span", { class: "what" }, eLabel,
        e === "medium" ? h("span", { class: "badge2" }, "Recommended") : null,
        e === "max" ? h("span", { class: "badge2 warn" }, "⚠ Uses your limits much faster") : null),
      h("span", { class: "ck" }, on ? "✓" : "")));
    });
  }
  if (!kids.length) {
    kids.push(h("div", { class: "ph" }, label));
  }
  el.replaceChildren(...kids);
  el.classList.add("beside-left");
  if (!ANCHORED) {
    const p = $("#c-pop").getBoundingClientRect();
    el.style.bottom = (innerHeight - p.bottom) + "px";
    el.style.right = (innerWidth - p.left + 8) + "px";
  }
  menuOpen(el, $("#c-pop"));
  pop.sideId = vendorId;
  pop.side = kids.filter((k) => k.classList?.contains("row"));
  document.querySelectorAll("#c-pop .row").forEach((b) => b.classList.toggle("sub-on",
    /** @type {HTMLElement} */ (b).dataset.sideId === vendorId));
}
export function openModePop(viaKeyboard = false) {
  if (toggledOff("mode")) return;
  const cur = (chat.last && chat.last.mode) || "auto";
  showPop("mode", "Mode", MODE_ROWS.map(([id, label, desc, said]) => ({ label, desc,
    on: id === cur, go: () => setSetting({ mode: id }, said + " on") })), viaKeyboard);
}

let compactPending = false;
/** @param {any} r */
function compactReady(r) { return r?.canCompact && (r.status === "idle" || r.status === "off") && !compactPending; }
async function compactNow() {
  if (!chat.paper || !compactReady(chat.last)) return;
  closePop();
  compactPending = true;
  try { await api("POST", "/api/chat", { paper: chat.paper, compact: true }); }
  catch (e) { flash(/** @type {Error} */ (e).message, 7000); }
  finally { compactPending = false; pollSoon(); }
}
/** @param {any} r */
function contextDetails(r) {
  const c = r.context;
  if (!c) return "Context · Updates after a reply";
  const pct = c.window > 0 ? Math.min(100, Math.round(100 * c.tokens / c.window)) : null;
  const used = pct !== null ? pct + "% full" : fmtTokens(c.tokens) + " used";
  return "Context · " + used + (r.costUsd ? " · $" + r.costUsd.toFixed(2) + " this run" : "");
}
/** @param {any} r @param {boolean} [viaKeyboard] */
function showContextPop(r, viaKeyboard = false) {
  showPop("context", contextDetails(r), r.canCompact ? [{ label: "Summarize earlier messages", num: "",
    desc: "Shorten older history to keep the conversation focused", disabled: !compactReady(r), go: compactNow }] : [], viaKeyboard);
}
function openContextPop(viaKeyboard = false) {
  if (!toggledOff("context") && chat.last) showContextPop(chat.last, viaKeyboard);
}

/** @param {any} r */
function updatePills(r) {
  const vendor = agentLabel(curAgent(r));
  const modelText = r.model ? modelLabel(r.model, curAgent(r)) : "";
  const pillLabel = modelText && modelText !== "Default" ? vendor + " · " + modelText : vendor;
  $("#c-model-btn").replaceChildren(
    pillLabel,
    r.effort && hasEffort(r)
      ? h("span", { class: "sub" }, EFFORT_LABEL[/** @type {keyof typeof EFFORT_LABEL} */ (r.effort)] || r.effort)
      : "",
  );
  const mode = MODE_ROWS.find(([id]) => id === (r.mode || "auto"));
  $("#c-mode-btn").textContent = mode ? mode[1] : r.mode;
  const c = r.context, btn = $("#c-ctx-btn");
  btn.hidden = false;
  const pct = c?.window > 0 ? Math.min(100, Math.round(100 * c.tokens / c.window)) : null;
  $("#c-ctx-gauge").hidden = pct === null;
  $("#c-ctx-pct").textContent = pct !== null ? pct + "%" : c ? fmtTokens(c.tokens) : "Context";
  btn.title = contextDetails(r);
  btn.setAttribute("aria-label", btn.title);
  if (pct !== null) {
    const fill = $("#c-ctx-fill");
    fill.style.width = pct + "%";
    fill.className = pct >= 85 ? "bad" : pct >= 65 ? "warn" : "";
  }
  if (pop.kind === "context") {
    const action = $("#c-pop .row");
    if (Boolean(action) !== Boolean(r.canCompact)) showContextPop(r);
    else {
      $("#c-pop .ph").textContent = btn.title;
      if (action) action.disabled = !compactReady(r);
    }
  }
}
/** @param {number} n */
function fmtTokens(n) { return n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1000 ? Math.round(n / 1000) + "k" : String(n); }

// ---- opening a paper
/** @param {string | null} paper */
export function openChat(paper) {
  saveDraft();
  if (chat.onPaperChange) chat.onPaperChange(paper);
  chat.gen++;
  stopChatStream();
  clearTimeout(chat.timer);
  cancelLiveRaf();
  chat.streamBackoff = 0;
  chat.liveText = "";
  chat.liveThinking = "";
  chat.paper = paper;
  chat.offset = 0;
  chat.epoch = null;
  chat.tools.clear();
  chat.pending = [];
  chat.last = null;
  chat.askKey = "";
  chat.stick = true;
  $("#c-log").replaceChildren();
  $("#c-ask").replaceChildren();
  $("#c-ask").hidden = true;
  $("#c-queue").hidden = true;
  $("#c-status").hidden = true;
  $("#c-ctx-btn").hidden = true;
  closePop();
  pickerClose();
  if (!paper) return;
  loadDraft();
  pollChat(true);
}

/** Reopen a paper's conversation cleanly (e.g. after switching modes or recovering from an error).
 *  @param {string | null} [paper] */
export function reopenChat(paper = chat.paper) {
  if (!paper) return;
  openChat(paper);
}

/** Return lightweight status context for sibling UI modules (e.g. error-fix prompts).
 *  @returns {{ openError?: string }} */
export function getChatContext() {
  const err = chat.last && typeof chat.last.error === "string" && chat.last.error.trim();
  return err ? { openError: err } : {};
}

/**
 * Reset a paper's conversation: a new one starts, the old one is set aside on disk. Any paper (the
 * side bar's ⋯ too), not only the open one; that one is reopened on its new conversation.
 * @param {string | null} [paper] @param {string} [name]
 */
export async function resetChat(paper = chat.paper, name) {
  if (!paper) return;
  const who = agentLabel(curAgent(paper === chat.paper ? chat.last : null));
  if (!await uiConfirm("Reset the conversation" + (name ? " on " + name : " on this paper") +
    "?\n\n" + who + " starts afresh; the current conversation is set aside (kept on disk).",
    { ok: "Reset", danger: true })) return;
  try { await api("POST", "/api/chat", { paper, reset: true }); } catch (e) {
    flash(/** @type {Error} */ (e).message, 6000); return;
  }
  if (paper === chat.paper) openChat(paper);
  else flash("Conversation reset.", 2500);
}

// ---- wiring
export function wireChat() {
  let lastTop = 0;
  $("#c-scroll").addEventListener("scroll", () => {
    // only going up leaves the end: what grows under the view (the status line, a card, the queue) does not
    const sc = $("#c-scroll"), up = sc.scrollTop < lastTop - 1;
    lastTop = sc.scrollTop;
    if (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 80) chat.stick = true;
    else if (up) chat.stick = false;
    syncNeeds();
  }, { passive: true });
  new MutationObserver(() => requestAnimationFrame(syncNeeds))
    .observe($("#c-ask"), { attributes: true, attributeFilter: ["hidden"], childList: true });
  $("#c-down").onclick = () => {
    const sc = $("#c-scroll");
    sc.scrollTo({ top: sc.scrollHeight, behavior: smooth() });
  };
  $("#c-needs-jump").onclick = () => $("#c-ask").scrollIntoView({ behavior: smooth(), block: "end" });
  if (window.ResizeObserver) {
    const keep = () => { toEnd(); syncNeeds(); };
    new ResizeObserver(keep).observe($("#c-scroll"));
    new ResizeObserver(keep).observe($("#c-log"));
    new ResizeObserver(keep).observe($("#c-ask"));
  }
  $("#c-box").addEventListener("submit", (/** @type {Event} */ e) => { e.preventDefault(); chatSend(); });
  $("#c-input").addEventListener("keydown", (/** @type {KeyboardEvent} */ e) => {
    if (e.isComposing) return;
    if (["ArrowUp", "ArrowDown", "Tab", "Escape"].includes(e.key) || (e.key === "Enter" && !e.shiftKey)) {
      if (pickerKey(e)) return;
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); chatSend(); }
  });
  $("#c-input").addEventListener("input", () => { growInput(); updateSendBtn(); pickerUpdate(); saveDraft(); });
  $("#c-send").addEventListener("click", (/** @type {Event} */ e) => {
    if (!stopMode()) return;
    e.preventDefault();
    interrupt();
  }, true);
  $("#c-add").onclick = () => {
    const t = $("#c-input");
    if (chat.picker.on && t.value === "/") {
      t.value = "";
      pickerClose();
      growInput();
      updateSendBtn();
      saveDraft();
      t.focus();
      return;
    }
    if (!t.value.startsWith("/")) t.value = "/" + t.value;
    t.focus();
    pickerUpdate();
  };
  menuInit($("#c-pop"), popGone);
  menuInit($("#c-pop2"), () => { pop.side = null; pop.sideId = null; pop.pinned = false; });
  /** @type {any} */
  let sideTimer = null;
  ["#c-pop", "#c-pop2"].forEach((sel) => $(sel).addEventListener("mouseleave", () => {
    clearTimeout(sideTimer);
    sideTimer = setTimeout(() => {
      if (!$("#c-pop").matches(":hover") && !$("#c-pop2").matches(":hover")) sideAway();
    }, 250);
  }));
  const rowMenu = $("#row-menu"), moreBtn = $("#c-more");
  if (rowMenu && moreBtn) {
    rowMenu.addEventListener("toggle", (/** @type {any} */ e) => {
      const open = e.newState === "open" && moreBtn.dataset.anchored === "--row-menu";
      moreBtn.setAttribute("aria-expanded", String(open));
    });
  }
  [["context", openContextPop], ["model", openModelPop], ["mode", openModePop]].forEach(([kind, open]) => {
    const b = opener(/** @type {string} */ (kind));
    // the press that closes its menu (a click outside, as the browser judges it) must not open it again
    let was = false;
    b.addEventListener("pointerdown", () => { was = pop.kind === kind; });
    b.onclick = (/** @type {MouseEvent} */ e) => {
      e.stopPropagation();
      const shut = was && e.detail > 0 && !pop.kind;
      was = false;
      if (!shut) /** @type {(viaKeyboard?: boolean) => void} */ (open)(e.detail === 0);
    };
  });
  document.addEventListener("keydown", popKeys);
  $("#c-log").addEventListener("click", (/** @type {any} */ e) => {  // code copy, file chips, math blocks
    const b = e.target.closest(".code > .cp");
    if (b) {
      copyWithTick(b, b.parentElement.querySelector("pre").textContent, "The code");
      return;
    }
    const fc = e.target.closest(".file-chip");
    if (fc) {
      const file = fc.dataset.file;
      const lineNum = fc.dataset.line ? Number(fc.dataset.line) : NaN;
      const line = Number.isInteger(lineNum) && lineNum > 0 ? lineNum : undefined;
      if (file) chat.onOpenFile?.(file, line);
      return;
    }
    const mb = e.target.closest(".math-block");
    if (mb && mb.dataset.tex) {
      const tex = mb.dataset.tex;
      void toClipboard(tex).then(() => flash("LaTeX copied.", 1800), () => uiShowCopy("LaTeX", tex));
    }
  });
}
