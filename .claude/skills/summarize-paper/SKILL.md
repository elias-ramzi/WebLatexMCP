---
name: summarize-paper
description: Write or update a compact local markdown summary (paper-summary.local.md) of the paper so future sessions orient fast without re-reading every .tex. Kept local-only via .git/info/exclude; never touches .tex or .bib.
project: optional
---

# Summarize a paper into a local, git-excluded note

Maintain a ~1-page navigation index at `paper-summary.local.md` (clone root, or user-chosen name) so future sessions jump straight to the right files. Never edit `.tex` or `.bib`.

## Workflow

1. **Project:** `list_projects` (ask if unclear). Record clone `path` and confirm `cloned`.
2. **Sync:** `project_sync` first so the note reflects the latest remote source. Stop on divergence or failure.
3. **Exclude before writing** (keeps the file local-only and out of `status`/`diff`/`commit`):

   ```bash
   DIR="<clone path from list_projects>"
   NOTE="paper-summary.local.md"
   mkdir -p "$DIR/.git/info"
   grep -qxF "$NOTE" "$DIR/.git/info/exclude" 2>/dev/null || printf '%s\n' "$NOTE" >> "$DIR/.git/info/exclude"
   git -C "$DIR" check-ignore "$NOTE"   # must echo the filename
   ```

   Only touch tracked `.gitignore` if the user explicitly asks to share the rule.

4. **Read:** if the note exists, `read_file` it first. Then `list_files { filter: "tex" }` and `read_file` the main file and `\input` sections.
5. **Write / update** `paper-summary.local.md` with `write_file` (empty `diff` is expected because it is git-excluded).
6. **Verify:** run `status` to confirm the note is not untracked. No `compile`, `commit`, or `push`.

## Contents & update rule

Start with an HTML comment header (`Local working summary (summarize-paper skill), git-excluded, Last updated: YYYY-MM-DD`), then compact sections derived strictly from source (drop empty ones): **Venue/status** (only if stated), **In one paragraph**, **Contributions**, **Section map** (`\label` — topic — file), **Key terms & notation**, **Key results**, **Open threads** (`\todo`, TBDs), and **File map**.

When updating, edit in place and **preserve any human-written notes** verbatim; refresh only changed sections and the date. Report the path, that it is local-only/git-excluded, created vs updated, and a one-line summary.
