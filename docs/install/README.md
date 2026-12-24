# Installation guides

The [README](../../README.md#install) has quick setup for Claude Code and Claude Desktop.

In a hurry, start at one of these:

- 🖥️ [**Web UI**](../ui.md) — run `npx web-latex-mcp ui` for the 3-pane workspace (Chat + Live PDF +
  LaTeX editor) with built-in skills for Antigravity, Mistral Vibe, Codex, and Claude.
- 🧩 [**Claude Desktop Extension (`.mcpb`)**](desktop-extension.md) — download `web-latex-mcp.mcpb`,
  drag it into Claude Desktop, and run `npx -y web-latex-mcp setup claude-desktop` to export the
  bundled skills as upload-ready `.zip` files.
- 🚀 [**Antigravity**](antigravity.md) — run `npx -y web-latex-mcp setup antigravity` to install the
  plugin (MCP server + all bundled skills) in one command.
- 🟠 [**Mistral Vibe**](mistral.md) — run `npx -y web-latex-mcp setup mistral-vibe` to register the
  server and install all bundled skills.
- ⚡ [**VS Code quickstart**](vscode-quickstart.md) — chat your way through setup with Claude Code.

## Your token and your project — from the chat

However you installed, the server needs a token for your git host — for Overleaf, a **Git
authentication token** from
[Account Settings → Git integration](https://www.overleaf.com/user/settings). The private way to hand
it over, which **never puts the token in the chat**:

> 👽 Open the credential portal for my Overleaf token.

`credential_portal` opens a local `127.0.0.1` page where you type the token; it goes straight into your
**OS keychain**, never through the conversation. (Happy to paste it once instead? `set_credential`
stores it in the keychain in a single step.)

Then add your project by just giving Claude the git URL — it registers it with `register_project`, and
it persists across restarts and sessions:

> 👽 Add my Overleaf project https://git.overleaf.com/… and call it "thesis".

Working on a `.tex` that is already on this machine? Give it a folder instead — no token, no remote,
and nothing is cloned ([details](../tools.md#local-in-place-projects)):

> 👽 Add the folder ~/papers/neurips as a local project called "paper".

## The server on its own, without the plugin

Prefer just the server? Claude Code registers the npm package in one line — the skills still come
through as [prompts](../skills.md#two-ways-a-skill-runs):

```bash
claude mcp add web-latex-mcp --scope user -- npx -y web-latex-mcp
```

💡 Launch Claude Code **from your paper's own repo** so the LaTeX clone lands right beside your code.

## One server for every session

However you install it, the command your client starts relays to **one shared server** per workspace,
started in the background on first use, so ten Claude sessions run one server rather than ten. Each
session still keeps its own changes and commits only its own lines. To run that server as a login
service, connect to it over HTTP, or opt out (`--standalone`), see [The shared server](shared-server.md).

## TeX is optional

Editing, git, and the PDF viewer all work with no TeX installed — only `compile` needs `latexmk` (the
default, and what Overleaf runs) or `tectonic` on your `PATH`. Pick either per call with
`compile { compiler: "tectonic" }`: a missing _default_ falls back to whichever of the two is
installed, while a backend you actually chose never does (see
[Compile backend](../configuration.md#compile-backend)). Not sure what you have? Ask Claude to run
`doctor` and it reports your engines, your TeX distribution, and where packages can be installed.

## Per-OS setup

Each guide covers both **Claude Code** and **Claude Desktop**:

- [macOS](macos.md)
- [Linux](linux.md) (Claude Desktop has no Linux build — use Claude Code)
- [Windows](windows.md)

All three end at the same place: the server registered over stdio, with a token resolved from an env
var, the GitHub CLI, or your OS git credential helper. Every session on a workspace shares one
[background server](shared-server.md); nothing to set up for it.

## Configuration

Prefer env vars — per-host tokens, the workspace root, the compiler? The
full reference, including per-host token resolution and the cross-platform notes, is in
[Configuration](../configuration.md).

## No machine of your own — an iPad, an iPhone, or a browser

- 📱 [**Claude Code on the web**](claude-code-web.md) — a cloud session reads your repo's `.mcp.json`
  and runs the server in its own VM, so the whole workflow (compile included, once the environment's
  setup script installs TeX) works from claude.ai/code or the Claude mobile app. The guide also says why
  a **custom connector** is not the answer: the Claude apps reach only remote servers over HTTPS, and
  this one holds your git token, writes your working tree, and pushes.

## Other MCP clients

The server speaks standard MCP over stdio, so any MCP-capable client should work.

- [**Codex**](codex.md) — local CLI and IDE extension setup, with a smoke check that uses the
  Codex CLI to discover tools and read a local LaTeX file.
- [**Gemini & Antigravity**](gemini.md) — Google Antigravity (`agy` CLI, App, IDE), **verified
  end-to-end** with `scripts/check-antigravity-mcp.mjs` in both shared-server and standalone modes,
  plus Gemini CLI and Gemini Code Assist, which share the stdio path
  `test/integration/geminiAntigravity.test.ts` covers but were not run themselves.
- [**Mistral**](mistral.md) — the Vibe Code CLI, **verified end-to-end** (the `[[mcp_servers]]`
  registration, the stdio handshake, and the tools/resources the guide names are covered by
  `test/integration/mistralVibe.test.ts`). Le Chat connectors are remote-only, so they can't
  reach a local stdio server.

These guides are written but **not yet verified end-to-end** — reports welcome:

- [**GitHub Copilot**](copilot.md) — Copilot agent mode in VS Code (and Visual Studio 2022).
