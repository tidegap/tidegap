---
title: "Merge conflict in generated test counts (README and tests.generated.ts): take main's, regenerate, commit"
date: 2026-10-20
last_updated: 2026-12-04
category: workflow-issues
module: README.md, apps/web/src/lib/tests.generated.ts, scripts (gen:tests)
problem_type: workflow_issue
component: development_workflow
severity: low
applies_when:
  - "A merge of main into a feature branch conflicts in README.md and apps/web/src/lib/tests.generated.ts"
  - "Several PRs of one batch merge into main one after another and each conflicts in CHANGELOG.md"
  - "A script waits for the CI of a branch that was just pushed"
  - "A script decides from gh pr checks output whether a PR is green"
tags: [merge, conflict, generated, gen-tests, gen-docs, changelog, parallel-prs, gh-pr-checks, zsh]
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
