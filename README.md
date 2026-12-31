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

Launch the local Web UI (`web-latex-mcp ui`) to manage **Overleaf**, **GitHub**, or local papers in one workspace:

- **One workspace for chat and live PDF** — pair Antigravity, Mistral Vibe, Codex, or Claude with a hot-reloading PDF viewer and two-way **SyncTeX**.
- **Conflict-free co-editing** — edit `.tex` files in a multi-tab CodeMirror editor live-merged with your agent's edits; parallel sessions stay isolated until you review the diff and push.
- **Any git or local paper** — works with Overleaf, GitHub, any git remote, or plain local folders, keeping tokens in your OS keychain instead of `.git/config`.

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
        Highlight any sentence in the live PDF to leave an <b>Annotate</b> note (private, in-memory)
        or a <b>Comment</b> (Git-backed thread in <code>.weblatexmcp/comments/</code> with a
        <code>history/</code> archive, shown as UI-only pop-up pins — never baked into the PDF).
      </p>
      <p>
        Each note is anchored to its exact <code>.tex</code> line via SyncTeX. Ask your agent to
        address your notes and it fetches them (<code>list_comments</code>), edits the anchored
        lines, and marks them resolved (<code>resolve_comments</code>) — keeping feedback and fixes
        in one loop.
      </p>
    </td>
  </tr>
</table>

## Built-in helpers

<table>
  <tr>
    <td width="48%" valign="middle">
      <p>
        One click (or <code>/</code> in chat) runs <a href="docs/skills.md">built-in helpers</a>
        across every agent:
      </p>
      <ul>
        <li><b>Peer review</b> — multi-model <a href="https://claude.ai/artifact/Kg5Zuk3wvu9XfprmPgv2rR">review panel</a></li>
        <li><b>Verify citations</b> — <b>arXiv</b> for full author lists, <b>Crossref</b> / <b>OpenAlex</b> for venues &amp; DOIs</li>
        <li><b>Writing &amp; proofreading</b> — writing guide review and typo hunts</li>
        <li><b>Cleanup &amp; formatting</b> — bibliography, LaTeX structure, and arXiv prep</li>
      </ul>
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
directly in your **OS keychain** via **Settings → Credentials** (or the local credential portal) —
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
[`/session-feedback`](.agents/skills/session-feedback/SKILL.md)). Actively developed — bug reports
and ideas are always welcome. Licensed under **MIT**.
