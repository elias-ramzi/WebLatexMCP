---
name: session-feedback
description: Close a working session by turning real friction, bugs, gaps, or doc mismatches into scrubbed, ready-to-file GitHub issue bodies for WebLatexMCP, stamped with a measured environment. Changes no project files, commits nothing, and pushes nothing.
project: none
---

# Session feedback report for WebLatexMCP

Review how the **server and its skills** performed (not the paper) and produce ready-to-file GitHub issue bodies matching `.github/ISSUE_TEMPLATE/bug_report.yml` or `feature_request.yml`.

## Hard rules

1. **Only what happened** — cite real tool calls, arguments, errors, and retries from this session. Grade each finding `observed` (visible in transcript) or `recalled` (post-compaction/memory; stamp `_unverified — reconstructed from recollection_`).
2. **Measure the environment, never guess.** Unknown values stay `<unknown — please fill in>`.
3. **"Nothing to report" is valid** — never pad with weak findings.
4. **Scrub before output:** no tokens/credentials, unpublished paper text/title/results/authors, private repo URLs/project ids, absolute home paths (use `~/…` or `<workspace>/<project>/main.tex`), or full log dumps.

## Workflow

1. **Measure environment** (once, reuse across issues):
   - Server version: `server_info → version` (+ `git -C <repo> rev-parse --short HEAD` in a clone; compare with `npm view web-latex-mcp version` if online).
   - OS / arch / WSL (`uname -sr -m` or `cmd /c ver`; note `microsoft`/WSL2).
   - Node: `node --version` (note if shell may differ from client's Node).
   - Toolchain: `doctor` (only if the session compiled).
   - Project shape: `list_projects` (git vs local, host name only — never the URL).
   - Ask the user once for what cannot be read: **MCP client + version**, **model**, **install method** (npx / global npm / `.mcpb` / plugin / clone), and whether parallel sessions ran (`WEB_LATEX_MCP_SESSION`).
2. **Reconstruct friction:** errors, repeated calls, shell workarounds, fired guards (`.bib`, external-change, `requireGitProject`, ff-only pull, push-behind), and user corrections.
3. **Classify & rate:**
   - Bucket → form: `bug` → Bug report (`--label bug`), `friction` / `gap` / `docs` → Feature request (`--label enhancement`), `skill` → Bug report if wrong, Feature request if improvable.
   - Impact: `blocked` / `slowed` / `cosmetic` + frequency (`once` / `n/n` / `intermittent`).
   - Titles: `bug:` / `feat:` / `docs:` under ~70 chars, naming the tool. One root cause per issue.
4. **Check existing issues** (best-effort): run `gh auth status`; if logged in, run `gh issue list --repo elias-ramzi/WebLatexMCP --search "<keywords>" --state all`, and check `CHANGELOG.md` `[Unreleased]`. Drop already-fixed items and mark `new` vs `already tracked (#N)`.
5. **Rank & cut:** order by impact, keep top 5–8, and note any dropped findings.
6. **Print summary + issue blocks:** short chat summary (counts, top finding, what worked, environment line), then one fenced markdown block per finding matching `.github/ISSUE_TEMPLATE/bug_report.yml` (`What happened?`, `Relevant output`, `OS`, `Node version`, `WebLatexMCP version / commit`, `How was it installed?`, `MCP client`, `Model`, `TeX toolchain` if compiled, `Git remote`, `Confirmations`) or `feature_request.yml` (`What problem does this solve?`, `Proposed solution`, `Alternatives considered`, `Confirmations`). Only tick confirmations that actually ran.
7. **Save / file:**
   - **`gh` authenticated:** do not write a file unasked (offer `web-latex-mcp-feedback-<YYYY-MM-DD>.md`). Filing via `gh issue create --repo elias-ramzi/WebLatexMCP --title "..." --label bug|enhancement --body-file <file>` requires explicit user approval after showing exact titles.
   - **`gh` missing/unauthenticated/offline:** always save to `.claude/session_feedbacks/web-latex-mcp-feedback-<YYYY-MM-DD>.md` (append under `## <HH:MM> — second session` if today's file exists; ensure `.claude/session_feedbacks/.gitignore` holds `*\n!.gitignore`). Never save via `write_file` or inside a project clone unless the user insists (then add to `.git/info/exclude` first). Name the path and remind the user of `gh auth login` or <https://github.com/elias-ramzi/WebLatexMCP/issues/new/choose>.

This skill never modifies the paper, compiles, commits, or pushes. Report counts, top finding, whether `gh` search ran, where anything was saved, and whether anything was filed.
