# AGENTS.md

Guidance for coding agents in this repository. Rules here are terse on purpose; the _why_ for each lives
in the JSDoc of the file named, and the tests named pin it. Keep every rule — a rule that reads as
over-cautious is usually the fix for a real bug.

## What this is

An MCP server (stdio) that lets an MCP client read, edit, compile and commit LaTeX in a git-hosted
project (Overleaf, GitHub, any remote) — or compile and edit a plain local directory in place. It keeps
local clones, compiles with `latexmk` (or tectonic), and pushes back to the default branch. User-facing
docs: [README.md](README.md) (landing), [docs/configuration.md](docs/configuration.md) (env vars),
[docs/tools.md](docs/tools.md), [docs/ui.md](docs/ui.md), [docs/iphone.md](docs/iphone.md),
[docs/install/](docs/install/README.md),
[docs/CONCURRENCY.md](docs/CONCURRENCY.md).

## Commands

```bash
npm run build        # tsc -p tsconfig.build.json -> dist/ (excludes tests)
npm run dev          # run from source via tsx (src/index.ts)
npm run typecheck    # tsc --noEmit (src AND test)
npm run lint         # eslint
npm run format       # prettier --write   (format:check for CI)
npm test             # vitest: unit + integration (TeX smokes auto-skip)
npm run test:smoke   # test/smoke/** only (real latexmk; needs TeX)

npx vitest run test/unit/logParser.test.ts
npx vitest run -t "refuses to push while a live peer has uncommitted work"
```

Local gate before work is done: `typecheck` + `lint` + `format:check` + `test`.

## Git workflow

- Before committing: `git fetch origin && git rebase origin/dev` (or merge), resolve conflicts, re-run
  the gate. Commit/push only when the user asks.
- `dev` is the integration branch, and work may be **committed and pushed straight to `dev`** (no PR
  needed; the local dev build the sessions run follows it). Keep `CHANGELOG.md`'s `[Unreleased]`
  section updated in the same commit, and run the full gate before pushing: CI runs on every push to
  `dev` but no longer blocks it. Never force-push `dev`. A PR into `dev` is still fine for larger work,
  and its CHANGELOG check (`.github/workflows/changelog.yml`) still applies.
- `main` is release; a guard workflow rejects PRs into `main` from anything but `dev`
  (`.github/workflows/only-dev-into-main.yml`).

## Architecture

**Thin tool layer over a testable service core.** Tools do schema validation + response formatting;
logic lives in services, unit-testable without an MCP client.

- `src/proxy/*` — the default `web-latex-mcp` (no command): `runProxy` finds the daemon
  (`findDaemon`: pid + `/health` with token and nonce), applies `decideBuild` (build id = version +
  entry + mtime), auto-starts one (`autostartDaemon`, detached, env from `daemonSpawnEnv`: **no
  token or per-connection variable**), and relays stdio ↔ HTTP (`runRelay`, never parses payloads;
  replays `initialize` after a loss, giving up only on a loss within `RESTART_AGAIN_MS` of the last
  restart; watches stdin `end` itself). Every request carries the
  proxy's random connection id (`HEADER_CONNECTION`), and the relay holds `GET /hold` open and sends
  a connection `DELETE` on its way out: that is how a 2026-07-28 client, which has no session id,
  keeps one session on the daemon. **A hold is never silent**: `fetch` drops a body silent for 5
  minutes, so the daemon writes a newline every `DEFAULT_HOLD_KEEP_ALIVE_MS` (15 s), and the relay
  re-opens a dropped hold while the same daemon answers (backoff from `HOLD_RETRY_MS`). Unreachable daemon → `runStandalone` (`src/standalone.ts`) with
  `daemonUnavailable`. `--standalone` / `WEB_LATEX_MCP_STANDALONE=1` skip the proxy.
