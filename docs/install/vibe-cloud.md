# WebLatexMCP in a Vibe cloud session

The **Vibe Code CLI** guide ([mistral.md](mistral.md)) covers running Vibe on your own machine. This
page covers the other case: a **Vibe cloud session** — Vibe running in a remote sandbox with this
repository cloned into it, driven from a browser or another device.

No code change is needed; the repository ships the one file a cloud session reads:
[`.vibe/config.toml`](../../.vibe/config.toml) at the repo root. Vibe loads the **project-level**
config (`./.vibe/config.toml`) whenever it runs from a directory, so a session started from this
repo registers the server automatically:

```toml
[[mcp_servers]]
name = "web-latex-mcp"
transport = "stdio"
command = "npx"
args = ["-y", "web-latex-mcp"]
startup_timeout_sec = 30
tool_timeout_sec = 120
```

`command = "npx"` means the session needs **Node ≥ 20** and reachability to `registry.npmjs.org`,
and nothing else: no clone, no build. (To run from a local checkout instead, point `command` at
`node` with `args = ["/path/to/WebLatexMCP/dist/index.js"]` — see [mistral.md](mistral.md).)

> [!NOTE]
> Le Chat MCP connectors are a different surface: they only reach **remote** servers over HTTPS,
> and this server is a local stdio process — see [A note on Le Chat](mistral.md#a-note-on-le-chat).

## What works in a cloud session, and what doesn't

| Capability                                                                  | In a cloud session | Why                                                                                                                          |
| --------------------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `read_file` / `write_file` / `edit_file` / `list_files` / `status` / `diff` | ✅                 | Ordinary filesystem work in the sandbox                                                                                      |
| `project_sync` / `commit` / `push` / `discard` / `reset_to_remote`          | ✅                 | Real git, with a token from the session environment (see [Tokens](#tokens))                                                  |
| `compile`                                                                   | ✅                 | Once TeX is installed in the session environment (see [TeX](#tex))                                                           |
| `render_pages`                                                              | ✅                 | `@napi-rs/canvas` ships a prebuilt linux-x64 binary — **this is how you look at the PDF from a browser or phone**            |
| `list_references` / `check_citations`                                       | ✅                 | Local parsing, no network                                                                                                    |
| `search_references` / `add_citation`                                        | ✅\*               | \*If the sandbox has an egress allowlist, add `dblp.org`, `api.crossref.org`, `api.openalex.org` (see [Network](#network))   |
| `doctor`                                                                    | ✅                 | Worth running first in a fresh session                                                                                       |
| `viewer`                                                                    | ❌                 | It binds `127.0.0.1` inside a sandbox you have no route to. `render_pages` is the replacement                                |
| `credential_portal`                                                         | ❌                 | Same reason — the page is loopback-only. Put the token in the session's environment instead                                  |
| Your clone surviving the session                                            | ⚠️                 | Cloud sandboxes are reclaimed after a period of inactivity. **`push` before you stop**, or the work is gone with the sandbox |

## 1. Start the session from this repository

Point the Vibe cloud session at this repo (or any repo that carries the same
`.vibe/config.toml` — e.g. a small `latex-workbench` repo of yours, if your paper itself is only
on Overleaf). The project-level config is read at session start, so `web-latex-mcp` is registered
before the first prompt.

The session's working directory is the clone, which is a git repo, so the
[workspace-local default](../configuration.md#workspace-local-clones) applies unchanged: LaTeX
clones land under `.web_latex_mcp/`, the server adds that to the clone's `.git/info/exclude` at
startup so they never show up in your diff, and `compile` surfaces the PDF at
`.web_latex_mcp/<project>.pdf` beside the clone.

## 2. Add your project from the chat

No project configuration lives in the committed file. Once the session is up:

> 👽 Add my Overleaf project https://git.overleaf.com/… and call it "thesis".

`register_project` persists it to the workspace's `registry.json`, so it survives server restarts
within the session. To have a project present at boot instead, set
[`WEB_LATEX_MCP_PROJECTS`](../configuration.md#environment-variables) in the session's environment —
the file itself must stay free of it, because it is committed.

## 3. Tokens — session secrets, never the repo

The [per-host resolution order](../configuration.md#tokens--resolved-per-host) is unchanged — the
server reads whichever it finds first. In a cloud session the practical route is the session
environment's secret/variable mechanism:

```
OVERLEAF_GIT_TOKEN=olp_…
GITHUB_TOKEN=ghp_…
```

Two cautions:

- **Never commit a token.** `.vibe/config.toml` has no `env` block on purpose, and TOML has no
  documented `$VAR` interpolation for this file — anything in `[mcp_servers.env]` would be stored
  literally in git. Keep tokens in the session's secrets, which are not part of the repository.
- **Anyone who can use the session can read its variables.** Do not put a personal token in a
  shared or organization-wide environment.

GitHub is often already handled: if the session authenticates to its attached repositories through
its own git proxy, that covers the repo the session started from. Registering a **different**
GitHub repo as a project needs a `GITHUB_TOKEN` in the environment as well.

### From a phone

You do not need to open or edit any file to set the token — the environment's variables are edited in
the cloud console, not in the repository. Open the console in your phone's browser (or any browser),
pick the environment your sessions use, and add the variable in its secrets/variables field:

```
OVERLEAF_GIT_TOKEN=olp_…
```

If the editor only works on a desktop browser, do this one step from any computer — the environment
is shared, and once it is saved, sessions started from your phone pick the variable up on their
next start. Then, from the phone's chat:

> 👽 Add my Overleaf project https://git.overleaf.com/… as "thesis", then sync it.

`project_sync` and `push` authenticate from `OVERLEAF_GIT_TOKEN` — the token never enters the
conversation. **Never paste the token into a chat** (including to an agent): if one leaks into a
conversation, revoke it in Overleaf (Account Settings → Git integration) and generate a new one.
`credential_portal` is not an option in a cloud session — its page is loopback-only — which is why
the environment variable is the route here.

## 4. TeX

Editing, git and `render_pages` work with no TeX installed — only `compile` needs `latexmk` (the
default, and what Overleaf runs) or `tectonic` on `PATH`. If your Vibe cloud environment supports a
setup/bootstrap script, install TeX there so it lands in the environment's cached image and later
sessions start with it already present:

```bash
#!/bin/bash
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq || true
apt-get install -y --no-install-recommends \
  latexmk texlive-latex-recommended texlive-fonts-recommended || true
apt-get install -y --no-install-recommends \
  texlive-latex-extra texlive-science texlive-fonts-extra biber || true
```

Keep every install guarded with `|| true` so a transient package-mirror hiccup costs a package,
not the session. When a build fails on a package your TeX doesn't have, `compile` returns it in
`missingPackages`, so append exactly that package rather than installing a distribution-sized set
up front. If the environment has no setup script, install the same packages at the start of the
session, or ask the agent to run [`doctor`](../tools.md) first — it reports the engines it found,
the TeX distribution, and where packages can be installed.

## 5. Network

If the sandbox restricts egress, make sure the allowlist covers your git host — `git.overleaf.com`
for Overleaf projects — plus, for the bibliography tools, `dblp.org`, `api.crossref.org` and
`api.openalex.org`. Add **all three** backends, not just one: the server tries DBLP, then Crossref,
then OpenAlex and substitutes one it cannot reach, so allowing only one leaves nothing to fall
back to. `registry.npmjs.org` is needed for the `npx` in `.vibe/config.toml`.

## 6. Verify in the session

1. Run **`/mcp`** (alias `/connectors`) — `web-latex-mcp` should be listed. `/mcp web-latex-mcp`
   lists its tools (`doctor`, `register_project`, `project_sync`, `list_files`, `compile`,
   `render_pages`, `status`, `push`, …).
2. Ask Vibe to run **`doctor`**, then:

   > 👽 Add my Overleaf project https://git.overleaf.com/… as "thesis", then compile it and show me page 1.

   `compile` then `render_pages` is the loop that replaces the `viewer` here: the PNG comes back
   inlined in the conversation, on whatever device you are holding.

## Skills in a cloud session

The bundled [skills](../skills.md) travel with the server as **MCP prompts**, so
`/web-latex-mcp:verify-citations` and friends are available as soon as the session connects — no
installation step. The `list_skills` tool lets the model fetch a procedure itself.

## Parallel sessions are not parallel here

[Parallel sessions on one clone](../CONCURRENCY.md#parallel-sessions-on-one-clone) coordinate
server processes that **share a filesystem**. Two cloud sessions are two sandboxes with two clones
and see nothing of each other, so they meet where two people would: at the git remote, through
`push` and its conflict payload. Run one cloud session per project, or treat a second one as a
co-author rather than as a peer session.
