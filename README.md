<div align="center">

<img src="assets/weblatexmcp-lockup.svg" alt="WebLatexMCP" width="100%" />

# WebLatexMCP

**Edit, compile, and sync your Overleaf projects with your agent.**

[![CI](https://github.com/elias-ramzi/WebLatexMCP/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/elias-ramzi/WebLatexMCP/actions/workflows/ci.yml)
&nbsp;
[![NVIDIA SkillSpector: 0 findings](https://img.shields.io/badge/SkillSpector-0%20findings-76B900?logo=nvidia&logoColor=white)](#skills)
&nbsp;
![Node ≥ 20](https://img.shields.io/badge/node-%E2%89%A5%2020-3C873A?logo=node.js&logoColor=white)
&nbsp;
![Platforms](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-444)
&nbsp;
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](#license)

**Works with** &nbsp; [![Claude](https://img.shields.io/badge/Claude-D97757?logo=anthropic&logoColor=white)](docs/install/README.md) &nbsp; [![Mistral](https://img.shields.io/badge/Mistral-FA520F?logo=mistralai&logoColor=white)](docs/install/mistral.md) &nbsp; [![Codex](assets/codex-badge.svg)](docs/install/codex.md) &nbsp; [![Gemini](https://img.shields.io/badge/Gemini-1C69FF?logo=googlegemini&logoColor=white)](docs/install/gemini.md)

</div>

---

**WebLatexMCP lets your agent work on your paper the way a co-author would** — rewriting the paragraph
you point at, compiling to find out what actually broke, checking a citation in databases like
Crossref or OpenAlex, looking at the typeset page before it tells you the figure fits. You review
every change, and nothing reaches Overleaf until you say so.

## Highlights

- 🖥️ **Web UI + live PDF review** — run `npx web-latex-mcp ui` (or click the desktop button `npx web-latex-mcp shortcut` adds) to organize papers into groups, add labels, and chat with an agent beside each live PDF. The viewer hot-reloads on every compile, works in a browser or a **VS Code** tab, and lets you leave notes on selected text for the agent to apply at the right source line ([details](docs/ui.md)).
- 🗂️ **Any project, with or without a remote** — Overleaf, GitHub, or a local folder.
- 🧪 **Local compiles** — two backends run on your machine: `latexmk`, which is what Overleaf runs, or `tectonic`.
- 📚 **Citations checked, not trusted** — API (CrossRef, OpenAlex) calls to verify, or add citations.
- 🧑‍⚖️ **Pre-submission peer review** — a multi-model reviewer panel, merged into one verified review ([how it works](https://claude.ai/artifact/Kg5Zuk3wvu9XfprmPgv2rR)).
- 🧩 **Bundled skills** — project cleanup, typo hunting, writing-guide review, citation audits, bibliography normalization.
- 🔐 **Private credential handling** — the local credential portal keeps tokens out of the agent's context. The server handles Git authentication, redacts tokens from tool output, and keeps them out of `.git/config`.

## Install

### Any MCP-compatible agent

Point your agent at this repo, or register `npx -y web-latex-mcp` as a stdio MCP server in your agent's
configuration (every [skill](#skills) is exposed automatically as an MCP prompt):

> 👽 Please setup the following MCP server https://github.com/elias-ramzi/WebLatexMCP

### Then, from the chat

Hand over a token and add your project. The token goes through a local page straight into your **OS
keychain** — never through the conversation:

> 👽 Open the credential portal for my Overleaf token, then add https://git.overleaf.com/… as "thesis".

Agent-specific guides — including per-OS setup, TeX backends, **Codex**, **Mistral**, **Gemini**,
**Claude Code**, the one-click **Claude Desktop** extension (`.mcpb`), iPad and browser — are in the
[installation guides](docs/install/README.md).

## Skills

Task-specific skills that drive the tools — each stops at the diff, so nothing is committed or pushed
unless you ask:

- **`/format-latex-project`** — split the main file into per-section `\input`s, move each figure/table into its own `\input` file, and reflow to one sentence per line.
- **`/arxiv-clean-project`** — run [arxiv-latex-cleaner](https://github.com/google-research/arxiv-latex-cleaner) to strip comments and draft macros (`\todo`, notes) for arXiv, as a separate submission copy or applied in place.
- **`/verify-citations`** — audit a document's references against DBLP, Crossref or OpenAlex, flag discrepancies, and write a local audit report.
- **`/format-bibliography`** — deduplicate, normalize cite keys, harmonize venues, propagate renames into `\cite`s.
- **`/proofread-document`** — hunt typos (spelling, doubled words, agreement, punctuation, LaTeX escapes).
- **`/review-writing-guide`** — review the paper against the [writing guide](docs/writing-guide.md) and report prioritized suggestions with a concrete rewrite each.
- **`/peer-review`** — pre-submission review of an ML paper: summary, strengths, weaknesses, minor weaknesses, questions, typos (the plugin's `/review-paper` command runs it as a multi-model panel merged by a triage agent).
- **`/summarize-paper`** — write/update a small local summary of the paper (git-excluded) so future sessions start fast.

Every bundled skill, and every command and agent the plugin ships, is scanned on each pull request by
NVIDIA's [SkillSpector](https://github.com/NVIDIA/skillspector) (static rules, `--no-llm`), and any
finding fails CI. Today every skill scores 0/100 with no findings.

**How you get them depends on your agent:**

- **Any MCP-compatible agent** — nothing to install: every skill ships with the server as an **MCP prompt**, in the agent's prompt menu.
- **Claude Code** — installing the plugin (see the [skills guide](docs/skills.md#installing)) lets the agent pick a skill up when your request matches it, and adds paper commands (`/review-paper`, `/hunt-typo`, `/format-latex`, `/review-writing`, `/rewrite-mode`, named `/web-latex-mcp:<command>`) and the subagents they dispatch.
- **Claude Desktop** — for the same automatic behavior, zip each folder under [`.claude/skills/`](.claude/skills/) and upload them under **Customize → Skills**.

See the [skills guide](docs/skills.md) for what each skill does, [step-by-step installation](docs/skills.md#installing),
and [the two ways a skill runs](docs/skills.md#two-ways-a-skill-runs).

## Documentation

Everything above in depth: [Configuration](docs/configuration.md), [Tools](docs/tools.md), [Web UI](docs/ui.md), [iPhone app](docs/iphone.md), [Skills](docs/skills.md), [Concurrency](docs/CONCURRENCY.md), [Writing guide](docs/writing-guide.md)

## Contributing

This repo **accepts pull requests** — bug reports, feature ideas, docs fixes, and code changes are all
welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to get set up, run the local gate, and open a PR.

**Telling us how a session went is a contribution too**: run the
[`/session-feedback`](.claude/skills/session-feedback/SKILL.md) skill at the end of a session and it
writes up what to improve as ready-to-file issue bodies
([details](CONTRIBUTING.md#feedback-from-a-session)).

A note on maturity: this project is largely vibe-coded, so treat it as best-effort rather than
battle-tested. Robustness isn't guaranteed — expect rough edges, and please report them. It has been
mostly tested on these setups: VS Code + Claude Code extension, the Claude Code CLI, and Claude Desktop
for macOS.

## License

MIT
