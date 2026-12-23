<div align="center">

<img src="assets/weblatexmcp-lockup.svg" alt="WebLatexMCP" width="100%" />

# WebLatexMCP

**Your AI workspace for writing, compiling, reviewing, and syncing LaTeX papers.**

[![CI](https://github.com/elias-ramzi/WebLatexMCP/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/elias-ramzi/WebLatexMCP/actions/workflows/ci.yml)
&nbsp;
[![NVIDIA SkillSpector: 0 findings](https://img.shields.io/badge/SkillSpector-0%20findings-76B900?logo=nvidia&logoColor=white)](#security--privacy)
&nbsp;
![Node ≥ 20](https://img.shields.io/badge/node-%E2%89%A5%2020-3C873A?logo=node.js&logoColor=white)
&nbsp;
![Platforms](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux%20%C2%B7%20Windows-444)
&nbsp;
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](#license)

**Works with** &nbsp; [![Claude](https://img.shields.io/badge/Claude-D97757?logo=anthropic&logoColor=white)](docs/install/desktop-extension.md) &nbsp; [![Antigravity](https://img.shields.io/badge/Antigravity-1C69FF?logo=googlegemini&logoColor=white)](docs/install/antigravity.md) &nbsp; [![Mistral Vibe](https://img.shields.io/badge/Mistral%20Vibe-FA520F?logo=mistralai&logoColor=white)](docs/install/mistral.md) &nbsp; [![Codex](assets/codex-badge.svg)](docs/install/codex.md)

<br/>

<img src="assets/ui-workspace.png" alt="WebLatexMCP Web UI — Papers sidebar with Argus and Reins, agent chat, and live Argus PDF viewer" width="100%" />

</div>

---

Organize every **Overleaf**, **GitHub**, or local paper in one workspace: chat with your chosen
agent beside a hot-reloading PDF, switch layouts between **Chat + PDF** and **LaTeX + PDF**, pair
with the [iPhone app](docs/iphone.md), and push only when you approve the diff.

## Co-edit LaTeX & run built-in skills

<p align="center">
  <img src="assets/ui-reins-editor.png" alt="Live LaTeX editor and compiled Reins PDF side by side" width="100%" />
</p>

<p align="center">
  <img src="assets/ui-reins-skills.png" alt="One-click built-in academic skills beside the live Reins PDF" width="100%" />
</p>

Edit source files in a multi-tab CodeMirror editor that stays live-merged with your agent's edits
and jumps both ways with **SyncTeX**. One click launches [built-in academic skills](docs/skills.md)
across every agent — including a multi-model [peer review panel](https://claude.ai/artifact/Kg5Zuk3wvu9XfprmPgv2rR),
citation audits, writing-guide review, proofreading, bibliography cleanup, and arXiv packaging.

## Annotate the PDF, compile locally, verify citations

<table>
  <tr>
    <td width="50%" valign="middle">
      <img src="assets/ui-viewer-comment.png" alt="Annotating selected text in the live Argus PDF viewer" width="100%" />
    </td>
    <td width="50%" valign="middle">
      <p>
        Highlight any sentence in the PDF to <b>Annotate</b> for your agent at the exact
        <code>.tex</code> line, or leave Git-backed <b>Shared comments</b> for co-authors.
      </p>
      <p>
        Compiles run locally with <code>latexmk</code> (matching Overleaf) or <code>tectonic</code>
        so your agent checks real errors and page layout. Citations can be checked across two
        streams — <b>arXiv</b> for full author lists and <b>Crossref</b> / <b>OpenAlex</b> for
        published venues and DOIs — to help reduce hallucinations, and parallel sessions keep edits
        isolated until you commit and push.
      </p>
    </td>
  </tr>
</table>

## Get started

Ask your agent (**Claude**, **Antigravity**, **Mistral Vibe**, or **Codex**) to set it up for you:

> 👽 Set up WebLatexMCP from https://github.com/elias-ramzi/WebLatexMCP

Prefer manual setup? See the [installation guides](docs/install/README.md).

## Security & privacy

Everything runs locally on your machine with no cloud proxy. Overleaf and GitHub tokens are stored
directly in your **OS keychain** via **Settings → Credentials** (or the local credential portal) —
they never pass through chat or touch `.git/config`, and `.bib` edits are write-guarded. Every
bundled skill is statically audited in CI with [NVIDIA SkillSpector](https://github.com/NVIDIA/skillspector)
(0 findings).

## Documentation

[Web UI](docs/ui.md) · [Installation](docs/install/README.md) · [Skills](docs/skills.md) · [Tools](docs/tools.md) · [Configuration](docs/configuration.md) · [iPhone app](docs/iphone.md) · [Concurrency](docs/CONCURRENCY.md) · [Writing guide](docs/writing-guide.md)

## Contributing & License

Pull requests, bug reports, and ideas are welcome ([CONTRIBUTING.md](.github/CONTRIBUTING.md), or run
[`/session-feedback`](.claude/skills/session-feedback/SKILL.md)). Largely vibe-coded and evolving
fast — expect rough edges. Licensed under **MIT**.
