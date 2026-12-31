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

WebLatexMCP is a local workspace for writing scientific papers with AI agents. Work on your LaTeX
source beside a live PDF preview, let agents help draft, refine, and review sections while you stay
in control of every edit, and organize all of your papers in one intuitive UI. Because it connects
straight to Overleaf, you can keep collaborating with your co-authors as usual and review changes
before pushing.

<p align="center">
  <img src="assets/ui-workspace.png" alt="WebLatexMCP Web UI — Papers sidebar with Argus and Reins, agent chat on the left, live Argus PDF on top right, and multi-tab LaTeX editor underneath" width="100%" />
</p>

## Annotate the PDF

<table>
  <tr>
    <td width="50%" valign="middle">
      <img src="assets/ui-viewer-comment.png" alt="Annotating selected text in the live Argus PDF viewer" width="100%" />
    </td>
    <td width="50%" valign="middle">
      <p>
        Select any sentence in the PDF to leave a quick note for your agent or a comment for
        co-authors. Everything stays in the viewer, never inside the PDF itself.
      </p>
      <p>
        When you're ready, just ask your agent to handle your feedback. It picks up each note,
        updates the right part of your draft, and checks it off as resolved.
      </p>
    </td>
  </tr>
</table>

## Built-in helpers

<table>
  <tr>
    <td width="48%" valign="middle">
      <p>
        Launch <a href="docs/skills.md">built-in helpers</a> across every agent with one click or
        <code>/</code> in chat. Run a multi-model peer review
        (<a href="https://claude.ai/artifact/Kg5Zuk3wvu9XfprmPgv2rR">example panel</a>), verify
        citations against arXiv for full author lists and Crossref or OpenAlex for venues and DOIs,
        check your draft for typos and writing guide issues, or clean up your bibliography, LaTeX
        structure, and arXiv submission.
      </p>
    </td>
    <td width="52%" valign="middle">
      <img src="assets/ui-skills.png" alt="One-click built-in academic skills in the WebLatexMCP Web UI" width="100%" />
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
directly in your **OS keychain** via **Settings → Credentials** (or the local credential portal), so
they never pass through chat or touch `.git/config`. Every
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
[`/session-feedback`](.agents/skills/session-feedback/SKILL.md)). Licensed under **MIT**.
