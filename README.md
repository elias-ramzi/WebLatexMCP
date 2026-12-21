<div align="center">

<img src="assets/weblatexmcp-lockup.svg" alt="WebLatexMCP" width="100%" />

# WebLatexMCP

**An AI workspace and MCP server for writing, compiling, reviewing, and syncing LaTeX papers.**

[![CI](https://github.com/elias-ramzi/WebLatexMCP/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/elias-ramzi/WebLatexMCP/actions/workflows/ci.yml)
&nbsp;
[![NVIDIA SkillSpector: 0 findings](https://img.shields.io/badge/SkillSpector-0%20findings-76B900?logo=nvidia&logoColor=white)](#built-in-skills)
&nbsp;
![Node ≥ 20](https://img.shields.io/badge/node-%E2%89%A5%2020-3C873A?logo=node.js&logoColor=white)
&nbsp;
![Platforms](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-444)
&nbsp;
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](#license)

**Works with** &nbsp; [![Claude](https://img.shields.io/badge/Claude-D97757?logo=anthropic&logoColor=white)](docs/install/desktop-extension.md) &nbsp; [![Antigravity](https://img.shields.io/badge/Antigravity-1C69FF?logo=googlegemini&logoColor=white)](docs/install/antigravity.md) &nbsp; [![Mistral Vibe](https://img.shields.io/badge/Mistral%20Vibe-FA520F?logo=mistralai&logoColor=white)](docs/install/mistral.md) &nbsp; [![Codex](assets/codex-badge.svg)](docs/install/codex.md)

</div>

---

**WebLatexMCP lets your agent work on your paper the way a co-author would** — rewriting the paragraph
you highlight in the PDF, compiling locally to catch real LaTeX errors, verifying every citation
against DBLP, Crossref, and OpenAlex, and inspecting the typeset page before claiming a figure fits
or a page limit holds. You stay in control of every edit, and nothing reaches Overleaf or GitHub
until you approve it.

## Why WebLatexMCP

- 🖥️ **A dedicated workspace for your papers** — organize manuscripts into groups and labels, chat with your chosen agent, edit LaTeX in a multi-tab CodeMirror editor, and read a hot-reloading PDF side by side. Double-click the PDF to jump to source (SyncTeX), highlight text to send targeted notes to your agent, or leave Git-backed shared comments for co-authors ([details](docs/ui.md)). Also pairs with an [iPhone app](docs/iphone.md) over your private network.
- 🧪 **Real compiles & visual page checks** — builds locally with `latexmk` (matching Overleaf) or `tectonic`, parses errors and warnings back to exact source lines, and lets the agent inspect page counts, layout geometry, and rendered pages.
- 📚 **Citations verified, never hallucinated** — searches and audits references against **DBLP**, **Crossref**, and **OpenAlex**, guards `.bib` files against accidental edits, and keeps cite keys and `\cite{…}` calls consistent.
- 🧑‍⚖️ **Pre-submission peer review** — run a multi-model reviewer panel (independent reviewers, devil's advocate, novelty scout, typo hunter) merged into one verified, line-anchored review ([how it works](https://claude.ai/artifact/Kg5Zuk3wvu9XfprmPgv2rR)).
- 🗂️ **Safe Git & Overleaf collaboration** — works with Overleaf, GitHub, any Git remote, or a plain local folder. Parallel sessions and your own manual edits stay isolated, rebase cleanly without force-pushing, and stop at a reviewable diff.
- 🔐 **Local-first & private by design** — runs on your machine with no cloud proxy. Tokens go straight into your OS keychain (never through chat or `.git/config`), and every bundled skill is statically audited in CI with [NVIDIA SkillSpector](https://github.com/NVIDIA/skillspector) (0 findings).

## Built-in skills

Ready-to-run academic workflows — available one click away in the UI and in your desktop app, each
stopping at the diff so nothing is committed or pushed unless you ask:

- **`/peer-review`** — pre-submission ML conference review: claim–evidence map, checklist, severity × fixability, and prioritized action plan (or `/review-paper` for the multi-model panel).
- **`/verify-citations`** — audit every reference (`.bib`, `thebibliography`, or Markdown) against DBLP, Crossref, and OpenAlex and write a local audit report.
- **`/review-writing-guide`** — check prose, floats, equations, and signposting against the [writing guide](docs/writing-guide.md) with concrete rewrites.
- **`/proofread-document`** — hunt typos, doubled words, punctuation, and unescaped LaTeX characters without altering your style.
- **`/format-bibliography`** — deduplicate entries, normalize cite keys, harmonize venues, and propagate renames into `\cite{…}`.
- **`/format-latex-project`** — split monolithic `.tex` files into per-section/figure/table `\input`s and reflow to one sentence per line (verified PDF-identical).
- **`/arxiv-clean-project`** — strip comments and draft macros (`\todo`, notes) with [arxiv-latex-cleaner](https://github.com/google-research/arxiv-latex-cleaner) for submission.
- **`/summarize-paper`** — maintain a local, git-excluded cheat-sheet of the paper so new sessions start fast.

See the [skills guide](docs/skills.md) for details on each workflow.

## Get started

Launch the workspace directly:

```bash
npx -y web-latex-mcp ui          # or `npx -y web-latex-mcp shortcut` to add a desktop app button
```

Or ask your agent to set it up for you:

> 👽 Set up WebLatexMCP from https://github.com/elias-ramzi/WebLatexMCP

For desktop app setup (`npx -y web-latex-mcp setup <antigravity|mistral-vibe|claude-desktop>`), the
one-click Claude Desktop `.mcpb` bundle, and per-OS details, see the
[installation guides](docs/install/README.md).

## Documentation

[Web UI](docs/ui.md) · [Installation](docs/install/README.md) · [Skills](docs/skills.md) · [Tools](docs/tools.md) · [Configuration](docs/configuration.md) · [iPhone app](docs/iphone.md) · [Concurrency](docs/CONCURRENCY.md) · [Writing guide](docs/writing-guide.md)

## Contributing

Pull requests, bug reports, and ideas are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). You can
also run [`/session-feedback`](.claude/skills/session-feedback/SKILL.md) at the end of a session to
generate ready-to-file issue reports with no manuscript content.

_Note on maturity: this project is largely vibe-coded and evolving fast — expect rough edges, and
please report anything that breaks._

## License

MIT
