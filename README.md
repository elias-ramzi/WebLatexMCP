<div align="center">

<img src="assets/weblatexmcp-lockup.svg" alt="WebLatexMCP" width="100%" />

# WebLatexMCP

**Your AI workspace for writing, compiling, reviewing, and syncing LaTeX papers.**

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

<br/>

<img src="assets/ui-workspace.svg" alt="WebLatexMCP Web UI — Papers sidebar, multi-agent chat, and live PDF viewer" width="100%" />

</div>

---

**WebLatexMCP turns LaTeX authoring into a live, visual workspace with an AI co-author.** Organize
every Overleaf, GitHub, or local manuscript in one sidebar, chat with your agent beside a
hot-reloading PDF, edit source files together in real time, verify every citation against real
databases, and push to Overleaf only when you approve the diff.

## One workspace for every paper

Open the Web UI in your browser — or pin it as a native desktop app with `web-latex-mcp shortcut` —
and every manuscript lives side by side:

- **Organize all your papers** in folders and filterable labels, whether they live on **Overleaf**,
  **GitHub**, any Git remote, or a **plain local directory**.
- **Switch layouts on the fly** between **Chat + PDF** (Default), **LaTeX + PDF** (Overleaf style),
  or all three panes together, with draggable dividers and saved layouts per browser.
- **Pick your agent per paper** — switch models, reasoning effort, and permission modes (**Manual**,
  **Accept edits**, **Plan**, **Auto**) live, with interactive permission cards and context compaction.
- **Take it on your phone** — pair the [iPhone app](docs/iphone.md) over Wi-Fi or Tailscale to read
  compiled PDFs, leave notes, and chat with your paper's agent from anywhere.

## Co-edit LaTeX & run built-in skills

<p align="center">
  <img src="assets/ui-editor-and-skills.svg" alt="Live multi-tab LaTeX editor and one-click built-in academic skills" width="100%" />
</p>

The built-in **LaTeX panel** is a multi-tab CodeMirror editor that stays live-merged with your
agent's edits. Double-click any line in the PDF to jump to its source (**SyncTeX**), press
**Show in PDF** to go the other way, or highlight a passage to ask your agent about those exact
lines. Your typing and your agent's edits share one session and land in one clean commit.

Beside the composer, **built-in academic skills** are one click away on every paper and every agent
— from a multi-model [pre-submission peer review](https://claude.ai/artifact/Kg5Zuk3wvu9XfprmPgv2rR)
and DBLP/Crossref/OpenAlex citation audits to writing-guide reviews, proofreading, bibliography
normalization, and arXiv submission cleanup ([all skills](docs/skills.md)). Every skill stops at a
reviewable diff and is statically audited in CI with [NVIDIA SkillSpector](https://github.com/NVIDIA/skillspector) (0 findings).

## Annotate the PDF, compile locally, collaborate safely

<table>
  <tr>
    <td width="52%" valign="middle">
      <img src="slides/img/viewer-comment.jpg" alt="Annotating selected text in the live PDF viewer" width="100%" />
    </td>
    <td width="48%" valign="middle">
      <h3>Point at the PDF, not line numbers</h3>
      <p>
        Highlight any sentence in the live PDF and press <b>Annotate</b> — your note is mapped
        through SyncTeX to the exact <code>.tex</code> line and sent straight to your agent.
      </p>
      <p>
        For co-authors, drop <b>Shared comments</b> anywhere on a page. They travel as plain LaTeX
        comments through Git and Overleaf, complete with colored cards, replies, and author colors.
      </p>
      <p>
        Compiles run locally with <code>latexmk</code> (matching Overleaf) or <code>tectonic</code>,
        so your agent sees real compiler diagnostics, page counts, and layout geometry before
        claiming a figure fits.
      </p>
    </td>
  </tr>
</table>

## Verified citations & private-by-design credentials

<table>
  <tr>
    <td width="48%" valign="middle">
      <h3>Citations checked, tokens never leaked</h3>
      <p>
        References are looked up and verified against <b>DBLP</b>, <b>Crossref</b>, and
        <b>OpenAlex</b> — never hallucinated. <code>.bib</code> files are write-guarded, and
        parallel sessions isolate each agent's edits so pulls and pushes rebase cleanly without
        force-pushing.
      </p>
      <p>
        Everything runs locally on your machine with no cloud proxy. Store Overleaf and GitHub
        tokens directly in your <b>OS keychain</b> from <b>Settings → Credentials</b> (or the local
        credential portal) — tokens never pass through chat or touch <code>.git/config</code>.
      </p>
    </td>
    <td width="52%" valign="middle">
      <img src="slides/img/credential-portal.jpg" alt="Local OS keychain credential portal" width="100%" />
    </td>
  </tr>
</table>

## Get started

```bash
npx -y web-latex-mcp ui          # launch the workspace
npx -y web-latex-mcp shortcut    # add a desktop app button
```

Using a desktop app (**Claude Desktop**, **Antigravity**, **Mistral Vibe**, or **Codex**)? Ask your
agent to set it up for you — or see the [installation guides](docs/install/README.md):

> 👽 Set up WebLatexMCP from https://github.com/elias-ramzi/WebLatexMCP

## Documentation

[Web UI](docs/ui.md) · [Installation](docs/install/README.md) · [Skills](docs/skills.md) · [Tools](docs/tools.md) · [Configuration](docs/configuration.md) · [iPhone app](docs/iphone.md) · [Concurrency](docs/CONCURRENCY.md) · [Writing guide](docs/writing-guide.md)

## Contributing

Pull requests, bug reports, and ideas are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Run
[`/session-feedback`](.claude/skills/session-feedback/SKILL.md) at the end of a session to generate
ready-to-file issue reports with no manuscript content.

_Note on maturity: this project is largely vibe-coded and evolving fast — expect rough edges, and
please report anything that breaks._

## License

MIT