- `src/daemon/*` — `web-latex-mcp serve` (`startDaemon`): Streamable HTTP on `127.0.0.1`, one
  `SessionScope` + `McpServer` + transport per MCP session over one `createSharedServices`.
  `guardRequest` (bearer in constant time, exact `Host`, any `Origin` refused) runs on **every**
  request, `/health` included. The credential portal runs `browserRequestRefusal`
  (`src/lib/loopbackHost.ts`) first in its handler: `Host` names the listener, and a non-GET/HEAD
  `Origin` must be the listener's own. The viewer keeps `ViewerService.admits` (any port, below). `daemon.lock` (via `withFileLock`) held for the daemon's life;
  `daemon.json` `0600` in a `0700` `.daemon/`, removed only by the daemon that wrote it. A closing
  session leaves the routing map first, drains running calls, then closes its scope. Per-connection
  headers are parsed in `sessionHeaders.ts` and refuse rather than rewrite. Guides load per session
  (`loadSessionGuides`). **Two eras** (#288): a 2025 session is keyed by `Mcp-Session-Id` and served by
  one transport; a POST whose `_meta` envelope claims 2026-07-28 (`isModernMessage`) goes to
  `serveModern`, keyed by the connection id — `openModern` builds the scope as `openSession` does,
  served by `createMcpHandler` (a server per request, one handler per output shape). Such a session
  never idles while a `/hold` is open, closes on the connection `DELETE`, and reopens under the same
  id (`connectionSessionIds`). No connection id → a 400 the client falls back from. **A probe opens
  no session**: `server/discover` on a connection without one is answered from a throwaway scope
  (`serveDiscover`), since the SDK's stdio client probes through a sibling process it kills (no
  `DELETE` on Windows) and Claude Code may probe beside an `initialize`; a probe's session held the
  requested name, and the real one became `<name>-2`.
  **A companion** (`HEADER_COMPANION_OF`, `SessionOptions.companion`) runs under another session's id
  without holding it: its writes go to that session's shadow and record, its `FileService` baselines
  stay its own. The last of a session and its companions to close retracts the record. A connection
  with `HEADER_YIELDS` (the web UI's own) does not hold off a replacement a newer build asked for,
  unless a comment is open (comments live in the process).
- `src/index.ts` — bootstrap: runs a CLI command and exits when given one (`src/cli.ts`), else the
  proxy, else (daemon unreachable, or `--standalone`) `src/standalone.ts`, the stdio server itself:
  resolves auth (may hit the Keychain), builds the context and serves stdio through `serveStdio`
  (both eras; its factory may run once more than it keeps — the discarded `server/discover` probe —
  so it builds a server and nothing else). Both the standalone server and `serve` set
  `GIT_TERMINAL_PROMPT=0` when unset.
- `src/server.ts` — `createServer(ctx)` registers every tool. **Add a new tool here.**
- `src/context.ts` — `AppContext` dependency bag (`projectManager`, `git`, `files`, `compiler`,
  `references`, `shadows`, `sessions`, `shelves`, `credentials`, `pdfRenderer`, `viewer`, …), built
  as `createSharedServices` (one per process) + `createSessionContext` (one per session; stdio runs
  one, `createContext` is both). **Per session, never shared:** `ProjectManager` (over the shared
  `ProjectLocks` mutex table), `FileService` (baselines are "what this session saw"), session
  registry, shadows, shelves, and the credential overlay (`CredentialResolver.withOverlay`, memory
  only, scrubbed by that scope's `allSecrets`). `sharedServices.test.ts` pins it.
- `src/tools/*` — one file per tool: zod `inputSchema`/`outputSchema` + a handler calling services.
- `src/prompts/skills.ts` — exposes each `.claude/skills/*/SKILL.md` (loaded by `src/lib/skills.ts`) as
  an MCP prompt. Adding a skill directory needs no code.
- `.claude-plugin/plugin.json` — points at `.claude/skills` whole but lists shipped **commands and
  agents file by file**, since those dirs also hold dev tooling (`/pr-review` and its `pr-reviewer`
  agent). `test/unit/pluginManifest.test.ts` holds each file to
  exactly one of the manifest or its `DEV` list. **Every shipped agent has a `tools:` line** (without
  one it inherits every session tool) and names every server tool in **both** forms,
  `mcp__web-latex-mcp__<tool>` and `mcp__plugin_web-latex-mcp_web-latex-mcp__<tool>` (Claude Code drops
  unresolved entries silently). `reviewAgents.test.ts` checks the read-only allowlists under both
  prefixes and pins `formatter`'s list (read-only tools + `write_file`, `edit_file`).
- `src/services/*` — `ProjectManager` (id→dir, per-project mutex + cross-process lock, runtime
  registration), `GitService` (simple-git wrapper), `FileService` (sandboxed fs), `LatexmkCompiler`
  (implements `LatexCompiler`), `ReferenceResolver` over `CrossrefService`/`OpenAlexService`/
  `DataCiteService` (injectable `fetch`), `ArxivService` (separate `search_arxiv` author-verification
  stream), `SessionRegistry` + `ShadowStore` (parallel sessions),
  `ShelfStore`, `ProjectRegistry` (`<workspace>/registry.json`), `logParser`, `auth`.

**Two kinds of project** (`ProjectConfig` union, `src/types.ts`): **git** (`gitUrl`, cloned under the
workspace; `mode` optional so old entries parse) or **local** (`mode: 'local'`, `path`, used in place).
`projectPath` returns either dir; `requireProjectDir` requires `.git` for git projects, existence for
local. Git-backed tools call `ctx.projectManager.requireGitProject(id, action)` **first**, refusing a
local project. Helpers: `src/lib/projectMode.ts`.

**Workspace** (`WEB_LATEX_MCP_WORKSPACE`): one dir per git project id, plus `registry.json` and
`.sessions/`. Unset → `~/.web-latex-mcp/projects` wherever the client launched (`resolveWorkspace`,
`src/config.ts`) — one registry for every project, the precondition for one shared server
(`docs/design/shared-server.md`). Any value is a path; the retired `cwd` (old workspace-local mode,
`<launch-dir>/.web_latex_mcp`) throws `cwdSentinelRefusal`. A leftover `<cwd>/.web_latex_mcp` that still
registers projects is `config.legacyWorkspaceRoot` (injectable `findLegacyWorkspace`), named with its
`migrateWorkspaceCommand` (`src/lib/workspaceNote.ts`; adds `--to` when the workspace is not the
default) by `list_projects` (every call), `server_info` (counted per call) and stderr.

**CLI commands** (`src/cli.ts`; no argument, or one starting with `-` other than `--help`, starts the
server as before):

- `migrate-workspace <from> [--to]` (`src/services/workspaceMigration.ts`): moves clones, `<id>.pdf`,
  `<id>_arXiv.zip`, `.sessions/<id>/`, and adds registry entries verbatim (`importRegistryEntries`:
  adds, never replaces). **Every refusal before the first move**: taken name/id, case alias, two local
  projects on one dir, an unregistered `<to>/<id>` a git entry would adopt, a live session or held
  `project.lock` in either workspace, unreadable registry, `from`/`to` one folder or nested (by
  `dev:ino` of each path and ancestors, never spelling), `from` not a workspace or holding foreign
  entries (OS litter left behind). Re-runnable: `.migration-plan.json` in `from` vouches for entries it
  moved, a re-run into another folder than the plan's is refused, an entry equal apart from `default`
  counts as migrated. Rename else (EXDEV) copy to `.migrating-…`, compare mode + streamed SHA-256,
  rename into place, set the source aside (`.migrated-…`), delete; a killed run's leftovers are
  cleared. Old registry retired last (`registry.json.migrated`).
- `import-env-projects [--to]` (`src/services/envProjectImport.ts`): registers `WEB_LATEX_MCP_PROJECTS`
  via `registerAndPersist` (every registration guard); never overwrites a differing entry, an entry it
  cannot parse, or its case alias (judged on the raw file).

**PDF location.** Builds live under a per-user temp build root. `compile` also copies the PDF
(gated on `config.surfacePdf`, always set by `loadConfig`) to `<workspace>/<id>.pdf` (`src/lib/pdfSurface.ts`) — a user convenience, **never a tool
source**: it holds whichever root compiled last. `render_pages`/`extract_text`/`pdf_geometry` read
`rootFile`'s own build PDF (`locateRootPdf`, `src/lib/pdfLocate.ts`), falling back to the surfaced copy
only when no root was named (call or registration) and no `.aux` is read. Root resolution is one
function, `resolveRootFile` (`src/lib/rootFile.ts`: call → registered → detected) for compile, PDF tools
and viewer. The viewer (`locateViewerPdf`) never treats its root as named, so it falls back to the
surfaced copy even for a registered root with no build (`compile`'s hint says `surfaced-copy`); there
`synctexPdf` is `null` and comments keep no source location.

**Registration freshness.**

- Read the registered root via `ProjectManager.registeredRootFile`, never `getProjectConfig(id).rootFile`:
  for a non-env project (`ServerConfig.envProjectIds`) it reads the registry's current entry when it
  names the same location, so a peer's re-registration applies without restart. One sync
  `registry.json` read per call (incl. viewer `/version` polls) is accepted; `upsert` writes
  temp-file+rename, so reads need no lock; a failed read falls back to in-process.
- Other fields keep the in-process snapshot **except at remote operations**: `project_sync` (no
  `gitUrl`), `push`, `reset_to_remote` first call `ProjectManager.refreshedGitConfig`, adopting the
  registry's git entry wholesale — never for an env id, a session-pinned id, an id held locally as a
  local project; fall back to the snapshot on no/local entry, unusable id or a throwing read.
- **A registration pins only when it differs from the registry entry** (`registryHolds`/
  `sameRegistration`, `src/lib/registrationChange.ts`: stripped `gitUrl`, `branch`, `tokenEnv`,
  `username`). A restatement pins nothing and clears an earlier pin; a throwing registry read pins.
  `registerAndPersist` un-pins after upsert. `project_sync { gitUrl }` naming the registry's URL is
  planned from the registry entry (`syncRegistrationBase`, `src/lib/syncRegistration.ts`; env ids
  excepted); its dropped-fields note is still judged against the local `held`.
- **Refresh runs twice**: before the lock, and inside `runExclusive` before `reconcileOrigin` as
  `assertRegistrationUnchanged(cfg)` — a `gitUrl`/`tokenEnv`/`username` change while waiting is refused
  (`registrationChangeMessage`, redacted, quoted; nothing fetched/pushed), never reconciled back.

## Conventions that aren't obvious

### Protocol and output

- **stdout is JSON-RPC.** Never `console.log`; log to stderr. Worker threads too: `search_files`' worker
  is created with `stdout: true, stderr: true` and forwards both to stderr (`src/lib/searchWorker.ts`).
- **Quote and escape every user/document-supplied value in a message.** Ids via `quoteId`/`listIds`
  (`src/lib/projectId.ts`, `escapeInvisibleChars` → `\u{…}`); rejected env values via `quoteEnvValue`
  (`src/config.ts`, cut at 120 chars with true length) for `WEB_LATEX_MCP_COMPILER`, `_VIEWER_TARGET`,
  `_VIEWER_PORT`, `_WRITING_GUIDE_EXTRA`, `_REFERENCE_SOURCE`, `_REWRITE_MODE`, `_CONTACT_EMAIL`,
  `_INSTALL_KIND`, `_CALL_LOG`; the session recorder's stderr paths likewise. Never a bare template literal.
- **Tool return shape.** `structuredContent` must be a fresh object literal (`{ ...result }`). Every
  catch uses `errorResult(err, ctx.credentials.allSecrets())` (`src/lib/errors.ts`).
- **MCP SDK v2** (`@modelcontextprotocol/server`, `/client`, `/node`); v1 imports are lint-refused (v1
  is still installed for the Agent SDK). Tool schemas and output are shaped **at registration**
  (`installSchemaShaping`, `src/lib/outputSchemaCompat.ts`, first wrapper in `createServer`):
  `dialectFree` drops the 2020-12 `$schema` stamp for every client, and `stripOutputSchema` (Claude
  Desktop, `claude-ai`; `WEB_LATEX_MCP_NO_OUTPUT_SCHEMA`) builds a server with no `outputSchema` and no
  `structuredContent`. The client is read where each entry builds its server (`clientNameIn`: stdio's
  opening message via `watchInbound`, a daemon session's `initialize`, a 2026 request's envelope).
  Never wrap a transport's `send`: v2's entries own their transports.
- **Every key in `structuredContent` must be declared in `outputSchema`.** The server strips/ignores
  undeclared keys, but the SDK client validates with `additionalProperties: false` and returns
  `-32602` with **no result** (this broke `list_references` and `shelve`). Tests must assert off a
  `listTools()` round trip (the v2 client compiles each validator on the first `callTool` against the
  cached `listTools()` entry, so a client that never lists validates nothing) and audit the whole payload
  with `expectNoUndeclaredKeys` (`test/helpers/outputSchema.ts`, judged on wire form). Adding a budget
  counter is the change most likely to break a tool.
- **Nothing keyed by a document/user-supplied name is a plain object** (paths, BibTeX types, hosts,
  ids hit `constructor`/`__proto__`). Use `Object.create(null)` (`entryMap`, `parseFields`/
  `emptyFieldMap`, `nullProtoRecord`, `kept` in `referenceFieldsBudget.ts`) or `Map`, and `Object.hasOwn`
  (`hostDefaults`, `src/services/auth.ts`). On-disk JSON stays plain. Pinned by
  `protoKeyedMaps.test.ts`, `shadowStoreProtoKeys.test.ts`, `protoNamedFiles.test.ts`.

### Project ids

- **An id is a directory name and validated as one** (`projectIdProblem`, `src/lib/projectId.ts`; applied
  by `registerProject`, `readProjectRegistry`, `loadConfig`). Refuse only what is unsafe as one dir
  entry — Unicode, spaces, punctuation are fine (`thèse`, `My Thesis`, `論文`). Refused: separators,
  `: < > " | ? *`, backtick, control/bidi/unpaired-surrogate, invisible (`\p{Cf}`/default-ignorable,
  except in-word ZWNJ/ZWJ — `isJoinerInWord`), line/paragraph separators, non-U+0020 spaces, leading
  combining mark, non-NFC (named, **never normalised**), leading `.`/`-`, leading/trailing whitespace,
  trailing `.`, `~`+digit (8.3 names), `__proto__`/`constructor`/`prototype`, >64 chars or >246 UTF-8
  bytes; and under the generous fold `projectIdFold`: Windows device names, `registry.json`,
  `registry.json.*`, `*.pdf`. A **new** id folding onto a known one is refused (`assertIdUnaliased`), as
  is a second id for a claimed directory (`assertDirUnclaimed`); updates never are.
- **An existing invalid id is skipped, never fatal** (`ServerConfig.skippedProjects`,
  `ProjectRegistryStore.skipped`); a call naming it (incl. via `WEB_LATEX_MCP_DEFAULT_PROJECT`) gets
  `describeSkippedProject` (key, `<workspace>/<old id>`, `.sessions/<old id>/`). `childPathInside`
  refuses non-single-segment names at every join (`projectPath`, `sessionStateDir`, `sessionDir`).
- **The registry is judged per entry** (`src/services/projectRegistry.ts`): unusable entries are written
  back verbatim; an empty file is an empty registry; an unparseable/unreadable one is **refused** by
  `upsert`, never overwritten.

### Locking

- **Mutating tools run inside `ctx.projectManager.runExclusive(id, …)`**: write/edit/delete/add_asset/
  commit/push/discard/revert/reset_to_remote/project_sync/add_citation/shelve/unshelve/
  set_rewrite_mode, `register_project`'s clone branch, and `compile` (rewrites the build dir). Read-only
  tools don't — except `render_pages`, `pdf_geometry`, `extract_text`, which read a build dir a peer's
  `compile` rewrites. That is the only reason a reader locks; such a tool's description must say it can
  wait/time out on a peer and creates `<workspace>/.sessions/<id>/`.
- `runExclusive` = in-process mutex + lock file (`src/lib/fileLock.ts`,
  `<workspace>/.sessions/<id>/project.lock`, outside the clone so `project_sync` locks before a first
  clone). It calls `assertValidProjectId` first. Peer-refusal logic for `push`/`project_sync`
  (`guardPeerWork`, `enrichPullRefusal`) lives in `src/lib/peerRefusal.ts`.
- **Lock-file removal is ownership-checked.** Each record has a random `token` (legacy: hash of bytes).
  Every release/reclaim first takes an exclusive removal marker `<lock>.rm-<identity>.<gen>` (only its
  creator removes it; a dead one is stepped past to `gen+1`), re-reads, and removes by
  **rename-then-verify** (`removeRecord`: rename to `<lock>.gone-<pid>-<token>`, re-read, on mismatch
  put back with `link`, never rename). Release removes only its own record (`stillOurs`). `.rm-*`/
  `.gone-*` litter is harmless and left.
- **Abandonment (`isAbandoned`), in order:** same `processNonce`+pid+`threadId` → live iff `heldTokens`
  has the token (added before file creation); same pid, other nonce → heartbeat vs `OWN_PID_STALE_MS`
  (15 s); dead pid → abandoned; live pid → abandoned only when the **same unchanged record is seen stale
  twice ≥ `STALE_CONFIRM_MS` (10 s) apart** on a monotonic clock (`staleAcrossSightings`; laptop sleep).
  `HEARTBEAT_MS` 5 s. **Limit: one host, one pid namespace**; all servers on a workspace must run this
  version. `LockTimeoutError` (30 s) names the holder and the remedy (delete the file if no server runs).
- Windows: contended renames retried (`renameWithRetry`); `writeAtomic` (`sessionRegistry.ts`) uses a
  per-process counter in temp names.

### Parallel sessions, shadows and commit

- **Sessions share a clone; commits don't.** A session is an MCP connection — one scope in the shared server, or one `--standalone` process; `WEB_LATEX_MCP_SESSION` (the proxy's `X-Web-Latex-Mcp-Session`) names it (`parseSessionId`;
  `RESERVED_SESSION_IDS` refuses `shelves`, `project.lock`, `rewrite-mode.json`,
  `compile-defaults.json`, `citation-profile.json` — add any new
  project-level entry under `.sessions/<id>/` there by hand). State lives in
  `<workspace>/.sessions/<projectId>/` (`src/lib/sessionPaths.ts`). **Guarantee: a commit contains one
  session's lines and nobody else's.**
- `ShadowStore` keeps per touched file `HEAD + this session's edits`, fed by
  `FileService.setMutationRecorder` (`context.ts`) with the working tree **either side** of each write,
  three-way merged — never the file the model read. `commit` stages shadows via
  `GitService.commitContents` (`read-tree --reset HEAD` + `hash-object` + `update-index`, never
  `git add`). Local projects are skipped.
- After HEAD moves: `refresh(id, dir)` carries shadows forward. Whole-tree rewrites (`discard`,
  `reset_to_remote`) → `clearAll`; path-limited (`discard` with paths, `revert`, `shelve`, `unshelve`) →
  `settleAll`.
- **`refresh` persists and runs only under `runExclusive`.** `status` (lock-free) uses
  `refreshedChanges`, which shares `judge()`/`judgeEntry()` and persists nothing (only its heartbeat).
  In-process, every index RMW (`record`, `markUnrecorded`, `refresh`, `refreshedChanges`, `settle`,
  `settleAll`, `clear`, `clearAll`) is chained through module-level `withIndexLock` keyed by session dir.
  `refresh` settles an entry whose shadow equals an unmoved HEAD (raw bytes; deleted ⇔ absent).
  Entry maps are null-prototype (`entryMap()`; `readIndexAt` copies key by key).
- **Flags.** A same-line collision sets `conflicted`, and it **stays** (base is stale). `incomplete`
  (always with `conflicted`) marks a shadow missing a write: record-time collision (`merge3` conflict or
  binary `before` ≠ shadow) or any byte-changing write to a conflicted entry. `judgeEntry` skips
  `unrecorded`/`incomplete` first — refresh never advances, settles or re-judges them; only
  `settle`/`clear`/`settleAll`/`clearAll` end them. `isFlagged` =
  `conflicted || unrecorded || incomplete` (what `changes()`/`peerEntries()` report). A refresh-found conflict may clear on a HEAD
  move. **Memo:** `refresh` resolves HEAD once (`GitService.headSha`) and skips a conflicted entry whose
  `conflictHead` equals it; only locked `refresh` writes the memo (side deleted, binary, `merge3`
  conflict), `record` only deletes it; a memo never clears a flag (a stale one after an un-committed
  `.gitattributes` edit is accepted).
- Shadows are **bytes**; anything ever non-text (`add_asset`, `writeBytes`) is stickily `binary` and
  **never merged**.
- **Equality of HEAD/shadow/tree goes through the clean filter** (`GitService.cleanBlobId` as the store's
  `cleanHash`), since `commitContents` writes filtered blobs.
- **A recorder failure marks the path** (`markUnrecorded`, `src/lib/mutationRecorder.ts`): the write
  succeeds, the entry becomes `conflicted`+`unrecorded`; peers' `scope: "paths"` refuses it, our own
  commit excludes it.
- **`scope: "paths"`** is the one widening: `git add` of named paths (index reset to HEAD first). It
  refuses any path a **live** peer's shadow lists, and refuses outright when a live peer's index is
  unreadable (`peerEntries` → `null` means unreadable, never "owns nothing").
- **Taking the tree settles what it took**: after `"all"`/`"paths"`, entries under the given paths are
  settled (`settle`/`clear` by `coversPath`) whether or not git staged them. If git has nothing to stage
  for a request covering tracked entries, `commit` settles them and returns `committed: false` with
  `settled` (`settleNothingToCommit`); a request covering nothing tracked still refuses. Naming an
  already-settled path under `"paths"` → `Nothing to commit at: …`.
- **Session commits skip git-ignored paths** (`GitService.ignoredPaths`, once per commit; reported as
  `ignored`, settled). A failing `check-ignore` throws — never read as "nothing ignored". A pathspec
  beyond a symlink → `PathBeyondSymlinkError` (path rebuilt per requested path from git's quoted form;
  points at `discard`). "Tracked" is judged where staging will look: against HEAD (`--no-index` minus
  `ls-tree HEAD`) for `commitContents` and `"paths"`; against the live index for `"all"` with `paths`.
- **`"all"` + `paths` commits only what its paths cover**: list staged names
  (`diff --cached --no-renames --name-only -z`), keep `coversPath` hits, then
  `git commit --only --pathspec-from-file=- --pathspec-file-nul`. Hence **git ≥ 2.25**
  (`MIN_GIT_VERSION`, `src/services/doctor.ts`: older `fail`, unreadable `warn`).
- **`core.ignorecase` folding.** When set (`GitService.isCaseInsensitive`, the clone's config — never the
  filesystem), every by-name lookup folds ASCII case exact-first, like `git add`: ignore filter (both
  bases), `readAtRef`/`readAtRefBytes`, `showAtRef`, `commitContents` (stages under HEAD's spelling),
  `GitService.commit` with paths. `src/lib/caseFold.ts` holds `foldCase` and `canonicalNames`
  (`resolve` also folds the longest tracked dir prefix). Lib functions stay pure — `coversPath`/
  `peerOwnership`/`attributePeers`/`ShadowStore.settle` take an optional `fold`; `commit`, `push`,
  `status` pass it. `ShadowStore.record` folds a new key onto an existing case-variant entry.
  `commitContents` refuses an index spelling one file two ways (remedy: `scope: "paths"`, never
  discard).
- **`commitContents` refuses before any index write**: builds `plan[]` (mode, still-a-link `lstat`,
  `100644` typechange) for every file, then applies. Mode 120000 content is refused unless `lstat` is a
  regular file or ENOENT (fail closed); a link replaced by a file stages as `100644`.
- **Default scope never widens past a live peer** (`resolveCommitScope`, `src/lib/commitScope.ts`):
  tracks a change → `"session"`; none, no live peer → `"all"`; none, **any** live peer → refuse, naming
  peers and both explicit routes. Decided from `trackedAtStart` (`hasChanges` before the opening
  refresh); tracked-then-nothing-left → `Nothing to commit: this session's changes are already at HEAD`
  (no `"all"` suggestion).
- `commit`'s `files`/`leftUncommitted` are budgeted (`src/lib/commitBudget.ts`, `filesOmitted`/
  `leftUncommittedOmitted`); `filesChanged` and `+added -removed` total everything. A `./` prefix names
  the same entry under every scope.
- **A file both this session and a live peer edited is the peer's too** (`disputedPaths`,
  `peerRefusal.ts`): disputed when not ours, or ours and a live peer lists it, or ours and any live
  peer's index is unreadable (`sharedUnconfirmed`). Untracked files count. Advice (`sharedAdvice`):
  session-scoped `commit`, then `push` without `message`.

### revert, shelve, status

- **`revert` settles touched paths in every session (`settleAll`, folded), then `record`s them into
  this session** — not `clearAll` (dropping unrelated peer records lets `"paths"` take their lines), and
  settling across all sessions is what stops a peer's stale shadow re-installing reverted lines.
  `before` is HEAD's bytes, exact because the preflight refuses unless every touched path equals HEAD —
  **absent included**: `dirtyAmong` (`GitService`) `lstat`s every touched path HEAD doesn't track
  (ancestors too; any other error = dirty) and reports extras as `inTheWay` (move by hand; `discard`
  never removes ignored files). Refusal lists cap at 20. Content goes through `asShadowContent`
  (`src/lib/shadowContent.ts`: text only if NUL-free **and** UTF-8 round-trips, else Buffer/binary).
  Then `ctx.files.resetBaselines(dir)` (dir-wide over-reset accepted).
- **`shelve`/`unshelve` never lose work to an unseen error.** A shelf
  (`.sessions/<id>/shelves/<shelfId>/`, `ShelfStore`) is written fully, manifest last, **before** the tree
  is touched. `ShelfEntry.sides()` reads both sides once and refuses a self-contradicting shelf
  (`ShelfCorruptError`, nothing written). **Only ENOENT means absent.** All reads and merges happen
  before the first write; writes go through `writeWithRollback` (`src/lib/shelfRestore.ts`). If HEAD
  moved under a shelved text file and the tree is clean there, `planUnshelveFile` merges with `merge3`
  (`merged`); same-line, non-text, or add/delete → refuse, shelf intact. Refusal payload budgeted by
  `capUnshelveConflict` (`src/lib/shelf.ts`) with `theirs` charged first, cut last, exempt from the
  per-side cap. Ownership as for `revert` (`before` = shelf base on restore, HEAD on merge;
  `resolveUnshelveFile`). A failed `record` is only logged — a known gap, not a pattern.
- **A scope's own records are judged by the scope** (`src/lib/openScopes.ts`): a record carrying
  this process's `processNonce` and pid (written only by a `scoped: true` `SessionRegistry`, i.e.
  `createSessionContext`) is live exactly while `isScopeOpen(workspace, id)`; pid/boot/heartbeat
  are not consulted. The table is process-wide, so contexts built per simulated process in tests
  still see each other. A test faking another process's record must drop `processNonce`.
