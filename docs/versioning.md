# Versioning and releases

This project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html): every release is
`MAJOR.MINOR.PATCH`. The version is the contract the MCP server advertises — it is reported in the
`initialize` handshake and by the `server_info` tool — so it describes the **tool surface an MCP client
sees**, not just internal code churn.

## What bumps which number

- **MAJOR** (`1.0.0`) — a breaking change to that surface: a tool removed or renamed, a required input
  added, an input/output schema changed incompatibly, an environment variable or default behaviour a user
  relied on removed. Before `1.0.0`, breaking changes rode the MINOR slot instead (see
  below), called out loudly in the changelog.
- **MINOR** (`0.3.0`) — new, backward-compatible surface: a new tool, a new optional input, a new skill or
  prompt, a materially new capability. Existing callers keep working unchanged.
- **PATCH** (`0.2.1`) — bug fixes, log-parsing tweaks, docs, CI, and internal refactors that leave the tool
  surface identical.

### Pre-1.0 rule (historical)

Prior to `1.0.0`, while the public API was settling, we shifted everything down one slot: a **breaking** change
bumped MINOR (`0.2.x` → `0.3.0`) and a **feature** bumped PATCH only when it was purely additive and low-risk;
otherwise MINOR. From `1.0.0` onward, standard SemVer applies above. When in doubt between two levels, pick the higher one.

## Cutting a release

Releases merge from `dev` into `main` — a required CI gate (`only-dev-into-main.yml`) rejects a PR into
`main` from any other branch. The steps:

1. **Finish the changelog.** Move everything under `## [Unreleased]` in [CHANGELOG.md](../CHANGELOG.md)
   into a new `## [X.Y.Z] - YYYY-MM-DD` heading, leave an empty `## [Unreleased]` on top, and confirm every
   commit on `dev` since the last release is represented.
2. **Bump the version in all four manifests, in lock-step** — they must never drift:
   - [`package.json`](../package.json) (what the handshake and `server_info` report)
   - [`.claude-plugin/plugin.json`](../.claude-plugin/plugin.json)
   - [`.claude-plugin/marketplace.json`](../.claude-plugin/marketplace.json)
   - [`manifest.json`](../manifest.json) (the Desktop Extension). `bundle.yml` overwrites this from the
     tag when it builds the released `.mcpb`, but `npm run bundle` does not — so a stale value here ships
     in every locally built extension.

   Bumping `package.json` also updates `package-lock.json` — run `npm install --package-lock-only` (or let
   `npm version` do it) so the lockfile matches.

   A unit test asserts all of these agree, so the gate fails rather than a release going out mislabelled.

3. **Run the full gate** — `npm run typecheck && npm run lint && npm run format:check && npm test`.
4. **Open a PR from `dev` into `main`** titled `Release X.Y.Z`.
5. **After merge, tag `main`** as `vX.Y.Z` to match the existing tags (`v0.1.0` … `v1.0.0`) and push the
   tag. Pushing a `v*` tag triggers `publish.yml`, which runs the gate and publishes to npm; it fails fast
   if the tag does not match `package.json`, which is why step 2 keeps the manifests in lock-step.

## Checking the extension update on real hardware

`update_server` can download and verify a bundle anywhere, but only a real Claude Desktop shows
whether opening it installs the update, runs the new version, and keeps the extension's settings
(issue #243, items 9–10). Claude Desktop documents none of the three. Run the check on **macOS** and
**Windows** and record the results under [Update](install/desktop-extension.md#update).

You don't have to wait for a release: install a local bundle that reports a version **below** the
latest release, and `update_server` offers the real release as its update.

1. In a checkout, set `version` in `package.json` and `manifest.json` to one below the latest release
   (e.g. `0.9.9` while `v1.0.0` is the latest), run `npm run bundle`, and install the resulting
   `web-latex-mcp.mcpb` in Claude Desktop. Don't commit the version change: the version-agreement test
   is meant to catch it.
2. In the extension's settings, enter a throwaway value for the GitHub token, **leave the Overleaf
   token blank**, and pick a non-default workspace. The blank one checks that an unset field does not
   read as set (`token variables set` must not list `OVERLEAF_GIT_TOKEN`), which the after-update
   check relies on.
3. Ask Claude to run `server_info`. Note the version (`0.9.9`), `token variables set` and `workspace`.
4. Ask Claude to run `update_server` with `install: true`. Check that the install prompt appears, then
   confirm it.
5. Run `server_info` again, without restarting Claude Desktop first. Is the new version running? Then
   quit and reopen Claude Desktop if it is not. Are the token variables and the workspace unchanged?

Record per OS: the Claude Desktop version, whether the prompt appeared, whether the new version ran
with or without a restart, and whether the settings survived. If they didn't, the Update section
already tells users to enter them again: say there that this has been seen, not only reported.

## Keeping `dev` a superset of `main` (post-release back-merge)

Merging the release PR adds a merge commit to `main` that `dev` does not have. Because `main` requires
branches to be up to date before merging, that one commit leaves the _next_ release PR flagged `BEHIND`
and unmergeable — even though `dev` already contains all of `main`'s content. The remedy is to merge
`main` back into `dev` after every release (a no-op content-wise — it carries no file changes, only the
missing ancestry):

```bash
git checkout dev && git pull
git merge origin/main        # conflict-free; brings the release merge commit onto dev
# open a PR for this back-merge into dev (dev is protected), then merge it
```

This is **automated** by [`back-merge.yml`](../.github/workflows/back-merge.yml): on every push to `main` it
opens (and auto-merges, once the checks that already ran on `main` are green) a `main → dev` PR, skipping
when `dev` is already up to date. Keep the manual step above as the fallback if that workflow is disabled
or a genuine conflict needs a human.

The workflow opens that PR with the `BACK_MERGE_TOKEN` repository secret: a fine-grained personal access
token with **Contents** and **Pull requests: read and write** on this repository. `dev` requires the
`CHANGELOG [Unreleased] updated` check, which runs only on `pull_request`, and GitHub holds the
`pull_request` runs of a PR opened with the workflow's own `GITHUB_TOKEN` until someone approves them —
so auto-merge stalled until they were approved, and the held CI run most likely explains the README's CI
badge reading as failing meanwhile. Without the secret the workflow still opens the PR with
`GITHUB_TOKEN` and warns: approve the held runs in the Actions tab and auto-merge finishes. When the
token expires, replace the secret; nothing else needs to change.
