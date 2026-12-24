# The web UI

`web-latex-mcp ui` opens a page in your browser with three parts:

- **at the left, your papers**: every project registered in the workspace, in groups you make
  (folders) and with labels you give them;
- **in the middle, the chat**: one conversation per paper, with the agent you pick (**Antigravity**,
  **Mistral Vibe**, **Codex**, or **Claude**) plus the web-latex-mcp tools. Replies render Markdown
  and **KaTeX** math inline and in display blocks;
- **at the right, the live PDF**: the server's own viewer, which reloads on each compile. It has a
  merged header and viewer toolbar (**Table of contents**, **Find in PDF**, **Annotations**,
  **Shared comments**, page jump, zoom/fit) plus a **⋯** menu (**Reload preview**, **Open in new
  tab**). Hover the clickable **PDF** label in the header to download the compiled PDF. The
  **LaTeX** panel beside it edits the paper's files.

It runs on top of the [shared server](install/shared-server.md): the UI is a client of it, as a
Claude Code session is.

```bash
npx web-latex-mcp ui            # starts the UI (and the shared server if none runs), opens the page
npx web-latex-mcp ui --no-open  # prints the address only
npx web-latex-mcp ui --port 7778 --to ~/papers-workspace
```

Ctrl+C stops it. Launching it again while one runs opens the running one's page.

### A desktop button

```bash
npx web-latex-mcp shortcut           # adds the WebLatexMCP button
npx web-latex-mcp shortcut --remove  # takes it away
```

The button opens the UI in an app window (Chrome's or Edge's, with no tabs or address bar; the
default browser when neither is installed). When no UI runs, it starts one in the background first,
and the shared server with it, which takes a few seconds the first time; after that it opens at
once. Where it goes:

| System  | Button                                                                                   |
| ------- | ---------------------------------------------------------------------------------------- |
| macOS   | `~/Applications/WebLatexMCP.app`: in Launchpad and Spotlight; drag it to the Dock        |
| Windows | **WebLatexMCP** on the Desktop and in the Start menu                                     |
| WSL     | the same, on the Windows side, starting the UI in your WSL distribution                  |
| Linux   | the applications menu, and the Desktop when there is one (allow launching it once there) |

- It starts the copy of web-latex-mcp you ran `shortcut` with, by its full path. From `npx`, that
  copy is in npm's cache, which npm may clear: for a lasting button, `npm install -g web-latex-mcp`
  and run `web-latex-mcp shortcut` again. Run it again after moving node too.
- `--to <workspace>` (or `WEB_LATEX_MCP_WORKSPACE` when you run it) gives the button that workspace;
  otherwise it opens the default one.
- The background UI writes to `<workspace>/.ui/ui.log`, and keeps running after you close the
  window. If it cannot start, a dialog says why. Stop it with `kill <pid>`, the pid being the one
  in `<workspace>/.ui/ui.json`, or by quitting the session that started it.
- The same thing from a terminal: `web-latex-mcp ui --detach --app`. `--app` alone opens the app
  window from a UI you run in the foreground.

### On another machine

The UI can run on a server, where the papers are, and be opened from your laptop. It needs one port,
the PDF included. On the server, choose the port and leave the UI running (in `tmux`, for example):

```bash
npx web-latex-mcp ui --no-open --port 7790
```

Then forward it from the laptop, and open the address the UI printed, with its `?token=…`:

```bash
ssh -N -L 7790:127.0.0.1:7790 my-server
```