- **`status` collapses a dead, change-free peer into `staleSessions: N`** — reporting only, never
  deletion (`isStalePeer`/`splitStalePeers`, `src/lib/peerSummary.ts`). One conjunction: `!live`, index
  read as a readable **empty** array (`null` = unreadable → stays listed with `changes: null`), heartbeat
  ≥ `RECENT_HEARTBEAT_GRACE_MS` (2 h — a usefulness window, must exceed `STALE_MS` 30 min), and a finite
  age. **Never call `SessionRegistry.collectGarbage()` from `status`**: `live` is derived (pid namespaces,
  `STALE_MS`; `HEARTBEAT_THROTTLE_MS` 30 s only paces writes), and deleting a racing peer's record
  destroys ownership proof. A test asserts each `session.json` and `shadow.json` **file** survives
  `status` and a corrupt index stays corrupt.
- **A malformed peer record is repaired on read, never dropped** (`SessionRegistry.readRecord`): the
  directory is the authority for the name, missing `startedAt` falls back to the heartbeat; only no
  usable `pid`/`heartbeatAt` is unreadable.

### Remote git: auth, origin, sync, conflicts

- **Auth is per-host and never persisted.** `CredentialResolver` (`src/services/auth.ts`; injectable
  runner): per-project `tokenEnv`/`username` → host-default env → generic → `gh auth token` →
  `git credential fill`. Tools pass the `AuthConfig` per call (`clone`, `syncPull`, `safePush`/
  `resolvePush`/`landBranch`, `resetToRemote`); `GitService` holds none. **A token never touches
  `.git/config` or a command line**: remote ops go through `runRemoteGit` → `execCapture` with the token
  only in the child env (`WEB_LATEX_MCP_GIT_TOKEN`/`_USERNAME`), read by an inline sh-form `!` helper.
  `gitCredentialConfig` sets `credential.<scheme>://<host>.helper` to empty then the inline helper, so
  the user's helpers are bypassed for that host only. `clone` clones from the tokenless URL. Hosts
  outside `CREDENTIAL_HOST_RE` and usernames/tokens with CR/LF/NUL are refused.
- **A `gitUrl` that is a whole `git clone <url> [<dir>]` line is read as its URL** (`parseGitCloneLine`,
  `src/lib/gitCloneLine.ts`) before `stripGitUrlCredentials`, in `ProjectManager.registerProject` and in
  the tools before their notes and pathToken check; `-b`/`--branch` is read as the branch (a
  different `branch` argument refuses), other options or extra words are refused, echoing the input
  only through `redact`. **A stored clone line just works**: `readStoredGitUrl` reads it as its URL
  (and `-b` as the branch) wherever an entry is loaded — `readRegistryFile` (stripped, as
  registration strips), `loadConfig`'s env entries (not stripped, as no env URL is) and the
  `ProjectManager` constructor — and the file is left as written. Only an unreadable one reaches
  `ProjectManager.requireRemoteGitProject`, which refuses it (`storedCloneLineRefusal`) naming the
  `register_project` fix.
- **URL secrets are stripped before persist/echo/clone** (`stripGitUrlCredentials`,
  `src/lib/gitUrlCredentials.ts`, in `ProjectManager.registerProject`). Trim first; any run of `/`/`\` (or
  none) after the scheme; userinfo runs to the **last** `@`. `user:token@` keeps `user@` unless
  `looksLikeToken`: known prefix (`ghp_`, `glpat-`, `ATBB`, `hf_`, …) → token; contains `@` → login;
  `+ = /` → token; a name the URL carries (`publishesName`) → login; CodeCommit `<u>-at-<12 digits>` →
  login; ≥20 chars with digit or mixed case → token. Token-as-username is http(s)-only; a **password** is
  removed from any `<scheme>://` userinfo except `file:` (never judged). On every `<scheme>://` URL
  incl. `file:`: query params in `CREDENTIAL_PARAMS` or with `TOKEN_PREFIX` values are removed cleanly;
  a token-like **path** segment (prefix, ≥`OPAQUE_MIN_LENGTH`, `opaqueTokenMix`) is never stripped but
  flags `pathToken` and **the registration is refused** (`pathTokenRefusal`, before the lock in
  `register_project` and again in `registerProject`). Every "carries a credential" decision uses
  `carriesCredential`.
