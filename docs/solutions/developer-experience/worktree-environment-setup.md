---
title: A fresh worktree needs its own venv and a build before its test results are trustworthy
date: 2026-09-27
category: developer-experience
module: development workflow / worktrees
problem_type: developer_experience
component: development_workflow
severity: medium
last_updated: 2026-12-22
applies_when:
  - "Installing the browser for pnpm qa ui (or any script that imports playwright-core) in a checkout or worktree"
  - "Setting up a new git worktree for this repo and running pytest, or pnpm typecheck / pnpm test, in it for the first time"
  - "Running pnpm install in a fresh worktree on a new Node major (the better-sqlite3 native build)"
  - "Regenerating the test counts in a worktree whose PR adds Python tests"
tags: [worktree, venv, editable-install, pnpm-build, false-green, playwright-core, chromium, webkit, better-sqlite3, native-module, node-sqlite]
---

# A fresh worktree needs its own venv and a build before its test results are trustworthy

## Context

The 2026-09 models/deps refresh (PR #35) ran as several parallel streams, each in its own worktree under the repo-relative `.worktrees/` directory (gitignored, per `.gitignore`; plan `docs/plans/2026-09-27-2059-chore-models-deps-refresh-plan.md`, KTD8). Two setup steps that look skippable each produced a result that looked fine but wasn't: one a silent false green, the other a misleading error that looks like a code bug.

## Guidance

**Python: create the venv inside the worktree; never reuse or symlink the main checkout's `.venv`.**

`packages/core-py/README.md:362-366` documents the standard setup: `python3 -m venv .venv && . .venv/bin/activate && pip install -e ".[dev,anthropic,openai]"`. The `-e` (editable) install is the part that matters for a worktree: pip records the *absolute source path* the package was installed from inside the venv's metadata. A venv built with `pip install -e` in the main checkout keeps pointing at the main checkout's `packages/core-py/src/`, even if that venv is symlinked into a worktree. `pytest` run through the symlinked venv then imports the main checkout's code, not the worktree's branch — tests report green while never having run the code under test.

Build the venv from inside the worktree itself:

```bash
cd packages/core-py   # inside the worktree
python3.11 -m venv .venv
.venv/bin/pip install -e '.[dev]'
.venv/bin/pytest -q
```

The test counts follow the same rule. `node scripts/build-test-count.mjs` collects the Python tests with the venv it is given (`--python <exe>`), or else with `packages/core-py/.venv` of the checkout it runs in. Given the main checkout's venv, it collects the main checkout's package: in PR #407 it counted 925 Python tests where the worktree had 987, and the README markers came out stale. A PR that adds Python tests regenerates the counts with the worktree's own venv.

**TypeScript: run `pnpm build` before `pnpm typecheck` or `pnpm test` in a worktree that has never been built.**

`packages/core-ts/package.json`'s `main`, `types` and `exports` fields all resolve to `./dist/*`, and every package's `dist/` output directory is gitignored (`.gitignore:6`, pattern `dist/`), so it never ships with a fresh clone or worktree. `packages/cli/package.json:45` depends on `@tidegap/core` as `workspace:*`, which pnpm resolves through that same `package.json`, i.e. through `dist/`. Nothing generates `packages/core-ts/dist/` except the root `build` script (`pnpm -r --filter=./packages/* build`). A freshly created worktree has no `dist/` yet, so `pnpm typecheck` / `pnpm test` on `@tidegap/cli` (and anything else importing `@tidegap/core`) fails to resolve the import — an error that reads like a real type/module problem, not a missing build step.

```bash
pnpm build       # once, in the fresh worktree
pnpm typecheck
pnpm test
```

## Why This Matters

Neither failure mode points at its own cause. The venv case is the more dangerous of the two: it doesn't fail at all, it reports success while testing the wrong tree, so a real regression in the worktree's branch can go undetected. The build case at least fails, but the module-resolution error looks like a code defect and can send an agent hunting through `@tidegap/cli`'s source before it occurs to check whether `@tidegap/core` was ever built.

## When to Apply

- Any time a new worktree is created under `.worktrees/` (or a sibling checkout) for this repo.
- Before trusting a green `pytest`, `pnpm typecheck`, or `pnpm test` result from a worktree that was just created — confirm the venv was built there and `pnpm build` ran there first.

## Examples

```bash
# Wrong: false green
ln -s ../../main-checkout/packages/core-py/.venv packages/core-py/.venv
packages/core-py/.venv/bin/pytest -q   # passes, but ran the main checkout's code

# Right
cd packages/core-py
python3.11 -m venv .venv
.venv/bin/pip install -e '.[dev]'
.venv/bin/pytest -q   # runs this worktree's code
```

## The browser for `pnpm qa ui`

The repo depends on `playwright-core` only, pinned in the root `package.json` (exact version, no `playwright` package). Each `playwright-core` release expects one Chromium build and one WebKit build. Install both with the package's own CLI:

```bash
node node_modules/playwright-core/cli.js install chromium webkit
```

Chromium runs every case of `pnpm qa ui`. WebKit, the Mac app's engine, runs only the usage popover and the header room again (S2.32w, S2.34w). `--no-webkit` skips those two steps; so does a missing WebKit build, with a note on stderr and `SKIP` lines in the log, so a Chromium-only machine still passes.

Do not run `pnpm exec playwright install` or `npx playwright install`: no workspace package provides a `playwright` binary, so the command reaches another Playwright (a global one, or the latest from the registry), and it downloads the browser builds of that version. `chromium.launch()` in `scripts/qa/ui-flows.mjs` then looks for its own build and fails in setup. The header of `ui-flows.mjs` names the same command. Browsers go to the user's Playwright cache, so one install serves every worktree.

## The better-sqlite3 native build

`pnpm install --frozen-lockfile` exits 0 even when the native build of `better-sqlite3` fails (the install log shows `gyp ERR! not ok`). `require('better-sqlite3')` also succeeds, because the addon loads only on the first `new Database()`. So check by opening a database, from `packages/core-ts`: `node -e "new (require('better-sqlite3'))(':memory:')"`. A failed build prints `Could not locate the bindings file`; a build for another Node prints a `NODE_MODULE_VERSION` mismatch. To rebuild, run `pnpm --filter @tidegap/core rebuild better-sqlite3`. A bare `pnpm rebuild better-sqlite3` at the root builds nothing, because the root package does not depend on it. On Node 26.8.2, better-sqlite3 11.10.0 does not compile (V8 API errors), so the rebuild fails there too. The store and the tests open `node:sqlite` first (Node >= 22.5, `packages/core-ts/src/storage/sqlite.ts`) and use better-sqlite3 only as a fallback, so the core suite passes without the build on that Node (checked 2026-11-22). The fallback matters on a Node without `node:sqlite`, such as the Node 20 leg of CI.

## Related

- `packages/core-py/README.md` — the venv setup steps this doc builds on (does not call out the worktree/symlink pitfall)
- `docs/plans/2026-09-27-2059-chore-models-deps-refresh-plan.md`, KTD8 — worktree layout for this refresh (names the venv command, not this failure mode)
