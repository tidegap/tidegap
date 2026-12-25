---
title: "Running npm to update the CLI: a check passes on proof that it ran, the install names its own prefix, and npm gets a scrubbed environment"
date: 2026-12-25
category: best-practices
module: packages/cli/src/update (run.ts: auditFailure, globalPrefixArgs, manualReinstall, toolEnv; tool-env.ts; runtime-swap.ts: rebuildCause, dropUnbuiltSqlite), packages/cli/src/ui/update-route.ts (workerEnv)
problem_type: best_practice
component: tooling
severity: high
applies_when:
  - "The product runs a package manager (npm, pnpm) for the user: an update, an install, a check"
  - "A security check runs through another tool and the product reads its exit code"
  - "The product runs npm install -g, or prints a command for the user to run by hand"
  - "A child process that runs third-party code inherits the product's environment"
  - "A command that installs is about to reach users for the first time"
  - "Code removes a folder under an install path that a package can shape (node_modules)"
tags: [npm, update, audit-signatures, exit-code, npx, prefix, environment, deny-list, install-scripts, shell-quoting, real-run, optional-native-module, better-sqlite3, realpath, symlink]
---

# Running npm to update the CLI

## Context

`tidegap update` (#447) installs a new `@tidegap/cli` with the npm next to the service's `node`: `npm install -g` for a global copy, or a staging install, `npm audit signatures` and a folder swap for the runtime folder. The page's Update button (#450) starts the same code as a detached worker. The work unit passed its tests; two review rounds found the three wrong beliefs below. Each fix has a test in `packages/cli/test/update-*.test.ts`.

## A security check passes on proof that it ran, never on exit 0 alone

- **The wrong belief: `npm audit signatures` exit 0 means the signatures were checked.** An npm older than 8.13 has no `signatures` subcommand. It ignores the extra word, runs a plain `npm audit`, and that can exit 0. The update would then have installed a tree that nobody checked.
- **The rule now** (`auditFailure` in `packages/cli/src/update/run.ts`): the audit passes only on exit 0 AND npm's own "verified registry signatures" line in its output. Exit 0 without the line refuses with "npm printed no verified registry signatures; npm 8.13 or newer checks them". A real run on a current npm printed "41 packages have verified registry signatures"; an empty tree exits 1. Both callers (`npm install -g` and the runtime swap) use the one function.
- **General rule.** When a tool runs a security check for you, look for positive evidence that the check ran: a line, a count, a field that only the check prints. The absence of an error is also what an older tool, a wrapper or a no-op prints.
- **The cost, accepted.** A registry or mirror without signing keys fails the audit ("found no dependencies to audit that were installed from a supported registry"), so every update refuses there. The audit stays required. The refusal sentence (`words.auditFailed`) carries npm's own cause line (`why`, which skips npm's log-file noise), so the user reads the real reason and not "A complete log of this run can be found in".

## `npm install -g` names the copy's own prefix

