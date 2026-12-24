---
name: format-bibliography
description: Normalize and reformat a project's .bib bibliography — deduplicate entries, rename cite keys to firstauthorYEARtag (propagating into .tex), harmonize venue names, and apply a consistent optional-field policy. Permission-gated and compile-verified.
project: optional
---

# Normalize and reformat a `.bib` bibliography

Bring a `.bib` into one consistent style via `web-latex-mcp`: deduplicate, rekey (`firstauthorYEARtag`), harmonize venues, and apply one optional-field policy. Unlike `verify-citations` (read-only), this skill **edits `.bib` and `.tex`**.

## Guardrails

- **Approval first:** agree the policy and preview the change set before writing.
- **`.bib` protection:** every `.bib` write uses `confirmBibEdit: true` only after explicit approval.
- **Compile safety net:** clean baseline before editing, clean compile after with **zero `Citation … undefined`** warnings and the same count of distinct cited papers.
- **Service data, not memory:** fetch missing/corrected values (`venue`, `doi`, `pages`, authors) via `search_references` (Crossref / OpenAlex); only mechanical transforms (rekeying, dropping fields, whitespace) happen directly.
- **Idempotent:** skip entries already carrying `% formatted-by-agent:` (or legacy `% formatted-by-claude:`) unless asked to redo them.
- Stop at `diff`; do not `commit` or `push` unless asked.

## Workflow

1. **Project & sync:** `list_projects` (ask if unclear), then `project_sync`.
2. **Baseline compile:** `compile` — **stop if broken** (cannot trust post-edit undefined-citation checks).
3. **Read:** `list_files` (`bib` and `tex`), `read_file` each; skip `% formatted-by-agent:` (or legacy `% formatted-by-claude:`) entries.
4. **Agree policy** (one `AskUserQuestion`): venue style (short acronyms vs full names), optional fields (`url`/`doi`/`pages`/`isbn`/`publisher`/`address`/`eprint` — strip, add-where-missing, or leave), cite-key scheme (default `firstauthorYEARtag`), duplicate merge rule.
5. **Preview:** show key renames (`old → new`), merges, and field edits without writing. Wait for approval.
6. **Apply:** update `.bib` (`confirmBibEdit: true`) and rename keys on **both sides together** (one key at a time across `.bib` `crossref` fields and all `.tex` cite commands: `\cite*`, `\citep`, `\citet`, `\citeauthor`, `\citeyear`, `\autocite`, `\parencite`, `\textcite`, `\footcite`, `\nocite`, incl. comma-separated lists, ignoring `[...]` options). Match whole keys only. If the user forbids touching `.tex`, do not rename keys.
7. **Recompile:** must succeed with zero `Citation … undefined` warnings. If broken and unfixable, ask, then `discard` with explicit `paths` only.
8. **Mark & review:** add `% formatted-by-agent: key <key> on <YYYY-MM-DD>` above each reformatted entry (independent of `% verified-by-agent:`). Show `diff`.

## Rules

- **Key scheme (`firstauthorYEARtag`):** lowercase ASCII letters/digits, no separators — first author's family name (diacritics stripped; `van den Oord` → `oord`, `Le Cun` → `lecun`) + 4-digit year + paper acronym (before `:` or mixed/all-caps token) or first non-article title word. Disambiguate distinct collisions with `a`/`b`/`c`.
- **Duplicates:** match by identical `doi`, identical normalized title + first-author surname, or preprint/published pair. Keep the published version (confirm when unsure), repoint all `\cite`s, fill missing fields from the dropped entry or a service.
- **Field strip persistence:** store dropped fields via `set_citation_profile` so future `add_citation` calls strip them automatically, and use `apply_citation_profile` (`dryRun: true` preview, then `confirmBibEdit: true`) instead of manual per-entry deletes.
- **Venues:** only change spelling/style (short ↔ full), never which venue an entry claims (wrong venue belongs to `verify-citations`).

Report deduplications, renames (with `.tex` updates), venue/field policy, entries services could not complete, compile status, and `diff`.
