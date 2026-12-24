---
title: "Merge conflict in generated test counts (README and tests.generated.ts): take main's, regenerate, commit"
date: 2026-10-20
last_updated: 2026-12-24
category: workflow-issues
module: README.md, apps/web/src/lib/tests.generated.ts, scripts (gen:tests), scripts/check-changelog.mjs, .github/workflows/ci.yml (changelog job)
problem_type: workflow_issue
component: development_workflow
severity: low
applies_when:
  - "A merge of main into a feature branch conflicts in README.md and apps/web/src/lib/tests.generated.ts"
  - "Several PRs of one batch merge into main one after another and each conflicts in CHANGELOG.md"
  - "A script waits for the CI of a branch that was just pushed"
  - "A script decides from gh pr checks output whether a PR is green"
  - "gen:tests:check passes on one OS and fails on another"
  - "Rebasing a branch with CHANGELOG lines onto a release commit"
tags: [merge, conflict, generated, gen-tests, gen-docs, changelog, parallel-prs, gh-pr-checks, zsh, vitest-list, skipIf, platform-gated-tests, ctx-skip, rebase, released-section, merge-ref]
---

# Generated test counts conflict on merge

Every PR merged on 2026-10-19/20 (about 13) hit it. Each branch adds tests, `pnpm gen:tests` rewrites the counts in `README.md` and `apps/web/src/lib/tests.generated.ts`, and two branches changing the counts always conflict. Hand-merging the numbers is wrong, since the sum of two counts is not the regenerated count.

## Recipe

1. `git merge origin/main`; the conflict is in those two files (and only those; if others conflict, resolve them normally first).
2. Take main's side of both files: `git checkout origin/main -- README.md apps/web/src/lib/tests.generated.ts`.
3. `pnpm gen:tests` (regenerates both from the merged tree).
4. `git add README.md apps/web/src/lib/tests.generated.ts`, commit the merge (`git -c core.editor=true commit`).
5. `pnpm gen:tests:check` must pass. Commit message of a follow-up regeneration: `chore: regenerate test counts`.

Never commit a file with conflict markers in it: an agent rebase once did, and a marker in a Markdown or JSON file fails no build step. Since then `pnpm check:hygiene` (`scripts/check-hygiene.mjs`) fails on any tracked line that starts with seven `<` or seven `>` and a space.

Also regenerate (same idea) `docs.generated.ts` and `llms-full.txt` with `pnpm gen:docs` when they conflict.

A later merge of main into an open branch can conflict again; repeat the recipe. Do not resolve it before the last merge into main unless the branch needs the files.

## Merging a parallel batch (batch 44)

Batch 44 ran three streams at once, seven PRs. Every PR after the first conflicted at merge time, always in the same files: `CHANGELOG.md`, the test counts and the generated docs. The loop that worked, one PR at a time:

1. `git merge origin/main` on the PR branch.
2. `CHANGELOG.md`: keep both sides. Each PR adds its own lines under `[Unreleased]`, so the resolution is the union: main's lines, then the branch's, under the same `### Added` / `### Fixed` headings, with no line dropped or repeated. Never take one side whole.
3. Generated files: take main's side and regenerate, as in the recipe above (`pnpm gen:tests`, and `pnpm gen:docs` when a docs source changed on either side). Commit, then run the gate.
4. Push, then wait for the CI of the new head before the merge. `gh pr checks --watch` right after a push exits at once with the old head's result, or with "no checks", because GitHub has not created the new runs yet. First poll `gh run list --branch <branch> --json headSha,status` until a run with the pushed `headSha` exists, then watch that run (`gh run watch <id> --exit-status`).
5. Merge, then repeat from step 1 for the next PR: the merge just made is the next PR's conflict.

Batch 45 ran five streams; again every PR after the first conflicted in `CHANGELOG.md` and the generated files, and the same loop resolved each one. A branch that is rebased instead of merged gets the same resolution, folded into the commit that conflicted (`git commit --amend` during the rebase), then a force push.

