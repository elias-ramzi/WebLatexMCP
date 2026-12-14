# WebLatexMCP with Gemini & Antigravity

WebLatexMCP is a standard MCP server over **stdio**, so it works with Google's Gemini and
Antigravity tools with no code changes — only registration. Verified end-to-end with
**Antigravity** (`agy`, shared-server and `--standalone` modes) and covered by
`test/integration/geminiAntigravity.test.ts`.

This guide covers both configuration families:

- **Google Antigravity** (Antigravity CLI `agy`, Antigravity App, Antigravity IDE, and IDE
  extensions) — reads `mcp_config.json`.
- **Gemini CLI & Gemini Code Assist** (VS Code / IntelliJ agent mode) — reads `settings.json`.

For **prerequisites** (Node.js ≥ 20, git 2.25 or newer, and TeX + `latexmk`/`tectonic` for the
`compile` tool only) and for **authentication** (per-host token resolution: env var → `gh auth token`
→ git credential helper, or the `credential_portal` from the chat), follow steps 1–3 of your platform
guide — they are client-agnostic: [macOS](macos.md) · [Linux](linux.md) · [Windows](windows.md).
This guide picks up at registration.

## Google Antigravity (CLI, App, IDE)

### Register from the terminal (`agy mcp`)

Register WebLatexMCP globally in `~/.gemini/config/mcp_config.json` with one command:

```bash
agy mcp add web-latex-mcp -- npx -y web-latex-mcp
```

Run `agy mcp list` to confirm the entry, then start a new Antigravity session (in the CLI, run
`/mcp` to check that `web-latex-mcp` is connected).

The default command starts or reuses the [shared server](shared-server.md). To use a single
in-process server instead, pass `--standalone`:

```bash
agy mcp add web-latex-mcp -- npx -y web-latex-mcp --standalone
```

