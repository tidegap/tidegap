---
title: Releases ship by GitHub OIDC trusted publishing; setup limits and traps found on the way
date: 2026-10-16
last_updated: 2026-12-28
category: tooling-decisions
module: .github/workflows/release.yml, mcp-registry.yml
problem_type: tooling_decision
component: tooling
severity: medium
applies_when:
  - "Changing how npm, PyPI, ClawHub or the MCP Registry get published"
  - "Setting up or debugging trusted publishers"
  - "Driving a registry web form with a browser agent"
  - "Tagging a release: the tag push right after the release-prep merge"
  - "A release run stopped because a job got no runner"
tags: [release, oidc, trusted-publishing, npm, provenance, pnpm, clawhub, github-environment, ci-gate, gh-run-rerun, pending-deployments, github-release, release-assets, macos-runner, resume]
---

# Releases by trusted publishing

PR #60, plan `docs/plans/2026-10-16-1509-chore-trusted-publishing-plan.md`. Release order and web settings are in the PR and `CONTRIBUTING`. This doc keeps what is not obvious from `release.yml`.

## Decisions and traps

- **npm cannot be set up with the old token.** npm 11.19 has `npm trust github|list`, but a bypass-2FA granular token gets 403 even on `npm trust list`. npm also warns these tokens are being restricted for direct publishing. Set the trusted publisher in the npm web form per package.
- **The npm web form needs account 2FA with a security key**, and asks for the key again on every save. Plan for three saves (three packages) and a human at the key.
- **Use `pnpm pack` then `npm publish <tgz> --provenance`.** `pnpm publish` gets OIDC only from pnpm 11. Pack with pnpm so `workspace:` ranges are rewritten; check the tarball has none and has the right `repository.url`.
- **`npm publish --dry-run` fails for an already-published version** unless `--force` is passed. Use `--force` in the dry run only, never in the real publish. The real job skips versions that exist, so "Re-run failed jobs" finishes a partial release.
- **Create the GitHub environment (`release`) before the first tag.** A job that names a missing environment creates it with no protection. Set the required reviewer and the `v*` tag-only deployment rule first.
- **ClawHub supports GitHub OIDC** (`clawhub package trusted-publisher set`). Once set, a manual publish needs `--manual-override-reason`.
- **ClawHub OIDC accepts only `workflow_dispatch`.** The mint endpoint checks `event_name` against `allowedEvents: ["workflow_dispatch"]` (openclaw/clawhub `convex/lib/githubActionsOidc.ts`). A tag-push token gets 400 (PR #73, run 39059018065), and clawhub 0.23.1 swallows 400/403/404 and falls back to the stored login, so the only error is "Not logged in. Run: clawhub login". The tag push skips the `clawhub` job; publish with `gh workflow run release.yml --ref vX.Y.Z -f dry_run=false -f clawhub_only=true`. `--dry-run` returns before auth, so the verify job cannot rehearse the mint. A dispatch reads `release.yml` from the tag, so only tags from v0.19.1 on have `clawhub_only`. On a full dispatch the `clawhub` job accepts a skipped `pypi` only when `clawhub_only=true`; otherwise a skipped `pypi` means `npm` failed.
- **ClawHub's `--source-ref` must equal the OIDC `ref` claim exactly.** A trusted publish compares the request's `source.ref` with the `ref` claim of the token it minted (`refs/tags/v0.20.0`): plain string equality, no short form, no pattern (openclaw/clawhub `convex/packages.ts`, `resolveTrustedPublishSource`). `$GITHUB_REF_NAME` (`v0.20.0`) gets "Trusted publish source ref must match the authorized source ref" (run 41575257389), so pass `$GITHUB_REF`. Dropping the flag does not help: clawhub 0.23.1 then sends the commit SHA as the ref. The trusted publisher config has no ref field, and the dry run never reaches this check.
- **ClawHub's LLM scan verdict can flip with no code change.** 0.19.0 of the plugin, unchanged in content, was scored `suspicious` with no findings listed. The verdict is per version and per scan run, not a property of the code. Re-scan each new version after publishing and read the result; do not treat the first verdict as final, and do not edit the plugin to chase a verdict that names no finding. The 0.19.0 publish was manual (`--manual-override-reason`), because the OIDC job needs `workflow_dispatch` (see above).
- **npm trusted publisher: enable "Allowed actions → npm publish".** Configs created after 2026-09-03 allow only `npm stage publish` by default. With that default the job exchanges its OIDC token and uploads provenance, then `npm publish` fails with `E403 OIDC permission denied for this action`. The error does not name the setting. Open each package's trusted publisher form and tick `npm publish` (three saves, each with the security key).
- **"Pending validation" can last up to 48 hours.** npm shows it after the config is saved and until the first OIDC publish proves it. A valid config can still say "Pending validation" on release day; read the publish log, not the badge.
- **The MCP Registry needs no setup:** OIDC grants `io.github.tidegap/*` (see `mcp-registry-metadata-and-package-readmes.md`).
- **`verify` waits up to 20 min for `ci.yml` on the tagged commit.** 0.22.0 and 0.23.0 both pushed the tag before `ci.yml` on the merge commit had finished, and the one-shot step "CI passed on the tagged commit" failed with `no successful ci.yml run for <sha>` (0.22.0: tag 6 s after #275 merged, CI on `main` about 5 min, `verify` failed after about 1 min). The step now asks the Actions API every 30 s while the run is absent, queued or in progress. It fails at once when every run for the SHA completed without success, and after 20 min when none succeeded. Still tag after CI (CONTRIBUTING step 2): `gh run list --workflow ci.yml --commit <full merge sha>`, then `gh run watch <run id> --exit-status`. A tag from before this change still has the one-shot step; recovery needs no new tag: when CI is green, `gh run rerun <release run id> --failed` (run 44553715990, attempt 2).
- **Keep `verify` free of OIDC and environment.** Pull requests run it as a rehearsal; only a `v*` tag ref (a tag push, or a dispatch with `dry_run=false` on the tag) reaches the publish jobs.
- **The archives ride in the CLI package, and the GitHub Release comes before npm.** The job order is `macos-app` and `extension-zips` (build the archives once, as run artifacts), `verify` (writes their SHA-256 into `packages/cli/package.json` → `tidegap.assets` with `scripts/release-asset-hashes.mjs` before `pnpm pack`, then checks the packed manifest), `github-release` (the only job with `contents: write`; creates the release from the CHANGELOG section and attaches the same artifacts, never a rebuild), then `npm`. A hash next to the archive on the same release page proves integrity, not origin; inside the CLI tarball it is covered by npm provenance, so `tidegap update` can trust it. The committed `package.json` has no `assets` field. Because nothing rebuilds after `verify`, "Re-run failed jobs" keeps the hashes true; "Re-run all jobs" rebuilds the archives with new hashes, so do not use it after `github-release` passed: the job refuses an attached archive that differs, unless `@tidegap/cli` of the version is already on npm, where it checks the attached archives against the published `tidegap.assets` and lets PyPI and the MCP Registry finish (recovery: CONTRIBUTING, "Releases"). Every run builds the archives, so a ClawHub dispatch and a release-input PR also wait for a macOS runner. That job names the `release` environment, so the tag-push run asks for one more approval.
- **A release needs four approvals, not one.** GitHub asks for approval once per job that names the environment: `github-release`, `npm` and `pypi` in the tag-push run, `clawhub` in the dispatch run. One approval would need one publish job. The `mcp-registry` job names no environment, so it asks for no approval: it starts by itself after `pypi`.
- **Approve every pending deployment, on every poll.** `github-release`, `npm`, `pypi` and `clawhub` name the same `release` environment, so each job raises its own pending deployment with the same environment id, one after another. An approval loop calls `POST repos/<owner>/<repo>/actions/runs/<run id>/pending_deployments` with `environment_ids: [<id>]`, `state: approved` and a `comment`, for every pending deployment that `GET` on the same path returns, on each poll. A loop that skips an environment id it already approved leaves the next job waiting: PyPI waited 30 min on 2026-11-22.
- **`npm publish npm/x.tgz` is not a file path.** npm reads `npm/x.tgz` as the GitHub repo shorthand `github:npm/x.tgz`. Use `./npm/x.tgz`. The dry run used an absolute path, so it did not catch this.
- **The default `run:` shell has no `pipefail`.** `cmd | tee file` passes when `cmd` fails. Put `set -o pipefail` first.
- **The MCP Registry trusts any OIDC token from the repo** (namespace only, no workflow or environment claim). `mcp-registry.yml` therefore fails unless it runs on the tag `v<version>`. Retry: `gh workflow run mcp-registry.yml --ref vX.Y.Z -f version=X.Y.Z`.
- **The first OIDC release must be a new version.** 0.18.0 is already on every registry from the laptop, and tag `v0.18.0` exists. npm shows "Pending validation" until the first OIDC publish.

## A release that needs a scarce runner stops half-way; make each stop resumable

Since #442 every run of `release.yml` builds the Mac app on a hosted macOS runner. In the first three releases with that job (0.37.0 to 0.37.2) a macOS job got no runner four times: it waited about 15 minutes and was cancelled with 0 steps. Three were on release-prep PRs (the release rehearsal twice, the macOS CI once). The fourth was the tag run of 0.37.2, after the merge and the tag.

- **The wrong belief: green checks on the release PR mean the tag run will build.** The runner is asked for again on the tag. By then the version is merged and the tag is public, so "start over" is no longer an option.
- **Read the shape of the failure first.** `gh run view <run id> --json jobs`: a job with conclusion `cancelled` and an empty `steps` list never ran. Nothing in the code is wrong, and a new commit or a new tag cures nothing.
- **The recovery of a tag run.** `gh run rerun <run id> --failed`, then the approvals from the start: `github-release`, `npm` and `pypi` ask one after another in the new attempt (the `pending_deployments` call above). A script that waited on the first attempt has ended, so the approval step must be able to start alone, from a run id. The second attempt of 0.37.2 built the app, kept the extension zips of the first attempt, and published.
- **Why nothing was half-published.** Every publish job depends on `verify`, and `verify` on both archive jobs, so the scarce job stands before the first write to any registry. Keep it there: a job that can fail for a reason outside the repo belongs before the first step that cannot be undone.
- **After the first publish, the published bytes are the truth.** A re-run that rebuilds has other hashes than the version users can already install. So `github-release` compares an attached archive with the `tidegap.assets` of the CLI on npm when that version is there, and with its own build only when it is not. A comparison with what the job has just built would refuse a correct release, and its obvious repair (delete the asset, attach the new one) would break the hashes in the published CLI. The 0.37.2 resume came before any publish, so it proves the re-run path, not this branch; the review ran this branch with stubbed `gh` and `npm`.

## Secrets hygiene: browser-agent downloads

The Playwright MCP browser saves downloads into `<repo>/.playwright-mcp/`. A 2FA setup there downloaded the npm recovery codes into the repo folder. The folder is gitignored, but the codes must be moved out of the repo right away (to a password manager), and the file deleted. Brief any browser agent that touches 2FA: no download, or set the output directory outside the repo first.

## Related

- `version-lockstep-check.md` (the old publish-before-merge order is superseded)
- `mcp-registry-metadata-and-package-readmes.md`
- `docs/solutions/workflow-issues/renaming-a-published-multi-package-project.md`