- **The wrong belief: `npm install -g` from the copy's own npm installs into that copy's prefix.** An npm started through `npx` (`npm exec`) sets `npm_config_prefix` (and other `npm_config_*` values) to the prefix of the npx's own `node`. The update passes the user's environment on, so `npx @tidegap/cli update` would have updated a copy in another prefix, one the user does not run, and reported success.
- **The rule now** (`globalPrefixArgs`): `npm install -g` gets `--prefix <the copy's prefix>`, derived from the folder the running copy lives in (`<prefix>/lib/node_modules`, on Windows `<prefix>/node_modules`). A folder of another shape gets no flag. The test runs with `npm_config_prefix=/elsewhere` in the environment.
- **A printed command is a command too.** The by-hand reinstall that the update prints before it installs and again after a failed rollback (`manualReinstall`) carries the same `--prefix`. Its first version quoted a word only when it held whitespace. Each word that is not plainly safe is now quoted for the platform's shell: POSIX single quotes with `'` escaped, double quotes on Windows. A command the user pastes has the same rules as one the program runs.

## npm gets the user's environment minus the keys, by a deny list

- **Install scripts of third-party packages run with the environment the update gives npm.** Provider keys and Tidegap's own secrets must not reach them. `NOT_FOR_TOOLS` (`packages/cli/src/update/tool-env.ts`) removes `TIDEGAP_*`, the provider prefixes the CLI reads (`ANTHROPIC_`, `OPENAI_`, `GEMINI_`, `CLAUDE_CODE_`, `TELEGRAM_`, `WATTTIME_`, `ENTSOE_`, `ELECTRICITY_MAPS_`, `EIA_`) and the usual `*_API_KEY`, `*_SECRET*`, `*_PASSWORD` names. The first list missed several of Tidegap's own (the WattTime password, the Claude Code messaging token, the grid feed keys); round 2 added them. When you add a key the CLI reads, check that this pattern matches it.
- **A deny list here, an allow list for jobs.** Command jobs start from a short allow list (`channels-url-policy-and-child-process-rules.md`). npm cannot: an `.npmrc` may read any variable (`${NPM_TOKEN}`), and npm reads its registry, proxy and CA settings from the environment. An allow list would break the user's own registry setup without a message. Choose by what the child legitimately reads: a program you call with a fixed contract gets an allow list; a tool that reads arbitrary user configuration gets a deny list of what is yours.
- **The page's worker uses the same list** (`workerEnv` in `packages/cli/src/ui/update-route.ts`) and keeps two Tidegap keys the update code reads: the release check's off switch and the runtime folder. It keeps no QA variable (`test-only-seam-in-a-published-package.md`, Rules).

## What the first real run showed (#453)

- **The wrong belief: two review rounds, fakes and a local-registry dry run show what a user will see.** They did not. The first run against the real registry, on a current Node, in a throwaway home, took 17 seconds and found three things none of them showed. A SUCCESSFUL update printed "npm rebuild reported a failure (…/cli.stage/node_modules/better-sqlite3)". `better-sqlite3` is optional: it has no prebuilt binary for that Node, its compile fails, and the CLI uses `node:sqlite` instead. The sentence read as an error. It also named `cli.stage`, a folder that was already gone. And the failed compile left about 25 MB in the installed copy. The fakes returned exit codes. Only the real registry and the real Node produced the module that does not build.
- **The rule: try a command that installs once, end to end, against the real thing, before a user gets it.** Use the real registry, a current runtime and a throwaway `HOME` (`scripts/qa/env.mjs`). Read its whole output as a user reads it, not only the exit code. Then check the size of what it left on disk.
- **Say a tool's failure only when it changes the outcome.** The build step (`runtime-swap.ts`) now keeps the rebuild's cause and prints it only when the self-test fails; then it names the package npm named, or npm's line with the staging path replaced by "the staging folder" (`rebuildCause`). When the self-test passes and the SQLite module has no `.node` file, the update prints one calm line after the result (`words.sqliteBuiltIn`). That line is true because the code can tell: the core uses `node:sqlite` first, and with no binary and no `node:sqlite` the self-test fails and the update rolls back. An optional step that failed gets one calm line, and only a line the code can prove.
- **A remove on an install path is bounded by the real path, not by how the path was built.** The cleanup of the failed compile (`dropUnbuiltSqlite`) removes `<stage>/node_modules/better-sqlite3/build`. The path is built from constants, and the first version still followed a link: when the module folder was a link out of the staging folder, the remove went to the link's target. The fix compares `realpath` of the module folder with `<realpath of stage>/node_modules/better-sqlite3` first and does nothing when they differ. `rmSync` on a `build` that is itself a link removes the link only. A module that has a `.node` keeps every file. A remove that fails is ignored: the swap goes on with the leftover.
- Tests: `packages/cli/test/update-runtime.test.ts` ("a failed rebuild with a passing self-test: exit 0, no failure line, one calm line, no build leftover", and the three cases after it).

## Related

- `measure-the-installed-product-before-optimizing.md`: the same lesson for cost: the installed product, not the plan.
- `test-only-seam-in-a-published-package.md`: the rules for a QA variable that ships.
- `../logic-errors/a-backup-goes-only-after-its-replacement-is-proven.md`: the runtime folder swap that follows the audit.
- `loopback-web-ui-hardening.md`: the route that starts the worker.
