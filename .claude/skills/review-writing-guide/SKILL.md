---
name: review-writing-guide
description: Review a paper against the LaTeX writing guide (docs/writing-guide.md) and report prioritized divergences with concrete minimal rewrites. Read-only — never edits, commits, or pushes.
project: optional
---

# Review a paper against the writing guide

Read-only review of a paper served by `web-latex-mcp` against the writing guide ("Writing Academic Articles in LaTeX" in server instructions / `docs/writing-guide.md`). Never edit files, write report files, `commit`, or `push`.

## Authority

Judge strictly against the guide text — never restate rules from memory or invent stricter ones. Respect latitude in the guide ("optional", "prefer", "use sparingly"). If the guide is not in context, say so and stop.

## Workflow

1. **Project:** if unnamed, `list_projects` and ask.
2. **Scope:** `list_files` → all `.tex` files (excluding `.bib` and build dirs). Report the count before reading.
3. **Per-file pass** (`read_file` in full): tense, "we"/"our" overuse, unclear sentences, section signposting, captions/floats, equation punctuation and notation, repeated citations within a section or citations in the abstract, English usage (`e.g.,`/`i.e.,`, dashes, `\autoref`, quotes).
4. **Whole-paper pass:** unreferenced floats, acronyms defined twice / used before definition / rarely reused, citation re-anchoring across major sections, cross-section terminology/notation drift, `.bib` style notes (report only; `format-bibliography` edits `.bib`).
5. **Report**, ordered by impact:
   - **Blocking** — submission rule broken or reader misled (e.g., citation in abstract, undefined acronym, unreferenced float, undefined notation).
   - **Guide divergences** — clear violation of a named rule.
   - **Worth considering** — judgment calls inside the guide's latitude.

## Finding format

For each item: `file:line`, exact quoted text, named guide section/rule, and a minimal concrete replacement (never "consider tightening"). Do not invent citations, numbers, or claims. Typos belong to `proofread-document` — note them at most once at the end as an aside. Say plainly if the paper already follows the guide.
