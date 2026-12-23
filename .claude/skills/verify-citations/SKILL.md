---
name: verify-citations
description: Verify a document's references across Crossref and OpenAlex (search_references: venues, years, DOIs, BibTeX) plus arXiv (search_arxiv: complete author lists), flag discrepancies, write a local git-excluded audit report, and optionally annotate confirmed entries. Works for .bib, thebibliography, or prose lists on git or local projects. Read-only by default.
project: optional
---

# Verify references across Crossref, OpenAlex, and arXiv

Audit references using **two complementary streams** via `web-latex-mcp`:

- **Published venues, DOIs, BibTeX:** `search_references` / `search_references_batch` (unpinned: Crossref → OpenAlex fallback) and `add_citation`.
- **Complete author lists:** `search_arxiv` (straight from authors; catches missing, misspelled, or truncated names even when venue metadata is absent). Returns no BibTeX or `add_citation` key.

Compare **title**, **complete author list** (surnames, order, count), **venue** (normalized across abbreviations like CVPR/NeurIPS/ICLR/ICML/ECCV/ICCV/ACL/EMNLP/TPAMI/JMLR), and **year**.

## Hard rules

- **Read-only by default.** Only write the bibliography with explicit user approval in this session — and for `.bib`, pass `confirmBibEdit: true`. Only the local audit report is written automatically.
- **Verify from API responses only, never from memory.**
- **Respect rate limits:** use `search_references_batch` (up to 20 queries, server-paced, one batch at a time — never parallel). Call `search_arxiv` sequentially with a brief pause. On `429`/timeout, back off briefly (5s → 10s → 20s).

## Workflow

1. **Project & mode:** `list_projects` (ask if unclear); note `path` and `mode` (`git` vs `local`). If unregistered, `register_project` with the document's folder.
2. **Sync (git only):** `project_sync` (skip for `local`).
3. **List references:** `list_references { project }` — handles `bibtex` (exact fields), `bibitem` (free text, fields are hints), and `prose` (heuristic — always read `raw`). If multiple files carry references, ask which is authoritative.
4. **Scope:** ask whether to check **only-cited** (recommended) or **all**.
   - Keyed bibliographies: run `check_citations` to get `undefinedCitations`, `uncitedEntries`, `duplicateKeys`, and `incompleteEntries`. For a shared bibliography in another project, pass `bibliographyProject` (note: empty `uncitedEntries` is expected there; read entries with `list_references { project: "<shared>", filter: "..." }`).
   - Prose lists: no cite keys, so check all entries.
   - Skip entries already marked `% verified-by-agent:` (or legacy `% verified-by-claude:`) unless asked to re-check.
5. **Query in batches:** build short queries (`<distinctive title words> <first author surname>`) and send ≤ 20 per `search_references_batch` call (leave `source` unset so Crossref → OpenAlex fallback runs; keep `maxResults` small, default 3). Retry any `notRun` items; re-check items with `resultsOmitted > 0` individually via `search_references`. Run `search_arxiv` on entries with an `arxivId`, a truncated/doubtful author list, or no clean Crossref/OpenAlex match.
6. **Classify:**
   - **Confident match:** title, every author (count, order, surnames, `truncatedAuthors: false`), year, and normalized venue all match. Record `source`.
   - **Doubt:** any mismatch (even ±1 year), `truncatedAuthors: true` (`and others` / "et al."), preprint cited when a published version exists (or vice versa), or ambiguous hits.
   - **Not found:** backend answered with zero hits — retry once on the other `search_references` backend (`source: "openalex"` / `"crossref"`) and `search_arxiv` before reporting not found. (Books, tech reports, standards, and very new works may simply be unindexed.)
   - **Couldn't check:** network/service failure — NOT a verdict about the reference; leave unclassified and offer to retry.
   - **Config refusal:** if the error names an invalid `WEB_LATEX_MCP_REFERENCE_SOURCE`, don't retry with backoff — pass `source: "crossref"` or ask the user to fix/unset it.
7. **Resolve doubts** via `AskUserQuestion` (entry as written / `raw`, candidate record(s) + `source`, exact discrepancy; choices: accept as-is / leave unverified / update). For approved `.bib` fixes, prefer removing the stale entry and re-adding via `add_citation` from the matching record key (`confirmBibEdit: true` for manual edits). Do not route couldn't-check entries through `AskUserQuestion`.
8. **Write the audit report** (`citation-report.local.md`):
   - **Git project:** exclude before writing via the clone's local `.git/info/exclude`, verify with `git -C "$DIR" check-ignore`, then `write_file`. (Empty `diff` is expected.)
   - **Local project:** ask first before writing into their folder (if inside a git repo, offer to add the line to `$(git -C "$DIR" rev-parse --path-format=absolute --git-path info/exclude)`), or report inline only.
   - Include header marker, totals, **Cited but not defined** (omit for prose), **Needs attention** (`reference | field | as written | confirmed record | source | resolution`), **Not found**, **Could not check** (omit if empty), and **Verified**. Surface a clickable relative link if inside the workspace, else the absolute path.
9. **Annotate (opt-in only, with explicit yes):**
   - `.bib` (`confirmBibEdit: true`) / `.tex` `\bibitem`: insert `% verified-by-agent: <source:id> on <YYYY-MM-DD>` (plus arXiv id if checked) immediately above each confident/accepted entry. Idempotent; never annotate doubts or couldn't-check entries.
   - Prose markdown: skip annotation (no invisible comment syntax).

Report totals by status and source, flagged discrepancies, local report link, any annotated files, and remind the user nothing is committed or pushed until asked.
