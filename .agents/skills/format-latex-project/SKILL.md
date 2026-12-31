---
name: format-latex-project
description: Reformat a LaTeX/Overleaf project for clean diffs and modular structure — split sections into \input files, extract figures/tables into individual \input files, and reflow prose to one sentence per line. Cosmetic only; verified by compile.
project: optional
---

# Format a LaTeX project

Apply up to three **cosmetic-only** transformations via `web-latex-mcp` (none may change the compiled PDF):

1. Split top-level sections into `sections/<slug>.tex` (`\input{sections/<slug>}`).
2. Extract each `figure`/`figure*`/`table`/`table*` into `figures/<name>.tex` or `tables/<name>.tex`.
3. Reflow body prose to one sentence per line.

## Workflow

1. **Project:** if unnamed, `list_projects` and ask.
2. **Baseline:** `project_sync`, then `compile`. **Stop if it does not compile cleanly.**
3. **Locate main file:** `list_files`, then `read_file` the `.tex` with `\documentclass`.
4. **Transform** (default: all three; order: sections → floats → prose). Keep edits inside one project.
5. **Recompile:** verify the build still succeeds with unchanged page count and warnings. If broken and unfixable, ask the user, then `discard` with explicit `paths` (never a bare `discard`).
6. **Review:** show `diff`. Do not `commit` or `push` unless asked.

## Rules

- **Sections:** one file per top-level `\section` (plus standalone abstract/front matter) under `sections/` in kebab-case ASCII, starting with `\section{...}`. Keep preamble, `\maketitle`, `\appendix`, and `\bibliography` in main. Replace moved blocks with `\input{sections/<slug>}` (no `.tex`), verbatim.
- **Floats:** name after `\label` minus prefix (`fig:overview` → `figures/overview.tex`, `tab:sota_results` → `tables/sota-results.tex`); if unlabelled, add a descriptive `fig:`/`tab:` label and note it. Keep nested `subfigure`s inside the parent file, preserve placement specifiers (`[t]`), and leave `\includegraphics` paths byte-identical. Place `\input{...}` at the exact original position.
- **One sentence per line:** break only between sentences in ordinary paragraph prose (after `.`/`?`/`!` + space + capital/`\`/`$`). Never add blank lines, never reflow preamble, math, `%` comments, or `\begin{env}...\end{env}` blocks, and never break after abbreviations (`e.g.`, `i.e.`, `et al.`, `cf.`, `vs.`, `Fig.`, `Eq.`, `Sec.`, initials, decimals). Leave ambiguous cases unbroken.

Report files created, before/after page count, any invented labels, and the `diff`.
