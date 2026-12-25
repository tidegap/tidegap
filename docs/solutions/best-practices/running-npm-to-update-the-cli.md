---
title: "Running npm to update the CLI: a check passes on proof that it ran, the install names its own prefix, and npm gets a scrubbed environment"
date: 2026-12-25
category: best-practices
module: packages/cli/src/update (run.ts: auditFailure, globalPrefixArgs, manualReinstall, toolEnv; tool-env.ts; runtime-swap.ts), packages/cli/src/ui/update-route.ts (workerEnv)
problem_type: best_practice
component: tooling
severity: high
applies_when:
  - "The product runs a package manager (npm, pnpm) for the user: an update, an install, a check"
  - "A security check runs through another tool and the product reads its exit code"
  - "The product runs npm install -g, or prints a command for the user to run by hand"
  - "A child process that runs third-party code inherits the product's environment"
tags: [npm, update, audit-signatures, exit-code, npx, prefix, environment, deny-list, install-scripts, shell-quoting]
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

## Related

- `test-only-seam-in-a-published-package.md`: the rules for a QA variable that ships.
- `../logic-errors/a-backup-goes-only-after-its-replacement-is-proven.md`: the runtime folder swap that follows the audit.
- `loopback-web-ui-hardening.md`: the route that starts the worker.
