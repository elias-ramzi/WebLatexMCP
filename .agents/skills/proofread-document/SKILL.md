---
name: proofread-document
description: Hunt typos and language errors in a LaTeX/markdown document (spelling, doubled/missing words, agreement, punctuation, LaTeX quotes/escapes, inconsistent capitalization/hyphenation). Report-only by default; applies minimal fixes only when asked. Never rewrites prose for style and never touches a .bib.
project: optional
---

# Proofread a document

Find unambiguous errors in a paper served by `web-latex-mcp`. **Report only by default** — edit nothing until the user says to.

## Hard rule: typos, not writing

Only flag text that is **wrong** — not style, tone, flow, passive voice, repetition, word choice, or anything the writing guide treats as a convention. If you justify a finding with "clearer", "smoother", "stronger", or "concise", drop it.

## In scope vs out of scope

- **Report:** misspellings (incl. provable `\label`/`\ref` mismatches), doubled/missing words, agreement or tense errors against the paper's convention, punctuation (`e.g.,`/`i.e.,`, space before punctuation, missing `~` before `\cite`/`\ref`, `...` → `\dots`), LaTeX quotes (` ` ``/`''`instead of`"`), unescaped `% & \_ #` in prose, inconsistent capitalization/hyphenation of repeated terms, broken math/text spacing (`$x$is`).
- **Skip:** `verbatim`/`lstlisting`/`minted`, `%` comment lines (unless requested), citation keys/numbers/claims, and all `.bib` files (use `format-bibliography` or `verify-citations`).

## Workflow

1. **Project:** if unnamed, `list_projects` and ask.
2. **Scope:** `list_files` → all `.tex`, `.md`, `.txt` (excluding `.bib` and build dirs). If > ~25 files, give the count and ask before reading all.
3. **Read & collect:** `read_file` each file in full. Drop uncertain findings — false positives cost more than misses.
4. **Report:** one table per file (`line | category | old → new | reason`), collapsing cross-file consistency conflicts into one entry naming every site. Stop and ask before applying.
5. **Apply (only on approval):** `edit_file` one minimal in-place substitution at a time — never reflow lines (preserve one-sentence-per-line), keep `oldText` unique, never pass `confirmBibEdit` or `overrideExternalChanges`. Re-read on failure instead of retrying blind.
6. **Verify:** after editing a LaTeX project, `compile` and report the error count (and any remaining error verbatim). Revert any edit that breaks the build.

Summarize files scanned, findings by category, applied vs reported, and compile status. Do not `commit` or `push` unless asked.