- The port on the laptop can be another one (`-L 8000:127.0.0.1:7790`): put it in the address.
- The browser has to reach it as both `localhost` and `127.0.0.1`, which `ssh -L` gives: the page is
  at one name and the PDF at the other (see [Security](#security)).
- From a [cc-servers](#inside-cc-servers) session, `cc-servers forward 7790` does the forwarding. Its
  link has no token, so open the printed address instead.
- Claude works on the server, with the files, tools and Claude Code login it has there.
- The page keeps its scripts and pdf.js (about 4 MB) in the browser's cache, and they come
  gzipped, so only the first opening over the tunnel downloads them; after that the browser asks
  whether they changed, and an unchanged file costs a few bytes.

### On your iPhone

`web-latex-mcp ui --remote` lets the [iPhone app](iphone.md) in, over your Wi-Fi or Tailscale: the
papers, each one's Claude and its PDF with your comments. It prints a QR code to pair the phone, and
**⚙ → iPhone** pairs and removes phones later. It is off unless you ask for it.

## The chat's agents

Each paper's conversation runs through an **agent**, chosen per paper with the **agent** pill
(next to **model** and **mode**). The UI offers the agents it can run, and says why it cannot run
one (the page still lists the papers and shows their PDFs):

- **Antigravity** (default) drives the signed-in Google Antigravity CLI (`agy acp --stdio`) using
  your Google AI Ultra / Pro / Workspace subscription (no Gemini API key needed for chat). It
  connects to the shared server's `/mcp`, defaults to **Gemini Neon · Medium effort**, supports
  model and reasoning effort selection, streams replies and tool calls, and resumes sessions across
  UI restarts.

- **Claude** runs through the
  [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk), an **optional**
  dependency: npm installs it with web-latex-mcp unless optional packages are skipped. It uses your
  Claude Code login (or `ANTHROPIC_API_KEY`), as `claude` does. Without the SDK:

  ```bash
  npm install @anthropic-ai/claude-agent-sdk   # next to web-latex-mcp
  ```

- **Mistral Vibe** drives the real Mistral Vibe coding agent CLI (`vibe-acp`) over ACP on stdio
  using your signed-in Mistral Vibe account (`vibe-acp --setup`) — no direct chat API key is read
  or sent by the UI server. It runs in the paper's folder (or linked experiment repo), connects to
  the shared server's `/mcp` over HTTP, supports model and thinking effort selection, streams
  replies and tool calls, and resumes sessions across UI restarts.

- **Codex** uses the [Codex CLI](https://learn.chatgpt.com/docs/app-server) on the machine running
  the UI. Install a recent Codex CLI, run `codex login` as the user running the UI, and restart
  the UI with `codex` on its PATH. Select **Codex** in the agent menu. The UI supplies the MCP
  connection. The model menu lists the models available through the signed-in Codex CLI, with
  **Default** using the model configured in Codex.

All four are real local coding agents connected to the shared server's `/mcp` with the paper as
their default project (no direct chat REST API backends). Each backend translates its conversation
into chat messages and permission cards. The interface lives in `src/ui/agents.ts` and the
registry in `src/ui/agents/registry.ts`.

Differences that matter:

- **Antigravity** runs in the paper's folder (or linked experiment repo) via `agy acp --stdio`,
  streams thoughts, tool calls, and replies, resumes sessions across UI restarts, and uses your
  Antigravity subscription quota. Manual and Plan modes prompt via cards; Accept edits and Auto
  allow workspace edits.
- **Claude** is a full Claude Code session: it runs in the paper's folder, loads your Claude Code
  settings, `CLAUDE.md` files, hooks and permission rules, has its own tools (Bash, Read, Edit, web
  search…) beside the web-latex-mcp ones, and offers the skills, commands and agents — type `/` in
  the box for the list. It resumes its session across restarts of the UI. Its **model** pill also
  sets the **effort**.
- **Mistral Vibe** runs in the paper's folder (or linked experiment repo) via `vibe-acp`, loads your
  Vibe configuration and tools beside the web-latex-mcp ones, streams thoughts and tool calls,
  resumes sessions across UI restarts, and maps UI modes onto Vibe's `ask`, `accept-edits`, and
  `auto-approve` policies.
- **Codex** streams replies and tool results, resumes its thread across UI restarts, and lets you
  choose the reasoning effort. Codex confirmations and supported questions appear as cards.
  Manual mode starts native commands in a read-only sandbox and allows Codex to request approval.
  Accept edits grants native write access in the paper's folder. Auto uses the same workspace
  sandbox with escalation disabled. Plan mode asks Codex to propose a plan before making changes.
  The shared server's own tool safeguards still apply.

## Voice mode

Click the waveform button beside **Send** (or press **Alt+V**) to open an Antigravity-style live
voice card docked directly above the chat bar. The chat bar stays usable underneath for typing,
`/` skills, agent/model/mode pills, and permission cards, while the live voice card shows your
spoken words and the assistant's full-sentence replies in real time with a live call timer, mic
and speaker mute toggles, provider/voice/speed selector, collapse toggle, and red **End** pill.

Two voice providers are supported (switch between them and pick a voice from the provider pill in
the voice panel):

- **Gemini Live** (`GEMINI_API_KEY` or `GOOGLE_API_KEY`): real-time two-way WebRTC voice powered
  by `gemini-live-1` (`v1beta` Live Interactions; override with `WEB_LATEX_MCP_GEMINI_LIVE_MODEL`). It
  talks with you directly, delegates paper reading, LaTeX edits, compilation, and review tasks to
  the paper's selected agent (Antigravity, Claude, Mistral Vibe, or Codex), speaks replies back as
  they finish, and lets you approve or deny permission cards hands-free.
- **Mistral Voxtral** (`MISTRAL_API_KEY`): hands-free voice loop using client-side voice activity
  detection, Mistral Voxtral speech-to-text (`/v1/audio/transcriptions`, default `voxtral-mini-latest`,
  override with `WEB_LATEX_MCP_MISTRAL_STT_MODEL`), the paper's selected working agent, and Mistral
  Voxtral text-to-speech (`/v1/audio/speech`, default `voxtral-mini-tts-3-0`, override with
  `WEB_LATEX_MCP_MISTRAL_TTS_MODEL`) with barge-in and spoken permission approval ("allow", "always
  allow", "deny").

All API keys can be entered safely in **Settings → API keys** (without opening a terminal) or set
in the environment. Keys saved in the UI are encrypted with AES-256-GCM in an owner-only (`0600`)
vault outside paper workspaces (`~/.web-latex-mcp/.secrets/`), are never written to `process.env`,
never passed to Claude/Codex/Bash/TeX child processes, never returned to the browser, and blocked
from paired phones. Changes take effect immediately without restarting the UI. You can also check
voice provider readiness in **Settings → System check**.

## What the agent can do in it

When your agent asks for confirmation, the request appears as a card at the end of the conversation:

- **Allow** runs it once.
- **Allow, and don't ask again** also adds the rule the agent suggests (for example `Bash(latexmk:*)`).
- **Deny…** opens a box first: anything typed in it goes to the agent as the reason, or as what to
  do instead.

The agent's questions (`AskUserQuestion`, Claude) and its plans (in Plan mode, Claude) get cards of
their own. Several questions show one at a time: **‹** and **›** go between them, **1**–**9** pick
an answer, and **Ctrl+Enter** goes on, then sends. Scrolled away from a card, **Needs your input
⌄** over the message box goes back to it.

The **mode** pill sets the permission mode for the paper, and it applies at once:

| Mode         | What the agent asks about                                  |
| ------------ | ---------------------------------------------------------- |
| Manual       | Edits and commands.                                        |
| Accept edits | Commands only (file writes too, for agents without tools). |
| Plan         | Nothing yet: the agent writes a plan first (Claude).       |
| Auto         | The agent decides what needs your approval.                |

The **model** pill picks the model (and the effort, for agents that have one), and takes effect
from the next turn.

The **Context** pill shows token usage after a reply. Open it for the counts and select
**Compact now** to summarize earlier messages in a Claude or Codex conversation.

A message sent while the agent works reaches it at its next step. With the box empty, its button
interrupts the agent instead (**Esc** does not, as in cc-servers). **Reset conversation…**, in the paper's menu (the **⌄** by its title, or its **⋯** in the side
bar), starts afresh; the old conversation is archived on disk, not deleted. **Past chats…** (in the
same menu or Command Palette) lets you browse those archived conversations and **Restore** any of
them (your current chat is archived first so nothing is lost).

## Command Palette & keyboard shortcuts

Press **Ctrl+K** (**Cmd+K** on macOS) to open the **Command Palette** and fuzzy-jump to any paper,
action, panel layout, dialog, or theme. Press **?** (outside a text input) to open the centralized
keyboard-shortcuts cheat sheet. Common shortcuts:

- **Ctrl/Cmd+K** — Open quick jump (Command Palette)
- **?** — Show keyboard shortcuts
- **Ctrl/Cmd+S** — Save and update PDF (recompile)
- **Ctrl/Cmd+Shift+F** — Find in paper (project-wide source search)
- **Ctrl/Cmd+Shift+O** — Open document outline (LaTeX headings, environments, and labels)
- **Ctrl/Cmd+Enter** — Show current line in PDF (from the LaTeX editor)
- **Alt+S** — Toggle papers sidebar
- **Alt+A** — Arrange workspace panels (**Layout**)
- **Alt+V** — Toggle Voice mode
- **Space** — Hold to talk (when Push-to-talk is on)

## Citation previews

Hover over a linked citation in the PDF, or focus it with the keyboard, to preview its bibliography
entry. Click the citation to jump to the full entry.

## Annotations and shared comments on the PDF

The viewer separates two kinds of notes:

- **Annotate (`✦`)** — private, in-memory notes anchored to the exact `.tex` line for your AI
  assistant. Use the **↑** button next to the annotation count (or **Send all**, or **Ctrl+Enter** /
  **Command+Enter**) to send every open annotation on the current document to the paper's selected
  agent, including source location, selected text, and note. (If the batch is too large for one chat
  message, the agent is asked to read them with `list_comments`; in a standalone viewer tab, **Copy
  prompt** copies a prompt to the clipboard.)
- **Comment (`💬`)** — Git-backed **shared comments** for co-authors, stored inside the project at
  `<project>/.weblatexmcp/comments/<thread-id>.json` (one file per thread, with archived/deleted
  threads moved to `history/`). They appear by default as draggable UI-only pop-up cards on the PDF
  (position persists) with a **Hide** toggle and pin count in the merged PDF toolbar — never baked
  into the compiled PDF.

### Merged PDF toolbar, Find, and Table of contents

In the Web UI, the PDF host header and embedded viewer toolbar are merged into one compact bar:

- Click the **PDF** label (hover reveals the download icon) to download the compiled file, or click
  the root filename to switch the main `.tex` file.
- Use **Table of contents** to jump through the PDF outline, and **Find in PDF** (**Ctrl/Cmd+F**) to
  search rendered PDF text.
- Open **⋯** for **Reload preview** and **Open in new tab**.
- The PDF panel header no longer has maximize/close buttons — show, hide, or maximize the PDF from
  **Layout** (**Alt+A**) or the Command Palette (**Ctrl/Cmd+K**).

## The LaTeX panel: edit the files yourself

The **LaTeX** panel opens the paper's files in an editor
([CodeMirror](https://codemirror.net)): LaTeX colours, search (Ctrl+F), undo.

- **+** opens the list of the paper's files; type to filter it. Ctrl+click on an
  `\input{…}` opens that file in its own tab.
- **File tabs** retain the editor's state when you switch between files. Click a tab's **×** to
  close it after its edits are saved. Closing the final tab hides the LaTeX panel. The panel's
  own **×** hides the panel while retaining its open tabs, which are remembered per paper.
- **It saves as you type**, about a second after you stop. The word beside the name says so.
- **Compile** (or **Ctrl+S**, anywhere in the page) saves, then compiles. Errors are listed over the
  panel and marked on their lines; a click opens the line, and the **↑** button hands them over.
- **Double-click in the PDF** to open the source of that line. **Show in PDF** (Ctrl+Enter) goes the
  other way and marks the line. Both follow the last compile: after adding or removing lines,
  compile first, or the line can be off by as many.
- **Project search & outline.** Toolbar buttons in the LaTeX panel (and **Ctrl/Cmd+Shift+F** /
  **Ctrl/Cmd+Shift+O**) open **Find in paper** (project-wide search backed by `search_files`, with
  regex, case sensitivity, and an exclude-comments option) and the active file's **Document outline**
  (sections, figures, tables, algorithms, theorems/lemmas/propositions/definitions, and optional
  `\label{}` toggle).
- **Bibliography & citation health.** The book icon in the LaTeX toolbar opens the **References**
  panel to browse/filter your `.bib` and insert `\cite{…}` at the cursor, run a **citation health**
  check (missing, duplicate, uncited, incomplete entries), or search **Crossref**, **OpenAlex**, and
  **arXiv** directly.
- **Select some text** and press the agent button beside it to ask the agent about those lines.

You and Claude can work on the same file at once:

- **What Claude writes shows up** in the editor within a couple of seconds, around what you type.
  Undo takes back your own typing only.
- **A save never overwrites what it has not seen.** Changes to different lines are merged. When you
  both changed the same lines, nothing is written until you choose **Keep mine** or **Take the one
  on disk**; everything else from both is kept.
- **Claude must read again a file you changed** before it can write to it.
- **One commit carries both.** What you type here counts as the changes of this paper's chat, so "commit
  and push" takes your edits with Claude's, whether Claude was running when you made them or not.

Bibliographies are read-only here (ask Claude for a reference, so that it comes from Crossref or OpenAlex),
and so is a file that is not UTF-8. The tab needs a shared server of this version or later: while an
older one runs, it says so.

## The side bar

- **+ Add paper** registers a project, through `register_project` and all its checks. You give a
  git URL (Overleaf, GitHub…) or a local folder. Never put a token in the URL: the server finds it
  in your environment or with `gh`, or asks for it.
- **New group** makes a folder. Move a paper into one by dragging it onto the group's name, or with
  the paper's **⋯ → Move to group**.
- **⋯ → Remove paper…** takes a paper off the list (`unregister_project`). Nothing is deleted: its
  files stay on disk, and adding it again under the same name picks them up.
- **⋯ → Labels** tags a paper. The label chips under the search box filter the list.
- **⋯ → Paper settings…** opens a per-paper settings sheet for compile defaults (`compiler`,
  `engine`, `timeoutSec`), rewrite-preservation mode (`off` / `prose` / `always`), git options
  (`branch`, `tokenEnv`, `username`), and a shortcut to Auto-sync.
- **Link code repo** opens an in-app folder explorer so you can browse local directories and link
  (or unlink) an experiment repository beside the paper.
- **⋯ → Past chats…** browses archived conversations and lets you **Restore** any of them.
- Drag a paper, or a group's name, to reorder. **⋯ → Rename** gives a paper a title shown instead of
  its id; the id itself does not change. Clicking the title over the conversation renames it too.
- Rest the pointer on a paper for its state, its id and its remote. **⋯ → Details** shows the rest.
- A paper's dot shows its agent's state: working, waiting for you, idle, or off.

### Sync dropdown, Interactive Sync Mode, and History

The paper header consolidates remote sync and version control into the **Sync ▾** dropdown:

- **Get updates** fetches the latest version from the remote (`project_sync`) and recompiles. If
  local commits and the remote diverged, it tries a guarded rebase; if local work or conflicts block
  it, it asks the paper's agent to finish safely.
- **Send updates** sends committed changes via the guarded `push` tool (rebasing first). Uncommitted
  changes or conflicts are handed to the agent to review and resolve.
- **Auto-sync** (Interactive Sync Mode) polls the remote in the background while the paper is active
  (`15s`, `30s`, `1m`, `2m`, or `5m`), with an optional auto-compile on clean updates and four
  overlapping-edit policies:
  - **`pause`** — pause and notify you on overlapping edits.
  - **`ask`** — ask you what to keep before combining.
  - **`propose`** — suggest a combined version for review.
  - **`auto`** — combine obvious overlaps automatically.
- **Sync details…** opens the full Auto-sync dialog with status, **Sync now**, and conflict-review
  actions.
- **History** opens the History / Git drawer showing edited files, inline diffs, ahead/behind counts,
  peer/overlap indicators, saved versions (commits), and saved drafts (shelves) with one-click
  restore.

A local folder has no remote **Get updates** / **Send updates** / **Auto-sync** options, only
**History**.

### Footer, Feedback, and Settings

The sidebar footer shows the compact status row (`dev` chip in dev mode, connection badge, and
version) above **Feedback** and Settings (**⚙**). **Feedback** opens the Send feedback dialog to run
`/session-feedback` or copy the command so you can file a scrubbed bug report from the current
session.

Settings (**⚙**): the theme (the same nine as cc-servers), the font, the text size,
**Credentials** (save Overleaf/GitHub tokens straight to the OS keychain), **API keys** (encrypted
voice provider keys), **System check** (TeX, git, and agent readiness), and **iPhone** pairing.
Appearance settings are kept in the browser. **Alt+S** hides the side bar.

**Layout** (**Alt+A**) lets you choose which of Chat, PDF, and LaTeX are visible, their order, and
how they are arranged: side by side, stacked, or with two panels sharing one side. Drag a divider to
resize the panels, or double-click it to equalize their sizes. The arrangement is remembered per
paper in the browser. Jumps between the PDF and LaTeX reveal the destination panel. The **LaTeX**
panel header includes maximize and **×** close buttons; use **Layout** (**Alt+A**) or the Command
Palette (**Ctrl/Cmd+K**) to toggle or maximize the **PDF** panel. **Default** restores Chat and PDF
side by side. **Overleaf** places LaTeX on the left and PDF on the right.

## Dev mode: improve the UI from the UI

`web-latex-mcp ui --dev [--repo <checkout>] [--live [<worktree>]]` is for working on WebLatexMCP itself, as cc-servers'
dev mode is for cc-servers. It adds three things:

- **The UI restarts on each new build.** `ui --dev` runs the UI under a small supervisor. The UI
  watches the build it was started from: the CLI's path as started, links unresolved, so the dev
  build's `current` link moving counts, and so does `dist/` changing in a checkout you
  rebuild. A new build is started on the same port with the same token, and open pages reload
  themselves.
  - **It waits for the chats.** A restart ends every Claude, so it happens only once none is in a
    turn. Meanwhile the `dev` chip in the header says a new build waits.
  - **A failed start is rolled back.** A build that exits before it listens is not kept: the build
    that ran before starts again, and the `dev` chip says why.
- **A page change only reloads the page.** The files of `ui/` are read from the disk, so a change
  there restarts nothing and interrupts no Claude, even one at work. Open pages show it within
  about two seconds: a style sheet is swapped in place, anything else reloads the page.
  - Your drafts are kept. The reload waits while an answer, a note or the Add paper form is half
    filled in.
  - It also waits for the dev chat's turn to end, and for a restart that is due, since the two may
    belong together.
- **"Improve WebLatexMCP"**, at the bottom of the side bar, opens a small chat at the bottom left.
  - **Where it works:** a Claude run in your WebLatexMCP checkout, in Auto mode, told how to work on
    it. The checkout is `--repo`, else `$WEB_LATEX_MCP_DEV_REPO`, else the checkout the UI runs
    from, else the one it was started in.
  - **For each request:** Claude makes the change in its own worktree, branched off `origin/dev`,
    runs the gate, opens a pull request into `dev` and merges it once its checks pass. Then it makes
    it live: `web-latex-mcp-dev-update` when that script is on your `PATH`, or `npm run build` when
    the UI runs from the checkout itself. The UI restarts when Claude's turn ends.
  - **Reducing it:** **–** shrinks it to its title bar, like a window, which still says when Claude is
    working or waiting for you. A click on the bar (or on **Improve WebLatexMCP**) brings it back.
  - **Answering it:** a permission request or a question shows as a link to the full view (`#dev`),
    the main chat showing this conversation.

### Live mode: see each change at once, ship them together

`web-latex-mcp ui --dev --live [<worktree>]` skips the pull request and the dev update between a
request and seeing it. The UI runs from a worktree of your checkout, and the dev chat edits that
worktree in place.

- **The worktree** is `<checkout>/.claude/worktrees/live` unless you name one, on branch `ui-live`.
  When it is missing, the UI adds it off `origin/dev` (or on `ui-live` as it is, when that branch
  already exists), then installs and builds it before it starts. That first start takes a minute.
- **A change shows when Claude's turn ends.** A change to the page (`ui/`) only reloads the page. For
  a change to `src/`, the UI restarts on the new build once no chat is working. Claude commits each
  change on `ui-live` and pushes nothing.
- **`src/` is built on save**, whoever edits it: you, in your editor, or Claude. The supervisor runs
  `tsc --watch` in the worktree. While there is a type error nothing is written and the build before
  keeps running: the `dev · live` chip counts the errors and its tooltip shows the first.
- **A build that does not start falls back.** The worktree is rebuilt in place, so there is no
  build before it to go back to. Each live build that starts is therefore copied to
  `<workspace>/.ui/live-good/`, and a broken one runs that copy instead, with the `dev · live` chip
  saying why. The next build Claude makes is tried again.
- **Ship** (in the chat's title bar) says how much is not on `dev` yet: commits on `ui-live` plus
  changed files. Pressing it asks Claude to ship: rebase onto `origin/dev`, add tests, docs and
  `CHANGELOG.md` entries, run the gate, open one pull request into `dev` and merge it once its
  checks pass. Then it brings the worktree back to `dev` and updates the dev build.
- **Only the UI is live.** A change to the shared server (anything outside `src/ui/` and `ui/`)
  reaches your papers' sessions once it is shipped.

The supervisor itself does not reload: after a change to `src/ui/devMode.ts`'s `superviseUi`, stop
the UI and start it again.

## Where things are kept

Everything stays in `<workspace>/.ui/`, owner-only (`0700` folders, `0600` files):

| File                 | What                                                                                                                   |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `papers.json`        | Groups, labels, titles and the order of the side bar. Not in `registry.json`, so a label never changes a registration. |
| `chats/<hash>.jsonl` | Each paper's conversation, as the page shows it.                                                                       |
| `chats/<hash>.json`  | The Claude Code session it resumes, and the model, effort and mode chosen.                                             |
| `ui.json`            | The running UI's port and token (in dev mode, the supervisor's pid). Removed when it stops.                            |
| `live-good/`         | Live mode: a copy of the last live build that started, for a broken one to fall back to.                               |
| `remote/`            | `--remote`: the certificate the phones check, and the paired phones (a hash of each one's token).                      |

Claude Code also keeps its own transcript of each session, under `~/.claude/projects/`.

## Security

The UI listens on `127.0.0.1` only, on its own port; the shared server itself refuses every browser
request. With `--remote` it also has a second listener, for paired iPhones alone, with rules of its
own: see [the iPhone app](iphone.md#security).

- **The page:** the address carries a random token (`/?token=…`), and every API call sends it back.
- **Other sites:** a request whose `Host` is not a loopback name is refused, and so is a change sent
  by any page but this one, at this very host and port. The port itself may be any, since a
  forwarded one is not the UI's own.
- **The PDF:** the UI passes the viewer's pages (`/p/…`, `/pdfjs/…`) through from the shared server.
  It frames them under the other loopback name (`127.0.0.1` when the page is at `localhost`, and the
  reverse): to the browser that is another site, so nothing in the viewer can read the page's token.
- **Scripts:** the page runs under a nonce CSP, and it frames only loopback pages (the viewer).
- **The shared server's token:** a chat's Claude gets it through its environment, never on its
  command line, which other users of the machine can read.
- **Chat content:** what Claude reads and writes stays between your machine and the Claude API, as
  in Claude Code.

## Inside cc-servers

The page is built like cc-servers' (vanilla JS, no build step) and keeps its look:

- the same CSS tokens and themes;
- the same ids and classes (`#c-side`, `#c-log`, `#c-box`, …);
- the same item format (`{k: "text"|"tool"|…}`).

`ui/app.css` is cc-servers' own style sheet, cut down to the rules this page uses, then WebLatexMCP's
rules at the end. To restyle a shared rule, add one at the end: those above can then be taken from
cc-servers again as it changes.

That way the two can merge. Until then, cc-servers' LaTeX tab can frame the viewer with `?embed=1`.
The viewer then takes cc-servers' colours from its `cc-theme` message, the one cc-servers already
sends to the apps it frames.
