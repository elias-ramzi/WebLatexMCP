# WebLatexMCP with Antigravity

Antigravity natively loads **plugins** containing both an MCP server (`mcp_config.json`) and
progressive-disclosure **skills** (`skills/<name>/SKILL.md`), so one command installs the server and
every bundled LaTeX skill globally.

## One-command setup

```bash
npx -y web-latex-mcp setup antigravity
```

This creates `~/.gemini/config/plugins/web-latex-mcp/` with:

- `plugin.json` — plugin manifest (can be toggled in Antigravity's **Plugins** settings).
- `mcp_config.json` — registers `npx -y web-latex-mcp` over stdio (pass `--local` if you are running
  from a local git clone).
- `skills/<name>/SKILL.md` — all bundled LaTeX skills (`verify-citations`, `proofread-document`,
  `peer-review`, `review-writing-guide`, `format-latex-project`, `format-bibliography`,
  `arxiv-clean-project`, `summarize-paper`, `session-feedback`).

Restart Antigravity (or reload plugins) so it picks up the new plugin.

## Connect your token and project

Tokens stay out of `mcp_config.json`. From an Antigravity chat:

> Open the credential portal for my Overleaf token, then add `https://git.overleaf.com/…` as "thesis".

`credential_portal` opens a local `127.0.0.1` page that writes your token straight to your OS
keychain, and `register_project` persists your paper in `~/.web-latex-mcp/projects` — the same
workspace and shared server used by `npx web-latex-mcp ui` and other MCP clients.

## Using skills

Because the plugin installs the `SKILL.md` files into Antigravity's global plugin directory, skills
are **model-invoked** automatically when your request matches (for example, _"verify my citations"_
or _"proofread this paper"_). You can also inspect the server's tools under **Additional Options
(…) → MCP Servers**.

## Upgrading

Re-run the setup command to refresh the installed skills after updating `web-latex-mcp`:

```bash
npx -y web-latex-mcp setup antigravity
```
