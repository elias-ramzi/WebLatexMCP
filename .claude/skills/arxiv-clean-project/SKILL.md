---
name: arxiv-clean-project
description: Prepare a LaTeX/Overleaf project for arXiv submission with google-research/arxiv-latex-cleaner — strip comments, remove draft macros (\todo, \note, review envs), and optionally shrink images or use pre-externalized TikZ PDFs. Supports separate-copy (default, zipped) or in-place mode.
project: optional
allowed-tools:
  - Bash(arxiv_latex_cleaner:*)
  - Bash(pipx install arxiv-latex-cleaner:*)
  - Bash(pip install arxiv-latex-cleaner:*)
  - Bash(pip install --user arxiv-latex-cleaner:*)
  - Bash(zip:*)
  - Bash(mkdir:*)
  - Bash(grep:*)
---

# Clean a LaTeX project for arXiv

Run [`arxiv-latex-cleaner`](https://github.com/google-research/arxiv-latex-cleaner) on a project served by `web-latex-mcp`. Unlike `format-latex-project`, cleaning **intentionally changes the PDF** (comments are always stripped; draft macros are deleted).

- **Separate copy (default, safe):** writes `<workspaceRoot>/<id>_arXiv/` and `<id>_arXiv.zip` beside the clone; leaves the live project untouched.
- **In place (destructive):** applies changes back through MCP tools, recompiles, shows `diff`.

`tar`, `cp`, `mv`, and `git -C … check-ignore` are intentionally omitted from `allowed-tools` so the client prompts before running them.

## Workflow

1. **Project:** if unnamed, `list_projects` and ask.
2. **Sync & baseline:** `project_sync`, then `compile`. **Stop if the baseline fails.**
3. **Clone path:** take `path` from `list_projects` as `<clone>` (confirm `cloned: true`), and set `<workspaceRoot>` to its parent. Stop if unreachable from your shell.
4. **Ensure CLI:** `arxiv_latex_cleaner --help`; if missing, install via `pipx install arxiv-latex-cleaner` (fallback: `pip install --user arxiv-latex-cleaner`).
5. **Confirm macros to strip:** `grep` `.tex` files for `todonotes`, `\todo`, `\note`, `\comment`, `\fixme`, `\revise`, and custom review macros. Confirm with the user, split into:
   - `--commands_to_delete` (removes command + text),
   - `--commands_only_to_delete` (unwraps text),
   - `--environments_to_delete` (removes whole env).
6. **Choose mode:** ask **separate copy** vs **in place** (warn that comment stripping is irreversible in place).
7. **Run on a scratch copy without `.git`** (never point the cleaner at the live clone):

   ```bash
   mkdir "<scratch>/<id>"
   tar -C "<clone>" --exclude=./.git -cf - . | tar -C "<scratch>/<id>" -xf -
   arxiv_latex_cleaner "<scratch>/<id>" --keep_bib \
     --commands_to_delete todo note fixme \
     --environments_to_delete note comment
   # outputs <scratch>/<id>_arXiv/
   ```

   Always pass `--keep_bib`.

8. **Deliver:**
   - **Separate copy:** if `<workspaceRoot>/<id>_arXiv` or `.zip` exists, ask before replacing and move the old one to `<scratch>/previous` rather than deleting. Copy and zip with files at the zip root:

     ```bash
     cp -r "<scratch>/<id>_arXiv" "<workspaceRoot>/<id>_arXiv"
     ( cd "<workspaceRoot>/<id>_arXiv" && zip -r "../<id>_arXiv.zip" . )
     ```

     Surface the zip path (absolute path outside workspace, clickable relative link if inside; attach via `SendUserFile` if available). If `<workspaceRoot>` sits in another git repo without ignoring it, ask before adding `<id>_arXiv/` and `<id>_arXiv.zip` to that repo's `.git/info/exclude`. Report zip size and page count; stop.

   - **In place:** reconcile through MCP `write_file` / `delete_file` (keeps `.bib` guard and mutex).

9. **Recompile (in place):** `compile` must still succeed. If broken and unfixable, ask, then `discard` with explicit `paths` only.
10. **Review (in place):** show `diff`. Do not `commit` or `push` unless asked.

## Optional flags (opt-in only)

- **Image compression** (e.g., 50 MB limit): `--resize_images --im_size 1000`, `--convert_png_to_jpg --png_quality 80`, `--compress_pdf --pdf_im_resolution 500` (ghostscript, Linux/macOS). Recompile and inspect quality.
- **TikZ externalization:** `--use_external_tikz <dir>` only substitutes **already-built** PDFs (verify `\tikzexternalize` and matching fresh PDFs exist first; do not silently enable it, and note arXiv's TeX Live version matters: <https://info.arxiv.org/help/faq/texlive.html>).

Report macros removed, comment stripping, before/after page count, and zip path/size (separate copy) or `diff` (in place).
