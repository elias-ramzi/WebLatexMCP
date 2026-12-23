# The web UI

`web-latex-mcp ui` opens a page in your browser with three parts:

- **at the left, your papers**: every project registered in the workspace, in groups you make
  (folders) and with labels you give them;
- **in the middle, the chat**: one conversation per paper, with the agent you pick (Claude, with
  Claude Code's whole toolset, Mistral, Codex, or Gemini) plus the web-latex-mcp tools;
- **at the right, the live PDF**: the server's own viewer, which reloads on each compile. You can
  comment on it and Claude reads the comments, as in the browser viewer. The **LaTeX** panel beside it
  edits the paper's files. Use **↓ Download PDF** in the viewer toolbar to save the current compiled file.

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

- **Mistral** runs on Mistral's API, with `MISTRAL_API_KEY` set in the environment the UI runs in
  (it is read there and sent only to Mistral), and no extra package. Its tools are the shared
  server's only. The **effort** pill sets the API's `reasoning_effort` (low to max), for the
  reasoning-capable models.

- **Codex** uses the [Codex CLI](https://learn.chatgpt.com/docs/app-server) on the machine running
  the UI. Install a recent Codex CLI, run `codex login` as the user running the UI, and restart
  the UI with `codex` on its PATH. Select **Codex** in the agent menu. The UI supplies the MCP
  connection. The model menu lists the models available through the signed-in Codex CLI, with
  **Default** using the model configured in Codex.

- **Gemini** runs on Google's Gemini API, with `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) set in the
  environment the UI runs in (it is read there and sent only to Google's Gemini API in the
  `x-goog-api-key` header), and no extra package. Its tools are the shared server's only. The
  model menu discovers the chat-capable Gemini models available to your key (falling back to a
  built-in list), and the **effort** pill sets `thinkingConfig.thinkingLevel` (low, medium, high).

All five connect to the shared server's `/mcp` with the paper as their default project. Each
backend translates its conversation into chat messages and permission cards. The interface lives
in `src/ui/agents.ts` and the registry in `src/ui/agents/registry.ts`.

Differences that matter:

- **Antigravity** runs in the paper's folder via `agy acp --stdio`, streams thoughts, tool calls,
  and replies, resumes sessions across UI restarts, and uses your Antigravity subscription quota.
  Manual and Plan modes prompt via cards; Accept edits and Auto allow workspace edits.
- **Claude** is a full Claude Code session: it runs in the paper's folder, loads your Claude Code
  settings, `CLAUDE.md` files, hooks and permission rules, has its own tools (Bash, Read, Edit, web
  search…) beside the web-latex-mcp ones, and offers the skills, commands and agents — type `/` in
  the box for the list. It resumes its session across restarts of the UI. Its **model** pill also
  sets the **effort**.
- **Mistral** has only the web-latex-mcp tools, no settings or hooks, and no effort levels; after a
  restart of the UI its conversation is rebuilt from what the page shows, so it carries on from
  there. Read-only tools (and everything in Auto mode) run without a card; the rest ask.
- **Codex** streams replies and tool results, resumes its thread across UI restarts, and lets you
  choose the reasoning effort. Codex confirmations and supported questions appear as cards.
  Manual mode starts native commands in a read-only sandbox and allows Codex to request approval.
  Accept edits grants native write access in the paper's folder. Auto uses the same workspace
  sandbox with escalation disabled. Plan mode asks Codex to propose a plan before making changes.
  The shared server's own tool safeguards still apply.
- **Gemini** has only the web-latex-mcp tools, no settings or hooks, and supports reasoning effort
  (low, medium, high); after a restart of the UI its conversation is rebuilt from what the page
  shows, so it carries on from there. Read-only tools (file edits too in Accept edits, and
  everything in Auto mode) run without a card; the rest ask.

## Voice mode

Click the waveform button beside **Send** (or press **Alt+V**) to open an Antigravity-style live
voice card docked directly above the chat bar. The chat bar stays usable underneath for typing,
`/` skills, agent/model/mode pills, and permission cards, while the live voice card shows your
spoken words and the assistant's full-sentence replies in real time with a live call timer, mic
and speaker mute toggles, provider/voice/speed selector, collapse toggle, and red **End** pill.

Two voice providers are supported (switch between them and pick a voice from the provider pill in
the voice panel):

- **Gemini Live** (`GEMINI_API_KEY` or `GOOGLE_API_KEY`): real-time two-way WebRTC voice powered
  by `gemini-live-1` (`v1beta` Live Interactions). It talks with you directly, delegates paper
  reading, LaTeX edits, compilation, and review tasks to the paper's selected agent (Claude,
  Gemini, Mistral, or Codex), speaks replies back as they finish, and lets you approve or deny
  permission cards hands-free.
- **Mistral Voxtral** (`MISTRAL_API_KEY`): hands-free voice loop using client-side voice activity
  detection, Mistral Voxtral speech-to-text (`/v1/audio/transcriptions`), the paper's selected
  working agent, and Mistral Voxtral text-to-speech (`/v1/audio/speech`) with barge-in and spoken
  permission approval ("allow", "always allow", "deny").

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
interrupts the agent instead (**Esc** does not, as in cc-servers). **Reset conversation…**, in the
paper's menu (the **⌄** by its title, or its **⋯** in the side bar), starts afresh; the old
conversation is set aside on disk, not deleted.

## Citation previews

Hover over a linked citation in the PDF, or focus it with the keyboard, to preview its bibliography
entry. Click the citation to jump to the full entry.

## Comments on the PDF

Select text in the PDF or Markdown viewer, press **💬 Comment**, and write a note. The **↑** next
to the comment count sends every open comment on the current document to the paper's selected
agent. It saves any open note first. You can also send from the note popup or use **Send all** at
the top of the comment list. **Save** or **Shift+Enter** saves the note for later. **Ctrl+Enter**
(**Command+Enter** on macOS) saves it and sends the open comments to the agent. Anywhere else in
the viewer, **Ctrl+Enter** is the **↑** button: it sends the open comments.

The chat message includes the source location, selected text, and note for each comment. If the
batch is too large for one chat message, the agent receives a request to read the open comments
with `list_comments`. In a standalone viewer tab, **Copy prompt** puts a prompt on the clipboard.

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
- **Select some text** and press the Claude button beside it to ask Claude about those lines.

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
- Drag a paper, or a group's name, to reorder. **⋯ → Rename** gives a paper a title shown instead of
  its id; the id itself does not change. Clicking the title over the conversation renames it too.
- Rest the pointer on a paper for its state, its id and its remote. **⋯ → Details** shows the rest.
- A paper's dot shows its Claude's state: working, waiting for you, idle, or off.

**⟳ Pull**, in a git paper's header, fetches the latest version from its remote (Overleaf,
GitHub…) through `project_sync` and recompiles the PDF. The UI saves any open source edits first.
If local commits and the remote have diverged, Pull attempts a guarded rebase. If local work or a
merge conflict blocks that operation, Pull sends a message to the paper's chat asking its agent
to finish the pull while preserving local edits. Pull leaves the remote unchanged. A local folder
has no Pull or Push button.

**↑ Push** sends committed changes to the configured remote through the guarded push tool, which
rebases onto the latest remote version first. The UI saves open source edits before the operation
and refreshes the PDF when it completes. If uncommitted changes or conflicts block a push, the
selected agent is asked to review the intended edits, commit them safely, and complete the push.

Settings (the ⚙ at the bottom): the theme (the same nine as cc-servers), the font, the text size,
**Credentials** (save Overleaf/GitHub tokens straight to the OS keychain), **System check** (TeX,
git, and agent readiness), and **iPhone** pairing. Appearance settings are kept in the browser.
**Alt+S** hides the side bar.

**Layout** (Alt+A) lets you choose which of Chat, PDF, and LaTeX are visible, their order, and how
they are arranged: side by side, stacked, or with two panels sharing one side. Drag a divider to
resize the panels, or double-click it to equalize their sizes. The arrangement is remembered in
the browser. Jumps between the PDF and LaTeX reveal the destination panel. Use **×** in either
panel’s header to close it and return to the remaining panels. **Default** restores Chat and PDF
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
