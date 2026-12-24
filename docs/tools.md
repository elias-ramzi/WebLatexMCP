# Tools

All tools take an optional `project` id (defaults to `WEB_LATEX_MCP_DEFAULT_PROJECT`). File paths are always
POSIX (`/`-separated), on every OS. That covers the project-relative paths you pass and get back, and the
absolute ones returned by `compile` (`pdfPath`, `logPath`), `render_pages` (`pdfPath`, each
page's `pngPath`), `pdf_geometry` (`pdfPath`), `extract_text` (`pdfPath`), `register_project` (`path`), `project_sync` (`path`),
`list_projects` (`path`), and the directories `doctor` names inside its check details — in the result
**text** as well as in `structuredContent`, so a single result never spells one path two ways. `compile`'s `PDF:` link (in the result text only) is not a path at all — it is a `file://` URL, built from the path as the
filesystem spells it.

<!-- prettier-ignore-start -->
| Tool | Description |
| --- | --- |
| `list_projects` | List configured projects: path, `mode` (`git` — a clone of a remote; `local` — a directory used in place) and whether each is there yet. Also reports each project's effective [rewrite-preservation mode](#rewrite-preservation-mode) as `rewriteMode`, `rewriteModeSource` (`project` vs `default`), and `envConfigured` (whether `WEB_LATEX_MCP_REWRITE_MODE` actually set the default, vs the built-in `off`). A `gitUrl` that embeds a secret (an env-configured or older registry entry) is shown with the secret replaced by `***`; a plain login name (`user@`) is shown as written. When nothing is registered, says how to add one and where the workspace is — and, when the server's fallback workspace (`~/.web-latex-mcp/projects`) holds projects this server is not using, how many and how to point the workspace at it. On every call, an older version's workspace-local folder (`<launch-dir>/.web_latex_mcp`) that still registers projects is named as `legacyWorkspaceRoot`, with the `web-latex-mcp migrate-workspace` command that moves them into the workspace in use. Read-only. |
| `register_project` | Register a project and **persist** it to the workspace, so it survives a restart and is picked up by other sessions — no `WEB_LATEX_MCP_PROJECTS` needed. Pass `gitUrl` for a git project (cloned immediately unless `clone: false`) — the intended path for Claude Desktop: just paste your Overleaf git URL in the chat. Pass `path` instead for a **local** project: something already on this machine, compiled and edited in place with no clone — a directory, or **a file inside it** (`~/proposals/eurohpc.md`, `paper/main.tex`), in which case the folder holding it is registered and a `.tex` named that way also becomes the `rootFile` (see [Local projects](#local-in-place-projects)). Exactly one of the two. A registered `rootFile` is the root `compile`, the PDF tools and the `viewer` use whenever a call omits `rootFile`; it must be relative to the project root, with no `..` segment or drive prefix; re-register with no `rootFile` (for a local project, with `path` naming the directory, not a `.tex`) to go back to auto-detection. The project id names a directory, so it is refused only where that is unsafe or could be mistaken for another id — a path separator or another character a Windows file name cannot hold, a backtick, a control, bidirectional-override or invisible character (a zero-width space, a variation selector, …), a space other than U+0020, a line or paragraph separator, a leading combining mark, text that is not NFC-normalised, a leading `.` or `-`, leading or trailing whitespace, a trailing `.`, a Windows device name, `registry.json` or a `*.pdf` name, `~` followed by a digit, `__proto__`/`constructor`/`prototype`, or more than 64 characters (or 246 UTF-8 bytes) — and so is a new id that differs from an existing one only in letter case; Unicode letters, spaces and punctuation are fine (`thèse`, `My Thesis`) — see [Configuration → Project ids](configuration.md#project-ids) for the whole rule. A secret embedded in an http(s) `gitUrl` is removed before anything is stored, echoed or cloned — `user:token@` keeps `user@`, and a token used as the username is removed whole — and the result says what was removed; supply a token with `set_credential` or `tokenEnv` instead. A directory another project already uses is refused. A `gitUrl` pasted as a whole `git clone <url>` (or `git clone <url> <dir>`) command line — what Overleaf's Git menu shows — is read as its URL: the `git clone` prefix is removed (and the directory ignored) before the URL is stripped and stored, and the result says so; its `-b <branch>` (or `--branch`) is read as the branch; any other option (`--depth`) is refused. A registry or env entry that already holds such a line — pasted straight from Overleaf — is read the same way wherever it is loaded, so it simply works (the stored text is left as written); only a line that cannot be read is refused by `project_sync`, `push`, `reset_to_remote` and a `register_project` clone, with the re-registration that fixes it. Registration writes nothing to an existing clone; the result says what the next `project_sync`, `push` or `reset_to_remote` will do with its `origin`, which follows the URL the session holds only while the server owns it — `origin` still exactly what the server last wrote there, as recorded in the clone's own `.git/config` (`webLatexMcp.heldUrl`/`webLatexMcp.originUrl`). An `origin` set by hand is never rewritten. See [Registering a project from the chat](#registering-a-project-from-the-chat). Pass `default: true` to make it the project used when a call omits `project` — applied now and persisted; `WEB_LATEX_MCP_DEFAULT_PROJECT`, when set, always wins. |
| `unregister_project` | Forget a registered project: its registry entry goes, and it is no longer listed or usable by name. **Deletes nothing** — the clone (or local folder), its compiled PDF and `.sessions/<id>/` stay on disk, and `register_project` with the same id picks them up again. Other sessions drop it at their next `list_projects`. A project configured through `WEB_LATEX_MCP_PROJECTS` is refused (edit that variable). The web UI's **⋯ → Remove paper…** calls it. |
| `project_sync` | Clone if missing, else fast-forward pull. Surfaces divergence instead of merging — then `mode: "rebase"` replays the local commits onto the fetched remote: the same pull-rebase `push` runs, minus the push (it never pushes), behind the same guards (the live-peer refusal, the refusal over uncommitted changes to tracked files). It fast-forwards when it can (`pulled`), does nothing when the clone is only ahead, and otherwise reports `rebased` with `replayedCommits` and `incomingCommits`; a conflict aborts the rebase (clone exactly as before) and returns `action: "conflict"` with `push`'s budgeted conflict payload (`conflictPaths`, per-file base/ours/theirs/hunks, `remoteHead`, `conflictDetail`), resolved by `push` with `resolutions` + `expectedRemoteHead` — which pushes. A `gitUrl` given as a `git clone` line is read as its URL (see `register_project`)., and reports `action: "remote-branch-missing"` (with a `note`) when the upstream branch was renamed or deleted rather than calling the clone up to date. Pass `gitUrl` to register a new project **for this session only** (not persisted — use `register_project` to keep it); a secret embedded in it is removed exactly as `register_project` removes one, and the result says so. For a project this session already holds, the same remote keeps its `rootFile`, `branch`, `username` and `tokenEnv`; a different `gitUrl` replaces the project's configuration, and the result names what that dropped. Before every fetch, pull and push a clone's `origin` is pointed at the URL the session holds, only while the server owns it — `origin` still exactly what the server last wrote there, as recorded in the clone's own `.git/config` (`webLatexMcp.heldUrl`/`webLatexMcp.originUrl`): a session-only `gitUrl` moves it for this session, and a later session holding the registered URL moves it back. Without `gitUrl` (and in `push` and `reset_to_remote`) the project's current registry entry is adopted first, so a peer session's `register_project` at a new remote is followed rather than reverted — except for a project configured through `WEB_LATEX_MCP_PROJECTS`, or one this session re-pointed with a session-only `gitUrl` (see [CONCURRENCY.md](CONCURRENCY.md)). An `origin` set by hand is never rewritten — the result names it, with the `git remote set-url` that would use the registered URL instead — and a hand-set `origin` while the registered URL has also changed is refused. `push` and `reset_to_remote` do the same and report it the same way. A relative local path is written resolved against the server's launch directory, as `git clone` records it. An `origin` with several URLs (a push mirror) is never rewritten: it is used as it is while its first URL is the registered one. An `origin` carrying a password or token is never the server's and never rewritten — whoever put it there, including the `git clone` of a configured URL that embeds a token: the result names it redacted, with the `git remote set-url` that removes it (for a configured URL that embeds a token, after moving the token out of that URL into `tokenEnv` or `set_credential`). On a successful result that remedy is the exact command; on an error it is too, unless its URL carries a login name (`https://org@dev.azure.com/…`) — an error message has every https userinfo scrubbed to `***@`, which would make the command set the username to `***` — and then it reads `git remote set-url origin <url>`, with `<url>` this project's `gitUrl` as `list_projects` shows it, and names the login name. `mode: "clone"` on a project that is already cloned is refused before `origin` is looked at, so the refused call never touches `.git/config`. |
| `set_credential` | Store a git token in your **OS keychain** (macOS Keychain / Windows Credential Manager / libsecret) for a `host` (e.g. git.overleaf.com) or a `project`, so the server authenticates without the token ever touching its config or the registry. The chat-friendly way to hand over an Overleaf token (create one under [Account Settings → Git integration](https://www.overleaf.com/user/settings)) on Claude Desktop. Requires `confirm: true`; reports whether a helper actually kept it. See [Registering credentials in Claude Desktop](configuration.md#registering-credentials-in-claude-desktop). |
| `credential_portal` | Open a small **loopback web page** where you type a git token, so the secret is entered on your machine and handed to git's credential helper (usually the OS keychain; the result's `storage` names which, e.g. a plain-text file for `store`) **without ever passing through the chat** (ideal when the transcript is cloud-synced). Returns a `127.0.0.1` URL (auto-opens the browser, under WSL in the Windows browser); the token is POSTed straight to the local server, never returned to the agent. Give a `host` or `project`. When your client can send you to a URL itself (MCP URL-mode elicitation, as Claude Code can), it shows you the page instead and the same call returns the result once you submit (`stored` / `not-persisted`, or `declined` if you decline to open it). Otherwise call again after submitting to read the result (`stored` / `not-persisted` / `awaiting-entry`). With no credential helper configured it opens nothing and returns `no-helper` with the ways to set one up. See [Registering credentials in Claude Desktop](configuration.md#registering-credentials-in-claude-desktop). |
| `list_files` | List files, filter `tex` / `bib` / `docs` (prose: `.md`/`.markdown`/`.txt`/`.rst`/`.org`) / `assets` / `all`. The listing is **budgeted**: cut to 40000 characters charged across both channels (JSON array and rendered text), keeping tex > bib > doc > other > asset in that order so a figures tree never starves the sources. What was cut is counted (`totalFiles`, `omittedByCap`, `omittedBySize`, `omittedByType`) and named in `note`; narrow with `subdir` or `filter` to get it back. A `subdir` that is a symlink out of the project is refused like any other path (followed only on a local project with `followSymlinks: true`). |
| `search_files` | Grep the project for a pattern: matching lines with their file, line number and optional context, instead of `read_file` over each candidate. **`paths`** (at most 20) searches only the files and folders it names (`["main.tex", "figures", "sec/1_intro.tex"]`), by exact project path, taken from what `filter`/`subdir` list; an entry that names no listed file comes back in `pathsNotFound` and the `note`, never as "no match". **Literal by default** — `\Cref{tab:sota}` finds exactly that. `regex: true` reads it as a JavaScript regular expression, and a pattern whose repeats can trade input (`.*a.*b`, `(a+)+`) is **refused with an explanation rather than run** — see [Why some regexes are refused](#why-some-regexes-are-refused). A regex search runs on a worker thread stopped at the 5-second deadline, so no pattern can stall the server; a file the deadline cut off part-way is counted in `filesPartiallySearched` and named in `note` with the line reached. `excludeComments` skips hits inside a LaTeX `%` comment (parity-aware, so `50\%` is live text). Assets are never searched and are reported under `skipped`, so "not searched" never reads as "no match". Output is budgeted on what both channels render; whatever was cut is counted and named. |
| `locate_text` | Find where text **copied from the PDF** lives in the source (file, line range, snippet), before editing it with `edit_file`. Matches word by word through hyphenation, ligatures and markup, never inside a `%` comment, strips a review copy's margin line numbers when the text as pasted is found nowhere, and drops a trailing `--> …` instruction. Returns every candidate up to `maxResults`, with `matchCount` and `unique`. See [Locating text copied from the PDF](#locating-text-copied-from-the-pdf). |
| `read_file` | Read a text file (optional line range). Pass `ref` (e.g. `origin/main`) to read a committed version — the remote side of a conflict — instead of the working tree. Binaries return a path, not bytes. |
| `write_file` | Create or overwrite a file. Refuses if the file changed on disk since last read (see [Out-of-band edits](#out-of-band-edits)). A `.bib` target — by name, or a symlink that lands on one — needs `confirmBibEdit: true` (see [Citations](#citations-via-crossref-openalex-and-arxiv)). Writing through an in-project symlink changes its target: the returned `diff` and the session's record name the target, while `path` stays the name you gave. Pass **`compile: true`** to compile the project in the same call, after the write, and get a short report under `compile` (success, backend, error and warning counts, the first 5 errors by location) instead of making a separate `compile` call; it uses the registered root and the project's stored [compile defaults](#compile-defaults), and the write lands whatever the build does. With it, **`resolveComments: [ids]`** marks those viewer comments resolved when the build succeeds. |
| `add_asset` | Add a binary asset (figure, image, PDF) that is **not** already in the project — from `sourcePath`, an absolute path on the machine running this server (`~` is expanded), or from `contentBase64` for clients with no filesystem access. Both the destination (by name, and where a symlink lands) AND the source extension must be an asset type; `.tex`/`.bib` are refused as destinations, and a non-asset `sourcePath` (e.g. `~/.ssh/id_rsa`, `.env`, an extensionless file) is refused too — that two-sided allowlist is what stops a credential file being read off disk and copied in or pushed. Creates missing parent directories by default. The resolved source is opened once and checked and read through that handle, so it cannot be swapped between the check and the read; a Windows network (UNC) or device `sourcePath` is refused before any syscall. Reports the resolved source path and a sha256 so you can verify the copy is byte-identical. |
| `edit_file` | Surgical string-replacement edits (unique match unless `replaceAll`; atomic). An edit may instead name a **line range** — `{startLine, endLine, newString}`, 1-based and inclusive, matching `read_file` — for a change defined by _where_ it is rather than _what it says_; commenting out a 689-line table otherwise costs shipping all 689 lines back twice. **Line numbers refer to the file as it was before the call**: every range is resolved up front and kept in step as earlier edits shift the text, and two edits that would touch the same bytes are refused rather than one silently sliding onto different text. Out-of-range refuses instead of clamping — a clamped _read_ shows you fewer lines, a clamped _write_ rewrites a region you never named. A range with an empty `newString` deletes its lines together with the line terminator after `endLine`, so no blank line is left behind (in a file mixing bare-CR and LF endings, a deletion that would leave a bare `\r` right before a blank LF line turns the bare `\r`s there into `\n` (a run of CR-terminated blank lines included), so the two never fuse into one CRLF); a range owns that terminator, so a string edit in the same call that touches it is refused as an overlap. Whether a range edit is a no-op is judged against the file before the call, so several deletions in one call succeed in any order. Under [rewrite preservation](#rewrite-preservation-mode) a range is whole lines by construction, so it needs no line-aligned match: every line it named is commented out, a blank one included, and each keeps its own terminator (a CR-only file stays CR-only). **`excludeComments`** skips matches inside LaTeX `%` comments (escape-aware: `%` is a comment, `\%` is not, `\\%` is), and reports `replaced` vs `skippedInComments` per edit — a rename in a manuscript that keeps its provenance in comments had 192 occurrences of which 10 were live, and `replaceAll` would silently have rewritten all 182 others. An edit whose every match is commented is refused rather than reported as a success that changed nothing, and the flag is refused outright on a file whose comment character is not `%`. An edit **without** the flag that is refused as non-unique says how its matches split between live text and `%` comments: with one live match and the rest commented (a paper keeping old versions of its sentences as `%` lines), it tells you to set `excludeComments: true` on that edit; with several live ones it counts the commented ones and keeps the usual advice (only for a `%`-comment file — a `.md` gets the plain message). Same out-of-band-edit guard. A `.bib` target (by name, or a symlink that lands on one) needs `confirmBibEdit: true`. Editing through an in-project symlink changes its target: the `diff` and the session's record name the target. A per-call `preserveOriginal: true`/`false` overrides the project's [rewrite-preservation mode](#rewrite-preservation-mode); it overrides the mode, not eligibility — on a `.bib` file or one with no `%`-line-comment syntax (either judged on the link-resolved name too) the result still reports `rewriteMode: "off"` and nothing is preserved, while on an eligible file a mid-line match or a `replaceAll` edit still reports the resolved mode with `preservedEdits: 0`. The result reports the resolved `rewriteMode` and how many edits were `preservedEdits`. A file that is not valid UTF-8 is refused: the edit rewrites the whole file, and a lossy decode would replace every non-ASCII byte in it. The returned `diff` shows what **this call** changed — the file as the call found it against as it left it, 2 lines of context — not the file against HEAD, so earlier uncommitted edits are not repeated and a local project gets a diff too; a line longer than 240 characters (a paragraph written on one line) is cut around its change, the rest shown as `…[N chars]…`, and `diffCondensed` says so. A single edit may be given **inline** beside `path` — `{path, oldString, newString}` or `{path, startLine, endLine, newString}` — as shorthand for a one-element `edits`; mixing inline fields with `edits` or `files` is refused. **`files: [{path, edits}]`** (at most 20) edits several files in one call, **all or nothing**: every file is planned under every guard a single-file call gives it (the `.bib` gate, link-resolved name included, the out-of-band-edit guard, rewrite preservation, `excludeComments`, UTF-8) before anything is written, and a refusal anywhere writes nothing and names the file (`files[N]`) and the edit. The call's flags (`confirmBibEdit`, `overrideExternalChanges`, `preserveOriginal`, `compile`) apply to every file. The files are then written one by one under one project lock, each re-checked against the bytes it was planned from; if a write fails part-way, the files already written are restored (their reverse change recorded for the session) and the error names any that could not be. A file named twice (`./a.tex` beside `a.tex`, or through a link) is refused. The result then carries `files[]` — per file `path`, `appliedEdits`, `diff`, `diffCondensed`, `diffTruncated`, `rewriteMode`, `preservedEdits` and `commentMatches` — with `appliedEdits`/`preservedEdits` totalled at the top and the single-file `path`/`diff` fields absent; the per-file diffs share one budget (2000 characters per file, at most 20000), each cut at hunk boundaries but never to empty. Pass **`compile: true`** to compile the project in the same call, after the write, and get a short report under `compile` (success, backend, error and warning counts, the first 5 errors by location) instead of making a separate `compile` call; it uses the registered root and the project's stored [compile defaults](#compile-defaults), and the write lands whatever the build does. With it, **`resolveComments: [ids]`** marks those viewer comments resolved when the build succeeds. |
| `delete_file` | Delete a file from the project. Same out-of-band-edit guard. A `.bib` target (by name only — deleting a link removes the link, not what it points at) needs `confirmBibEdit: true`. Deleting a path _under_ a linked directory removes the real file, and the session's record follows it there; the returned `path` is still the name you gave. |
| `set_rewrite_mode` | Get or set a project's sticky [rewrite-preservation mode](#rewrite-preservation-mode) (`off`/`prose`/`always`) — how `edit_file` decides whether to comment out the text it replaces in a `.tex`/`.sty`/`.cls`/`.bbl`/`.latex`/`.ltx` file (case-insensitive) rather than discard it. Omit `mode` to report the current effective mode without changing anything (read-only in that case); pass it to change the project's stored setting. |
| `set_compile_defaults` | Get, set or clear a project's stored [compile defaults](#compile-defaults) — `compiler`, `engine`, `timeoutSec`, `warningsFilter` — so `compile`, and `edit_file`/`write_file` with `compile: true`, stop needing them on every call. `defaults` replaces what is stored; omit it to report; `clear: true` removes it. |
| `list_references` | Parse the project's **own** references and return them structured — key, type, title, authors, year, venue, DOI/arXiv, plus the file and line each sits on and the entry `raw`. A `bibtex` entry also carries `fields`, its raw field map (names lowercased, `@string` macros expanded) — document-controlled text on both sides of each pair, and budgeted: over-long names or values are dropped whole rather than shortened, with `fieldsOmitted` per entry and a `fieldsNote` on the result, and everything cut still readable in `raw` — except where that entry's `rawOmitted` says `raw` was itself cut. `raw` is budgeted too, and differently: it is the only copy of itself, so an over-long one keeps a verbatim **prefix** and ends in a `… [+N characters omitted]` marker rather than being dropped whole, with `rawOmitted` per entry and a `rawNote` on the result. Reads a BibTeX `.bib` (resolving `@string` macros), a LaTeX `thebibliography`, **or a reference list written as prose in a markdown/plain-text document**; each entry says which (`format`). `filter` searches key/title/authors/venue. Needs no remote, so it works on a local project. Read-only — see [References in any format](#references-in-any-format). |
| `check_citations` | Cross-check what the document **cites** against what the bibliography **defines**, in one call: `undefinedCitations` (cited, no entry — these render as `[?]`), `uncitedEntries`, `duplicateKeys`, `incompleteEntries` (missing a field the BibTeX type requires). Reads the `\cite` family in `.tex` and pandoc `[@key]` in markdown. `bibliographyProject` checks the draft against a **shared bibliography in another registered project**. All four lists are **budgeted**, advisory findings cut first: `uncitedEntries` goes before `incompleteEntries`, then `duplicateKeys`, and `undefinedCitations` — the ones that break the build — last. Nested `uses`/`occurrences` are capped too, each with its own `…Omitted` counter, and `maxResults` sets the per-list cap. The file lists `documents` and `bibliographySources` are capped apart — 20 paths and 2000 characters each, counted in `documentsOmitted`/`bibliographySourcesOmitted`, and not raised by `maxResults`; every file is still checked. Structural only — for whether a reference is _correct_, use `search_references`. Read-only. |
| `search_references` | Look a publication up on **Crossref or OpenAlex** over the network; returns candidates and their namespaced keys (`crossref:…`, `openalex:…`), plus the `source` that answered. Pin one with `source:`; unpinned, an unreachable backend is substituted and the result says so. Does **not** read the project — that's `list_references`. Read-only. |
| `search_references_batch` | Up to **20** `search_references` lookups in one call, run by the server **one at a time** — spaced a second apart, backing off 5 s → 10 s → 20 s after a failure — so a whole bibliography is checked without tripping the services' rate limits or a round trip per entry. Each query answers on its own: `ok` with its hits, `error` with the reason, or `notRun` when the batch `stopped` early (three failures in a row, or the 45 s start deadline) — send those again. Hits default to 3 per query and are **budgeted** (40000 characters over both channels): kept whole, in rank order, every query's top hit before any second, the cut counted in `resultsOmitted`. Read-only. |
| `search_arxiv` | Look a paper up directly on **arXiv** (`export.arxiv.org`) by title/keywords or arXiv id to retrieve its complete author list, submission date, comments, and any `journal_ref` or DOI recorded on arXiv. Separate author-verification stream alongside `search_references` (Crossref / OpenAlex); returns no BibTeX or `add_citation` key. Rate-limited — call one paper at a time. Read-only. |
| `add_citation` | Fetch a reference from Crossref, OpenAlex, or DataCite by its key and append it to a `.bib` file, returning the `path` and `line` it landed on. The key decides which service is asked. An `openalex:` key is fetched via its DOI (`via`), and refused if it has none. A DOI's entry comes from its registration agency: arXiv DOIs (`10.48550/…`) from DataCite, any other from Crossref, then from DataCite when Crossref has no record of it (`via: "datacite"`); DataCite's cite keys are URLs, kept verbatim. The entry is fetched before the project lock is taken, so a slow lookup never holds up a peer. The target must be valid UTF-8 (the whole file is rewritten; a Latin-1 `.bib` is refused, nothing written), and a `.bib`-named symlink to a file that is not a `.bib` is refused. The only sanctioned way to add a citation. |
| `set_citation_profile` | Get, set or clear a project's [citation field profile](#citation-field-profile): fields to `drop` from every BibTeX entry, and per entry type the only fields to `keep`. `add_citation` then removes them from each fetched entry (`profileRemoved`), and `check_citations` lists existing entries that carry one (`profileViolations`). Only ever removes whole fields. |
| `apply_citation_profile` | Remove the fields the [citation profile](#citation-field-profile) leaves out from entries already in a `.bib` (`keys` to limit it). A `.bib` change, so it needs `confirmBibEdit: true`; `dryRun: true` lists the change first. Whole `name = value` fields are deleted; nothing is written or reformatted. |
| `compile` | Compile locally with the configured backend — `latexmk` unless `WEB_LATEX_MCP_COMPILER` says `tectonic`, or `compiler: "latexmk" \| "tectonic"` picks one for this call alone (no client-config edit and restart to switch); the backend that actually ran is always in the result as `compiler`. The selected backend is **preflighted**: one that is not on `PATH` fails with an error naming it, which backends _are_ installed, and both ways to retry — not a raw `spawn latexmk ENOENT`. With `WEB_LATEX_MCP_COMPILER` **unset** `latexmk` is only a _default_, so a missing one falls back to an installed `tectonic` and the `hint` reports the substitution (mind what that costs you in snippets, below); an explicit env setting or a `compiler:` argument is a **choice** and is never substituted — a missing backend is the error. The engine is not preflighted the same way: when `latexmk` runs but cannot start `xelatex`, `lualatex` or `pdflatex` (the shell reports it not found), the compile fails with no parsed error and the `hint` names the engine, how to install it, the other engines to pass as `engine:`, and that a project `latexmkrc` may be choosing it — the build dir then still holds the previous run's `.log` and PDF. Returns success, PDF path, **`pageCount`** (how many pages the PDF has, read from the PDF itself — a layout that silently spilled onto a second page is neither an error nor a warning in TeX’s eyes, so this number is the only thing that reports it; use `render_pages` to look at those pages), structured errors/warnings (each with the originating source `file` when it can be determined; an **error** also carries a `snippet` — the 5 source lines around it, numbered from `snippetStartLine` — so a message like `Undefined control sequence`, which names no macro, is readable without a `read_file`) + a **de-noised** log tail (only errors/warnings and the `Output written on` summary — font/memory noise stripped, a run of one repeated line folded into one marked `(×N)`; pass `rawLog: true` for the unfiltered tail, or read `logPath` for the full log). The result is **budgeted**: `errors[]`, `warnings[]` and the de-noised `logTail` share one 20000-character budget charged across both channels — errors first, then the tail and the warnings each guaranteed half of what is left — so a warning-heavy build comes back bounded, with what was cut counted in `errorsOmittedByCap`/`warningsOmittedByCap` (and the tail's dropped earliest lines in its first line) and explained in `note`; each tail line is also cut at 500 characters. `rawLog: true` is exempt: raw means raw. Snippets are for errors only (a normal build's hundreds of warnings would bury the result), cover at most 10 distinct locations, appear once per location, and are never guessed: a location the log did not name outright — which is every diagnostic under **tectonic**, whose logs carry no `file:line` — one the log itself contradicts, a line past the end of its file, or a file the document merely _named_ in its log all get none, and `omittedSnippetLocations` counts every location left without one. A diagnostic whose path leaves the project through a **symlink** keeps its message but is reported without `file`/`line` (or a snippet) at all — the log is written by the document, so a path out of it is not one the server hands back as somewhere to read. Checking where those paths lead is capped at 200 distinct files per compile; anything past that is withheld the same way but reported as _unchecked_ rather than as an escape. The PDF is surfaced at `<workspace>/<project>.pdf`, beside the clone. TikZ externalization (`\tikzexternalize`) needs system calls: pass `shellEscape: true` (`restrictedShellEscape` does not run it — TeX's allow-list holds no engine) — see [Shell escape](#shell-escape-for-tikz-externalization). Without one of them **no compile runs a shell command**: latexmk gets `-no-shell-escape`, which also overrides TeX Live's own default restricted allow-list, so an `.eps` figure converted by `repstopdf`, or `makeindex` run through `\write18`, needs `restrictedShellEscape: true` — and `hint` says so, and what enabling it costs, when the log shows a command the engine refused. A failure caused by a package missing from your **local TeX installation** names it in `missingPackages` (e.g. `["fontawesome"]`, parsed from the log's ``File `fontawesome.sty' not found`` errors) and carries a `hint` with the install command — only `.sty`/`.cls` names appear there, since a missing image is a document problem, not a missing package. The result also says whether the run actually rebuilt (`rebuilt`, with `pdfMtime`) and how long it waited for the project lock (`lockWaitSec`, `lockHeldBy`), so a suspiciously fast success right after a peer's compile is legible. On a warning-heavy document, `warningsFilter` (`file`, `rule`, `excludeRule` — exact, literal, no globs) trims `warnings[]` **and** `logTail` by the same rule, since an `Overfull \hbox` otherwise ships twice, once structured and once as raw text; `warningsOmitted` counts the entries it removed from `warnings[]`. It never filters errors, rerun hints or the output summary out of `logTail`, and `rawLog: true` is never trimmed by it — but a rerun hint is still a structured warning, so a rule filter does drop it from `warnings[]`, and a warning whose message merely contains `Error:` is a warning, filtered like any other. An empty array constrains nothing rather than matching nothing — `{file: []}` returns every warning, not none — so a filter list built programmatically that comes out empty widens the result instead of narrowing it. **`overlay`** compiles a what-if **variant** instead: up to 20 files, each with `edit_file`'s edits (100 in total), applied in memory and compiled in a private link farm — a mirror of the project's tree whose files link to the originals, except the overlaid ones — with its own build directory. The server writes none of the source, the main build, the surfaced PDF, the viewer or this session's records, and records no revision baseline — though the build itself can still write the source by the routes below, which the result reports; a `.bib` may be overlaid without `confirmBibEdit`, since the real file is never written. The result carries `variant`, a handle to pass to `render_pages` / `extract_text` / `pdf_geometry`; `pdfPath` is the variant's own PDF in its temp build directory, and diagnostics for an overlaid file are numbered against the variant's text. `./` and `../` inputs resolve as in the project only while they stay inside it: the farm mirrors the project and not its parent, so a `../` input that leaves the project fails in the variant, where a normal compile reads it. Like every compile, an overlay compile runs **no shell command** unless you pass `shellEscape` or `restrictedShellEscape`; here that is also what keeps an allow-listed `makeindex -o sections/a.tex`, run in the farm, from writing the source file through its link, and `hint` says so when the log shows a command was refused. Opting in lifts the guarantee: `shellEscape` or `restrictedShellEscape` in an overlay compile lets the document write wherever a normal compile can, the source included (through the farm's links). A `latexmkrc` or `.latexmkrc` cannot be overlaid, under any spelling of its case or any name Windows opens as one (`latexmkrc.`, `latexmkrc `, `latexmkrc::$DATA`, `.latexmkrc.`, refused on every platform) — latexmk runs it as Perl from the farm. **Not every route from the farm back into the source can be closed, so the result reports what the build did rather than promising it did nothing:** the project's own latexmkrc still runs, as in a normal compile, and one (or a user or system one) that puts `-shell-escape` after latexmk's `%O`, or leaves `%O` out, turns shell escape back on; under `lualatex` the document's Lua `io.open` needs no shell escape; and tectonic, which runs no shell command unless `shellEscape` is set, has no `openout_any`, so its `\openout` writes any absolute path. An overlay compile therefore compares the project's files (size, mode, inode, modification and change time; nothing read; of the project root's `.git` only `hooks/`, `config`, `config.worktree`, `commondir` and `info/`, and under `.git/modules` each submodule's `config`, `config.worktree`, `commondir` and `hooks/`, which the next git command runs or reads — the rest of `.git` changes on every git call) before and after the build — following the project's symbolic links, since the build writes through them: a file link is compared by its target too, and a linked directory's contents are compared under the link's path (`figs/a.pdf` for `figs -> /shared/figs`). A file that changed is named in `hint` (at most 20, and fewer when their names are long — the list is budgeted across both channels; the rest are counted) and the result no longer calls the source untouched, and a log showing shell escape enabled although the compile asked for it off is said so, as on every latexmk compile (see [Shell escape](#shell-escape-for-tikz-externalization)). A changed path under `.git` is flagged as one that `status`, `diff` and `discard` never show or restore: inspect it, and remove what the build wrote, before any git command runs. It reports and never undoes a write — `status`, `diff` and `discard` do that, except that a path under a symbolic link (or a link whose target changed) was written at the link's target, and a target outside the project is beyond what they reach. When the check cannot run (more than 20000 entries, or a link it cannot follow, such as a loop), the result says so and names why. An overlay compile's `rootFile` must be project-relative — not absolute or drive-qualified (`C:main.tex`), with no `..` segment, and not reached through a linked directory — and is refused before anything is read or staged, with the spelling to pass instead where there is one: an absolute root or one through a linked directory would let latexmk's `-cd` run the engine inside the source directory, and a `..` segment is resolved by the engine physically (through a link, into its target) while the variant is staged from the name as written, so `paper/../p1/main.tex` can land in the source and `../demo/main.tex` names a file the mirror does not hold. The 4 most recently compiled variants per project are kept (in compile order, whatever the clock says); recompiling the same overlay reuses its variant, and `clean: true` cleans that variant only. An older variant that cannot be removed (a viewer holding its PDF open on Windows) is reported in `hint` and never fails the compile. Naming one file twice (a hard link included, and a case variant where the variant's filesystem folds case — probed in the build directory, not assumed from the OS, so a case-sensitive APFS volume keeps `Notes.tex` and `notes.tex` apart) is refused, as is a case-sensitive project holding two entries whose names differ only in case where the variant's temp directory folds case and so cannot hold both (both are named; a compile without `overlay` reads its sources from the project itself and is not refused this way, and nothing in the variant is ever overwritten); and the overlaid files the build never opened (by their `.fls` and `.fdb_latexmk`) — reached only through a symlink, say — are named in `hint` in one line (names in order while they fit 2000 characters, counted over the text and `structuredContent` together; the rest counted as "and N more"), since the overlay changed nothing; on a failed build they are named as ones the build stopped before reading, and under tectonic (which writes no `.fls`) they are never named. On Windows the farm uses junctions and hard links, and copies what it cannot hard-link (another drive, a read-only file, a file symlink), up to 512 MiB; a project reached by a network path (`\\server\share\…`) or a device path (`\\.\…`), which a junction cannot point at, is refused with the directory named, and a junction that fails anyway is refused in words with its error code. Arguments the call leaves out are filled from the project's stored [compile defaults](#compile-defaults) (`compiler`, `engine`, `timeoutSec`, `warningsFilter`) and listed in `defaultsApplied`. `resolveComments: [ids]` marks those viewer comments resolved when the build succeeds (`resolvedComments`; none for a failed or variant build). A tectonic build writes SyncTeX like a latexmk one, so `list_comments` can map a comment on it back to its source line. |
| `render_pages` | Rasterize the compiled pages to PNG **so the model can see the layout**, and return them inlined as image content plus their file paths. Meant for **visual** questions only: each image costs the model up to ~1,600 tokens (clients downscale past ~1.15 megapixels), so text is read with `extract_text` and found in the source with `locate_text`; `maxEdgePx: 800` is a cheap layout glance. Each page entry is `page`, `pngPath`, `widthPx`/`heightPx`, `dpi` and the page box in points, plus `clamped: true` only when the hard cap reduced it and `inlined: false` only when the image was not returned; `skippedPages` appears only when the 8-page cap left pages out; a `labels` call's `note` is a short provenance line. Takes `pages` (an array, or one page number on its own: `pages: 2` is `[2]` — in `extract_text` and `pdf_geometry` too), or **`labels`** in place of them — because after moving a float its page is exactly what is unknown, and the question is never "page 8" but "the page the table I just restructured landed on". Labels resolve through the build-dir `.aux` of the **last compile**, so a label added since (or one whose reference has not converged — LaTeX's "may have changed, rerun") is not yet there; the result echoes the `label -> page` mapping it used, so you can see what it actually rendered. `labels` and `pages` together are rejected rather than one silently winning. **A label is refused, never guessed at.** The `.aux` records the _printed_ page; turning that into a PDF page index goes through the PDF's own **`/PageLabels`** tree when the document has one (`hyperref` writes one whenever the printed numbers are not simply the page indices 1..N — for a plain arabic paper it writes **none**), so roman front matter, `\frontmatter` and an appendix scheme all resolve **exactly** rather than being refused. Two refusals belong to that path: a printed page the tree prints on **no** page is reported as a stale `.aux` (the label is defined — the page moved), and one it prints on **several** pages (a restarted `\pagenumbering` — a supplement numbered from 1 again in the same PDF) is never resolved to the first: the label's own `hyperref` link target (its named destination) picks the page when the tree labels that page with the printed page and, when the `.log`'s shipout marks number every page, that page was shipped with its counter — `resolvedLabels[].via: "destination"` then says so — and otherwise the label is refused with every candidate named and, when a link target was tried, what contradicted it. The same **destination route** settles a label the printed-page route below refuses for a restart, roman renumbering or a last page that reads another number: its link-target page must read the printed page in its own folio or be shipped with that counter, and contradict neither; a link target alone (no folio, no usable shipout record) is never enough, and it runs only behind every build-level refusal (pgfpages, a `.log` that shipped nothing, a stale PDF, a label defined twice) and never for a beamer deck. A PDF with **no** `/PageLabels` — an `article` without `hyperref`, or an arabic 1..N paper with it — falls back to the printed page as the index, but only once it is verified. With `hyperref`, the label's **own link target** settles that: hyperref records an anchor for every `\label` in the `.aux` (`figure.caption.3`) and writes a named destination for it into the PDF, and when that destination lies on the candidate page — a page _object_, so no renumbering can make it agree by accident — the page is verified without reading its text, so a float page or a table above the foot no longer refuses (#223). It stands in for the page-text check below and nothing else: the restart, roman, last-page and shipout checks still apply (a restart, roman or last-page refusal is then judged by the destination route above, against the link target's own page), a destination on another page only falls back to the text check (an anchor can sit on another page than its `\label`), and a beamer deck never uses it. What it cannot close: an anchor shipped exactly as many pages before its label as the document is shifted agrees with the wrong page (the shipout record below still judges it), and a document can write a destination of the same name itself. Otherwise — no hyperref, or no destination on that page — the page is used only once **that PDF page's own folio reads the printed page**, and a neighbouring page's folio reads the adjacent number (and the last page reads as no decimal number other than the page count — a restart that never goes down leaves it reading something else; a last page with no folio or a roman one passes, and one that could not be read refuses) — the page number in its footer, or at the edge of its running head (a section number or a table cell can pass for a folio on one page; a folio continues on the next): a title page or a `\setcounter{page}` shifts every page while leaving each printed number plausible, so a label whose candidate page shows another folio, no folio at all (a title page, `\pagestyle{empty}`), a running head that reads as two different numbers, a folio no neighbouring page corroborates, or that points past the end of the PDF is refused (`unverifiedPage`), and the refusal says which. A one-page PDF needs no neighbour: its only page is the only one a label can be on. A foot in one of the common forms — `Page N`, `N of M`, `Page N of M`, `N/M`, `– N –` — is read as the folio and wins over the running head. A document whose arabic numbering restarts (a printed page that goes down in `.aux` order, such as a supplement after `\setcounter{page}{1}`) has every label refused on this route (`restarted`). A **beamer** deck's `/PageLabels` tree is never used: it numbers frames, which every overlay slide of a `\pause` frame repeats, while `\label` records the slide, and `pgfpages` layouts make even a "1".."N" tree prove nothing (`2 on 1` puts two slides on a sheet; `resize to` shifts every label one slide late), so a deck takes this folio route: a footline printing the slide number (`\insertpagenumber`) confirms the page, and a deck without one is refused — and before that, a label whose printed page disagrees with beamer's own record of its slide (`\beamer@slide`, in the same `.aux`) is refused (`slideMismatch`): a `resize to` deck printing `\insertpagenumber` (each sheet shows its true slide, the label the next one) is refused as `pgfpagesLayout` before that, so this record adds a second check to a deck whose build records show no pgfpages. A key holding one level of braces (`fig:{a}`) is checked like any other; a label in an `allowframebreaks` frame disagrees with that record too and is refused although its page was right. The folio is read from the text layer, not a page box, so this route is evidence rather than proof, and a few shapes still pass it wrongly **whenever the `.log`'s shipout record below is not used** — it is used only when its marks number exactly the PDF's pages, so it is skipped when the log cannot be read, when the document writes text that looks like a mark (`\message{[3]}`), or when a mark is cut in a way the parser will not guess at: a shifted document whose foot is empty with a `[b]` table on consecutive pages whose last cell equals the PDF page index; a head showing section numbers that advance one per page, beside a foot form outside the list (`Draft 3`, `p. 3`); and an arabic restart with no label on any page before it. On **both** routes a resolved page is then checked against the `.log`'s **shipout record** — the page counter TeX writes there (`[1] [2] …`) as it ships each page out — and refused (`unverifiedPage`) unless that PDF page was shipped with the label's decimal printed page as its counter and, on the folio route, no other page shipped with that counter could print the same number: another page shipped with it passes only when its own text shows a page number in another style — a roman numeral, a letter, or a prefixed number such as `S1` — which is what an appendix under `\pagenumbering{alph}` or `{Roman}`, or a supplement under `S\arabic{page}`, prints after resetting the counter; one showing no number, two readings or any decimal number counts as a second copy. The record can only refuse a page, never choose one (a document can write text that looks like it), and the check is skipped when its marks do not number exactly the PDF's pages. An extra mark and a missed one in the same log can line up to the right count and shift the record, which can refuse a correct label or miss a refusal (never worse than the route's own answer); a counter restarted for back matter that prints no page number (`\pagestyle{empty}`, `\pagenumbering{gobble}`) refuses the body labels sharing those counters on this route; and whatever stands where a folio is looked for on such a page and reads as a page number in another style — a section number opening it (`A`, `S1` above an empty foot), or a whole last line such as an axis label `x`, a two-letter word, or `mix` read as a roman numeral — can let a repeated counter through, leaving the route's own answer as it was without the log. It errs the other way too: a last page that prints no folio but opens with a section heading (whose number is read from the head), or an appended `\includepdf` page with its own folio, refuses every label although nothing restarted — the refusal says the last page reads as another number, a restart or a different number on that page, without claiming which. Load `hyperref`: its link targets verify a page without reading it, and a renumbered document gets a `/PageLabels` tree and an exact lookup. The label's own number is not consulted — in an `article` its digits turn up on nearly every page — so a label that has none resolves like any other. A non-decimal printed page (`iv`, `A-3`) is refused there too, and so is an _arabic_ label in a document where any label prints roman. On either route a label **defined twice** is refused (`multiplyDefined`) rather than resolved to one of its records. And on either route, whatever the document class, **every label of a build that loaded `pgfpages`** is refused (`pgfpagesLayout`): a `\pgfpagesuselayout` (`resize to`, `2 on 1`) holds each page back until the next is built, so every label records a later page than its own, and the `/PageLabels` tree and the printed folios move with it. The evidence is the build's `.fls` or `.log` naming `pgfpages.sty` (or `pgfmorepages.sty`, which holds pages back the same way without loading it); the records show only that the file was opened, not that a layout is in use, so loading the package without `\pgfpagesuselayout`, or merely testing for it with `\IfFileExists{pgfpages.sty}`, is refused too, and the refusal says so. A label is refused as well when **neither** record could be read — a missing or empty file counts as unread (`pgfpagesUnknown`) — since whether a layout shifted the build then cannot be told; a compile always leaves a `.log`, so compiling again clears it. And when the `.log` holds no shipout mark while the PDF beside it has pages (`nothingShipped`) — it recorded a run that **shipped no page**, or is empty: a compile that stopped in the preamble rewrites the `.log` and `.fls` but leaves the earlier run's `.aux` and PDF, so those records describe the wrong run — every label is refused until the error is fixed and the document compiles again. So is every label of a build whose **PDF is not the output of the last compile** (`stalePdf`): the `.aux` is newer than the PDF — a compile that finishes writes its `.aux` before its PDF — or the engine's closing line in the `.log` (`Output written on … (N pages …)`, `No pages of output.`, or `no output PDF file produced`) names a page count other than the PDF's, or no output at all. Under xelatex an error in the document **body** rewrites the `.aux` and `.log` and leaves the earlier run's PDF in place, since latexmk never runs xdvipdfmx, and a label would otherwise land on whatever the old document had on that page. A pdfTeX or XeTeX document compiled without shell escape can forge neither signal: it cannot set a file's time, and it can write a line of the closing record's shape only before the engine's own. A LuaTeX document can do both (`lfs.touch` works even under `-no-shell-escape`, and a `stop_run` callback writes after the engine's line), and with shell escape on so can any document; such a build can get past this refusal, and the lookup then answers as it would have without it. The refusal says which record showed it; fix what stopped the compile and compile again. A tectonic compile first removes the root's `.aux`, `.fls`, `.log`, `.synctex.gz` and `.fdb_latexmk` from its build directory: tectonic writes only the PDF and the `.log` there, so an earlier latexmk run's `.aux` would otherwise sit beside tectonic's PDF with neither record able to tell. Each of these whole-build refusals gives `pages: [N]` with the PDF's page count for the last page. To show the last page (`lastpage`'s `LastPage`, say), pass `pages:` with the page count, which the refusal names. Every refusal points at loading `hyperref`, or at finding the page with `extract_text`/`pdf_geometry` and passing `pages`. Read-only over the last build — it never compiles; run `compile` first. This is the tool for every question the log cannot answer: did a restructured column push the row onto a second page, do the columns end at comparable heights, is a figure panel clipped because its own PDF box is a few points too small (the page box comes back in `pageWidthPt`/`pageHeightPt`). `pages` selects 1-based page numbers (default: every page, at most **8** per call — the rest come back in `skippedPages`; an empty array is rejected rather than silently rendering nothing). `clip` crops to a rectangle given as **fractions of the page, origin top-left** (`{x0,y0,x1,y1}`), which matters as much as `pages`: on a poster or a wide figure the question is usually about one column, and a full page at legible resolution is a large image. Two sizing knobs: `maxEdgePx` (default **1600**) fits the _returned_ image to a token-sane size and is the right default for "is the layout broken"; `dpi` sets the resolution directly and **wins over `maxEdgePx`**, which is the precise path — clip one column, ask for 150 dpi. Both are bounded by a **4000 px** hard cap per edge, and a request that hits it comes back with `clamped: true` and the resolution actually used in `dpi`. Images are inlined up to a **5 MB budget on the base64-encoded payload**; past it the _tail_ of the range comes back as paths only (never a hole in the middle) and `note` says which pages and why. Pass `inline: false` for paths only. PNGs are written under the temp build dir, **never inside the project** — a `local` project is edited in place, not littered in place. That is not the whole truth about side effects, though: like `pdf_geometry` and `extract_text` it takes the per-project lock, because a peer session's `compile` rewrites the build dir in place, so it creates `<workspace>/.sessions/<project>/` if absent and can wait on — or time out against — a peer holding it. `rootFile` selects whose build is read: its own build-dir PDF (and `.aux`), in every workspace mode, so pass the root you compiled. Needs the optional native canvas backend (`@napi-rs/canvas`) — the **only** PDF tool that does — and it is never available in the Claude Desktop extension, where this tool refuses and says so (install from npm for page images); `doctor` reports which case you are in. The refusal comes before any PDF is opened, and it checks pdf.js first: a broken pdf.js install is reported as that, never as a missing canvas backend. A clipped or re-scaled render is written as `page-<n>-<hash>.png`, unique to the exact request, so two requests never overwrite each other. Pass **`variant`** (the handle an overlay `compile` returned) to render that what-if build instead — its PDF and, for `labels`, its `.aux`, never the main build or the surfaced copy; its PNGs go to the variant's own `render/` directory, and `variant` is echoed in the result. An evicted or unknown handle, or a `rootFile` other than the variant's, is refused. |
| `pdf_geometry` | **Measure** the compiled page instead of eyeballing it. Read-only over the last build — it never compiles; run `compile` first. Returns boxes in **PostScript points (72pt = 1in), origin top-left** — the same convention as `render_pages`' `clip`, so the two compose: `render_pages` to look, `pdf_geometry` to compute. This is what answers "does this table's text overlap the figure frame above it, and by how many points", which no amount of staring at a PNG can. `kinds` picks what to report (default `["text", "images"]`): **`text`** is per-line boxes (pdf.js text items merged in their own frame — see the rotation note below — and by adjacency; the `text` on each box is the merged line's string, truncated to **160 characters** as a _label_ for the box rather than as content — use `extract_text` to READ a compiled page and `read_file`/`search_files` for the source). A text box spans **baseline to the font's declared ascent** — pdf.js exposes it as `styles[fontName].ascent`, a fraction of the em — and falls back to the full **em height** for a font that declares no usable one (`Symbol`/`ZapfDingbats` report `NaN`, an unembeddable font reports nothing at all, and a value outside `(0, 1]` is not believed). Under such a font the box is exactly what it always was: the fallback over-covers rather than guessing, because an under-sized box is the false negative this tool exists to avoid. Descenders (`g`, `p`, `y`) fall below the box either way — a descender touching a figure below still reads as clearance. Each box is built from the item's own text matrix, so **rotated text is handled**: a sideways table cell, a rotated axis label, and every line on a `pdflscape` landscape page (whose content is rotated inside the page _as well as_ the page carrying `/Rotate`) all get correct boxes. Page-level `/Rotate` and a non-zero MediaBox origin are handled too — every box maps through the page's own viewport transform, which is what makes the shared convention with `clip` true there. A rotated line of several items **is merged into one**: items are grouped in their own frame (shared direction and up axes to within a degree **and the same writing mode**, each origin projected onto the **running line's position axis** — the perpendicular to that line's advance axis, so what is compared is a candidate's perpendicular distance from that line's baseline rather than a coordinate in its own frame — and adjacency measured along that same line's **advance** axis), not by page-axis `y`. **Shear is modelled**: each box is built from the text matrix's own two column directions, so a slanted (non-orthogonal) matrix yields its true parallelogram rather than an orthogonal approximation. A **vertical** (CJK, `WMode 1`) line is merged too, not merely boxed: the column it sits in is read as the line position and the run down it as the advance, so a vertical line comes back as one column box rather than one box per item. Two neighbouring columns stay separate, and a vertical line is never merged with a horizontal one even where they share a coordinate. A line whose items drift in frame by up to a degree **is** merged wherever it sits on the page, and so is a genuinely **sheared** contiguous run, in either writing mode: the one-degree frame tolerance is the whole bound, with no hidden dependence on distance from the page origin; **`images`** is image and form XObject **placement rectangles**, i.e. what an `\includegraphics` figure occupies — and nothing else: general vector path geometry (`\fbox` rules, TikZ strokes) is **explicitly out of scope**, so a frame drawn purely with rules and no embedded image is not reported at all, and a form placement the walk could not bound comes back flagged `approximate: true` rather than passed off as a measurement. A box of either kind whose coordinates come out non-finite is dropped rather than reported. On the **image/form** path only, the walk additionally latches the refusal: a `cm` operand it could not compose leaves the last usable transform in place, and every box measured under it is flagged `unreliableCtm: true` rather than passed off as a measurement. The text path has no such latch — a non-finite item is dropped and the next one is unaffected — so a text box never carries the flag, and its absence there says nothing. Covers `paintImageXObject`, `paintImageMaskXObject`, `paintInlineImageXObject`, `paintSolidColorImageMask` and `paintFormXObjectBegin`; pdf.js's batched forms are **not** a gap, since they are produced only by its `QueueOptimizer` and reading an operator list selects the `NullOptimizer` instead. Still unreported: anything painted inside an **annotation appearance stream**, where pdf.js rebases the graphics state on a transform this walk does not model — those are counted per page in `annotationImagesSkipped`, a counted gap rather than a silent one; **`floats`** is opt-in and gives a `label -> printed page` index parsed from the build-dir `.aux` (cleveref's `@cref` shadow entries excluded — their "page" is not a page). A build whose records name `pgfpages` (its `.fls` or `.log` names `pgfpages.sty` or `pgfmorepages.sty`) comes back with `floatsPagesShifted: true` and a note: a `\pgfpagesuselayout` holds each page back a shipout, so every page in the index is likely one later than the label's own — find the page with `extract_text` rather than passing these to `render_pages`, whose `labels:` refuses such a build outright. When an `.aux` was read but **neither** record beside it could be (a missing or empty file counts as unread), the flag stays absent (nothing shows the package) and the note says instead that the pages could not be checked against such a shift — `render_pages`' `labels:` refuses that build too. The same note, again without the flag, covers a `.log` that holds **no `[n]` shipout mark** while the PDF beside it has pages: it records a compile that shipped no page (an error in the preamble leaves the earlier run's `.aux` and PDF), or it is empty, so it is not that PDF's run. And when the build's records show the **PDF is not the output of the last compile** — the `.aux` newer than the PDF, or the engine's closing `.log` line naming another page count or no output (under xelatex, an error in the body leaves the earlier PDF) — the note says what they show and that the floats pages may describe a newer document than the PDF; `render_pages`' `labels:` refuses both builds. It is every `\newlabel`, **not only floats** — section and equation labels, `varioref`'s `@vr` records and `subcaption`'s `sub@` duplicates all appear, so match the key you want rather than assuming a row is a figure. It reflects the **last compile** — a label added since, or one whose reference has not converged (LaTeX's "may have changed, rerun"), is absent until the next one. Capped, each with its own count so a truncated answer is never silent (`floatsDropped` covers the rarer case of an entry found but unreportable — an over-long field, or a `\newlabel` group past the parser's scan budget, since the `.aux` is document-controlled and one entry must not be able to cost unbounded work; `floatsIndeterminate` is a third count, added to neither — a `\newlabel` marker whose own key group never closes, so there is no label to report and nothing to test for a cleveref shadow: a marker was there and nothing can be said about it; `floatsRefused` is `floatsDropped`'s opposite and is never added to it — `\newlabel`-shaped text found inside another entry's argument, or after a group that closes nowhere, declined rather than believed, so nothing is missing from the index because of it): **4** pages per call (lower than `render_pages`' 8 — a page of boxes is far more output than one PNG), **300** text lines and **100** image rects per page, **200** floats, and — separately from those count caps — a **20000-character budget on the JSON-encoded page boxes** and another on the **`floats` array** (`floatsOmittedBySize`), since every text label and `\label` key is document-controlled and a count cap alone is no bound on what the client receives. The box budget guarantees every page and kind an equal share and shares out what a sparse one leaves; each page's cut is a suffix (the first lines in drawing order are kept), counted per page in `textOmittedBySize`/`imagesOmittedBySize` and named in `note`. A dense two-column page comes back partial on a default call — ask for fewer pages or `kinds: ["text"]` alone to get more of each. Writes nothing into the project or its build directory — not even a temp file. It does take the per-project lock exactly as `render_pages` does (a peer's `compile` can rewrite the build dir mid-read), so it creates `<workspace>/.sessions/<project>/` if absent, and can wait on or time out against a peer holding it. Asking for `floats` alone does not open the PDF at all — and does not need one to exist, so a compile that wrote an `.aux` and then died still has a readable float index. It never rasterizes, so it does not need the optional native canvas backend that `render_pages` does, and works in the Claude Desktop extension. It reads `rootFile`'s own build-dir PDF and `.aux`, in every workspace mode. Pass **`variant`** (the handle an overlay `compile` returned) to measure that what-if build instead — its PDF and, for `floats`, its `.aux`, never the main build; `variant` is echoed in the result. An evicted or unknown handle, or a `rootFile` other than the variant's, is refused. |
| `extract_text` | **Read** the compiled page's text layer, line by line — the third of the trio: `render_pages` to LOOK at a page, `pdf_geometry` to MEASURE it, `extract_text` to READ it. Read-only over the last build; it never compiles. This is what answers a question that is a few pixels wide in a render: whether an `\xspace`-defined macro left a spurious space before a `\textsubscript`, whether a term got hyphenated across a line, what a caption actually reads once the macros are expanded. It is also the way to read a compiled page at all on a client that cannot display images. Takes `pages`, or **`labels`** in place of them, resolved exactly as `render_pages` resolves them (same `.aux`, same `/PageLabels` lookup, same refusals — nothing is ever guessed), so "read the page my table landed on" is one call. What comes back is the **PDF text layer, not the source**: macros are expanded, hyphenation is applied, and a line here is a _typeset_ line — use `read_file` or `search_files` for the source. Lines come in the order the PDF **draws** them, which is reading order for ordinary LaTeX output but is never re-sorted, so two interleaved columns come back interleaved rather than in an invented order. It uses the same text walk as `pdf_geometry`'s `text` kind (there is one text extractor here, not two) with the boxes dropped and the 160-character per-line label cap lifted. Budgets: **4** pages per call (the rest in `skippedPages`) and **one 20000-character budget for the whole call**, charged on the text as rendered in both channels (so roughly 10000 characters of page text). Every page is guaranteed an equal share and a page that needs less passes the rest on, so asking for fewer pages reads more of each. Each page's cut is a **suffix** — the first line that does not fit ends the page, so what you get is a contiguous prefix rather than a budget-packed sample — and what it cut is counted in `linesOmitted`/`charsOmitted` (an over-long line at its true length), never dropped silently. Writes nothing into the project or its build directory, but "writes nothing" is not the whole truth: like `render_pages` and `pdf_geometry` it takes the per-project lock, because a peer session's `compile` rewrites the build dir in place, so it creates `<workspace>/.sessions/<project>/` if absent and can wait on — or time out against — a peer holding it. It never rasterizes, so it does not need the optional native canvas backend (`@napi-rs/canvas`) that `render_pages` does, and works in the Claude Desktop extension. It reads `rootFile`'s own build-dir PDF (and, for `labels`, its `.aux`), in every workspace mode. Pass **`variant`** (the handle an overlay `compile` returned) to read that what-if build instead — its PDF and, for `labels`, its `.aux`, never the main build; `variant` is echoed in the result. An evicted or unknown handle, or a `rootFile` other than the variant's, is refused. |
| `viewer` | Start an on-demand local browser viewer for the compiled PDF and return its `http://127.0.0.1:<port>/p/<id>` URL (also opens it unless `open: false`). Renders with pdf.js (zoom/scroll/search) and **hot-reloads whenever that PDF is rebuilt, preserving your page and scroll position** — open it once beside the chat. It shows the build of the project's root file — the `rootFile` the project was registered with, else the auto-detected one (a top-level `main.tex`, else the shallowest `.tex` with a `\documentclass`, a `main.tex` first at each depth) — and a comment's SyncTeX location is taken from that same build; compiling a different `rootFile` does not move it to that root. The result names the root it follows (`rootFile`, and `rootSource`: `registered` or `detected`), and while it has no build the page says which root it is waiting for (or shows the surfaced copy instead, below). `compile`'s result says what the viewer shows: the viewer shows the build it just made (judged by its build path, ignoring letter case on macOS and Windows), shows it only as the surfaced copy, shows another root, or shows nothing because its root has no build — and, then, how to look at this build instead or make the viewer follow it. A viewer not yet opened gets the same note whenever it would not show this build as its own root's build — another root, nothing, or this build only as the surfaced copy. When that build is missing (never compiled, or a wiped temp dir) it falls back to the last surfaced PDF, and a comment made on that copy is kept without a source location. Meant for clients without a PDF surface (e.g. Claude Desktop); in VS Code pass `target: "vscode"` (or set `WEB_LATEX_MCP_VIEWER_TARGET=vscode`) to get the URL to open as a **Simple Browser** editor tab instead of the OS browser. A client that frames the viewer itself (e.g. cc-servers' LaTeX tab) sets `WEB_LATEX_MCP_VIEWER_TARGET=embedded`: no browser opens and the result's `target` is `embedded`. Pass `document` (a `.md`/`.markdown` file in the project, e.g. `paper-review.local/<run>/final-review.md`) to open that **markdown document** instead of the PDF, at `/p/<id>/doc?path=<document>`: it is rendered server-side (markdown-it, raw HTML escaped, images shown as their alt text, so viewing it fetches nothing from the network), reloads when the file changes, and takes comments the same way; the file is read through the project sandbox (symlinks out of the project refused as for `read_file`, no revision baseline recorded) and works for local projects too. Binds to loopback only, and refuses a request whose `Host` is not a loopback name (`localhost`, `127.0.0.1`, `[::1]`, on any port, so a forwarded port still works) or a POST whose `Origin` is not its own `Host` (another site, or a page on another local port) — a web page in the same browser can neither read it through DNS rebinding nor post to it; it can still frame the page (no `frame-ancestors`, since VS Code's Simple Browser embeds it), so a click on a framed page could add or delete a comment; starts on first call, not at boot. Pin the port with `WEB_LATEX_MCP_VIEWER_PORT`. Read-only. |
| `open_ui` | Open the full WebLatexMCP Web UI (papers sidebar, multi-agent chat, CodeMirror LaTeX editor, and live PDF viewer) on this workspace. Reuses a running UI if one is already up, or starts one in the background. Pass `project` to jump straight to `#paper/<id>` (defaults to the active default project), and `open: false` to return the URL without launching a browser. See [Opening the Web UI](#opening-the-web-ui). |
| `list_comments` | List the review comments the user attached to the compiled PDF in the viewer (select text → note). Each has the note, the selected PDF `quote`, and — via **SyncTeX** — the source `file`/`line` plus the 5 surrounding source lines (`snippet`, numbered from `snippetStartLine` — the same shape `compile` uses for an error), so the agent can make the requested edits. SyncTeX is read with TeX Live's `synctex` command when it is installed, and otherwise in-process from the build's `.synctex.gz` (a tectonic-only machine). When SyncTeX places nothing, the `quote` is matched against the project's `.tex` files — whitespace, case, accents and markup ignored — and a location is given **only if exactly one place** matches; `locatedBy` (`synctex` or `quote`) says which, since a quote match is text evidence rather than a mapping. A synctex record pointing out of the project through a symlink is reported without `file`/`line`, like `compile`'s diagnostics. Comments made on a markdown document in the viewer are listed too: they carry `document`, with `file` the document itself and `line` the source line the server matched the selection to (no `page`); pass `document` to list only that document's comments, or `pdfOnly: true` for the PDF's alone. Default lists only open comments. Read-only. The result is **budgeted** to 20000 characters: a long `note` is clipped at 1000 and a `quote` at 500, so a cut lands inside one comment rather than dropping comments wholesale. `commentsOmitted` / `quotesOmitted` / `snippetsOmitted` count what went. |
| `resolve_comments` | Mark viewer comments resolved after addressing them (by `ids`, or all open ones — PDF and document comments alike, or only one document's with `document`, or only the PDF's with `pdfOnly`), so the viewer clears them. Does not edit files or push. `compile` takes `resolveComments: [ids]` too, closing them only when that build succeeds. |
| `status` | Branch, sync state vs the tracked remote — `ahead`/`behind` counts, a `syncState` (`in-sync`/`ahead`/`behind`/`diverged`/`remote-branch-missing` — the upstream branch was renamed or deleted, explained in `remoteBranchNote`, with `remoteBranchMissing: true`), and `aheadCommits`/`behindCommits` (the actual commits either side). A non-zero `behind` means origin moved since the last sync and a push may conflict (counts reflect the last fetch — run `project_sync` to refresh). Also staged/unstaged/untracked and `externalChanges` (files edited directly, not via tools). When several sessions share the clone, splits the uncommitted files (staged, unstaged and untracked alike) into `sessionChanges` / `otherChanges` and lists the `activeSessions` — see [Parallel sessions](#parallel-sessions). A session that has exited, has been quiet for hours, **and** whose shadow index records no changes is counted in `staleSessions` instead of listed, since a record is only removed on a clean shutdown and a killed process leaves one behind forever. Each commit in `aheadCommits`/`behindCommits` also lists the `files` it touched with added/removed line counts; for the content, `diff` with `ref: "<hash>~1..<hash>"`. The path lists are **budgeted** to 20000 characters charged across both channels (JSON and the rendered text), cut by a declared priority — `conflictedChanges` and `externalChanges`, which a caller cannot act safely without, before the informational `untracked` — with `truncated`, `pathsOmitted` and `activeSessionsOmitted` counting what went and `activeSessions` capped at 20. `aheadCommits` and `behindCommits` stay **complete** while the tracked remote branch exists (when `origin/<branch>` is absent, `aheadCommits` is capped at 20 and `aheadCommitsOmitted` counts the rest) — a `push` conflict caps its own `remoteCommits` and points here for the full list — so only their _text_ rendering is bounded. |
| `diff` | Unified diff + per-file line counts. Pass `ref` (`"HEAD~3"`, a sha, `"origin/master"`, or a two-dot range `"a..b"`) to diff the working tree against a commit instead of the index, so work already committed this session can still be reviewed as a whole — see [Reviewing a whole session](#reviewing-a-whole-session). The patch is **budgeted**: it ships twice (once as text, once in `structuredContent`), so an oversized one is cut at hunk boundaries — never mid-hunk — keeping every cut file's `diff --git`/`---`/`+++` headers, with `truncated`, `diffChars`, `hunksOmitted`, `patchFilesOmitted` and `filesOmitted` counting what went and `note` naming the cap that fired. Within a file the kept hunks are a prefix; across files one huge file does **not** blank the files after it, so a regenerated `.bbl` cannot bury the hand-written section you opened `diff` for. Pass `detail: "full"` for the uncut patch. |
| `discard` | Discard uncommitted changes (requires `confirm: true`). Tracked files are restored from HEAD, staged changes included (the server needs git 2.25 or newer). With `paths`, tracked files are reverted and untracked ones removed; a path matching nothing is a no-op and comes back named in `missed`, with `discarded: false` when the call reached nothing at all — `discarded` answers "did this reach the paths it was given", not "were bytes destroyed", so a tracked path already at HEAD is reached and still reports discarded. Paths are matched **literally**, never as globs; on a clone whose `core.ignorecase` is set, a requested path is resolved onto the on-disk spelling for both halves — tracked files against the index, untracked ones against the working tree's own listing — so one call no longer folds or not depending on which half a file falls in. Not session-scoped: it reverts those paths for every session and drops every session's record of them (only of them — the whole-tree form drops every record). A very long `paths` list is split across several git calls, so a failure can land part way: the error then says that some of the named paths are already reverted or removed and that running it again finishes the job rather than undoing anything. |
| `revert` | Undo one or more commits **into the working tree**, without committing (`git revert --no-commit`, then unstaged) — review it with `diff` and land it with `commit`, which keeps the revert message yours. Requires `confirm: true`. Give `expectRef` (normally the commit before the one being reverted) and `matchesRef` tells you whether the reverted files now equal it — the assertion that a revert was exact, compared over the reverted paths only so a peer's unrelated dirty file cannot make an exact revert read false; a `false` comes with the mismatching per-file counts. Refuses before writing anything on: a merge commit, a symlinked path, a `.bib` without `confirmBibEdit`, a touched file with uncommitted changes, an untracked or ignored file where the revert would write (at a touched path or an ancestor of one — `git revert` would silently overwrite an ignored one), or anything staged anywhere in the clone (aborting a conflicted revert resets the whole index, destroying staged work). A conflicting revert **aborts** — no markers, nothing partly applied — and returns `conflictPaths` plus the two refs to read each side from. |
| `shelve` | Set uncommitted work aside **outside the clone**, and restore the named paths to HEAD. A **staged** path is refused (restoring one to HEAD would not actually clear it from the tree, leaving the work duplicated and the shelf unreclaimable) — unstage or commit it first. The third exit from `push`'s dirty-tree refusal: `commit` (or a `message` on `push`) publishes the blocking file and `discard` destroys it, while this does neither — push section A while section B is mid-sentence. Deliberately **not** `git stash`: a stash is a ref inside the shared clone, invisible to every tool here and to every peer session, which is how one sits unreclaimed for days. A shelf lives under `<workspace>/.sessions/<project>/shelves/`, is labelled, and is listable. Shelves are **project-scoped**, so any session on the project can reclaim one. `paths` is matched literally — no globs, exact case — and a named path that is not actually changed is refused rather than ignored. Refuses, taking nothing, when a live peer owns one of the paths or its change index cannot be read (unreadable is never read as "owns nothing"), on a `.bib` without `confirmBibEdit` (judged on the link-resolved name), and on a path that is a symbolic link on any side. The shelf is fully on disk **before** the working tree is touched, so a crash leaves work duplicated, never lost. |
| `unshelve` | Put a shelf back. When HEAD's content for a shelved **text** file has moved since the shelve — a pull brought in a co-author's commit touching it — and the tree is clean there, the shelved change is **three-way merged** onto the new content (the same `git merge-file` merge the session shadows use), so both land; `merged` lists those paths, and a session-scoped `commit` then carries the shelved lines alone. **Refuses rather than overwrites** otherwise: if anything is at a shelved path that the shelve did not leave there (`dirty`), or HEAD moved and the shelved change cannot be merged onto it (`head-moved` — the two changes touch the same lines, the file is not text, or one side added or deleted it), nothing is written, the tree is left exactly as it was, and **the shelf is left intact**. The refusal reports `base`/`ours`/`theirs` per file the way a push conflict does, rather than writing markers into your files; `conflictPaths` is never capped. `theirs` is the shelved content — the one side no other tool can read, since a shelf lives outside the project — so the size budget charges it **first**, cuts it last and exempts it from the per-side cap; `ours` is the working tree (`read_file`) and `base` is HEAD when the shelf was taken (`read_file` with `ref` = the shelf's `headSha`). For `dirty`, clearing the live edit and calling again restores (or merges) every byte; for `head-moved`, resolve by hand from `theirs` and `ours`. A `theirs` too large for the aggregate budget is reported by size only and stays in the shelf, which no tool reads. A HEAD that moved without touching the shelved files is **not** a conflict (the check is per file, not against the recorded `headSha`). A restore whose bytes are already on disk is a **no-op**, not a conflict — otherwise a crash between writing the shelf and clearing the tree would wedge it permanently with identical sides. A successful unshelve removes the shelf; a refused one does not. The conflict payload is bounded by a per-file, a per-side **and** an aggregate budget, charged on the **rendered** (JSON) size — a control character renders as six — each reported only when it fired. Same `.bib`, symlink and live-peer guards as `shelve`. |
| `list_shelves` | Every outstanding shelf on the project, newest first — id, label, file count, when, and which session took it. Read-only and takes **no lock** — safe not because nothing else writes there (a peer's `shelve` does) but because a shelf becomes visible only when its manifest lands, and that is written last and atomically. Bounded: at most 20 shelves and 20 file entries each, with `shelvesOmitted`/`filesOmitted` counting the rest, since nothing ever reaps a shelf. Lists every session's shelves, not just this one's: an invisible per-session shelf is exactly the unreclaimed stash this replaces. A shelf directory with no readable manifest is skipped, never reported as empty. |
| `commit` | Stage and commit locally. Does **not** push. By default commits only **this session's** own edits, leaving other sessions' in-flight work uncommitted; when this session tracks nothing, the default is the whole clone only if no other live session shares it — with one, the call refuses and commits nothing. The default is decided from what the session tracked when the call began: if the call's own refresh settles the last of it (an edit undone by hand, or content a pull or a peer's commit absorbed), the call reports nothing to commit rather than widening to the whole clone. `scope: "all"` commits the whole clone; `scope: "paths"` commits exactly the files named in `paths`, refusing any a live session owns. Files git ignores are never committed: the session scope, and `paths` (or `all` with `paths`), skip them and list them under `ignored`, while `all` without `paths` leaves them to `git add -A`; `settled` names the stale session records a `scope: "all"`/`"paths"` request cleared, with `committed: false` when the tree already matched HEAD, or nothing is left at that path at all — see [Parallel sessions](#parallel-sessions). `paths` are matched literally (no globs) under every scope, folded to the tracked spelling only on a `core.ignorecase` clone; a path that is neither on disk nor tracked is refused by name. The session scope refuses to commit content for a path that is a symlink in HEAD and not verifiably a regular file on disk — still a link, or unstattable (delete the link and write the file, or use `scope: "all"`); a link you replaced with a regular file commits as one. On a clone with no commits yet `sha` is the sentinel `"unborn"`. `files` and `leftUncommitted` share a 20000-character budget across both channels; what they do not list is counted in `filesOmitted`/`leftUncommittedOmitted` (`filesChanged` stays the full count, and `status` lists every change). |
| `push` | Safe push: pull-rebase onto the latest remote, then push (never force). Surfaces conflicts for a human; retry with `resolutions` (merged content per conflicted file) to resolve. `mode: "branch"` for review. Requires `confirm: true`. A push the remote rejects because it moved in between — git's `[rejected] (fetch first)` / `(non-fast-forward)`, or Overleaf's `[remote rejected] … (invalid old id sent)`, its compare-and-swap failure when a collaborator pushed at the same moment — is refetched, rebased and retried up to 3 times; every other `[remote rejected]` reason (a hook, a protected branch) is an error, never retried. To rebase without pushing, use `project_sync` with `mode: "rebase"`. When it refuses over uncommitted tracked modifications, the refusal names four exits: `commit` and a `message` to push both publish the blocking file, `discard` destroys it, and `shelve` (between them) does neither. Each commit in `rebasedOver` (and `remoteCommits` on a conflict) lists the `files` it touched with added/removed line counts; for the content, `diff` with `ref: "<hash>~1..<hash>"`. In branch mode the review patch is **budgeted** to 20000 characters and `diffFiles` capped at 20, with `diffTruncated`, `diffHunksOmitted`, `diffPatchFilesOmitted`, `diffFilesOmitted` and a `diffNote` saying which bound fired. Before reaching the remote it points the clone's `origin` at the URL the session holds when the server owns `origin`, and names a hand-set one it leaves alone (see `project_sync`). A call refused on its arguments alone — `resolutions` in branch mode, branch mode without a `branch`, or without a `message` when neither `approve` nor `resolutions` is given — is refused before that, so it never touches `.git/config`. |
| `reset_to_remote` | Recover from a conflict without raw git: fetch, then hard-reset the clone to `origin/<branch>` (clean tree at the remote head) so you can re-apply edits. Destructive — discards local commits ahead of the remote and any uncommitted changes, and reports what it dropped. Never merges or pushes. Requires `confirm: true`. Before reaching the remote it points the clone's `origin` at the URL the session holds when the server owns `origin`, and names a hand-set one it leaves alone (see `project_sync`). |
| `server_info` | Report the running server version (read from the package's own `package.json`) plus runtime config: workspace root, `legacyWorkspaceRoot` when an older version's workspace-local folder (`<launch-dir>/.web_latex_mcp`) still registers projects (with the `migrate-workspace` command that moves them), `mode` (`stdio`, or `daemon` under `web-latex-mcp serve`), this session's `sessionId` (with `sessionIdRequested` when a shared server gave it a suffixed id because another open session held the one asked for, and `ignoredClientEnv` naming server-wide settings this client set that do not apply), `tokenVariablesSet` (which of `WEB_LATEX_MCP_TOKEN`, `GITHUB_TOKEN`, `GITLAB_TOKEN`, `OVERLEAF_GIT_TOKEN` hold a value for this session — names only, never values; empty does not mean git has no credential, since a per-project `tokenEnv`, `gh` and the credential helper are asked only when needed; after a Desktop extension update it shows whether the token settings were kept), and the configured compiler. Also reports `writingGuideExtraPath` and `writingGuideExtraLoaded` — whether `WEB_LATEX_MCP_WRITING_GUIDE_EXTRA` is configured and, if so, whether the file actually loaded (absent when unset; `false` means a typo'd path and the project-specific conventions are NOT in effect) — plus `writingGuideExtraRuleCount`, a live count of the top-level bullets in that file (including any the user wrote by hand), read fresh on every call so it reflects a rule `add_writing_convention` appended mid-session, unlike the startup-fixed instructions and `guide://latex/writing-guide` resource; absent when no guide is configured or the file can't be read. Also reports the configured [rewrite-preservation mode](#rewrite-preservation-mode) default as `rewriteMode` plus `envConfigured` (whether `WEB_LATEX_MCP_REWRITE_MODE` actually set it, vs the built-in `off`) — this is the server-wide default only, not necessarily what any given project uses; see `list_projects` for a project's effective mode. Also reports the bibliography backend: `referenceSource` (the backend `WEB_LATEX_MCP_REFERENCE_SOURCE` pins — absent when nothing is pinned, in which case `search_references` tries Crossref, then OpenAlex and substitutes one it cannot reach), `referenceSourceInvalid` (the value that variable holds when it names no backend at all — present means `search_references` REFUSES an unpinned search, while a per-call `source:` still works and every other tool is unaffected), and `contactEmailConfigured` / `contactEmailInvalid` (whether `WEB_LATEX_MCP_CONTACT_EMAIL` is set to a usable address, and whether it was set to an unusable one — so a silently-off polite pool is distinguishable from one that was never configured; the address itself is deliberately never reported, in either case, since it is personal data). Neither reference field probes the network; see [Reference backend](configuration.md#reference-backend). Read-only. |
| `add_writing_convention` | Remember a project-specific writing convention (e.g. "always write lidar, never LiDAR") by appending it as a bullet to the file `WEB_LATEX_MCP_WRITING_GUIDE_EXTRA` names — no path argument, just a `rule` string; the destination is always the configured file. If `WEB_LATEX_MCP_WRITING_GUIDE_EXTRA` isn't set, refuses first — naming the env var — with no confirmation asked, since there is nothing to confirm writing to a destination that doesn't exist. Only once a destination is configured does it require `confirmGuideEdit: true` — the write lands outside every project sandbox and enters every future session's instructions, so it is refused with an actionable error until the caller confirms the user explicitly asked for it. Creates the file (and parent dirs) on first use, under a cross-process lock, and only ever appends — it can never rewrite or drop a line you wrote by hand. Takes effect in **new sessions only**, since MCP `instructions` are fixed at server initialization. See [Project-specific writing conventions](configuration.md#project-specific-writing-conventions). |
| `list_skills` | List the LaTeX procedures bundled with this server (formatting, `.bib` normalization, citation verification, arXiv cleaning, paper summaries) with what each does and when to use it; pass `skill` to get one back in full and follow it. The model-facing counterpart to the [skill prompts](skills.md), which the **user** invokes. Read-only. |
| `doctor` | Report the local toolchain a compile depends on — the configured compiler, installed engines, TeX distribution **and its age**, the package manager plus the repository it would install from (flagging a frozen `historic`/`tlnet-final` archive), whether `TEXMFHOME` and the system texmf tree are writable, `git` (failing one older than 2.25), and the workspace. Returns `ok` / `checks[]` / `engines[]` plus actionable `hints`. The **other** backend (`tectonic` when `latexmk` is configured, and the reverse) is probed **only when the configured one is missing** — that is the only case where it decides anything, namely whether a fallback has anywhere to go, so the healthy path pays for exactly the probes it always did. On a machine whose configured backend is there, the output therefore says **nothing at all** about the other one: that silence means _not probed_, never _not installed_ — do not read it as evidence the other backend is absent. A missing backend that `compile` would substitute for — the `latexmk` default, with `tectonic` installed and `WEB_LATEX_MCP_COMPILER` unset — is a **warn**, not a `fail`: compiles still work, just on the other engine. Local and read-only; pass `checkRepository: true` to also test the repository over the network (~8s timeout). Call it when a compile fails for a reason about the machine rather than the document — see [Missing packages](#missing-packages). |
| `update_server` | Check whether a newer release exists on GitHub (`currentVersion`, `latestVersion`, `updateAvailable`, and `installKind`: `desktop-extension`, `npm` or `source` — the extension is recognised only because its manifest sets [`WEB_LATEX_MCP_INSTALL_KIND`](configuration.md); otherwise a git checkout is `source` and anything else `npm`). With `install: true` in the Claude Desktop extension, download the release's `web-latex-mcp.mcpb`, verify it against the SHA-256 digest GitHub publishes (plus size and zip signature; a release without a digest is refused) and open it, so Claude Desktop shows its install prompt — the update happens only once you confirm there (`action: "opened"`; `"downloaded"` with `bundlePath` if it could not be opened). For an npm or git-checkout install nothing is downloaded and `advice` says what to run. When the running version cannot be compared (a pre-release build, or `unknown`), the result gives `advice` only and nothing is downloaded. Reaches github.com, api.github.com and GitHub's release-asset host; touches no project. See [Updating the extension](install/desktop-extension.md#update). |
<!-- prettier-ignore-end -->

## Local (in-place) projects

Not every document lives behind a git remote. A `.tex` inside a repo of your own — a CV in your website
repo, notes in a scratch directory — is registered by **path** instead. Point at the directory, or just at
the document itself:

```jsonc
register_project { "project": "proposal", "path": "~/proposals/eurohpc.md" }
// -> registers ~/proposals, noting it was pointed at eurohpc.md
register_project { "project": "cv", "path": "~/site/cv/resume.tex" }
// -> registers ~/site/cv, with rootFile: resume.tex
```

A project is always a **directory** — that is the sandbox tools read and write within, and the unit
`compile` builds — so naming a file registers the folder around it. Every file in that folder becomes
readable and editable, so point at a document that sits in its own directory rather than one loose in your
home folder. Only a `.tex` is taken as the LaTeX `rootFile`; a markdown or plain-text document is not a
LaTeX root, and an explicit `rootFile` always wins.

Nothing is cloned and nothing is copied: `read_file`, `write_file`, `edit_file` and `compile` operate on
exactly those files, so what your agent compiles is what your editor has open. This matters because the
alternative — registering the surrounding repo as a git project to reach one file — clones the whole
repo, sees only committed state, and leaves you with **two copies of the document** drifting apart.

What holds for a local project:

- **The target must already exist.** The server points at it; it never creates a directory for you.
- **Nothing is written into it but your files.** Build artifacts go to a temp build dir, and the compiled
  PDF is surfaced into the workspace (`<workspace>/<id>.pdf`), never dropped beside your `.tex`. The temp
  build directory root is `<tmp>/web-latex-mcp-build-<uid>` on macOS and Linux — per user, created
  `0700`, and refused if it is a symbolic link, is not owned by you, or is writable by others — and
  `%TEMP%\web-latex-mcp-build-<user name>` on Windows, where it is per user by name only (its owner
  and ACL are not verified; see [Build directory](configuration.md#build-directory)).
- **Everything outside that directory is off limits** — the same sandbox as a clone, symlinks included:
  a `notes.tex` pointing at `~/.ssh/id_rsa` is refused, not followed. Registering a directory is not a
  statement about who put the links in it — it is very often a git working tree, and git stores a
  symlink as mode 120000, so a co-author can commit one and your next `pull` brings it in. If the links
  in that folder _are_ yours — one shared `refs.bib` or `figs/` linked into each paper — say so:
  `followSymlinks: true` on the project (`register_project`, `WEB_LATEX_MCP_PROJECTS`, or the registry
  file). Then reads, writes and `list_files` all follow them. Paths the server picks up on its own (a
  compile log, a synctex record) are refused whatever you set, since the document writes those.
- **Git tools do not apply.** `status`, `diff`, `commit`, `push`, `discard`, `revert`, `project_sync`,
  `reset_to_remote` and `read_file` with a `ref` all refuse with an explanation. There is no remote of
  ours, and the only repository around is _yours_ — the server will not commit to it, or read its
  history, on your behalf. Use your own git for that; the files are right where you left them.
- **The out-of-band-edit guard earns its keep here.** You have this file open in your editor, so
  `write_file`/`edit_file` refuse when the bytes changed since the server last read them (override with
  `overrideExternalChanges: true`).

> [!NOTE]
> Registering a local project points the server at a directory of your choosing, which it can then read
> and write. That is the feature, but it is worth being deliberate about which directory you name — as
> with any tool call, your client asks before the first one.

## Searching the project

`search_files` returns matching lines with their file and line number, so finding a phrase, a
`\label` or every use of a citation key does not mean reading each candidate file into context.
`contextLines` widens each hit; for a whole passage, use `read_file` with `startLine`/`endLine`.

The pattern is **literal by default**. `\Cref{tab:sota}` matches exactly that — in LaTeX the
common case is full of backslashes and braces, and a tool that read them as a regex by default
would quietly match the wrong thing.

### Why some regexes are refused

With `regex: true`, a pattern whose repeats can _trade input with each other_ past a fixed cost
estimate — a cubic or exponential blowup, or too long a run re-matched too often — is refused with
an explanation instead of being run:

```
.*a.*b                         refused — two repeats that can each match what follows them
(a+)+                          refused — a group repeated without bound
[^x]*a[^x]*a[^x]*b             refused — three of them, and not a `.` in sight
(fig|tab){2}                   refused — a group that can match more than one way, repeated by a count
.*a{999}b                      refused — a 999-character run matched again at every place `.*` can stop
.*\\label\{[^}]*\}             refused — `[^}]*` runs on from every `\label{` that `.*` can stop at
(?<=b.*a.*)                    refused — a lookbehind runs right to left: this is `.*a.*b` backwards
x{0,75}x*a*b*c*d*\}            refused — each `a*`, `b*`, … is entered at every split of `x{0,75}x*`
x{0,78}(\wx*)?\}               refused — `x*` inside an optional capture group costs a full step a character
x{0,30}x*a+a{11}b              refused — every split of `x{0,30}` ends where `x*` does, and `a+a{11}` runs after each
.*a?b                          accepted — one unbounded repeat, times two
[^a]*a{999}b                   accepted — the run cannot start inside what the repeat matches
.*\\includegraphics\[width     accepted — written-out text after one repeat
.*\\label\{fig:[a-z_]+\}       accepted — `:` stops `[a-z_]+`, so its runs never overlap
^.*TODO.*$                     accepted — anchored: tried at one starting position
\\section\{.*\\label\{[^}]*\}  accepted — costly only where a `\section{` starts
\\label\{.*\}\s*\\cite\{[^}]*\} accepted — `\s*` takes neither `}` nor `\`, so one `.*` stop per `\cite{`
.*\\label\{[a-z:_]+\}\s*$      accepted — each `.*` stop leads to its own `}`, so the `\s*` runs never overlap
\\cite(\[[^\]]*\])?\{[^}]*\}.*\\cite\{[^}]*\}  accepted — `[` or `{` next decides the optional, so it is no choice
```

**What bounds a regex search is the deadline, not this list.** A JavaScript regex match cannot be
interrupted from the thread running it — there is no point during `RegExp.exec` at which a
deadline can be checked — so the regex scan runs on a worker thread that is terminated at the
search's 5-second deadline. Whatever the pattern, a search ends there, and the server's own thread
is never blocked by it. The refusals are the first line of defence in front of that: they turn
away, before anything runs, the shapes whose backtracking blows up (all but one refused one above take
from a fifth of a second to minutes on a single 2000-character line), so an accepted pattern
normally finishes long before the deadline and does not come back as a partial answer just
because it was unlucky.

The refusals come from a cost model, and it is an estimate, not a proof:

- A group (or a backreference) is repeated more than once only if its body has exactly one
  fixed-width way to match — a bounded count does not make `(?:a|aa){0,40}` safe, it has
  Fibonacci-many ways to split forty characters. `(?:ab){2,5}` and `[ab]{0,40}` are fine. A group
  is never repeated without bound.
- Every _choice point_ — a repeat that can stop at more than one length (2000 lengths for an
  unbounded one, the line cap it runs against; `m - n + 1` for `{n,m}`; two for `?`), or an
  alternation more than one of whose branches can match at the same place — re-runs what follows
  it once per option, which matters when what follows can go on matching the characters it gave
  back. No piece may be re-run more than 4000 times per starting position: one unbounded repeat
  that overlaps what follows it, with room for a factor of two besides. Written-out text lowers
  that count: past `\label{`, which cannot overlap itself, `.*` reaches what follows at most once
  every seven characters; and a repeat right after text holding a letter it cannot match
  (`fig:` before `[a-z_]+`) cannot run over the next occurrence, so its runs never overlap. A
  `\b`, `^`, `$` or lookaround consumes nothing and does not interrupt the text around it
  (`[^}]*\bsmith\b` is limited by `smith` as `[^}]*smith` is), and a repeat that can take neither
  the letter before it nor the one after it (`\s*` in `.*\}\s*\\cite\{`) passes the limit on:
  `.*` then reaches what follows `\cite{` at most once per `\cite{`.
- Paths that _converge_ count too. In `x{0,30}x*a+a{11}b`, `a+` overlaps neither repeat before it,
  yet `x*` runs to the same place from each of the 31 places `x{0,30}` can stop, and `a+a{11}`
  then runs in full after every one of them: 1.1 to 2.7 seconds on one line, and two such
  stages (`x{0,30}x*\{y{0,30}y*\{a+a{4}b`) 4.4 to 6.4. So a piece that ends such runs, and
  everything after it, is counted as entered once per run. Brackets do not hide them: the count
  carries out of a group and into one, so `(x{0,30}x*\{)(y{0,30}y*\{)a+a{4}b` (about 3 seconds)
  and `x{0,40}(?:x*\{)a+a{9}b` (about 1.2) are refused like their flat spellings. A group that closes a bounded repeat before
  it counts that repeat once, as the written-out pattern does, so `\s?(\s*\\cite)(.*\\cite)` is
  accepted like `\s?\s*\\cite.*\\cite`; a group nested inside another can still cost acceptance
  (`(?:\s?(\s*\\cite))(.*\\cite)` is refused). Only a piece
  that _ends_ the runs counts them — one the repeat can still take lets them go on to end apart,
  so `[A-Z]{2,5}.*\\cite` and `\$\d{1,3}.*\$` are accepted (well under 20 milliseconds). The
  count is conservative: `\d{1,4}\w*:.*\\cite` is refused although it takes about 15
  milliseconds. Only a bounded repeat (a count, a `?`, an alternation)
  is counted this way: runs converging from an unbounded repeat's stops share the line with what
  follows them, and counting them refused ordinary searches like `\\cite\{[^}]*smith[^}]*\}.*$`
  (about a millisecond). The rewrite is usually to drop the bounded repeat — `x*` alone matches
  what `x{0,30}x*` does.
- A lookbehind is judged the way the engine runs it — right to left, last item first — so a
  `.*` written at its end is the first repeat tried, not a tail that cannot fail:
  `(?<=b.*a.*)` is `.*a.*b` run backwards and took 2 seconds on one line, and
  `(?<=b.*a.*.*)` over a minute. `(?<!\\)%` and `(?<=\\cite\{)[^}]*` are unaffected.
- A piece that can match nothing (`a*`, `,?`, `(b*)`) settles none of the repeats before it, so
  the engine stands at it once for every way those repeats can split the line — whether or not
  it overlaps them — and enters it each time. It is charged per arrival: after `x{0,75}x*`, four
  such pieces took 1.3-1.8 seconds and twenty-three took 8 to 10. What helps most is splitting
  the line fewer ways before it (`x*` rather than `x{0,75}x*`); making such a piece required
  (`\d+` rather than `\d*`) or merging several into one class (`[\s,;]*`) helps less, since
  that piece or what follows it is still entered once per split. An optional piece that must
  consume and cannot begin with what follows it (`(\[[^\]]*\])?\{`) is no choice at all — the
  next character decides it — and a fence carries through a repeat that is itself fenced, so
  in `.*\\label\{[a-z:_]+\}\s*$` the `\s*` runs from different `\label{`s never overlap.
- What each re-run costs counts too, weighted by what the engine actually spends: a counted run
  (`a{999}`, `(?:aa){700}`) or a backreference a full step per character, a plain `*`/`+` repeat
  a quarter — but a full step inside an optional or counted group that captures or can match
  nothing (`(\wx*)?`, `(?:x*)?`), where the engine saves and restores the group at every
  character given back — and a written-out letter a quarter — the engine checks written-out text several
  characters at a time, so `.*` followed by 400 written-out `a`s took 3ms where `.*a{400}b` took
  1.6s. The estimate per starting position may not exceed 40000 — one unbounded repeat followed
  by a counted run of nineteen characters, or about seventy-six written-out letters — and a
  pattern that can only be costly at a few starting positions (one that begins with `^`, or with
  written-out text) may spend the whole line's allowance at those. A trailing `.*` after which
  nothing can fail is reached once and is not re-run. `$` is something that can fail: a line
  can hold U+2028 or U+2029 (only `\n` and `\r` end one), which `.` does not match, and
  `.*TODO.*$` took 0.4 seconds on a line of `TODO`s ending in one — so `.*TODO.*` is accepted
  and `.*TODO.*$` is not. Anchored, `^.*TODO.*$` is tried at one position and is accepted.

Measured on one adversarial 2000-character line, against `\w*\w{19}!` as a reference (about
0.13 seconds on an idle machine), the costliest families of shapes these rules accept take 1 to 1.7
times the reference, and the slowest accepted patterns random and targeted searches have found take
2 to 3 times it (0.3 to 0.45 seconds, and over a second while the machine was running five such
searches at once) — so read those as ratios, not wall-clock promises, and as the worst found, not
a bound: a search over some 60000 generated patterns once found nothing slower than 2.6 times the
reference while the converging shapes above were still accepted at up to 54 times it. Ordinary LaTeX searches such as the accepted ones above take under 10 milliseconds. The
line is drawn by that estimate, not by how cost grows with the line: the cubic shapes tried at
every starting position, like `.*\\label\{[^}]*\}` (0.2 to 0.6 seconds), are refused, while a
cubic shape tried only where written-out text begins can fit — `\\cite\{[^}]*\}.*\\cite\{[^}]*\}`
(about 20 milliseconds at worst) is accepted, and its `\\ref` twin (about 30) is refused, 2% over,
for its shorter lead text. The rules are conservative on purpose: `(fig|tab){2}` is cheap in
practice and is refused anyway, and `\\hline.*&.*\\\\` is refused although its worst line took
about a tenth of a second.

The test is **character overlap** — whether a repeat can match the same characters as the thing
after it — not which metacharacters appear. That distinction is the whole rule:
`[^x]*a[^x]*a[^x]*b` contains no `.` at all and took 12 minutes on one line here, while
`\w+\s+\w+` chains three quantifiers and is linear. A rule written over syntax ("ban `.*`", "ban
chained quantifiers") would have let the first through and refused the second, which LaTeX
searches need. Overlap is judged over every character the pattern names, every code unit up to
U+0100 (whatever escape spells it — `\01`, `\47`, `[\c1]`) and the Unicode spaces `\s` covers,
so `\s` and `[^\x00-\x7f]` are correctly seen to share U+00A0; with `caseInsensitive`, over
every character that has another case as well, since `[ɐ-ɠ]` then also matches `Ɓ`.

Anchor each repeat to something it cannot match itself — `\Cref\{[^}]*\}` rather than
`\Cref\{.*\}` — and drop a leading or trailing `.*`. A match anywhere in the line counts, so
dropping it does not change which lines match — with one exception that favours dropping it:
under `excludeComments` a hit is judged commented by where it **starts**, and a leading `.*`
starts every hit at the beginning of the line, so `.*\\cite` reports `Some text % \cite{old}` as
a live hit where `\\cite` correctly calls it commented. Inside a lookaround the `.*` is part of
what is asserted, so there the advice is to bound it (`.{0,80}`) rather than drop it. A refusal
from the cost rules quotes the offending construct — with its position when two pieces are written
alike, as the two `a*` of `(?:a*)a*b` are — and suggests a rewrite, as does one for counted repeats
that multiply past the cap (lower a count); one for a construct the server cannot verify quotes it;
one for a pattern that is not a valid regular expression gives the reason and `regex: false` as the
way out; and a pattern over the 500-character limit — literal or not, since the limit applies to
every pattern — is refused with the suggestion to split the search into several calls.

### What is never silently missing

- **Assets are never searched**, whatever `filter` says, and come back under `skipped` — so "not
  searched" cannot be mistaken for "no match".
- **Output is budgeted** by rendered size — each match charged its JSON _and_ its lines in the text
  channel — with a match-count cap and an aggregate budget. Whatever was cut is counted
  (`omittedByCap`, `omittedBySize`) and the `note` names the cap that actually fired, never one
  that did not.
- **A search the deadline cut short says so.** `timedOut` is set, `filesNotReached` counts the files
  never opened, and a file cut off part-way is counted in `filesPartiallySearched` and named in
  `note` with how many of its lines were scanned — a match further down it was not looked for.
- `excludeComments` skips hits inside a LaTeX `%` comment, by backslash parity — `50\%` is live
  text, `\\%` starts a comment. It applies only to files where `%` _is_ a comment
  (`.tex`/`.sty`/`.cls`/`.bbl`/`.ltx`/`.latex`); every hit in any other searched file is reported,
  and `note` says how many such files there were rather than filtering nothing quietly. It has no notion of `verbatim`/`lstlisting`, where `%` is printed text; a hit there is
  reported as commented, so the option hides rather than rewrites — and the count it suppressed
  is always reported.

## Locating text copied from the PDF

`locate_text` answers "where in the source is this?" for a passage copied out of the compiled PDF —
typically a correction pasted as `<text> --> drop` — so the edit can go through `edit_file` without
a grep by hand. It matches **word by word**: the pasted side is Unicode-folded (ligatures,
accents), lower-cased and de-hyphenated across line breaks; the source side skips control words
(`\emph`, `\cite`) and braces, and never looks inside a `%` comment, so a commented-out older
version of the sentence is never a candidate.

- **Margin line numbers.** A review copy glues its line numbers onto the copied text
  (`traf-103⏎fic`, `except 105`). The text is tried **as pasted first**; only when those words are
  found nowhere is it tried again with a 1–4 digit token removed from the start or end of each
  pasted line (`variant: "margin-numbers-removed"`, `marginNumbersRemoved`). A number that is real
  text (`scores 74`) therefore still matches as pasted.
- **The instruction.** Everything from the first `-->` on is dropped before searching, and
  `instructionDropped` says so.
- **Every candidate**, not only a unique one: up to `maxResults` (default 5, at most 20) with
  `file`, `line`, `endLine`, `matchedBy` and a short snippet of the live lines; `matchCount` counts
  them all and `unique` is true only for exactly one candidate with every `.tex` file searched.
  When the whole text is found nowhere — the PDF shows something the source does not spell, such as
  a citation number — its first and last six words are tried (`leading-window`,
  `trailing-window`).
- **Scope and bounds.** The project's `.tex` files (or `paths`), up to 500 files of 2 MB each, the
  same set the viewer uses to place a comment by its quote; a file too large or unreadable is
  listed under `skipped`. Snippets are cut to a few lines and charged against a 20000-character
  budget across both channels; what is cut is counted (`resultsOmitted`, `snippetsOmitted`). At
  least three words are needed.
- Read-only: no git, no compile, no project lock, no read baseline. Works on local projects.

## Adding figures and new files

A figure that lives on your laptop but has never been in the project is what `add_asset` is for.
`write_file` takes text, so it cannot carry a PNG; `add_asset` copies raw bytes:

```
add_asset  project: paper
           path: figures/results.png
           sourcePath: ~/Desktop/results.png
```

`sourcePath` is an absolute path **on the machine running this server** (a leading `~` is expanded).
This is the cheap route: the bytes go straight from disk to the project without passing through the
model's context. For a client with no filesystem access, pass `contentBase64` instead — capped lower,
because those bytes are paid for per token.

The result reports the resolved source path and a sha256, so you can confirm the copy is
byte-identical to the file you meant. Missing parent directories are created by default, so
`figures/results.png` works before `figures/` exists.

**Both the destination and the source must be an asset type** (`.png`, `.jpg`, `.pdf`, `.eps`,
`.svg`, …). This is a security gate, not a convenience: `add_asset` is the one tool that reads a
file from outside every project sandbox, and the allowlist gates that read on BOTH sides — a
refused destination is what stops a project from ending up with a stray credential, and a refused
`sourcePath` is what stops the server from reading a credential file — `~/.ssh/id_rsa`, `.env`,
both non-asset — off disk in the first place. The source check runs on the realpath'd file, so a
symlink named like a figure cannot launder a non-asset target past it, and the destination is judged
on where it lands too — a link named `figures/x.png` whose target is not an asset type (a `.bib`, a
`.tex`) is refused. A `.tex` destination is
refused and points you at `write_file`; a `.bib` destination is refused and points you at
`add_citation`; a non-asset `sourcePath` is refused and points you at `contentBase64`.

New `.tex` files and folders need no special tool — `write_file` creates them, and `createDirs: true`
creates any missing parent directories along the way:

```
write_file project: paper
           path: sections/experiments/setup.tex
           content: \section{Setup}
           createDirs: true
```

Note that git does not track empty directories, so a folder only exists once it holds a file.

## Missing packages

A compile that fails because your TeX installation lacks a package reports it directly rather than
leaving you to parse the log:

```jsonc
{
  "success": false,
  "missingPackages": ["fontawesome"],
  "hint": "Missing from your local TeX installation: fontawesome. Install with your TeX distribution …",
}
```

Only `.sty` and `.cls` names appear there — a missing image or `.bbl` is a problem with the document, not
with the machine. Install it the way your distribution expects (`tlmgr install fontawesome`, or
`tlmgr --usermode install fontawesome` when you have no root) and compile again.

If that install fails, run [`doctor`](#tools): it reports whether the package manager can reach anything
at all. The common trap is an end-of-life TeX Live, whose `tlmgr` defaults to a frozen archive —
`tlmgr install` then fails in a way that looks like a network problem but is not:

```
warn distribution     TeX Live 2019/Debian — past end of life
warn package-manager  tlmgr revision 53568 — repository: https://…/historic/systems/texlive/2019/tlnet-final — (frozen archive)
ok   texmf-home       /home/you/texmf (writable)
ok   system-texmf     /usr/local/share/texmf (not writable — needs root)
```

The server never installs anything itself: it diagnoses and tells you the command to run.

## Registering a project from the chat

You don't have to set `WEB_LATEX_MCP_PROJECTS` up front — you can add a project mid-conversation just
by giving your agent its git URL (find an Overleaf URL under **Menu → Git**):

> 👽 Add my Overleaf project — the git URL is `https://git.overleaf.com/0123…`. Call it `thesis`.

Two tools register a project; they differ in whether the registration is remembered:

- **`register_project`** — persists the project to a `registry.json` in the workspace, so it is still
  there after you restart the client and is visible to any other session on the same machine. This is
  the recommended path, and the natural fit for **Claude Desktop**, where hand-editing the env config is
  awkward. It clones right away unless you pass `clone: false`. Re-registering the same id replaces its
  stored entry from the arguments given, and the result names any stored field that dropped.
- **`project_sync` with `gitUrl`** — a lightweight, **session-only** registration: it lives in this one
  server process and is gone on restart. Handy for a one-off; use `register_project` when you want it to
  stick.

The registry file stores only the id, git URL, and options (`rootFile` / `branch` / `username` /
`tokenEnv`) — **never a token**. A URL pasted with a secret in it has the secret removed before
anything is stored, echoed or cloned, and the result says what was removed and how to supply the
token instead: `https://user:token@host/…` keeps `user@` (a login name is not a secret, and your
credential helper may look the credential up by it — Azure DevOps and Bitbucket clone URLs carry
one), while a token pasted as the username (`https://ghp_…@github.com/…`) is removed whole. The token test
errs toward removal: a login name of 20 or more characters that holds a digit or mixes letter case, and
that the URL does not carry elsewhere in its host or path, is taken for a token and removed whole too.
A password is removed from the userinfo of any other scheme as well (`ssh://git:secret@host/…` keeps
`git@`; an ssh login is never taken for a token, and an scp-style `git@host:owner/repo` has no
password to remove), and so is a query parameter that carries a credential — named `access_token`,
`private_token`, `token`, `oauth_token`, `auth`, `password`, `passwd`, `pwd`, `secret`, `api_key`,
`apikey`, `key`, `sig` or `signature` (any case), or holding a known-prefix token — with its `&`,
the other parameters and any `#fragment` kept as written. A known-prefix token standing as a path
segment (`https://host/ghp_…/repo.git`) cannot be removed without naming another repository, so
such a URL is **refused** and nothing is stored: take the token out of the URL and supply it with
`set_credential` or `tokenEnv`. Credentials are still resolved per host at git time (see
[Configuration → Tokens](configuration.md#tokens--resolved-per-host)). Projects configured through
`WEB_LATEX_MCP_PROJECTS` always take precedence over a persisted entry with the same id.

The id becomes a directory name, so anything unsafe as one is refused — a path separator, a
character a Windows file name cannot hold, a leading `.` or `-`, a Windows device name, and a few
more — while Unicode letters, spaces and punctuation are fine: `thesis`, `paper-2026`, `thèse`,
`My Thesis`. Both tools refuse an id outside the rule (see
[Configuration → Project ids](configuration.md#project-ids) for all of it), and both refuse a
directory another project already uses.

## Citations via Crossref, OpenAlex, and arXiv

References are added through a verified path, never hand-written. `.bib` files are **protected**:
`write_file`, `edit_file`, and `delete_file` refuse a `.bib` target unless you pass `confirmBibEdit: true`
— a guard so an agent can't quietly rewrite the bibliography. For writes and edits the guard looks
through symlinks: a `figures/x.png` that is a link to `refs.bib` is refused the same way (deleting
such a link only removes the link, so `delete_file` judges the name alone; a delete _under_ a linked directory removes the real file). The tool tells the agent to ask you first;
set the flag only after you approve a manual change (removing or fixing an entry).

To add a reference, use the two-step flow:

1. `search_references` queries an external bibliography — [Crossref](https://api.crossref.org) or
   [OpenAlex](https://api.openalex.org) — and returns candidates, each with a namespaced record
   `key` (`crossref:10.1109/CVPR.2016.90`, `openalex:W2194775991`). The result's `source` names the
   backend that answered; pass `source:` to pin one.
   To check many papers at once — a whole bibliography — `search_references_batch` takes up to 20
   queries and runs them server-side, one at a time and paced, reporting each query's own outcome.
2. `search_arxiv` queries [arXiv](https://export.arxiv.org/api/query) directly by title/keywords or
   arXiv id as a separate stream for verifying **complete author lists** (plus submission dates,
   comments, and any `journal_ref` or DOI recorded on arXiv). It is read-only and does not return
   BibTeX or a record key for `add_citation`.
3. `add_citation` takes a `search_references` key, **re-fetches the canonical BibTeX from that
   service server-side**, and appends it to the project's `.bib` (deduplicated by cite key —
   re-adding is a no-op). Because the entry text comes from the service and not the model, citations
   are verifiable rather than invented. With one `.bib` in the project it's chosen automatically;
   otherwise pass `bibFile`.

The key decides which service is asked, so a key always goes back to whoever issued it. OpenAlex
publishes no BibTeX of its own: an `openalex:` key is resolved to its DOI and the entry fetched from
Crossref (the result reports `via: "crossref"`), and a record with **no** DOI is refused rather than
assembled from metadata. Which backend runs, when one is substituted, and why the refusal exists are
covered in [Reference backend](configuration.md#reference-backend).

### Citation field profile

Crossref and DataCite return entries in different shapes: Crossref's entries carry `publisher`,
`month`, `issn`, `url`; DataCite's use URL cite keys. A project can
say once which fields its bibliography keeps, with `set_citation_profile`:

```json
{
  "drop": ["publisher", "month", "issn", "url", "bibsource", "timestamp", "biburl"],
  "keep": [{ "type": "inproceedings", "fields": ["author", "title", "booktitle", "year"] }]
}
```

`drop` names fields every entry loses; `keep` names, for one entry type, the only fields an entry of
that type keeps (types not listed keep every field but the dropped ones). Names are matched without
regard to case. The profile lives under `<workspace>/.sessions/<project>/citation-profile.json`,
beside the clone, shared by every session and kept across restarts; a file that is not valid is
ignored and logged, so entries are then appended exactly as fetched.

- `add_citation` removes those fields from each fetched entry before appending it, and names them in
  `profileRemoved`.
- `check_citations` lists entries already in the bibliography that carry one (`profileViolations`).
- `apply_citation_profile` removes them from those entries. It changes a `.bib`, so it needs your
  approval and `confirmBibEdit: true`; `dryRun: true` lists the change first.

A profile **only ever removes whole fields**. Each `name = value` field is cut out of the bytes the
service issued, with the comma that separates it; no value is written, reformatted or reordered, and
the cite key and entry type never change. An entry trimmed by a profile is therefore exactly as
verifiable as one appended whole: what is left is the service's own text.

## Approvals

Some changes are yours to decide, not the model's:

- a hand edit to a `.bib` (`confirmBibEdit` on `write_file`, `edit_file`, `delete_file`, `revert`,
  `shelve`, `unshelve`, `push`, and `apply_citation_profile`);
- a new rule in your writing guide (`confirmGuideEdit` on `add_writing_convention`);
- overwriting changes made to a file outside the session (`overrideExternalChanges`);
- throwing work away (`confirm: true` on `discard` and `reset_to_remote`).

The model must still set the flag, which states that it means to make that change. When your MCP
client can show a form (MCP elicitation), the flag is no longer enough: the server asks **you**,
naming what will change, and goes ahead only if you tick _Allow it_. If you decline, nothing changes
and the model is told you declined. A client that cannot show a form keeps the flag alone, as before.

Some clients declare forms and still decline every question without showing it (Claude Code does in
`-p` and Agent SDK runs). There, a guarded change would always be refused; set
`WEB_LATEX_MCP_APPROVALS=flag` in that client's server config to make the flag enough again. The
web UI's chat does this itself: its own permission cards are where you approve.

## Long compiles as background tasks

A client that speaks protocol revision 2026-07-28 and supports MCP **tasks** (Claude Code does)
gets `compile` as a task: the call returns at once with a task id, the build runs in the background,
and the client polls it and can cancel it. Meanwhile the conversation goes on, and the task's status
says which pass the build is on (`latexmk: run 2 of pdflatex`). The finished task carries exactly the
result a blocking `compile` would have returned.

- The project lock is held from the start of the build to its end, so a peer's write waits, as it
  does for any compile.
- Cancelling stops the build: latexmk (or tectonic) and every process it started are killed, and the
  task ends as cancelled. A cancelled build's partial output is never reported as a result.
- Finished tasks are kept for an hour; a task does not survive a server restart.

Every other client gets the blocking call, unchanged.

## Compile defaults

A project that always compiles the same way — `tectonic`, a 600 s timeout, a `warningsFilter` that
drops box warnings — can store those arguments once with `set_compile_defaults` instead of sending
them on every `compile`. They live under `<workspace>/.sessions/<project>/compile-defaults.json`,
beside the clone and never inside it, are shared by every session on the project, and survive a
restart. Precedence is per field: an argument the call passes wins, else the stored default, else
the server's own (`WEB_LATEX_MCP_COMPILER`, 120 s, no filter). A stored `compiler` is a choice, like a
per-call one: if that backend is missing, the compile fails naming it rather than quietly using
another. `compile` lists the fields a default supplied in `defaultsApplied`. A file that is not
valid is ignored (and logged to stderr), so it can never stop a build.

## Rewrite-preservation mode

Overleaf users commonly comment out the paragraph they are replacing rather than delete it, so the
old wording stays in the source next to the new one. `edit_file` can do this automatically on a
`.tex`/`.sty`/`.cls`/`.bbl`/`.latex`/`.ltx` file (case-insensitive) — commenting the original text
out with `% ` above the replacement, in place of deleting it — controlled by a project's **rewrite
mode**. This only happens for an edit that qualifies at all (see the line-alignment and `replaceAll`
restrictions below); an edit that doesn't qualify always applies the ordinary way, whatever the mode:

- **`off`** (default) — never preserve; the edit replaces the text as usual.
- **`prose`** — preserve only when the edit looks like a rewritten sentence or paragraph:
  the replaced text has at least 8 tokens (whitespace-separated, so a `\cite{…}` counts as one), most
  of them ordinary prose rather than LaTeX markup, and the replacement isn't nearly identical to the
  original. A typo fix, a changed number, a swapped `\cite` key, or a renamed `\label` are treated as
  minor edits and are not preserved. `edit_file`'s result names the resolved mode as `rewriteMode` and
  how many of the call's edits were preserved as `preservedEdits`.
- **`always`** — preserve every edit that qualifies (see below) on an applicable file. This is not
  "regardless of shape": a mid-line match or a `replaceAll` edit is never preserved, whatever the
  mode.

It never applies to `write_file` (a whole-file overwrite has no single old paragraph to comment out
above the new one — commenting out the entire previous file is not what preserving a rewrite means)
or to a `.bib` file (already governed by its own `confirmBibEdit` guard). On any other extension the
mode is inert, and the edit is applied unchanged. Both checks judge the link-resolved name as well as
the one you gave, the way the `.bib` guard does: editing through an in-project symlink changes its
target, so a `notes.tex` link onto `body.md` or `refs.bib` preserves nothing.

**Known limitation: verbatim-like environments.** Whether a file uses `%` for comments is decided by
its extension, not by where in the file the edit lands. Inside `verbatim`, `lstlisting`, `minted` and
friends, `%` is _not_ a comment — so a preservation landing there becomes a visible line in the
compiled PDF rather than a hidden one. Detecting the enclosing environment reliably would take real
LaTeX parsing, so this is accepted rather than guarded: the cost is one stray visible line, under a
mode you opted into, which shows up the first time you compile. If you are rewriting a code listing,
pass `preserveOriginal: false` for that call.

**Setting it.** `set_rewrite_mode({ project, mode })` changes a project's sticky mode, persisted
per-project so every session sees it; call it with `mode` omitted to read the current effective mode
without changing anything. A per-call `preserveOriginal: true`/`false` on `edit_file` always wins over
the project's stored mode, in both directions — force it on for one particularly important rewrite, or
off for a mechanical one. This overrides the mode, not eligibility: on a `.bib` file or a file without
`%`-line-comment syntax the result still reports `rewriteMode: "off"` and nothing is preserved (the
result text says so); on an eligible file a mid-line match or a `replaceAll` edit still reports the
resolved mode with `preservedEdits: 0`. Resolution order: `preserveOriginal` (this call), then the project's stored
mode, then `WEB_LATEX_MCP_REWRITE_MODE` (the server's default), then `off`. See
[`WEB_LATEX_MCP_REWRITE_MODE`](configuration.md#environment-variables) to change the default; read
`list_projects` for a project's effective mode and `server_info` for the server-wide default only
(not necessarily what any given project uses). To get the Overleaf
habit back, set the mode to `prose` (or `always`) — per project with `set_rewrite_mode`, or
server-wide with `WEB_LATEX_MCP_REWRITE_MODE`.

The preserved block is never marked — it looks exactly like a paragraph a human commented out on
Overleaf, with no sentinel. `arxiv-clean-project` already strips comments before submission, so this
never needs undoing programmatically.

**Preservation requires a line-aligned match, and never applies to `replaceAll`.** An edit is only
ever preserved when `oldString` starts at the beginning of a line and ends at the end of a line in
the file as the call found it — or in the current content, for a match inside text an earlier edit
of the same call inserted — and its end must hold in the current content too, since an earlier edit
that took its terminator leaves live text right after it. It ends a line either because a line
terminator (or end of file) immediately follows the match, or because `oldString` itself already ends with one (a caller can include the trailing
newline in what it wants replaced or deleted). A mid-line match has nowhere safe to put a
`%`-comment (a mid-line deletion would swallow the rest of that line into the comment; a mid-line
replacement would reflow trailing text onto the replacement's line). And an edit with
`replaceAll: true` is never preserved at all, since there is no single match position to comment
above it — it always applies unchanged. Neither case counts toward `preservedEdits`. A
**line-range** edit (`startLine`/`endLine`) is whole lines by construction, so it is always
eligible: every line it names is commented out — a blank line included — and each keeps the
terminator it had, so a CR-only or CRLF file stays that way.

**A preservation leaves the old text in the file as a comment.** Every line of it is prefixed with
`% `, so a multi-line `oldString` no longer occurs verbatim — but any single line of it does, as
`% <that line>`. A later `edit_file` call whose `oldString` still occurs in that comment will match
it: if the text also still occurs live, the call is refused as non-unique (add more surrounding
context); if the earlier rewrite replaced the live copy, the comment is now the only match and the
edit is applied to it — rewriting text no reader sees, and reporting success. Only within a single
call does the server catch that (below). Across calls, include enough surrounding context, or a line
the rewrite kept, so `oldString` lands on live text.

Within a **single** call it is stricter, because there the comment is one the server just created
rather than one you can see: when a later edit in the same `edits` array matches inside (or across
the edge of) a block an earlier edit in that array preserved, `edit_file` refuses it outright —
`Edit N: oldString only matches text preserved (commented out) by an earlier edit in this same call,
not the live document; the live occurrence was already replaced by that edit.`
That edit's live target was already replaced by the earlier edit, so applying it would silently rewrite
dead commented-out text and report success for a change no reader ever sees. The whole call fails and
the file is left untouched; re-issue the edits against the text as it now stands. A `replaceAll` edit
is exempt from that match check, since rewriting the comment along with the live text is its
documented behaviour — but a `replaceAll` that rewrites a block's own end must still leave the comment
line ending in its replacement text. The same call is also refused when a later edit would take the
line break that ends a block an earlier edit preserved (`Edit N removes the line break that ends the
text edit M preserved (commented out) in this same call, …`), since the text after it would continue
on the comment line, where LaTeX drops it; and when a deletion would leave a line break right after a
preserved block that ends in a bare carriage return (the two read as one CRLF and swallow a blank
line). Make such edits in separate calls.

## References in any format

A bibliography is not always a `.bib`, and a document is not always on a remote. A proposal drafted in
markdown carries its reference list as a numbered section; a paper without a `.bib` carries a LaTeX
`thebibliography`. `list_references` reads all three and reports which one each entry came from, so a
caller knows how far to trust the parsed fields:

| `format`  | Source                                      | Fields                                                             |
| --------- | ------------------------------------------- | ------------------------------------------------------------------ |
| `bibtex`  | A `.bib` (`@string` venue macros resolved)  | Exact.                                                             |
| `bibitem` | `\bibitem{key} …` in a `.tex`               | Key exact; the description is free text, so fields are a hint.     |
| `prose`   | A reference list in `.md` / `.txt` / `.rst` | Heuristic — `raw` is the ground truth, unless `rawOmitted` cut it. |

Prose parsing errs towards under-claiming: a `title` is only filled in when the text delimits it
(quotes, emphasis), and authors only when a parenthesized year separates them from the rest. A field
left empty means "the text didn't say", not "the reference is missing it" — and `raw` carries the
entry verbatim, which is what settles a doubtful field. Since #147 `raw` is budgeted too, so an
over-long one keeps a verbatim prefix and ends in a `… [+N characters omitted]` marker; that entry's
`rawOmitted` is what tells you the ground truth was cut, and re-reading the file is what gets it
back.

`check_citations` then does the cross-reference — the regex diff you would otherwise write by hand:

```jsonc
// check_citations { project: "proposal" }
{
  "undefinedCitations": [{ "key": "ghost2030", "uses": [{ "path": "proposal.md", "line": 4 }] }],
  "uncitedEntries": [{ "key": "never2019cited", "path": "ref.bib", "line": 17 }],
  "duplicateKeys": [],
  "incompleteEntries": [{ "key": "cabon2020virtual", "missing": ["journal|journaltitle"] }],
}
```

Both are read-only and neither touches git, so they work on a [local project](#local-in-place-projects)
with no remote at all. The [`/verify-citations` skill](skills.md) drives them, then checks each entry
against Crossref, OpenAlex, and arXiv.

### A bibliography in another project

A draft often does not carry the bibliography it cites: a proposal in one folder, the group's shared
`ref.bib` in an Overleaf project. `bibliographyProject` names the project the entries live in, and the
cross-check happens in one call:

```jsonc
// check_citations { project: "proposal", bibliographyProject: "shared-bib" }
{
  "bibliographySources": ["ref.bib"], // paths relative to "shared-bib"
  "bibliographyProject": "shared-bib",
  "entryCount": 312,
  "undefinedCitations": [{ "key": "ghost2030", "uses": [{ "path": "proposal.md", "line": 4 }] }],
  "uncitedEntries": [], // see below
}
```

Two things about it are deliberate:

- **Each path stays sandboxed in its own project.** `documents` resolve inside `project`,
  `bibliography` inside `bibliographyProject`. Nothing crosses over, and the parameter takes a
  **project id**, not a `"project:path"` string — you reach another project only by naming one you
  registered, never by writing a path that walks out of this one. Reading is all it does: writing across
  projects (`add_citation` into someone else's `.bib`) stays a separate, deliberate act in that project.
- **The findings cover only what your draft cites.** A shared bibliography is _meant_ to hold hundreds of
  entries this draft does not use, so `uncitedEntries` comes back empty and `duplicateKeys` /
  `incompleteEntries` are limited to cited keys — `entryCount` still tells you how big it is. To audit
  the shared bibliography as a whole, run `check_citations` with `project: "shared-bib"` instead.

`undefinedCitations` is the answer you came for: keys the draft cites that the shared bibliography does
not define. Each one has to be added **there** — `add_citation { project: "shared-bib", … }`, from a
`search_references` result, with that project's permission.

`list_references` has no equivalent parameter and needs none: it already reads whichever project
`project` names, so listing another project's references is just `list_references { project:
"shared-bib", filter: "…" }`. Only `check_citations` joins two sets, so only it names two projects.

## Shell escape (for TikZ externalization)

Documents that use TikZ externalization (`\usetikzlibrary{external}` + `\tikzexternalize`) compile each
picture in a separate sub-process, which needs TeX's system-call (`\write18`) mechanism. That is
**off** unless you opt in: every latexmk compile passes `-no-shell-escape`, which also overrides TeX
Live's own default (`shell_escape = p`, the restricted allow-list — `kpsewhich -var-value shell_escape`
prints `p`). A document whose `.eps` figures are converted by `repstopdf`, or that runs `makeindex`
through `\write18`, therefore needs `restrictedShellEscape: true`; when the log shows a command the
engine refused (`runsystem(…)…disabled`), the result `hint` says so and what opting in costs. When
the log's header shows restricted shell escape was already in effect (a latexmkrc turned it on: the
engine's own ` restricted \write18 enabled.` banner, or LuaTeX's ` restricted system commands
enabled.`, written before the first `**` line), the refused command is not on TeX's allow-list, so
the hint names only `shellEscape: true`; when it shows **full** shell escape (` \write18 enabled.`),
nothing was refused and there is no such hint. Only that header banner counts: a line further down
— a `runsystem(…)…disabled (restricted).` refusal, or a banner-shaped line — can be written by the
document itself (`\typeout`), so it never adds the override warning below, changes which flag the
hint names or how much risk it states, or brings a refusal hint back under full shell escape. Under
`lualatex` the log shows `system(repstopdf …) executed.` even though nothing ran; the hint recognises
that too. TikZ externalization is different: it runs the engine itself (`pdflatex …`), and TeX Live's
allow-list (`kpsewhich -var-value shell_escape_commands`: `bibtex`, `extractbb`, `kpsewhich`,
`makeindex`, `repstopdf`, …) holds no engine, so restricted mode never runs it — only
`shellEscape: true` does, and the hint and the collapsed TikZ error name only that. `compile` exposes
two opt-in flags:

- **`restrictedShellEscape: true`** — passes `-shell-restricted`, permitting only the helper binaries on
  TeX's allow-list. Preferred for a refused `repstopdf` or `makeindex`; it does **not** enable TikZ
  externalization. Its cost: the allowed helpers (`repstopdf`, `makeindex`, `extractbb`, …) run in the
  project directory and can write there — `makeindex -o` can overwrite a source file. Tectonic has no
  restricted mode and ignores it.
- **`shellEscape: true`** — passes `-shell-escape`, letting the document run **arbitrary** shell commands
  during compilation. The only flag that enables TikZ externalization.

> ⚠️ **Security.** `-shell-escape` lets a `.tex` file execute arbitrary commands, and the document comes
> from a shared remote others can write to. Both flags default to `false`, are **never** inferred from
> document contents, and a failed compile is **never** silently retried with them enabled. When a compile
> fails only because system calls were disabled, the result carries a `hint` (and collapses the repeated
> per-figure `Package tikz Error`s into one diagnostic) so you can decide whether to re-run with a flag.
> Enable shell escape only for a project you trust; for a refused helper, try `restrictedShellEscape`
> before `shellEscape`.
> A latexmkrc (the project's own, or a user or system one) can still re-enable shell escape: latexmk
> hands the flag to the engine through `%O`, so an rc file that drops `%O` or appends `-shell-escape`
> after it wins. When the engine's own banner, in the log's header, shows shell escape enabled although
> the call set neither flag, every latexmk compile's `hint` says so (and an overlay's variant line does
> too), since the document's shell commands could then run. It names restricted mode only when that
> banner is the restricted one; otherwise it warns that arbitrary commands could run. A banner-shaped
> line the document wrote further down the log adds no such warning. When no engine log can be read (a
> latexmkrc that renames the job leaves only latexmk's own output), nothing in that output is read as the
> engine's header, even when it opens with the engine's own first line (as latexmk 4.67 prints it under
> `$silent = 1`): a banner there adds only a note that a latexmkrc _may_ have turned shell escape on, an
> overlay's variant line says whether shell escape was off could not be confirmed rather than claiming it
> was, and the collapsed TikZ externalization error says the calls failed _usually_ because shell escape
> is disabled.

Independently of the flags, `compile` mirrors the project's subdirectory structure into its build
directory, so a document that writes to a relative path (like externalization's `imgs/` cache) no longer
dies with `I can't write on file`.

## Out-of-band edits

Because clones are ordinary git working trees, you may edit a `.tex` file directly while the agent is working. The server
guards against silently clobbering those edits, the same way `push` refuses when the remote moved:

- The server remembers the content of each file **it gave you in full** — `read_file`, and
  `list_references`, but only for a bibliography whose bytes it returned whole: since its entries can
  be paged by `maxResults` or cut by a budget, it claims a file only when every entry of that file
  shipped with nothing omitted (#171), every one is a BibTeX entry, and their `raw` text covers the
  file apart from whitespace — so a `thebibliography`, a prose reference list, or a `.bib` holding
  `@string`/`@comment` blocks or `%` comments is never claimed — along with everything it writes. Other reads
  do not count, even when some of their bytes reach you: finding the root file to compile, fetching the
  five lines around a compile error or a PDF comment, or scanning your documents to answer a question
  about them (`check_citations` returns cite keys and line numbers, not content). None of those is
  something an edit could be based on, and treating them as if they were would let a later write clobber
  your edits believing they had already been read. Before `write_file`, `edit_file`,
  or `delete_file` touches a file, it re-checks the bytes on disk. If they changed since the server last
  saw them, the tool **refuses** with a message telling the agent to re-read first. Re-reading
  acknowledges your version and lets the next write through; passing `overrideExternalChanges: true`
  deliberately overwrites your on-disk changes.
- `status` reports an `externalChanges` list — files modified on disk directly rather than through the
  tools this session — so the agent can acknowledge your edits before building on them.
- Baselines reset after `project_sync` and `discard`, since those legitimately rewrite the working tree.

The guard is per session and in-memory; it complements git rather than replacing it (`diff` still shows
exactly what changed).

## Parallel sessions

One person can run several agent sessions on the same paper — one per section — each a separate server
process over the same clone. Name each with `WEB_LATEX_MCP_SESSION` (see
[Configuration](configuration.md#parallel-sessions)); the tools then behave as follows.

- **`commit` is session-scoped by default.** It commits only the edits _this_ session made, staging
  them directly rather than running `git add`, so a peer's half-written paragraph in the same file
  stays uncommitted on disk. The result carries `scope`, `session`, and `leftUncommitted` (what was
  deliberately not taken — a file can appear there even when the commit included part of it). Pass
  `scope: "all"` to commit the whole working tree instead, other sessions' work included. When this
  session tracks nothing of its own, an unscoped `commit` falls back to the whole tree only if no
  other live session shares the clone; with one it refuses and commits nothing, so taking a peer's
  work is always a `scope` you passed. "Tracks nothing" is judged when the call begins: a session
  whose last change the call's own refresh settles (undone by hand, or already in HEAD) is told there
  is nothing to commit, never widened to the whole tree.
- **`commit scope: "paths"` commits exactly the files you name.** For work that reached the clone
  without going through `edit_file` / `write_file` — a script's output, the client's own file tools —
  which no session owns, so a session-scoped commit cannot see it. It requires a non-empty `paths`,
  stages only those paths (a directory covers what is under it), and refuses a path a live session's
  shadow lists rather than taking that session's in-flight lines — `scope: "all"` remains the
  deliberate way to do that. Where `scope: "all"` + `paths` widens silently to the whole tree when the
  list is empty, `"paths"` cannot.
- **`status` says who owns what, and how fresh it is.** `sessionChanges` / `otherChanges` split the
  uncommitted files, `conflictedChanges` names files this session can no longer commit, and
  `activeSessions` lists the other sessions with whether they are live, the paths their shadow holds
  (`changes`, `null` when that session's index cannot be read), and their last write through this
  server (`lastWriteAt`). Edits a session makes outside the server leave no trace here. Sessions
  that have exited, have been quiet for hours, **and** whose shadow index records no changes are not
  listed individually — they are counted in
  `staleSessions`, because a record is deleted only on a clean shutdown and a killed agent process
  leaves one behind forever. That count says their index recorded nothing, not that they changed
  nothing: an empty index cannot be told apart from an index whose write failed, so a session that
  went quiet only recently stays listed — it may be the author of dirty lines in `otherChanges` that
  nothing else accounts for. A session whose index cannot be read is never counted there: unreadable
  is not "owns nothing", so it stays listed with `changes: null`. Nothing is deleted from disk —
  `status` takes no lock, and reaping a record while its session is still recording would destroy
  the ownership proof `commit scope: "paths"` and `push` refuse on. For the same reason `status`
  writes nothing to any session's records beyond its own heartbeat: it reports this session's
  changes as they stand on the current HEAD
  without persisting that view, which the next locked `commit`/`push`/`project_sync` does.
- **`push` waits for live peers, and says who is mid-edit.** A push has to rebase, and a rebase needs
  a clean tree — so it refuses while another live session exists and the tree holds work that is not
  this session's. The refusal attributes each such file: which live session's shadow owns it, that
  session's last write age and heartbeat age, and which files no live session owns (edited outside the
  server, or left by an exited session). A 30-second-old write means wait; a two-hour-old one is a
  judgement call, made with `commit scope: "all"` or `"paths"` deliberately. A session whose index
  cannot be read is treated as owning every listed file. A file this session edited is disputed
  too when a live peer's shadow also lists it (or a live peer's index cannot be read): the refusal
  says it carries this session's edits as well — land those with `commit` (default scope), then
  push without a `message` once the owner has committed, since a `message` commits the whole tree,
  the peer's lines included.
  Once past that peer guard, untracked files never block it, whoever left them. Modified tracked
  files that no live session owns are refused by name too, because git cannot rebase over them —
  resolve with `commit` (this session's edits by default, `scope: "paths"` for named files,
  `scope: "all"` for the whole tree), a `message` on push (which commits the whole tree), or
  `discard`. And an untracked file the incoming commit would add is refused by name, with the clone
  left intact; the refusal prescribes `commit scope: "paths"` with exactly those paths, so a peer's
  in-flight work is not swept up on the way to a proper conflict.
- **Same-line collisions are surfaced, never guessed.** If this session and someone else changed the
  same lines, the file is flagged and excluded from commits, and stays flagged. `commit`'s result
  lists every excluded file in `conflicted`; `unrecorded` (a subset of `conflicted`) separates out
  files excluded because this session's own record of its change failed rather than a collision — a
  distinction the result text also spells out when both kinds are present in the same commit. The two
  ways out are `commit scope: "all"` (take the working tree as it stands) or `discard` (give up this
  session's version). Taking it settles it — and if the working tree already matches HEAD for the file
  (a `push` with `message` committed it, or a hand revert), `scope: "all"` or `scope: "paths"` naming
  it settles the record without a commit: the result carries `committed: false` and the file under
  `settled`, instead of refusing with nothing to commit.
- **Ignored files are never committed, by any scope.** A session commit stages from the session's
  shadow rather than through `git add`, which used to let a file git ignores (`.gitignore`,
  `.git/info/exclude` — the local note `summarize-paper` keeps out of git that way) into a commit and
  a push. `commit` now asks git which of the session's files are ignored, skips them, lists them under
  `ignored`, and drops them from the session's record; a tracked file that happens to match an
  ignore pattern still commits, as it would under `git add`. "Tracked" follows the scope: the
  session scope and `scope: "paths"` reset the index to HEAD before staging, so there it means
  tracked at HEAD (a hand `git rm --cached` changes nothing); `scope: "all"` with `paths` stages
  over the index as it stands, so there it means tracked in the index.

Mutating operations are serialised across processes with a lock file, so two servers never rewrite the
clone's index at once. Three read-only tools take that same lock — `render_pages`, `pdf_geometry` and `extract_text` —
because they read the temp build dir that a peer's `compile` can rewrite mid-read; any of them can therefore
wait on, or time out against, a peer holding it. The model, and what it deliberately does not do, is in [Parallel sessions on one
clone](CONCURRENCY.md#parallel-sessions-on-one-clone).

## Reviewing a whole session

`diff` with no `ref` shows uncommitted work — which goes blank the moment you commit, and the workflow
encourages committing several times in a session. Pass `ref` to diff the working tree against a commit
instead:

- `ref: "HEAD~3"` — everything since three commits ago, uncommitted edits included.
- `ref: "<sha>"` — since a commit you noted at the start of the session (`commit` returns its sha).
- `ref: "origin/master"` — what this branch has that the remote does not. (`push` reports the other
  direction, `remoteCommits`, and `status` reports `aheadCommits`.)
- `ref: "HEAD~3..HEAD~1"` — a two-dot range, when you want two commits compared and not the working tree.
- `ref: "<hash>~1..<hash>"` — one commit's full diff, e.g. a remote "Update on Overleaf." commit reported
  by `push`'s `rebasedOver` or `status`'s `behindCommits`, each of which now lists the commit's files with
  line counts.

`path` still narrows it to one file. `ref` and `staged` are contradictory and are rejected together
rather than one silently winning, and an unresolvable ref is reported by name instead of surfacing a raw
git error.

**On a shared clone this is not session-scoped.** `commit` takes only your own edits, but the history a
ref reaches into is everyone's — so `diff` against `HEAD~3` on a clone with several sessions shows peers'
commits alongside yours. It answers _what changed in this file_, not _what did I change_. For the latter,
diff against the sha your own last `commit` returned, or use `status`, whose `sessionChanges` /
`otherChanges` split is session-aware.

## Undoing a commit

`discard` reverts _uncommitted_ changes to HEAD — it cannot reach past it. To walk back a change that
has already been committed (and possibly pushed), use `revert`:

```
revert(commits: ["<sha>"], confirm: true, expectRef: "<sha>~1")
```

It runs `git revert --no-commit` and then unstages, so the undo lands **in the working tree only** —
review it with `diff`, then land it with `commit`. Nothing is committed for you, deliberately: it is
the same two-step separation `commit` and `push` already enforce, and it leaves the revert's message
in your hands. (There is no `commit: true` shortcut for that reason.)

**`matchesRef` is the point of the tool.** Pass `expectRef` — normally the commit before the one you
are reverting — and the result tells you whether the reverted files now equal it. That is the
difference between "I ran a revert" and "the revert is exact", and it is not something `diff` can
answer: `diff` returns a unified diff for a human to read, not an assertion you can branch on. The
comparison covers the **reverted paths only**, so a collaborating session's unrelated dirty file
cannot make an exact revert report `false`; when it _is_ `false`, `mismatchedFiles` names what
differs and by how much, so the answer is actionable.

**What it refuses, before writing anything.** A merge commit (it takes no mainline parameter — revert
it with your own git); a path that is a symlink on either side or that lies under a linked directory
(a revert writing through a link would write outside the project, so it refuses rather than follows);
a `.bib` bibliography unless you pass `confirmBibEdit: true`, as for `write_file` and `edit_file`; and
a touched file with uncommitted changes — which is what keeps a revert off another session's
in-flight work, and what lets the abort below be exact. Commit or discard those first.

It also refuses while **anything is staged anywhere in the clone**, which looks stricter than it is.
Aborting a conflicted revert means `git revert --abort`, and that resets the _whole_ index: a
collaborator's `git add`ed file on a path the revert never touches would come back at HEAD with its
staged work gone. The check has to happen before the revert starts, since by the time a conflict is
known that loss is already unavoidable. Commit the staged work, or unstage it with `git reset`.

**A conflicting revert aborts.** If the change has been written over since, the revert stops and puts
the clone back exactly as it was: no `<<<<<<<` markers anywhere, nothing partly applied, and any
unrelated uncommitted work untouched. You get `status: "conflict"` with `conflictPaths` and the two
refs to read each side from — `read_file(path, ref)` with `oursRef` for what is there now and
`theirsRef` for what the revert wanted to restore. That is deliberately lighter than `push`'s
conflict payload: because the abort loses nothing and both sides stay readable at a ref, there is no
content to return and nothing that needs budgeting.

**On a shared clone.** The reverted lines become _your_ session's changes — a following `commit` with
its default session scope lands exactly the revert. Any other session's record of those same files is
settled at the same time, so a peer cannot later commit its pre-revert copy over your undo.

## Reviewable, safe pushes

`commit` and `push` are separate, and nothing pushes automatically. Review with `status` / `diff`,
`commit` locally, then `push` with `confirm: true`. Because people may also be editing in the Overleaf
web editor, `push` is **safe by default**: it `pull --rebase`s onto the latest remote (immediately before
pushing) and **never force-pushes**. A rebase conflict means the agent and a human touched the same lines —
`push` aborts the rebase and returns `status: "conflict"` — a per-file 3-way payload: each conflicted
file's `base`/`ours`/`theirs` plus a marker `hunks` view, and top-level `conflictPaths` (every conflicted
path, never capped), `remoteHead`, `mergeBase`, and `remoteCommits`. (You can read any side directly with
`read_file(path, ref)` — `ref` takes `remoteHead`/`mergeBase` or any commit sha.) By default
(`conflictDetail: "auto"`) the per-file payload is **budgeted** to fit in one tool result: `hunks` are
allocated first (least recoverable once the rebase aborts), then `base`/`ours`/`theirs`, each capped
individually — a part that doesn't fit comes back `null` with a matching `elided` entry (its true size and
a `read_file(path, ref)` pointer to fetch it in full; an elided `hunks` block has no `ref` of its own —
it carries its hunk `count` and the first 20 line `spans`; reconstruct it from the fetched sides) — and a `null` with **no** `elided` entry still means the ordinary
thing, absent on that side (added/deleted). Past 20 conflicted files the rest get no per-file detail at
all, though they remain fully named in `conflictPaths`. `conflictTruncated` is true whenever any of that
fired. Pass `conflictDetail: "full"` for the old, uncapped behavior — every side of every file in full,
no file limit, every remote commit — when you want the complete payload and can take the size. By default
`remoteCommits` is capped too (20 commits of 5 files each, `remoteCommitsOmitted` / per-commit `filesOmitted`
saying what was cut); `status.behindCommits` lists them all, since the clone is back at its pre-push state. It
never auto-merges. To resolve, retry `push` with a `resolutions` array — the full merged content for each
conflicted file (`.bib` files need `confirmBibEdit: true`); the set is validated (missing/extra files are
named; a path that is a symlink on our or their side of the conflict is refused outright, since content
cannot resolve a link — resolve that one by hand and push again; a link both sides already replaced with
a file is an ordinary content conflict and resolves normally), an optional `expectedRemoteHead` refuses the push if the remote moved again (a commit SHA — the
`remoteHead` the conflict reported, abbreviated to no fewer than 4 hex characters if you like; a ref
name such as `origin/master` is refused, since it pins nothing), and success returns `pushedSha`. If the remote instead just keeps moving — a collaborator's
push landing in the gap between fetch and push — the pull-rebase is retried automatically (up to 3
rounds); losing every round returns `status: "remote-moved"` with nothing pushed and the clone intact —
re-run `push`. **That retry does not apply when `expectedRemoteHead` was given**: pinning it means you
asked to be refused rather than have your merge silently rebased over a second remote move, so it is one
round only — a lost race is reported straight away as `status: "remote-moved"`, nothing pushed. The
(budgeted, by default) conflict payload is delivered in the result **text** too
(not only `structuredContent`), so a client that drops structured fields can still resolve. A successful
`direct` push also reports `rebasedOver` — the remote commits that landed underneath your change. For
larger edits, `mode: "branch"` commits to a local review branch and returns its diff, landing it only on
`approve: true`. See [`CONCURRENCY.md`](CONCURRENCY.md) for the full model.

## Opening the Web UI

`open_ui` bridges desktop MCP clients (Claude Desktop, Antigravity, Mistral Vibe) into the full
[Web UI](ui.md) on the active workspace:

- **`project`** (optional) — registered project id to deep-link to (`#paper/<id>`). Defaults to the
  active default project when one is set.
- **`open`** (optional, default `true`) — open the returned URL in the default browser. Pass `false`
  to return the URL without launching a browser.

If a `web-latex-mcp ui` process is already running on the workspace, `open_ui` reuses it
(`started: false`); otherwise it spawns one in the background with `--no-open --to <workspace>`
(`started: true`). It returns `{ url, started, opened, project? }`, where `url` is the loopback
`http://127.0.0.1:<port>/?token=<token>` address (with `#paper/<id>` when a project was resolved).