Once connected, ask Antigravity to call `server_info`, then register a local folder or Overleaf
project right from the chat — see
[credential and project setup](README.md#your-token-and-your-project--from-the-chat). Local
folders need no Git credentials.

### Or edit `mcp_config.json` directly

Antigravity merges MCP servers from two config files:

- **Global:** `~/.gemini/config/mcp_config.json` — active in every Antigravity session.
- **Workspace:** `<workspace>/.agents/mcp_config.json` — active only in that workspace.

Add a `web-latex-mcp` entry under `mcpServers`:

```json
{
  "mcpServers": {
    "web-latex-mcp": {
      "command": "npx",
      "args": ["-y", "web-latex-mcp"]
    }
  }
}
```

From a local clone (`npm ci && npm run build`), point directly at `dist/index.js`:

```json
{
  "mcpServers": {
    "web-latex-mcp": {
      "command": "node",
      "args": ["/path/to/WebLatexMCP/dist/index.js"]
    }
  }
}
```

You can also pre-register projects in `"env"` (`WEB_LATEX_MCP_PROJECTS`,
`WEB_LATEX_MCP_DEFAULT_PROJECT`) instead of calling `register_project` in chat — see
[Configuration](../configuration.md) for every environment variable and the token-resolution order.

### Verify from a source checkout

With the Antigravity CLI (`agy`, tested with 1.5.30) on your `PATH`, build the package and run the
smoke check:

```bash
npm ci
npm run build
node scripts/check-antigravity-mcp.mjs
node scripts/check-antigravity-mcp.mjs --standalone
```

The check creates a temporary workspace with `.agents/mcp_config.json` and a sample `main.tex`,
runs `agy -p` to verify tool discovery, server mode (`daemon` or `stdio`), local project
registration, and `read_file`, then stops the temporary daemon and cleans up. It needs no TeX, Git
remote, or token.

## Gemini CLI & Gemini Code Assist

Gemini CLI and Gemini Code Assist (agent mode) share `settings.json` (project overrides home):

- **Home / global:** `~/.gemini/settings.json` — active in every Gemini session.
- **Project:** `<project>/.gemini/settings.json` — active only when Gemini runs from that
  directory.

### Register with `npx` (no clone, no build)

Add an `mcpServers` entry to `~/.gemini/settings.json` (create the file if it does not exist):

```json
{
  "mcpServers": {
    "web-latex-mcp": {
      "command": "npx",
      "args": ["-y", "web-latex-mcp"],
      "env": {
        "WEB_LATEX_MCP_PROJECTS": "{\"paper\":{\"gitUrl\":\"https://github.com/me/paper\",\"branch\":\"main\"}}",
        "WEB_LATEX_MCP_DEFAULT_PROJECT": "paper",
        "GITHUB_TOKEN": "$GITHUB_TOKEN"
      }
    }
  }
}
```

Gemini CLI expands `$VAR` and `${VAR}` in `settings.json` string values from your environment, so
the token stays out of the file. Drop the `GITHUB_TOKEN` line entirely if you authenticate with
the credential portal, `gh`, or a git credential helper.

For an Overleaf project, use its Git URL and token instead:

```json
"WEB_LATEX_MCP_PROJECTS": "{\"thesis\":{\"gitUrl\":\"https://git.overleaf.com/0123456789abcdef\",\"rootFile\":\"main.tex\"}}",
"OVERLEAF_GIT_TOKEN": "$OVERLEAF_GIT_TOKEN"
```

From a local clone, replace `"command": "npx"` / `"args": ["-y", "web-latex-mcp"]` with
`"command": "node"` / `"args": ["/path/to/WebLatexMCP/dist/index.js"]`.

### Or add it from Gemini CLI

Recent Gemini CLI versions ship an `mcp` subcommand that edits `settings.json` for you:

```bash
gemini mcp add web-latex-mcp -- npx -y web-latex-mcp
```

If your version lacks `gemini mcp add`, edit `settings.json` by hand as shown above — that always
works.

### Verify in Gemini CLI

1. Start Gemini CLI (or reload the Gemini Code Assist window) so it launches the server.
2. Run `/mcp` in Gemini CLI — `web-latex-mcp` should appear as **connected**, listing its tools
   (`server_info`, `register_project`, `project_sync`, `list_files`, `read_file`, `edit_file`,
   `compile`, `status`, `push`, …).
3. Ask Gemini to run `server_info` or `project_sync` then `list_files` on your project.

To smoke-test the server on its own, without any client:

```bash
WEB_LATEX_MCP_PROJECTS='{}' npx -y web-latex-mcp --standalone
```

It logs `server ready on stdio` to **stderr** and waits for JSON-RPC (Ctrl-C to quit).

## Notes specific to Gemini & Antigravity

- **Tool confirmations.** Gemini CLI prompts before each MCP tool call by default; adding
  `"trust": true` to its `mcpServers` entry skips per-call prompts (including mutating tools like
  `write_file`, `commit`, `push`, so enable only if comfortable). In Antigravity, tool approvals
  follow your active execution mode (`--mode` / settings).
- **Schema compatibility.** WebLatexMCP strips root `$schema` dialect stamps from all advertised
  input and output schemas, and every tool — including structured edit and confirmation inputs —
  registers and executes cleanly in Antigravity.
- **In-context guides.** The writing and concurrency guides are surfaced both as MCP `instructions`
  and as fetchable **resources** (`guide://latex/writing-guide`, `guide://latex/concurrency`), so
  they remain reachable even on clients that read one but not the other. See
  [Configuration → Guides](../configuration.md#guides-surfaced-to-the-client).
- **Skills.** Every bundled LaTeX skill is surfaced through the `list_skills` tool and as an MCP
  prompt, so Gemini and Antigravity can discover and follow them without a Claude Code plugin.
  Antigravity users can also run `agy plugin install <path-to-repo>` to import the bundled skills
  and MCP server configuration from `.claude-plugin/`.