- Env/legacy URLs are not stripped; they show as `***` via `redactGitUrlCredentials`. `redact` scrubs an
  http(s) userinfo whole to the last `@` behind any separator (`LENIENT_HTTP_USERINFO`), masks only the
  password on other schemes, and masks credential query values / path tokens in free text via
  `maskUrlPathAndQuery` (reusing `urlParts`, `maskCredentialParam`, `isPathToken`). Glued URLs are masked
  right-to-left by `maskUrlRun` (each to the run's end; past `MAX_SUFFIX_MASKED_URLS` (4) only to the next
  scheme). Any-scheme matches start only at a run start (`SCHEME_START`) to stay linear.
- **`origin` is rewritten only while the server owns it** (`GitService.reconcileOrigin`, run from
  `withAuth` and first in `project_sync`/`push`/`reset_to_remote`, under the lock). Ownership record:
  `webLatexMcp.heldUrl`/`webLatexMcp.originUrl` in the clone's local config. A hand-set `origin` is never
  rewritten (named with a `git remote set-url` remedy; the op refuses if the registration also
  changed). An origin carrying a credential is never the server's and is reported, never removed (raw
  origin vs tokenless record). Remedies use the tokenless held URL as written; a relative held path is
  resolved against the server cwd. **Notes are built per channel**: `originNote(…, { forError: true })`
  for errors (since `errorResult` scrubs logins) and plain `originNote` for success — keep both pairs in
  each tool. Decision is pure: `decideOrigin` (`src/lib/originRepoint.ts`). **No URL-similarity
  heuristics.** A url-less `origin` with other `remote.origin.*` keys (`repoConfigRegexp`) is written with
  `set-url` plus the default refspec if none; write failures quote git's scrubbed first stderr line
  (`originWriteFailure`).
- **Sync is ff-only; `push` never force-pushes.** `syncPull` = `fetch --prune` + `merge --ff-only`;
  divergence → `action: 'diverged'`. Direct `push` fetches once, rebases onto that
  `origin/<branch>` **without fetching again** (`pullRebase` is local: its caller has just fetched) and
  pushes — two round trips, test-pinned — retrying non-ff up to `PUSH_RETRY_ROUNDS` (3), each round
  fetching anew, then `remote-moved`; branch mode rebases and lands ff-only, once. **Every
  explicit fetch prunes** (`fetchOrigin`). A missing upstream is decided first (`remoteBranchAbsence`;
  only a branch with `branch.<b>.merge` can be missing — an unpushed review branch is `ahead`):
  `project_sync` → `remote-branch-missing` + `note`, `status` → `remoteBranchMissing`/`remoteBranchNote`,
  local commits count as unpushed. `status` lists commits only with `withCommits: true`; without
  `origin/<branch>` `aheadCommits` caps at 20 (`aheadCommitsOmitted`).
