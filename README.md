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

**Works with** &nbsp; [![Antigravity](https://img.shields.io/badge/Antigravity-1C69FF?logo=googlegemini&logoColor=white)](docs/install/antigravity.md) &nbsp; [![Mistral Vibe](https://img.shields.io/badge/Mistral%20Vibe-FA520F?logo=mistralai&logoColor=white)](docs/install/mistral.md) &nbsp; [![Codex](assets/codex-badge.svg)](docs/install/codex.md) &nbsp; [![Claude](https://img.shields.io/badge/Claude-D97757?logo=anthropic&logoColor=white)](docs/install/desktop-extension.md)

</div>

---

Organize every **Overleaf**, **GitHub**, or local paper in one local workspace:

- **Chat beside your live PDF** with Antigravity, Mistral Vibe, Codex, or Claude.
- **Co-edit LaTeX** in a multi-tab CodeMirror editor, live-merged with your agent's edits and synced both ways with **SyncTeX**.
- **Choose your layout** — **Chat + PDF**, **LaTeX + PDF**, or all three panels together — and push only when you approve the diff.

<p align="center">
  <img src="assets/ui-workspace.png" alt="WebLatexMCP Web UI — Papers sidebar with Argus and Reins, agent chat on the left, live Argus PDF on top right, and multi-tab LaTeX editor underneath" width="100%" />
</p>

## Run built-in academic skills

<table>
  <tr>
    <td width="48%" valign="middle">
      <p>
        One click launches <a href="docs/skills.md">built-in academic skills</a> across every
        agent — no prompt engineering required:
      </p>
      <ul>
        <li><b>Peer review</b> — multi-model <a href="https://claude.ai/artifact/Kg5Zuk3wvu9XfprmPgv2rR">review panel</a></li>
        <li><b>Verify citations</b> — audit references &amp; author lists</li>
        <li><b>Review writing guide</b> &amp; <b>Proofread document</b></li>
        <li><b>Format bibliography</b>, <b>Format LaTeX</b> &amp; <b>arXiv clean</b></li>
      </ul>
    </td>
    <td width="52%" valign="middle">
      <img src="assets/ui-skills.png" alt="One-click built-in academic skills in the WebLatexMCP Web UI" width="100%" />
    </td>
  </tr>
</table>

## Annotate the PDF, compile locally, verify citations

<table>
  <tr>
    <td width="50%" valign="middle">
      <img src="assets/ui-viewer-comment.png" alt="Annotating selected text in the live Argus PDF viewer" width="100%" />
    </td>
    <td width="50%" valign="middle">
      <p>
        Highlight any sentence in the PDF to <b>Annotate</b> (private, in-memory notes anchored to
        the exact <code>.tex</code> line for your AI assistant) or <b>Comment</b> (Git-backed shared
        comments stored in <code>.weblatexmcp/comments/</code> as one file per thread with a
        <code>history/</code> folder for archived/deleted threads, shown as UI-only pop-up pins on
        the PDF for co-authors — never baked into the compiled PDF).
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

Copy and paste this into your agent (**Antigravity**, **Mistral Vibe**, **Codex**, or **Claude**):

```text
Set up WebLatexMCP from https://github.com/elias-ramzi/WebLatexMCP
```

Prefer manual setup? See the [installation guides](docs/install/README.md).

## Security & privacy

Everything runs locally on your machine with no cloud proxy. Overleaf and GitHub tokens are stored
directly in your **OS keychain** via **Settings → Credentials** (or the local credential portal) —
they never pass through chat or touch `.git/config`, and `.bib` edits are write-guarded. Every
bundled skill is statically audited in CI with [NVIDIA SkillSpector](https://github.com/NVIDIA/skillspector)
(0 findings).

## Documentation

[Web UI](docs/ui.md) · [Installation](docs/install/README.md) · [Skills](docs/skills.md) · [Tools](docs/tools.md) · [Configuration](docs/configuration.md) · [Concurrency](docs/CONCURRENCY.md) · [Writing guide](docs/writing-guide.md)

## iOS app (experimental)

The companion iOS app in [`ios/`](ios) (see [`docs/iphone.md`](docs/iphone.md)) is **under active
development and is not stable yet**. Expect rough edges, breaking changes between builds, and
occasional reconnect or Voice Mode bugs while the direct-MCP v2 backend settles.

## Contributing & License

Pull requests, bug reports, and ideas are welcome ([CONTRIBUTING.md](.github/CONTRIBUTING.md), or run
[`/session-feedback`](.claude/skills/session-feedback/SKILL.md)). Actively developed — bug reports
and ideas are always welcome. Licensed under **MIT**.
