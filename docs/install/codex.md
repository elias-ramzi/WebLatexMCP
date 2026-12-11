# Codex

Install Node.js 20+ and npm on the machine running Codex. Register WebLatexMCP from a terminal:

```bash
codex mcp add web-latex-mcp -- npx -y web-latex-mcp
```

Run `codex mcp list` to check the configuration, then open a new Codex session. In the CLI, run
`/mcp` to check that the server connected. The IDE extension shares the local MCP configuration.
[OpenAI's MCP setup guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)

Ask Codex to call WebLatexMCP's `server_info` tool. To try it on an existing LaTeX folder, ask
Codex to register that absolute path as a local project named `paper` and read `main.tex` with
`read_file`. Local projects need no Git credentials. For Overleaf, see the
[credential and project setup](README.md#your-token-and-your-project--from-the-chat).

Codex launches the server over stdio. The usual command starts or reuses the
[shared server](shared-server.md). To use a single in-process server, register
`npx -y web-latex-mcp --standalone` as the command instead.

## Verify from a source checkout

With the Codex CLI (tested with 0.177.1) on your PATH, build the package and run the smoke check:

```bash
npm ci
npm run build
node scripts/check-codex-mcp.mjs
node scripts/check-codex-mcp.mjs --standalone
```

The check uses a temporary Codex configuration and a sample LaTeX project. It calls the
server through Codex's app-server to verify tool discovery, server mode, project registration,
and file contents. It does not start a model turn or require TeX, a Git remote, or a token.