- **`project_sync mode: "rebase"` is the one sync that rewrites local history**, and never pushes.
  A diverged clone's local commits are replayed through `GitService.pullRebase` — the same function
  `safePush`/`fetchAndRebase`/`resolvePush`'s retry rounds use; never add a second replay. Up-to-date,
  ahead-only and ff-able clones take the ff-only path. Before rebasing: `guardPeerWork` (via
  `syncPull`'s `beforeRebase`, only once a rebase is certain), then
  `assertNoTrackedModifications(…, 'sync')`. A conflict aborts (clone exactly as before) and returns push's budgeted payload
  (`conflictPayload`, `src/lib/conflictPayload.ts`; both tools spread `conflictOutputFields`), whose
  guidance names the only resolution route, `push` with `resolutions` + `expectedRemoteHead`, and says
  it pushes. After `"rebased"`: `resetBaselines` + `shadows.refresh`.
- **`isNonFastForwardRejection` retries exactly two shapes**, matched on one line: git's
  `[rejected] … (fetch first|non-fast-forward)` and Overleaf's compare-and-swap failure
  `[remote rejected] … (invalid old id sent)` (a collaborator pushed at the same moment). Every other
  `[remote rejected]` reason (a hook) is a hard error, never retried.
- **Conflicts fail safe; resolve through the tool, never auto-merge.** On a rebase conflict `push`
  aborts and returns `status: 'conflict'` with per-file `base`/`ours`/`theirs` + `hunks`,
  `conflictPaths`, `remoteHead`, `remoteCommits`, rendered into the **text** too
  (`src/lib/conflictText.ts`). Retry with `resolutions` (full content, verbatim, applied inside the
  rebase; set validated; `.bib` needs `confirmBibEdit`). `expectedRemoteHead` is a **SHA only** (4–40
  hex, checked first); `resolvePush` fetches once, prefix-matches, and rebases onto **that SHA**
  (`rebase --fork-point --onto <sha> origin/<branch>`), one round; a vanished `origin/<branch>` is
  refused. `read_file` with `ref` reads `theirs`.
- **A resolution path that is a symlink on either side is refused** (rebase aborted):
  `hasLinkOnConflictSide` checks `lstat` and index stages 2/3 for 120000 (base-only links are ordinary);
  paths under a working-tree link (`linkedAncestor`) too. **Every exception in a paused rebase aborts it
  first** (`runRebaseStep`, `tryRebase`). `unmergedPaths` uses `-c core.quotePath=false`.
- **Conflict payload is budgeted by default** (`conflictDetail: 'auto'`, `src/lib/conflictBudget.ts`),
  charged on rendered size of **both** channels summed (`HUNK_MARKER_OVERHEAD`, `HUNK_JSON_OVERHEAD`,
  `HUNK_LINE_ELEMENT_OVERHEAD`, `FILE_HEADER_OVERHEAD`, `SIDE_LABEL_OVERHEAD`, `SIDE_ELISION_OVERHEAD`,
  `HUNK_ELISION_TEXT_OVERHEAD`, `FILE_JSON_OVERHEAD`, `FILE_TEXT_LINE_BREAKS`,
  `HUNKS_BLOCK_TEXT_OVERHEAD`, all test-pinned), pointers reserved before content. `hunks` first, sides
  next (`CONFLICT_SIDE_CAP`, cut first); `CONFLICT_MAX_FILES` (20) detailed files; `conflictPaths` never
  capped. Cut part → `null` **with** an `elided` entry; `null` without one still means absent. `note`
  names only the cap that fired. `'full'` = uncapped. `push.ts` plans once and feeds the same plan to
  `renderConflictText` and `buildConflictFilePayload`. `remoteCommits` capped at `CONFLICT_MAX_COMMITS`
  (20) × `CONFLICT_MAX_COMMIT_FILES` (5) (`remoteCommitsOmitted`, `filesOmitted`).
- **Pathspecs are literal.** Every git call taking a caller/shadow path uses global `--literal-pathspecs`
  (`check-ignore --stdin` excepted); new call sites must too. `discard` restores HEAD+index+tree in one
  write (`checkout --no-overlay HEAD -- <paths>`, git ≥ 2.22; `reset -q --` on unborn HEAD) over paths
  covering a HEAD/index entry (case-resolved on ignorecase), and `clean -f` over every requested path
  (untracked half resolved via `ls-files --others --exclude-standard` on ignorecase; never
  `--icase-pathspecs`). Whole-tree: `checkout --no-overlay HEAD -- .` + `clean -fd`. Unmatched paths →
  `missed`; nothing reached → `discarded: false`. **`missed` paths are still settled in every session**
  (the escape hatch for wedged entries). Path-limited discard uses `settleAll`; only whole-tree uses
  `clearAll`.
- **`diff` with `ref`** takes a commit-ish or one two-dot range (`GitService.resolveDiffRef` validates
  endpoints; leading `-`, three-dot, extra `..`, empty end refused; `ref`+`staged` rejected). Patch forced
  plain (`PLAIN_PATCH_FLAGS`). A ref diff spans peers' commits — document it as "what changed", not
  "what I changed".

### Local projects

- **Local projects never see git.** `status`/`diff`/`commit`/`push`/`discard`/`revert`/`project_sync`/
  `reset_to_remote`/`shelve`/`unshelve`/`list_shelves` and `read_file` with `ref` use
  `requireGitProject`. `changeDiff` (`src/lib/changeDiff.ts`) returns `''` for local projects; the shadow
  recorder skips them. `edit_file`'s diff needs no git at all: it is this call's before → after
  (`planEditDiff`, `src/lib/editDiff.ts`, fed by `applyEdits`' `onWritten`), so local projects get one. Compiled PDFs go to the workspace, never beside the user's source.

### File writes and guards

- **A guarded flag asks the user when the client can show a form** (#289, `src/lib/approvals.ts`,
  `installApprovalGates` in `createServer`, after shaping). `GATES` maps each tool to the question
  its guarded flags raise (`confirmBibEdit`, `confirmGuideEdit`, `overrideExternalChanges`,
  `confirm` on `discard`/`reset_to_remote`); a call setting one returns `inputRequired(elicit…)`
  (2026: the client retries; 2025: the SDK's legacy shim sends `elicitation/create` and re-enters),
  and runs only on `approve: true`. The flag stays required (no flag → the tool's own refusal, no
  question). No form capability (`clientCanElicitForm`: envelope first, else `initialize`) or
  `approvals: 'flag'` (`WEB_LATEX_MCP_APPROVALS`, per session via `HEADER_APPROVALS`; the web UI
  sends `flag`) → the flag alone, as before. Every name in a question goes through `quoteId`. A new
  guarded flag gets a `GATES` entry. `credential_portal` (#291) does the same in URL mode
  (`clientCanElicitUrl`): it returns `inputRequired(elicitUrl(<loopback url>))`, and the retry
  waits for the submission (`CredentialPortal.waitOutcome`, `PORTAL_WAIT_MS`, progress on the
  call's token) so the outcome comes back in that call; a decline closes the page.
- **`.bib` is guarded.** `write_file`/`edit_file`/`delete_file` refuse a `.bib` unless
  `confirmBibEdit: true`. `isBibFile` (`src/lib/bib.ts`) also judges the Windows-opened name (cut at
  first `:`, trailing `.`/spaces stripped) on every platform. The sanctioned path is `add_citation`,
  which fetches BibTeX server-side so entry text never comes from the model (it writes via `FileService`,
  unguarded by design, but refuses a `.bib`-named link to a non-`.bib`). Guards also judge the
  **link-resolved** name (`FileService.linkTarget`, symlinks only, inside `runExclusive`); `linkTarget`
  decides nothing about access (that's `assertNoSymlinkEscape`). `delete_file` judges only the literal
  name.
- **`add_writing_convention` is guarded** — when no guide is configured
  (`ctx.config.extraWritingGuidePath`), the "set `WEB_LATEX_MCP_WRITING_GUIDE_EXTRA`" error wins outright;
  otherwise it refuses (`guideEditBlockedMessage`, `src/lib/writingConventions.ts`) unless
  `confirmGuideEdit: true` (`!== true` check in the tool, like `confirmBibEdit`). The file feeds the MCP
  `instructions` and `guide://latex/writing-guide` at every startup. Writes only to the configured path.
  The rule cannot forge Markdown: split on every CommonMark line ending (`COMMONMARK_LINE_ENDING`, lone
  CR too), leading `#`, `>`, fences, setext underlines escaped (`escapeLeadingBlockMarker`);
  `countWritingConventions` splits the same way.
- **`add_asset` reads outside every sandbox, gated on both ends** (`src/lib/assets.ts` allowlist):
  destination first, source's own name before any syscall, source's realpath target. Returns **no
  diff**; source errors collapse to found/not-found/not-regular/unresolvable (`sourceSyscallError`).
  The realpath'd file is opened once (`O_NOFOLLOW`, `O_NONBLOCK`), `fstat`ed and read through that handle
  up to `MAX_ASSET_BYTES`. UNC/device paths refused before any syscall (`isUncOrDevicePath`). Widen
  `ASSET_EXT` only for genuine figure formats. Destination judged on its link-resolved name too.
- **Rewrite preservation** (`edit_file` only, never `write_file`): old text kept as `% ` lines above the
  replacement, transformed server-side so the block is provably the original bytes, no sentinel
  marker. Modes `off`/`prose`/`always`, default `off`; resolved in one function: per-call
  `preserveOriginal` > project mode (`set_rewrite_mode`, under `.sessions/<id>/`) >
  `WEB_LATEX_MCP_REWRITE_MODE` > `'off'`. `prose` is the one sanctioned inference, allowed only after the
  user opted in. `.bib` targets exempt; `.bib` and comment-syntax checks judge the link-resolved name.
  The hook (`createPreserveTransform`, `src/lib/rewriteMode.ts`) runs **inside**
  `FileService.applyEdits` after its identical/not-found/non-unique guards. Only **line-aligned** string
  matches are preserved (terminators `\n`, `\r\n`, bare `\r`; a `\r` before `\n` is half a CRLF),
  judged in the original file (`judgedAt` over `MatchOrigin`) and also in current content. Range edits
  are whole-line by construction (`commentOut(…, { wholeLines: true })`); a blank-line range deletion
  skips the hook. `commentOut` keeps each line's terminator; `resolveSeparatorLineEnding` prefers the
  byte at the block's end. **`replaceAll` is never preserved** (checked in both `applyEdits` and the
  hook).
- **`applyEdits` tracks preserved blocks** (`PreservedBlock` ledger) and refuses a non-`replaceAll` edit
  matching inside/across one. **Ranges shift on every splice, `replaceAll` included**; `splice` is the
  one place content changes. The hook and its ranges are one option (the type forbids one without the
  other). `assertBlocksStillComments` refuses the whole call if live text was pulled onto a `%` line or a
  block's bare `\r` now meets a `\n`. `unfuse` turns a bare `\r` before a blank LF line into `\n` (only
  pre-existing bytes or terminators reported via the optional `lastRestoredTerminator`).
- **A viewer comment is located by SyncTeX, then by its quote, and says which** (`locatedBy`).
  `SyncTexService.resolve` uses the `synctex` CLI and, only when it cannot run, reads the
  `.synctex.gz` in-process (`synctexEditQuery`, `src/lib/synctexReader.ts`: smallest hbox under the
  point, last leaf at or before it; checked against the CLI at ~96% exact line agreement, the rest
  in margins or within 2 lines). With no SyncTeX answer, `locateQuoteInProject`
  (`src/lib/quoteLocate.ts`) matches the quote's words against every `.tex` and answers **only on a
  unique match** — two matches, too many files, an unreadable or oversized one all mean no location,
  never the first hit. A wrong snippet is worse than none.
- **`compile: true` on `edit_file`/`write_file` runs `runCompile` (the whole `compile` tool,
  exported from `src/tools/compile.ts`) after the write's `runExclusive` returns** — the project lock
  is not re-entrant, so calling it inside deadlocks. Its result is cut to `summarizeCompile`
  (`src/lib/compileSummary.ts`), never shipped whole. Stored compile defaults (`CompileDefaultsStore`,
  `applyCompileDefaults`) fill only fields the call left out; a stored `compiler` is an assertion.
- **`edit_file` is order-independent** within a call: ranges resolved up front (`pendingRanges`), no-op
  judged there. Empty `newString` on a range deletes the lines **with** their terminator (last
  unterminated line: the preceding one, unless inside a preserved block). A range owns the terminator
  after `endLine`; a string edit touching it is an overlap. **`applyEdits` and `add_citation` refuse
  non-UTF-8 files** (`decodeUtf8Exact`, `src/lib/utf8.ts`; `FileService.readTextExact`); `write_file` is
  the way to replace one.
- **`edit_file` with `files` is all-or-nothing across files**, and a single file is the same code path:
  `applyEdits` = `planEdits` (every guard, writes and records nothing) → `writeEditPlan` (write, baseline,
  recorder). The per-file tool logic is `planFileEdit` (`src/lib/editFilePlan.ts`: both `.bib` gates,
  rewrite mode, `excludeComments` eligibility), so a guard added there covers both shapes. Multi-file:
  `assertDistinctFiles` (by resolved path and `dev:ino`), plan every file, then `writeEditPlans` inside
  one `runExclusive` — each write re-verifies the planned bytes, and a failure restores already-written
  files through FileService (so the recorder sees the reverse) only where they still hold what this
  call wrote (`EditPlansWriteError`: `restored`/`unrestored`). Diffs share one budget (`planEditDiffs`).
  A non-unique refusal of an edit without `excludeComments` counts the commented matches
  (`commentHint`) and names `excludeComments: true` when exactly one is live — papers that keep old
  versions as `%` comments otherwise drove sessions to edit from the shell.
- **`locate_text` finds pasted PDF text in the sources** (`src/lib/locateText.ts` over
  `quoteLocate.ts`'s `fullMatches`/`windowMatches`): it tries the text as pasted first and only then
  with margin line numbers stripped (`stripMarginNumbers`), so a removed number never makes a match;
  it returns every live match (never commented text), reads like `list_comments` (`strictLinks`, no
  baseline, no lock) and is budgeted (`locateTextBudget.ts`). `locateQuote` stays unique-only for
  `list_comments`.
- **`applyEdits` splices by index — never `String.prototype.replace`** (`$` patterns in `newString`
  corrupt LaTeX). `replaceAll` splices each occurrence in turn (never `split`/`join`). Pinned in
  `test/unit/editFile.test.ts`; test helpers standing in for `applyEdits` must obey it too.
- **Out-of-band edit guard.** `FileRevisionTracker` (`src/services/fileRevisions.ts`) hashes the last
  bytes the server saw; `write_file`/`edit_file`/`delete_file` throw `ExternalChangeError` on mismatch
  unless `overrideExternalChanges: true`; `status` shows `externalChanges`; baselines reset after
  `project_sync`/`discard` (`resetBaselines`). **`read`/`readText` record a baseline only with
  `recordBaseline: true`** — only when the caller asked for the file and got all of it: `read_file`, and
  `list_references` for a bibliography returned whole (`wholeSources`, `src/lib/referenceBaseline.ts`:
  all entries `bibtex`, none cut, raws covering the file but ASCII whitespace). Not `detectRootFile`,
  snippets, `check_citations`, or `add_citation` (which reads/writes under one lock and writes with
  `overrideExternalChanges`; its fetch runs **outside** the lock). A **ranged** read never records
  (enforced in `FileService.read`, on the request, not in `read_file`).
  `FileService.recordBaseline(…, { strictLinks? })` records bytes already held (default `strictLinks: false`, matching reads).
- **Symlinks.** Every path resolves links before acting (`assertNoSymlinkEscape`, writes and deletes and
  dangling targets too) but the `resolveInside` string stays the file's identity (baseline keys).
  **Use `climbsOut(rel)`** (`src/lib/paths.ts`: `..` first segment ended by `path.sep` **or** `/`) —
  never `rel.startsWith('..')`; `''`/absolute are each caller's call. Links out are followed only for
  `mode: 'local'` **plus** explicit `followSymlinks: true`, from every id resolving to that dir, failing
  closed (`setLinkPolicy` from `ProjectManager.followsUserLinks`). `walk` follows under the same flag
  (realpath cycle guard); `subdir` itself is guarded (`guardLinks`). Server-picked paths pass
  `strictLinks: true`. Document-named paths that leave the project are not reported as openable
  (`unopenablePaths`/`withoutUnopenableLocation`, `src/lib/sourceSnippet.ts`, snippet withheld with the
  location; "escaped" vs past `MAX_REPORTED_PATH_CHECKS` counted apart). `resolveThroughLinks` resolves
  chains. Writes through an in-project link are recorded under the target (`attributedPath`); deletes
  under the link-resolved parent + literal last component (`attributedDeletePath`).

### References

- **`ReferenceResolver` decides which bibliography answers.** `search_references`/`add_citation` use
  `ctx.references`. Unset `WEB_LATEX_MCP_REFERENCE_SOURCE` = default: an unavailable backend may be
  substituted (crossref → openalex), always reported (`hint`/`fallbackFrom`). Set, or per-call
  `source:` = assertion: unavailable is an error. `config.referenceSourceExplicit` (from
  `parseReferenceSource`) is the sole licence. An invalid value is `config.referenceSourceInvalid`:
  logged, shown by `server_info`, refuses **only the unpinned search** (`ReferenceSourceInvalidError`).
- **Only `BackendUnavailableError` substitutes**; zero hits is an answer. `fetchBibtex` routes by the
  key's namespace and never substitutes. Bad 200s (HTML, wrong shape, stalled body) become
  `BackendUnavailableError` in the backend (`assertApiBody`, `assertApiShape`, `fetchOrUnavailable`,
  `readBodyOrUnavailable`, `src/services/referenceBackend.ts`).
- **OpenAlex publishes no BibTeX**: `OpenAlexService` has no `fetchBibtex` (pinned at runtime in
  `test/unit/openalex.test.ts` — keep it); records are fetched by DOI from the DOI's registrar; no DOI →
  refused, never assembled from metadata.
- **A DOI's BibTeX comes from the agency that registered it — not a substitution** (same DOI, same
  record). `doiRegistrarOrder` (`src/services/referenceResolver.ts`): arXiv's `10.48550/` → DataCite
  first (`DataCiteService`, `src/services/datacite.ts`, `GET api.datacite.org/dois/application/x-bibtex/<doi>`),
  every other DOI → Crossref first. The other agency is asked only on the first one's definite 404, the
  typed `RecordNotFoundError` (never `BackendUnavailableError`); unavailability, a non-BibTeX body or a
  caller error never moves on. Both 404 → one `RecordNotFoundError` naming both. `via` names the agency
  that served the entry. DataCite cite keys are URLs (`https://doi.org/10.48550/arxiv…`), kept verbatim.
  `parseDoi` (`src/lib/referenceKey.ts`) validates a bare DOI before any backend interpolates it.
- A fetched entry is cut to its own bytes only (`bibtexEntrySpan`): choosing a cut is allowed;
  inserting, reordering, reformatting or completing is not. Closer believed at depth 0 alone on its
  line, or ending the header's own line with no unmatched closer after; otherwise **fail open** (run to
  end).
- **The citation profile only ever deletes whole fields** (`applyProfile`,
  `src/lib/citationProfile.ts`; `set_citation_profile`, stored per project like compile defaults).
  `add_citation` applies it to the fetched entry under the lock (`profileRemoved`); `check_citations`
  reports `profileViolations` (the bibliography project's profile); `apply_citation_profile` trims
  existing entries and needs `confirmBibEdit` (it is a `.bib` change). Each removal is one contiguous
  run of bytes — a field with the comma after it, or a final run with the comma before it — found by
  `scanBibtexBlocks`/`splitTopLevelSpans`/`fieldNameOf` (`references.ts`, the parser's own scan);
  never write a value, and never key `keep` by type (`zod.record` mishandles `__proto__`).
- Keys are namespaced (`crossref:…`, `openalex:W…`) and parsed in `src/lib/referenceKey.ts` — a
  **security boundary** (ids go into URL paths; never partially validated; emitted keys must re-parse,
  `keyRoundTrips`). `dblp` is removed; `search_arxiv` is a separate read-only tool (not a
  `ReferenceSourceId`, never accepted by `add_citation`).
- `WEB_LATEX_MCP_CONTACT_EMAIL` is opt-in only (never from git config); `server_info` reports only
  whether it's set. Must pass `isUsableContactEmail` (printable ASCII, no `( ) ; \ & ? # /`, ≤254, one
  `@`); rejected → ignored, stderr note, `contactEmailInvalid`.
- **A bibliography isn't always a `.bib`** (`src/lib/references.ts`): BibTeX (`@string` resolved),
  `thebibliography`, or prose lists, as `ReferenceEntry` with `format` and `raw` (exact slice for bibtex
  only). Prose extraction under-claims. File selection: `src/lib/referenceSources.ts`. Neither
  `list_references` nor `check_citations` touches git.
- **`check_citations`' `bibliographyProject`** reads a second **registered** project: two sandboxes
  (`documents` in `project`, `bibliography` in the other, each via `requireProjectDir` + `FileService`;
  a project id, never a `project:path` string), read-only, no lock, reported only on cited keys
  (`uncitedEntries` empty). `list_references` gets no equivalent. `documents`/`bibliographySources` cap at
  20 paths / 2000 chars (`CITATIONS_MAX_FILES`, `CITATIONS_FILES_BUDGET`, `src/lib/citationsBudget.ts`;
  `…Omitted`), not raised by `maxResults`; the keyless refusal caps its list at 20.

### Compile

- **`compile` is an MCP task for a 2026 client declaring `io.modelcontextprotocol/tasks`** (#290,
  `src/lib/tasks.ts`; SEP-2663 forbids one to anyone else). SDK 2.4 has no task support and
  validates output before any callback wrapper sees it, so `installTasks` (last in `createServer`)
  wraps the protocol's private `_requestHandlers` `tools/call` entry — pinned by
  `test/integration/compileTask.test.ts`; without the field, tasks are off. The task runs
  `runCompile` (lock held throughout) from the session's `TaskStore` (`src/services/taskStore.ts`,
  per scope, closed with it); `tasks/cancel` aborts `CompileRun.signal`, which `execCapture` turns into
  a process-tree kill (POSIX: `detached` + group kill; Windows: `taskkill /T`). Status messages come
  only from `progressReader`'s fixed pass lines, never from document output.
- **Compiles and PDF loads share one process-wide `WorkGate`** (`src/lib/workGate.ts`,
  `WEB_LATEX_MCP_MAX_PARALLEL_BUILDS`, default 2, FIFO), applied by wrapping the compiler and the
  renderer in `createSharedServices` (`src/services/gatedWork.ts`); tools never take it. A slot is
  taken inside `runExclusive`, and no gated call may make another (a limit of 1 would deadlock).
- **Backend preflight; only an unchosen default is substituted** (`CompilerResolver`,
  `src/services/compilerResolver.ts`, calls `isAvailable()`). `config.compilerExplicit` (from
  `parseCompilerChoice` — derive both answers there) is the licence: unset env → missing `latexmk` may
  be swapped, reported in `hint`; set (even to `latexmk`) or per-call `compiler` → error. **Missing =
  ENOENT only**; EACCES/broken shims → `UnrunnableCompilerError` (never substituted; names both ways to
  choose another). Unrunnable alternatives go into `MissingCompilerError.unrunnable`. Refusals name what
  is installed and both routes, and warn that tectonic yields **no snippets**. `compile` returns the
  backend that ran; `server_info` the configured one.
- **`doctor`** grades `engines`, `distribution`, `package-manager` and the TEXMF `tlmgr --usermode` hint
  against the **effective, installed** backend (`tectonicRuns`). Unrunnable configured backend → `fail`;
  missing with unrunnable alternative → `fail`; substitutable missing → `warn`.
- **No shell commands unless opted in — including TeX Live's `shell_escape = p`.** Every latexmk compile
  gets `-no-shell-escape` unless `shellEscape`/`restrictedShellEscape` (`shellEscapeFlag`,
  `src/services/compiler.ts`, never "no flag"); tectonic needs none. Opt-in is judged by
  `shellEscapeRequested(req, backend)` (under tectonic `restrictedShellEscape` doesn't count). Refused
  commands → `shellEscapeRefusedHint` each compile (overlay wording in a variant).
  `refusedShellCommands` (`src/services/logParser.ts`) counts `runsystem(…)…disabled` and LuaTeX's
  `system(<cmd>) executed.` unless the header banner says enabled.
- **Shell-escape state comes only from the engine banner in the log header**
  (`engineShellEscapeBanner`: lines before the first `**<input>` in a log starting `This is …`):
  `'full'`, `'restricted'`, `'none'`, or `undefined` (no header). **Captured output is never a header**
  (`CompileOutcome.capturedOutput`, `LogSource` → `undefined`). Only `'none'` backs "shell escape was
  off". Override warning (`shellEscapeOverriddenHint`, latexmk only) and a variant's "overrode" line
  fire only on a header banner. With no header, a banner-shaped line anywhere (`logShowsShellEscapeBanner`)
  adds only a hedged "may" note. `shellEscapeRefusedHint`: restricted header → name only
  `shellEscape: true`; full header → nothing; otherwise by refused commands — a non-engine first word
  (`pdflatex|xelatex|lualatex|latex|pdftex|xetex|luatex|etex|tex`) → `restrictedShellEscape`; all engine
  calls → `shellEscape: true`; both → both. **Document-writable lines may only add a hint — never choose
  the flag, narrow the risk, suppress a hint, or make a false claim.** TikZ externalization only ever
  gets `shellEscape: true` (`tikzShellEscapeHint`); under a full banner the TikZ hint is silent and the
  collapsed error points at each figure's log. Hedged wording: "usually because shell escape is
  disabled".
- **The build root is per user, verified, fail closed.** `buildRoot()` is pure, never throws:
  `<tmp>/web-latex-mcp-build-<uid>` (POSIX) or `-<user>` where no uid (win32; `userPathSegment`;
  unreadable → `…-unknown.user`, refused by name). Keyed on the uid, not `process.platform`;
  `ensureBuildRoot` picks rules the same way. `ensureBuildRoot()` makes it `0700` non-recursively (a
  missing temp dir → `UnsafeBuildRootError` naming `TMPDIR`/`TEMP`), `lstat`s it: refuses link/junction/
  non-dir; on POSIX refuses another owner or group/other **write** (`mode & 0o022`, never `chmod`ed);
  read-only-for-others is tightened and re-judged. **Not memoised.** Win32 checks only that it's a real
  directory — say so, claim no more. Judged before every build-dir create/read: `outDirFor`, overlay
  compile before `applyOverlay`, `nameFoldFor`, `stageVariant`, `locateRootPdf`, `resolveVariantBuild`,
  `render_pages` before PNG writes. **Nothing below it is made by recursive `mkdir`**:
  `mkdirUnderBuildRoot` (level by level `0700`, existing level kept only as a real dir, ENOENT →
  `ensureBuildRoot` + one retry, root re-judged and leaf re-`lstat`ed). `mirrorSubdirs` judges once per
  mirror with the same rules; `farmMkdir` (`src/lib/variants.ts`) is exclusive non-recursive, `EEXIST` a
  collision. Residuals (say so, don't claim more): a root swapped between judgement and mkdirs gets
  empty dirs made in the target; the temp dir itself isn't judged (sticky `/tmp` assumed). Refusal
  wording: `Refusing to use build root <root>: <reason>. … then retry.` Tests:
  `test/helpers/buildRootSetup.ts` creates the root the server's way.
- **Overlay compiles** (`compile`'s `overlay`, `src/lib/variants.ts`) apply edits in memory
  (`applyEditsToContent`) in a link farm; nothing goes through FileService's write path, the surfaced PDF
  and viewer untouched. `rootFile` judged once on its raw spelling (`refuseLinkedRootDir`: `..`,
  absolute/drive, under a linked dir → refused). Shell escape off unless opted in; an overlaid
  `latexmkrc` refused under an always-on fold and the Windows name (`isLatexmkRcName`). **Name identity
  is asked of the filesystem, never `process.platform`**: project side by `dev:ino`; farm case fold probed
  (`probeCaseInsensitive`) in `<buildDir>/variants` only after `ensureBuildRoot` (`nameFoldFor` enforces),
  never in a project; probe failure → platform default. Fold twins in one source dir refused
  (`farmTwinCheck`, `foldCaseName`). **The farm never overwrites**: `COPYFILE_EXCL`, no copy fallback on
  link `EEXIST`, any `EEXIST` → `farmCollision`. Skip list matches workspace/build root by realpath too.
  Win32 junction refusals: `junctionRefusal`, `junctionFailureMessage(rel, code)` (drive blamed only for
  `EINVAL`).
- **What can't be closed is reported** (`watchSource` before/after snapshot following links; incomplete
  → "could not be checked"). Workspace skipped by equality; build root wholly. Of root `.git` only
  `hooks/`, `config`, `config.worktree`, `commondir`, `info/` are watched (`GIT_WATCHED`), plus each
  submodule git dir's `config`, `config.worktree`, `commondir`, `hooks/` (`GIT_MODULE_WATCHED`,
  `isGitDir` per git's `is_git_directory`). Relies on `compile` holding the project lock across
  snapshot, build and comparison — keep that span. Names budgeted on both channels summed
  (`SOURCE_CHANGES_NAMES_BUDGET`, `OVERLAY_UNREAD_NAMES_BUDGET`, 2000; `sourceChangedHint`,
  `overlayNeverReadHint`).
- **A variant starts from the main build's state, and a failure never does** (`src/lib/variantSeed.ts`):
  `seedVariantOut` copies the root job's auxiliary files and the relocated `.fdb_latexmk` into an empty
  `out/` (latexmk only, same engine, not under `clean`) — **never the PDF, `.log`, `.fls` or SyncTeX**,
  which would pass for the variant's own. Any build that started warm and failed is redone from an
  emptied `out/`, so an overlay's errors always come from a clean build. A seed that cannot be made
  means a cold build, never an error.
- Variants: at most `MAX_VARIANTS`, newest by per-project `seq` (no `seq` sorts below, by `usedAt`;
  renumber before `MAX_SAFE_INTEGER`); eviction failures go to stderr + `hint`, never fail the compile.
  PDF tools read a `variant` build only, never falling back.
- **Tectonic** compiles first remove the job's `.aux`, `.fls`, `.log`, `.synctex.gz`, `.fdb_latexmk`
  (`removeRecordsTectonicDoesNotWrite`, regular files/links, never followed).
- **Error snippets only where vouched for** (`src/lib/errorSnippets.ts` over `src/lib/sourceSnippet.ts`):
  location named outright by one `-file-line-error` line (`ParsedDiagnostic.locatedPair`; never paren
  stack + `l.<n>` — so tectonic gets none); source extensions only; line exists and isn't contradicted
  by the `l.<n>` echo (a contradiction sticks); paths rebased with `outcome.logBaseDir` (errors and
  warnings). Failures counted in `omittedSnippetLocations`, outside the 10-location cap.
  `ParsedDiagnostic` stays in `logParser`.
- **`warningsFilter` trims `logTail` and `warnings[]` together** via one `judgeWarning` (passed to
  `shownWarnings.filter` and as `keepWarning` through `planDiagnosticsPayload`'s `fitLogTail` to
  `fitFilteredLog`), which applies `withoutUnopenableLocation` first. Matching is exact and literal; an
  empty array constrains nothing. `ALWAYS_KEEP_PATTERNS` (incl. rerun hints and `FILE_LINE_ERROR`) is
  checked before warning patterns; error phrases pin only on `BARE_ERROR_LINE` (built from
  `PACKAGE_WARNING`'s source). Rerun hints stay filterable in `warnings[]` — don't "fix" the asymmetry.
  The raw-tail fallback **never** fires when a filter emptied the list (`matchedBeforeFilter`). Without
  `keepWarning` output is byte-identical and the paren bookkeeping doesn't run (differential test).
  Tail lines cut at `LOG_TAIL_LINE_CAP` (500); `diagnosticsBudget.ts` charges against 20000: errors
  first, then tail and warnings each guaranteed half, tail keeps its last line ≥
  `LOG_TAIL_LAST_LINE_FLOOR` (80); the first error's `message` cut by `fitFirstError` (floor 500).
  `rawLog: true` is uncut.

### PDF tools

- **Reading needs pdf.js; only rasterizing needs the canvas.** `.mcpbignore` must ship pdf.js's
  `legacy/build/` (`PDFJS_SPECIFIER`; pinned by `test/unit/mcpbignore.test.ts`). Without
  `@napi-rs/canvas`, `installDomMatrixStub` lets everything but rasterizing work. `createCanvasProbe`
  resolves from pdf.js's location, doesn't memoise transient failures (`TRANSIENT_LOAD_CODES`, via
  `cause`), pins "unavailable" once the stub is in. `render_pages` checks pdf.js before blaming the
  backend (`pdfjsUnavailableError` vs `nativeCanvasError`). `doctor`'s `pdf-render` asks `canReadPdf`
  and `canRasterize` apart (`warn`).
- **The viewer answers loopback names only** (`ViewerService.admits`): `Host` must be `localhost`,
  `127.0.0.1` or `[::1]` (any port — a forwarded port is legitimate, DNS rebinding cannot forge
  the name), and a POST's `Origin`, when present, must be exactly `http://<that Host>` — another
  local port's page is another origin. It serves project files now, so keep the
  check ahead of every route.
- **A markdown document in the viewer is read like `read_file` and claims nothing**: `readDocument`
  (`context.ts`) goes through `FileService.read` with the owner's link policy and **no**
  `recordBaseline`; every refusal is re-quoted. Its comments are one surface per document
  (`CommentStore`: `null` = PDF only); the stored `line` is always `resolveDocLine` over the file
  just read, never a client number. `list_comments` reads a document comment's snippet with
  `readDocumentLines` — the one exception to `SOURCE_EXT`, and only when `file === document`.
  Rendering (`renderMarkdown`) keeps `html: false`, emits no `<img>` and refuses `data:` links, and
  the page runs under a nonce CSP, so viewing a document fetches nothing and runs none of it.
- `compile`'s viewer hint (`viewerShowsForCompile`) compares PDF paths with `samePath` (case fold by
  platform — filesystem, not git). Clipped/rescaled renders are `page-<n>-<hash>.png` (`pngName`).
- **A `labels` lookup is believed only on evidence from the page** (`src/lib/labelPages.ts`; the module
  header lists residuals). Without `/PageLabels` the `.aux` page is a candidate accepted only when that
  page's folio reads it (`readFolios`: bare last-line number, else `FOOT_FORMS` — which beat the
  running head — else head; two head readings → `ambiguousFolio`), corroborated by a neighbour
  (`uncorroboratedFolio`; one-page PDFs exempt) — **or** when the label's own hyperref destination
  (`AuxLabel.anchor` → `destinationPages`) lies on that very page (`destinationPageOf`, never for
  beamer): hyperref writes no `/PageLabels` for a 1..N document (`\HyPL@Useless`), so this is the
  common hyperref case. It replaces only the text check — a disagreeing destination falls back to it,
  never refuses — and every other refusal stands. A label's own number is never consulted. Refusals:
  arabic restart (`restarted`), last page decimal ≠ page count (`lastPageMismatch`), label defined twice
  (`multiplyDefined`).
- **A printed page that names several PDF pages may be resolved through the label's destination**
  (`tryDestination`/`destinationVerdict`, `resolvedLabels[].via: 'destination'`) — only inside the
  routes, after a refusal for that ambiguity (`ambiguousPrintedPage` on the `/PageLabels` route;
  `renumbered`, `restarted`, `lastPageMismatch` on the printed-page route), so behind every build-level
  refusal and `slideMismatch`, never for a deck. The destination page must be **positively** confirmed
  (its `/PageLabels` entry, or every folio on it, reads the printed page; or a usable shipout mark is
  the printed page's counter) and contradicted by nothing, or the route's own refusal stands with
  `destinationPage`/`destinationContradiction`. A link target alone is never enough: the document writes
  it too. **Corroboration only proves the page is one of the copies; the anchor alone picks the copy**,
  so the anchor must be this label's alone (`anchorCollision`): refused when another `\newlabel` in the
  set read carries it (`sharedAnchor` — a supplement's `\setcounter{figure}{0}` gives `figure.1` twice,
  and pdfTeX keeps the first destination), when that set is incomplete (`anchorUnchecked`), or when the
  `.log` reports a duplicate destination of that name (`duplicateDestination`,
  `parseDuplicateDestinations`, pdfTeX and LuaTeX wordings, line breaks removed; xdvipdfmx logs none, so
  under XeTeX the `.aux` check is the only guard). The #223 shortcut obeys the same check. `pages` in `render_pages`/`extract_text`/`pdf_geometry` is a `z.union` of one integer or an
  array (`src/lib/pageSelection.ts`), never a `z.preprocess`, so the advertised schema shows both.
- **Beamer decks never use the tree** (recognised by `\@writefile{nav}`); folio route, and refused first
  on any disagreeing `\beamer@slide` record (`slideMismatch`, `AuxFloatsResult.beamerSlides`,
  `SLIDE_FIELD` one brace level). Do not reinstate an identity-tree rule (`pgfpages` defeats it).
- **Any build that loaded `pgfpages`/`pgfmorepages` refuses every label** (`pgfpagesLayout`) —
  `readPgfpagesEvidence` reads `.fls` and `.log` (always the `.log`), `O_NOFOLLOW`, regular, `O_NONBLOCK`;
  zero-byte = unread. Tri-state: `true` refuses, `false` read and clean, `undefined` also refuses
  (`pgfpagesUnknown`). Evidence only ever adds a refusal; no label exempted by name; message says the
  records name the file and when that's spurious.
- **Stale-build refusals**: `nothingShipped` (shipout marks parsed to an empty list, or empty `.log`,
  while the PDF has pages; `undefined` never triggers) then `stalePdf` (`staleBuildEvidence`): the
  `.aux` **strictly** newer than the PDF (`auxNewerThanPdfMs`, `readBuildTimes`, `lstat`, only with
  `pdfPath` → `pairedPdf`; `resolveLabelPages` throws if it isn't the PDF opened) — **no tolerance, equal
  is not newer; don't reintroduce one** — or the engine's closing record (`parseEngineOutput`: last of
  `Output written on … (N pages`, `No pages of output.`, `==> Fatal error occurred…`, searched with line
  breaks removed; unparseable last → `undefined`; markers inside the last `Output written on <path>` are
  the path) disagreeing with the PDF. Test helpers write/back-date the `.aux` first (`stageAux`, 60 s).
  Residuals are missed refusals (LuaTeX `lfs.touch`/`stop_run`, shell escape, killed runs, coarse
  timestamps, clock skew).
- **Shipout marks** (`readShipoutMarks`, `AuxFloatsResult.shipouts`) refuse a resolved page
  (`unverifiedPage`/`shipoutMismatch`) unless shipped with counter p and (folio route) no other page
  with p competes — a competitor is excused only by a single non-decimal reading
  (`printsOtherStylePage`; ≤ `MAX_AMBIGUOUS_CANDIDATES` read via `pagesToVerify`). Consulted only when
  the mark count equals the page count; never resolve or accept. The parser skips box displays, TeX
  errors, and the first line of context pairs. `lstat` + `O_NOFOLLOW` on open.
- `pdf_geometry kinds: ["floats"]` never refuses: it flags `floatsPagesShifted: true` with a note
  (both channels) for pgfpages, and notes "could not be checked" for `undefined`/nothing-shipped/stale.
- `\include`d labels: `findBuildDirAux` follows line-anchored `\@input` by `readdir` lookup per
  component, **never as a path** (no links, no `..`; `lstat`/`realpath` at read), bounded (256 count,
  depth 8, bytes); case-mismatched names unread (`caseMismatch`); unread inputs named (`unreadInputs`).
  For exact lookups: `hyperref` (a tree for a renumbered document, link targets otherwise) or `pages:`.

### Tool-call log

- **`createServer` wraps `registerTool` once to log every call** (`installCallLog`,
  `src/lib/callLog.ts`) into `<workspace>/.logs/tool-calls.jsonl` — only when `loadConfig` set
  `callLog: true` (a hand-built test config logs nothing). **Never log argument or result content**:
  `argShape` keeps booleans, numbers, lengths, and only `ENUM_ARGS` string values. Waits and heavy
  steps reach the record through `AsyncLocalStorage`: `noteLockWait` (`runExclusive`), the gate
  wait and `compile`/`pdf` phases (`gatedWork.ts`), `git-remote` (`runRemoteGit`). A new slow step
  gets `timedPhase`. Logging never fails or delays a call. `call-stats` is `src/lib/callStats.ts`.

### Web UI

- **`web-latex-mcp ui` (`src/ui/*`, page in `ui/`) is a separate process with its own loopback
  listener** (`UiServer`): the page needs `?token=`, `/api/*` needs `X-WLM-Token` (constant time),
  `forwardedRequestRefusal` on every request (a loopback `Host` on any port, a POST's `Origin` equal
  to it: the port may be forwarded), nonce CSP, JSON bodies only (`415` otherwise). Never serve it
  from the daemon's listener (`guardRequest` refuses any `Origin`).
- **One port serves it all**: `/p/*` and `/pdfjs/*` are the daemon's viewer, passed through unchanged
  by `ViewerProxy` (`src/ui/viewerProxy.ts`), which asks the `viewer` tool for its port again when
  nothing answers. The page frames it under the **other loopback name** (`viewerOrigin`,
  `ui/js/viewer.js`), never its own origin, where a script could read the token. With no viewer, a
  script's request is dropped, not answered 502: the viewer page reads an error answer as "no PDF
  yet" and loses its place.
- **The viewer's send buttons send no words**: the page answers `wlm-ready` with `wlm-host`, the
  viewer posts `wlm-send { all: true, document }`, and `sendComments` (`ui/js/viewer.js`) reads the
  open comments itself and words the message (`allCommentsMessage`, `ui/js/comments.js`). So a script
  in the viewer cannot speak to the agent. Without a `wlm-host` the buttons stay hidden (`EMBED_JS`,
  `SEND_COMMENTS_JS` in `src/services/viewer.ts`, shared by the PDF and document pages).
- **Static files are kept by the browser** (`sendStaticFile`, `src/lib/staticFiles.ts`: `no-cache`
  - weak ETag from size and mtime, `304`, gzip): the UI's `/static/` and the viewer's `/pdfjs/`.
    Never `no-store` them again: over a tunnel, every opening re-sent ~4 MB. The page itself stays
    `no-store` (its nonce).
- **`web-latex-mcp shortcut` (`src/ui/shortcut.ts`) makes a desktop button running `ui --detach
--app`** by absolute node and CLI paths (no shell, no npx). `runDetached` opens a running UI
  after one request to its port (a live pid whose port is silent is a stale `ui.json`: removed), else
  starts one detached (log `<workspace>/.ui/ui.log`) and says a failure in a dialog
  (`desktopAlert`), since the button has no console. Icons are generated: `npm run build:icons`.
- **It reaches projects only through the daemon's tools** (`DaemonClient`: `list_projects`,
  `register_project`, `viewer`), so their guards apply. Its MCP session ends with
  `terminateSession()`; a plain `close()` leaves it open on the daemon. A failed call drops only the
  connection it used, and all wait for one new one: an orphan session keeps the UI from exiting.
- **`ui --remote` is the iPhone app's way in, by a listener of its own** (`RemoteAccess`,
  `src/ui/remoteAccess.ts`; off by default). Whoever passes it can have Claude run commands, so keep
  every layer: private IPv4 addresses only (`isPrivateAddress`, never `0.0.0.0`), TLS 1.3 with our
  certificate pinned from the pairing link (`remoteIdentity.ts`; a damaged `identity.pem` is
  **refused, never replaced**, or every phone would meet a stranger), any `Origin` refused, a token
  per phone (`DeviceStore`: hashes on disk, one-time 10-minute codes in memory) before anything is
  answered. `UiServer.handleRemote` answers only `REMOTE_API` and `REMOTE_VIEWER`: **a new `/api`
  route is closed to phones until it is added there**, and adding papers, `/api/remote` and
  `DEV_CHAT` stay out. A phone sends comment ids, never words (`POST /api/comments/send`).
- **The app (`ios/`, SwiftUI, no dependency) is not built by CI and ships in no package.** It decodes
  the page's own API: a change to `/api/state`, `/api/chat`, the `chatItems.ts` shape, the asks or the
  viewer's comments needs its `Models.swift` checked and its tests run (docs/iphone.md). Polled
  values are assigned only when they changed, or an open menu closes at each poll.
- **A paper's chat runs through an `AgentBackend`** (`src/ui/agents.ts`; one file per agent in
  `src/ui/agents/`, listed in `registry.ts`): Claude (the Agent SDK), Mistral (its API, with the
  daemon's tools only) and Codex (`codex app-server`, read-only sandbox unless edits are accepted, no
  network; its shell never sees the daemon token). Each emits the Agent SDK's message shape, so the
  page and `ChatManager` know no provider. A session id is the backend's own: `setMeta`'s
  `expectedAgent` keeps a turn ending after a switch from storing the old agent's. **A Mistral turn
  answers every tool call it leaves** (`answerUnanswered`): the API refuses a call with no answer.
- **The Agent SDK is optional and never imported at load**: `loadSdkQuery` imports it through a
  variable specifier, only when the chat is used. A paper's Claude is a full Claude Code
  (`settingSources` user/project/local, cwd = the paper's folder). `allowedTools` lets
  `mcp__web-latex-mcp__*` through; everything else goes to `canUseTool`, then a card in the page.
  **The daemon token goes in the child's env (`TOKEN_VAR`), referenced as `${VAR}` in the MCP
  header**: the SDK passes `--mcp-config` on the command line, which any local user can read.
- **The Source tab writes through the tools, as a companion of the paper's chat** (`SourceFiles`,
  `src/ui/sourceFiles.ts`; `DaemonClient` with `companionOf: uiSessionId(paper)`), so the user's edits
  and Claude's are one commit. `DaemonClient` checks `server_info`'s `sessionId` and refuses a daemon
  too old to know the header: the edits would be a session's that never commits. A save is read →
  `merge3` → `write_file`, started over when that refuses; its `write_file` is called with
  `retry: false` (a new connection has no baseline, so it would write unchecked). Only `stat` looks at
  the folder, for a file `read_file` already showed.
- **The editor's text is the file's, byte for byte**: one line separator is set per file (`\r\n` only
  when every line has it), so any other ending stays a character. What comes back from a save is applied
  as a diff mapped through what was typed since (`put`, `ui/js/source.js`), marked remote and kept out
  of the undo history. `ui/vendor/codemirror.js` is generated: `npm run build:editor`
  (`scripts/editor-entry.mjs`) after changing a `@codemirror` version, and commit both.
- **SyncTeX is served by the viewer** (`/p/<id>/synctex/edit|view`); `view` (line → page) is read
  in-process only (`synctexViewQuery`). The viewer posts the point of a double-click, never a path.
- **Sidebar metadata (`.ui/papers.json`, `PaperMetaStore`) stays out of `registry.json`.** Its maps
  are null-prototype; names are judged by `cleanName` (no control or bidi characters).
- **Dev mode (`ui --dev`, `src/ui/devMode.ts`)**: `superviseUi` runs the UI as a child and restarts it
  on exit status `RELOAD_EXIT`, with the same port and token (the token travels in the child's env
  and is deleted from `process.env` before any Claude starts). The child's `DevReloader` exits only
  when `ChatManager.active()` is false: a restart ends every Claude. A child that never reported
  `ready` is replaced by the last good build, and `ERROR_ENV` goes to that fallback only. The dev
  chat is the chat key `DEV_CHAT` (`.dev`: no project id starts with a dot), run in the checkout
  with `devSystemPrompt`, and it has no default project. **A change in `ui/` never restarts**: it is
  not in `sourceRev` (all of `dist/` is), but in `PageWatcher`'s rev, which `ui/js/reload.js` polls
  at `/api/rev` (no daemon call there). It is held while the dev chat is in a turn or a restart is
  pending. `reload.js` stays a plain script outside the modules, so a page whose `app.js` does not
  parse still recovers. Live mode's `BuildWatcher` (`tsc --watch --noEmitOnError`) runs in the
  **supervisor**, whose first compile ends before the child starts (its writes would restart it).
- **`ui/` keeps cc-servers' formatting and names** (prettier-ignored, `ui/**` lint rules relaxed):
  its CSS tokens, ids and classes, and the chat item shape (`chatItems.ts`) are cc-servers', so the
  two can merge. Port code from there rather than restyling it. `ui/app.css` is cc-servers' sheet
  cut to the rules used here, then our own rules: change a shared rule at the end, never in place.
  Its tokens are `light-dark()` pairs, so **a colour read for another page is resolved first**
  (`sendTheme`'s probe; the viewer takes only plain colours). Ask with `uiConfirm`/`uiPrompt`
  (`dialogs.js`), never the browser's; a menu is a popover through `menuOpen`.

### Payload budgets

Every document-controlled payload is budgeted (`src/lib/*Budget.ts`: conflict, floats, search, inline,
referenceFields, referenceRaw, citations, diff, fileList, comments, diagnostics, referenceTyped,
status, commit, extractText, geometry; plus `capUnshelveConflict`). An oversized result is rejected
**undelivered**, worse than a cut one. Rules:

- **Charge the rendered size, summed over every channel it ships in** (markers, JSON punctuation,
  headers, elision text). Best: the cost function calls the render template (`diffBudget.ts`,
  `searchBudget.ts`'s `matchRenderCost`, `commitBudget.ts`, `extractTextBudget.ts`); otherwise pin
  constants with a two-sided render test.
- **Render the text channel from the already-cut payload.**
- **Cut by declared priority** (`ALLOCATION_ORDER`), with the reason for each rank written down.
- **Overlapping lanes**: guarantee each a share, then spend surplus by priority (`statusBudget.ts`,
  `commentsBudget.ts`, `extractTextBudget.ts`, `geometryBudget.ts`, diagnostics tail/warnings); a lane
  needing less releases surplus (test that one big list still gets nearly all). Disjoint lanes
  (`fileListBudget.ts`, `diffBudget.ts`, `commitBudget.ts`) use strict priority.
- **Count every cut** (`…Omitted`, `omittedByCap`); keep "cut" distinguishable from "absent" (a `null`
  meaning elided has an `elided` entry).
- House figures: 20 for capped lists (`capList`, `CONFLICT_MAX_FILES`), 20000 chars for content, 2000
  for a diagnostic share. Reuse constants.
- **A cut changes what a field promises** — amend schema prose, lib docs and `docs/tools.md` too.
- **Every counter is a new `structuredContent` key → declare it in `outputSchema`.**

### search_files

- **Regex search runs on one killable worker thread per call** (`RegexScanWorker`,
  `src/lib/searchWorker.ts`), started on the first scanned file, terminated at `SEARCH_TIME_BUDGET_MS`.
  Inline source with `eval: true` (not type-checked/linted). It returns only each line's first match
  index; worker error/exit rejects (never a partial answer). Cut files counted in
  `filesPartiallySearched` and named in `note`. Literal search uses no worker and checks the deadline
  before every line (`firstHits`' `expired`).
- `assertLinearishRegex` (`src/lib/searchPattern.ts`) runs on every pattern, literal too
  (`MAX_PATTERN_CHARS` 500), refusing estimated catastrophic backtracking (no unbounded/ambiguous
  repeated groups; `MAX_AMBIGUITY_PRODUCT`; `MAX_CHAIN_WORK` with arrivals, `loopHeavy`, convergence
  floor; product of counted bounds). **Brackets must not earn acceptance** — a parity test compares
  bracketed vs written-out forms (`closedWithin`, `closesFirst`). Lookbehinds judged reversed; Annex B
  escapes and case-fold partners (`caseFoldSample`) by what they match; `$` earns no trailing credit.
  Refusals name constructs and suggest rewrites (`dropAdvice`); `regex: false` is always the way out.
  **The estimate isn't the bound — the worker deadline is.** `ANALYZED_LINE_CHARS` must equal
  `MAX_LINE_SCAN_CHARS` (`searchMatch.ts`; test-asserted, not imported).
- `excludeComments` judges by match start; files without `%` comment syntax are named in `note`. Payload
  budgeted on both channels; text rendered from the cut payload.

### TypeScript and platforms

- `tsconfig.json` needs `"types": ["node"]` (TS 6 + @types/node 25).
- `verbatimModuleSyntax` is on: `import type` for types; import paths carry `.js`.
- **Cross-platform (macOS/Linux/Windows).** Output paths are POSIX via `toPosix` (`src/lib/paths.ts`);
  clones force `core.autocrlf=false`. `execCapture` supports `input`/`env`, sets `windowsHide`, decodes
  stderr once whole. Many-path invocations are batched by `chunkPathspecs`. Bare-repo test URLs use
  `pathToFileURL`. CI runs ubuntu + windows + macos; keep code and tests separator-agnostic.

## Testing strategy

- **Unit** tests mock nothing external — temp dirs and canned data (e.g. real LaTeX log snippets).
- **Integration** (`test/integration/`) runs real git against a local bare repo
  (`helpers/bareRepo.ts`, `file://`) — no network, no secrets; branch `master` like Overleaf. Fixture
  templates live under one dir per run (`test/helpers/templateRunDir.ts`, vitest `globalSetup`,
  `provide`/`inject`), removed by the global teardown. Credential injection is tested against
  `helpers/authHttpRemote.ts` (loopback smart-HTTP with Basic auth); run git hermetically there (empty
  `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ASKPASS=""`, as `gitUrlCredentialEcho.test.ts` does)
  so the developer's credential helpers aren't consulted or polluted.
- **The compile boundary is the `LatexCompiler` interface**, so only smokes need TeX. `test/smoke/**` is
  gated with `describe.skipIf(!available)` and runs in the `tex-smoke` CI job.
- Fixtures: `test/fixtures/sample-latex/` (minimal project + `main-broken.tex`).