**Do not count non-pass lines in `gh pr checks --watch` output.** `--watch` prints the whole table again on every refresh, so the captured output holds the early `pending` rows next to the final `pass` rows. A script that counted lines other than `pass` in it reported a green PR as not green. After the watch exits, run `gh pr checks <n>` once more without `--watch` and decide from that table (or from `--json name,bucket`, where `bucket` is `pass`, `fail`, `pending`, `skipping` or `cancel`).

A shell loop over a list of files in zsh: `for f in $files` does not split a newline- or space-separated `$files` into words (zsh does not word-split unquoted parameters), so the loop runs once with the whole list. Use `printf '%s\n' "$files" | while IFS= read -r f; do …; done`, which works the same in bash and zsh.

## The count must not depend on the platform (#352)

`pnpm gen:tests` counts what `vitest list --json` collects, without running anything, and CI's `gen:tests:check` runs on Linux while the counts are usually generated on macOS. `vitest list` leaves out a test that `it.skipIf(true)` or `it.runIf(false)` skips, and a test created under an `if` that is false (checked on this repo's vitest, 2026-12-06). So any test gated on the platform makes the generated count differ by OS, and the check fails on the other one. In #352 two log rotation tests read descriptor flags from Linux's `/proc`; gated to Linux, they made the macOS count and the Linux count differ.

Fix: run the test on every platform. The rotation code takes an `fdInfo` option; on Linux the tests use the kernel's `/proc` flags, elsewhere the test passes the same flags through the option. A gate that cannot be avoided (a test that needs root to be skipped, a binary that may be missing) must be one that is false on every machine that generates or checks the counts.

It came back in #428: a shared fixture case that needs a case-insensitive disk was gated with `it.skipIf(...)`, so CI's Linux count was 2245 and the macOS count 2247. When a test must skip on some machines, skip at run time instead: `it(name, (ctx) => { if (!met) ctx.skip(); ... })`. `vitest list` collects that test everywhere, so the count is the same on every OS, and the test still reports as skipped where it cannot run.

## A rebase can move branch lines into a released CHANGELOG section without a conflict

A release renames `[Unreleased]` to the version and opens a new empty `[Unreleased]` above it. A branch that added lines under the old `[Unreleased]` and is rebased onto that release can apply cleanly, with its lines landing inside the released section: git matches the context lines, which are now under the version heading. No conflict is shown. Seen on #333 after the 0.30.0 release. After every merge or rebase over a release, check that the branch's CHANGELOG lines sit under `[Unreleased]`, and move them by hand if not.

It happened again twice in two days: #422 after the 0.33.0 release and #426 after 0.34.0. Each time a review caught it, not a check, so the manual rule above is not enough. So CI now checks it: `scripts/check-changelog.mjs` (`pnpm check:changelog`) compares the PR's merge commit with its first parent (the base it merged into) and fails when any dated section of the base changed. A release PR may add one new dated section, directly under `[Unreleased]`.

Three things the review of the check corrected (#430):

- **Compare the two sides of the same merge, not the base branch's tip.** The first version compared the merge commit with the tip of `main`. When a release landed after GitHub built the PR's merge ref, the merge result had the old dated sections and `main` the new one, so the PR failed; a re-run checks out the same merge ref and fails again, for good. The CI job now fetches with depth 2 and passes `--base HEAD^1`, and fails loudly when `HEAD` has no second parent (not a merge commit).
- **Every section unchanged is not the same as nothing moved.** Two dated sections swapped passed, since each section's text was intact; the check now compares their order too. A second `## [Unreleased]` heading between dated sections also passed and hid its lines there; the head must have exactly one, above every dated section.
- **Test the guard against the release it must let through.** The real 0.34.0 release commit passes it, a line added under `[0.34.0]` fails it, and it works in a shallow clone like the runner's.
