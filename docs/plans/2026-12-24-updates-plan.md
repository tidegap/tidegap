---
title: Updates in One Step - Plan
type: feat
date: 2026-12-24
topic: updates
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Updates in One Step - Plan

## Goal Capsule

- **Objective:** Every Tidegap surface says its version. Every surface says when a newer release exists. The user updates in one step: one command, or one button that runs the same code.
- **Means:** One asker in `@tidegap/cli` reads the npm registry's `latest` version of `@tidegap/cli` at most once a day and writes one cache file in the user's Tidegap home (KTD1-KTD3). The UI server serves the result as one `update` field (KTD4). The page, the CLI, the Claude Code plugin, the Mac app and the extension read that field or the cache and never ask the network themselves. `tidegap update` detects how Tidegap was installed and which copy the background services run, and updates that copy with a backup, a self-test and a rollback (KTD5-KTD9). A button never runs the update inside the page server: it starts a detached update worker that outlives the server and the Mac app (KTD4). The release workflow attaches the Mac app and the extension archives to the GitHub Release before npm publishes, and the CLI package carries their SHA-256 under npm provenance (KTD10-KTD12).
- **Authority:** R1-R21 are fixed. The owner-only decisions in Scope Boundaries stay open until the owner answers. The KTDs own the mechanism. A unit overrides neither.
- **Stop conditions:** Stop and report in these cases:
  - a surface other than the CLI asker opens a network connection to anything other than 127.0.0.1 without a user action (R6);
  - an update starts while a task runs, or a running task ends as interrupted because of an update (R12);
  - a failed self-test leaves the user without a working `tidegap` (R11);
  - an update reports success while the background services still run the old copy (R13, R16);
  - the tick's perf counts change on a fresh cache (KTD3);
  - a privacy claim on the site is false after a PR merges (R7).
- **Execution profile:** Seven PRs. PR 1 is the contract and ships alone. PR 2 adds the asker. After PR 2, three streams have no shared source file: PR 3 (the lines), PR 4 (`tidegap update`) and PR 5 (the extension). They share only regenerated files and `CHANGELOG.md` (Sequencing). PR 6 (the buttons and the update worker) waits on PR 3 and PR 4. PR 7 (the Mac app and extension archives) waits on PR 6 and on the Mac app menu work that is in flight on another branch.

---

## Product Contract

### Summary

Tidegap 0.34.1 has no update path. No surface updates itself, the CLI has no update command, and no surface says that a newer release exists. This plan adds one daily, anonymous, switchable check of the npm registry, one `update` field in the UI API, one line on each surface, and one `tidegap update` command that handles each install kind. The Mac app and the browser extension get release archives that the CLI downloads, checks against a hash it carries under npm provenance, and installs on the user's click.

### Problem Frame

A user on 0.34.1 does not know where to press Update, whether anything updates by itself, or how. The facts on main:

- The CLI has no update command: `packages/cli/src/commands/` holds no such file.
- `.github/workflows/release.yml` publishes npm (with provenance), PyPI, the MCP registry and ClawHub. The GitHub Release is optional and made by hand (`CONTRIBUTING.md`, release step 6).
- The Mac app exists only as a source build: `apps/macos/scripts/install.sh` builds it ad-hoc signed and replaces the installed bundle. `.github/workflows/macos.yml` builds a zip, but only as a CI artifact. `apps/macos/README.md` says a downloaded copy needs `xattr -dr com.apple.quarantine` first.
- The runtime folder in the user's Tidegap home is filled by `apps/macos/scripts/sync-runtime.sh` from a source checkout, or by `npm install --omit=dev` inside the unpacked npm tarball (`docs/solutions/tooling-decisions/bundling-a-node-cli.md`).
- The background services run the copy and the `node` that `tidegap install` pinned when it ran: `[process.execPath, realpath(argv[1])]` (`packages/cli/src/commands/install.ts`, `resolveLauncher`). That copy can differ from the `tidegap` on the user's `PATH` (a Node version manager switch, a runtime folder beside a global install); `sync-runtime.sh` warns when it does.
- A "Start dispatcher" click on the page starts a long-lived `tidegap tick --daemon` and records its pid in ledger meta `ui_dispatcher` (`packages/cli/src/ui/dispatcher.ts`).
- The Mac app stops the page server it started when it quits, and replaces it when the server's `cli_version` differs from `tidegap --version` (checked every 5 minutes; `apps/macos/TidegapKit/Sources/TidegapKit/Connection.swift`).
- The unpacked extension needs a manual Reload. `.github/workflows/extension.yml` builds its zips as CI artifacts only.
- The only "too old" line is in the Claude Code plugin: `packages/claude-code-plugin/hooks/find-cli.sh` prints `npm install -g @tidegap/cli@latest` when the CLI is older than the commands need. Nothing compares against the latest release.
- The Mac app menu work on branch `fix/macos-reopen-and-menu` adds the app's version to its menus and a line when the CLI is newer than the app. This plan builds on that result and does not change its design.

### Requirements

**Knowing the version**

- R1. Each surface shows its own version: the page (Settings › General, as today), the CLI (`tidegap --version`, as today), the Mac app (the in-flight menu work), the extension popup, and the plugin's session line when it prints one.
- R2. Each surface shows one line when a newer release exists. The line names the new version, the installed version and the one step that updates.
- R3. A surface that runs older code than the installed copy says that a restart is needed (the UI server after an update, the Mac app when the CLI is newer).
- R4. A user who wants to know now runs `tidegap update --check`. It asks the registry once, prints the answer and writes the cache.

**Privacy**

- R5. The check sends no identifier: no install id, no `telemetry.key`, no version in a header, no ledger or task data. It is one anonymous HTTPS GET. The registry sees the IP address, the time and Node's default request headers.
- R6. Only the CLI asker opens a connection on its own; it runs in the tick and once at the UI server's start (KTD3). The UI server's `update` field, the page, the Mac app, the extension and the plugin read the cache or the `update` field and never ask the network. The connections of an update the user starts (npm to the registry, the CLI to GitHub Releases) are listed on the privacy page too.
- R7. The site privacy page lists the check, its period, its data and its off switch in the same PR that adds the check, with a new "last updated" date; each later PR that adds a user-started connection adds it there. `docs/claims.md` holds no network claim and needs no change.
- R8. The check runs at most once per 24 hours, fails silently offline (the line then says nothing new), and stops completely with `TIDEGAP_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`, in the environment or in the env file. The docs say that an export in a shell profile does not reach the background service; the env file does.

**Updating**

- R9. An install runs only on the user's action: a command the user types or a button the user clicks. A notice may be automatic; an install never is.
- R10. `tidegap update` handles each install kind or says, in one sentence, why it cannot and which command does: npm global, pnpm global, npx, the runtime folder, the Claude Code plugin, the OpenClaw plugin, the MCP server and the Python package. A kind it cannot tell gets the path it found and no install command.
- R11. Before a swap the old copy stays as a backup. The new copy passes its own check with the `node` the services run: `--version` prints the target, a temporary ledger is written and read, and each kept SDK imports. When the check fails, the old copy comes back and the command exits non-zero with the reason.
- R12. An update never interrupts a running task, for every install kind. While a task runs or a tick holds its lock, the update refuses with a sentence and changes nothing.
- R13. After an update, the services run the new code: the update changes the copy the services run (or refuses and names both copies), the channels listener restarts, a page-started dispatcher restarts or is named, the tick loads the new code on its next run, and the UI server is replaced or says that it needs a restart.
- R14. The provider SDKs in the runtime folder stay at the versions the release was tested with.
- R15. What gets installed is checked: npm packages through npm's own integrity check and `npm audit signatures` in a staging folder where every installed package, the CLI included, is a dependency; the Mac app and extension archives against a SHA-256 that the provenance-signed CLI package carries.
- R16. No silent partial path. Each step that fails says which step failed and what state the install is in.

**The Mac app and the extension**

- R17. The Mac app updates in one step from the CLI or from its menu, with no browser download and no `xattr` step. The update line says that macOS may ask again for the app's permissions, because an ad-hoc signed build is new code to macOS (KTD12).
- R18. The unpacked extension shows when newer files are on disk and offers one Reload button. A store copy updates by itself.

**Parity and docs**

- R19. The Python package gets no update code. The check and the command live in `@tidegap/cli`, which is not a twin. `packages/core-py/README.md` names the update command for the Python package.
- R20. `apps/web/content/docs/01-install.md`, `apps/web/public/install.md` and the FAQ name `tidegap update` as the one step; `apps/web/content/docs/03-cli.md` lists the command.
- R21. The GitHub Release becomes part of the release workflow, with the archives and their hashes, and exists before npm publishes.

### Acceptance Examples

- AE1. A newer release on the page
  - **Covers:** R1, R2, R6
  - **Given:** 0.34.1 is installed; the cache holds `latest: 0.35.0` from 3 hours ago.
  - **When:** the user opens Settings › General.
  - **Then:** the Version row shows `tidegap 0.34.1` and a line "Tidegap 0.35.0 is out. You have 0.34.1. Run tidegap update." No request leaves the machine.
- AE2. Offline
  - **Covers:** R8
  - **Given:** the cache is 30 hours old; the network is down.
  - **When:** the tick runs.
  - **Then:** the tick finishes its work as today; the check fails within its timeout; the cache keeps the old `latest` and records the error time; no surface shows an error.
- AE3. Off switch
  - **Covers:** R8, R5
  - **Given:** `TIDEGAP_UPDATE_CHECK=off` (or `DO_NOT_TRACK=1`) is in the env file.
  - **When:** the tick and the UI server run for a week.
  - **Then:** no request goes to the registry; the `update` field has `state: "off"`; Settings › General says how to turn the check on.
- AE4. An update while a task runs
  - **Covers:** R12, R16
  - **Given:** a `claude-code` task is running.
  - **When:** the user runs `tidegap update` (any install kind).
  - **Then:** the command prints "A task is running. Run tidegap update again after it ends." and exits non-zero; no file changed.
- AE5. A failed self-test
  - **Covers:** R11, R16
  - **Given:** the runtime folder holds 0.34.1; the new copy's ledger write fails (a broken fixture tarball with no SQLite backend for the pinned node).
  - **When:** the user runs `tidegap update`.
  - **Then:** the runtime folder holds 0.34.1 again, `tidegap --version` prints 0.34.1, and the command prints which check failed.
- AE6. The SDKs stay pinned
  - **Covers:** R14
  - **Given:** the runtime has `@anthropic-ai/sdk` installed.
  - **When:** the update to a release whose tested SDK version differs runs.
  - **Then:** the new runtime has `@anthropic-ai/sdk` at exactly the version the new release records; `openai` is not installed because the old runtime did not have it.
- AE7. npx
  - **Covers:** R10
  - **Given:** the CLI runs from the npx cache.
  - **When:** the user runs `tidegap update`.
  - **Then:** it prints that npx fetches the newest version on the next `npx -y @tidegap/cli@latest` run, names the global install as the stable choice, and installs nothing.
- AE8. The Mac app
  - **Covers:** R15, R17
  - **Given:** the app is 0.34.1; the release 0.35.0 has the app archive attached.
  - **When:** the user picks "Update Tidegap" in the app menu.
  - **Then:** the update worker downloads the archive, its SHA-256 equals the hash in the installed 0.35.0 CLI package, the app quits through its own quit, the worker keeps running, the bundle is replaced with the old one kept as a backup, and the new app opens and shows 0.35.0 and the line about permissions.
- AE9. The services run another copy
  - **Covers:** R13, R16
  - **Given:** the tick unit runs the runtime folder; the user's `PATH` has a global npm `tidegap`.
  - **When:** the user runs `tidegap update` from the global copy.
  - **Then:** the command names both copies and updates the one the services run (or, when it cannot, refuses and prints the command for that copy); it never prints success while the services run the old version.
- AE10. An update from the page
  - **Covers:** R9, R13
  - **Given:** the Mac app shows the page; the install is the runtime folder.
  - **When:** the user clicks Update, and the Mac app replaces its page server during the update.
  - **Then:** the update worker finishes or rolls back; the new page server reads the worker's result and shows it.

### Scope Boundaries

- No automatic install, ever (R9).
- No new external service. The npm registry already serves every install; GitHub Releases already hosts the repository.
- No update framework inside the Mac app until the owner decides on Developer ID (below).
- No store listing until the owner decides (below).
- No Settings toggle that writes the env file in this plan; the off switch is the env key (KTD2). A toggle is deferred.

#### Owner-only decisions

| Decision | Cost | What the plan does without it |
|---|---|---|
| Apple Developer Program membership, a Developer ID certificate and notarization credentials as release secrets (option b in KTD10) | 99 USD per membership year (Apple's "What's included" page), an Apple account, two CI secrets | Ships option (a): an ad-hoc signed archive that only the CLI downloads and installs. A browser download still needs the `xattr` step, as today. Each update is new code to macOS, so it may ask again for the app's permissions; a Developer ID signature gives a designated requirement that stays the same across versions (Apple TN3127) and ends that. |
| Chrome Web Store and Edge Add-ons listings | A developer account each; a one-time Chrome registration fee (Chrome's registration page; the amount is not on that page); a review per release | Ships the unpacked path: `tidegap update --extension` places the files in a stable folder and the extension offers Reload (KTD13). |
| Firefox signed listing or self-distribution on AMO | An AMO account and an API key secret in CI | Firefox stays a temporary add-on, as today. |
| The default of the check: on (with an off switch) or off (opt-in) | None | Ships on by default with the off switch, as the brief asks. One constant in U1 flips it. |

### Deferred to Follow-Up Work

- A Settings toggle for the check that writes the env file through a page route.
- An update framework in the Mac app (after a Developer ID decision).
- Store listings and their release jobs (after the owner's decision).
- Windows: `tidegap update` supports the npm and pnpm kinds there; the runtime folder and the service restart are macOS and Linux only.
- `tidegap --version --verbose`: cut. `tidegap status` prints the sentence from the cache and `tidegap update --check` asks now, so a second flag on `--version` adds nothing.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **One asker, one cache, one field.** Each surface asking by itself would give five network callers, three of which (the Mac app, the extension and the plugin) the privacy page says connect to nothing but 127.0.0.1 (`apps/web/src/app/privacy/page.tsx`). One asker in `@tidegap/cli` (`packages/cli/src/update/check.ts`, NEW) writes `update-check.json` in the user's Tidegap home: `{checked_at, latest, error_at, error}`, written atomically. Writers are the tick and the UI server; readers are everything else. A file lock (the existing `tryFileLock`) keeps two writers from asking at once; its stale time is longer than the request timeout (the default of 3 s is shorter than the 5 s timeout, `packages/cli/src/atomic-file.ts`).

- KTD2. **The source is the npm registry's `latest` of `@tidegap/cli`.**

  | Source | For | Against |
  |---|---|---|
  | npm registry, `GET /@tidegap%2fcli/latest` | It is exactly what `npm install -g` installs; published by the attested release job; documented endpoint (`npm/registry` `REGISTRY-API.md`: `GET /{package}/{version}`, version "a version number or `latest`") | A third party sees the IP, as on every install |
  | GitHub Releases API | Release notes | Releases are made by hand and optional today; unauthenticated rate limit |
  | A static file on the site | We own it | The site deploys on the release-prep merge, before npm publishes, so it could name an unpublished version; it adds a request to our own host, which the privacy page then must cover too |

  Recommendation: the npm registry. The asker reads `npm_config_registry` from the environment when it is set, else the public registry; it does not read `.npmrc` files, so a mirror set only there is not used by the check (npm reads its config from the command line, the environment and npmrc files: npm's `config` docs). `tidegap update` closes that gap: before it installs, it runs `npm view @tidegap/cli@<v> version` through the user's npm config and refuses when that npm cannot see the version. No header carries the Tidegap version. The off switch is `TIDEGAP_UPDATE_CHECK=off` or `DO_NOT_TRACK=1`, each in the environment or the env file (read like the other keys in `apps/web/content/docs/09-config.md`). Timeout 5 s. Period 24 h after a success, 6 h after an error; a `checked_at` in the future (a clock set back) counts as stale. The answer counts only when its `version` is valid semver and the answer has no `deprecated` field. Node's `fetch` uses `HTTPS_PROXY` only when `NODE_USE_ENV_PROXY=1` is set (Node CLI docs, added in v24.0.0 and v22.21.0), so behind a proxy the check stays `unknown`; the `unknown` line says that the check could not reach the registry and names `tidegap update --check`.

  **Comparing versions.** `state` is `newer` only when `latest` is greater than the installed version by semver. A `latest` equal to or lower than the installed version (a withdrawn release, a prerelease installed above it) is `current`. `tidegap update` never installs a version lower than the installed one.

- KTD3. **The tick asks after its work, only when the cache is stale.** The tick is the one process present on every installed machine (launchd or systemd from `tidegap install`). On a fresh cache it does one `stat` and loads no network module, so `pnpm perf --check` counts stay equal; the asker lives in the program bundle, not a new file. On a stale cache it asks after dispatch and finishing, never before, inside its own time budget. The UI server asks once at start when the cache is stale, so a user without the service still learns. CLI commands never ask (they stay offline and fast) except `tidegap update --check` and `tidegap update`.

- KTD4. **The `update` field and the update worker.** `GET /api/summary` and `GET /api/status` get, after every older field (the spec's ordering rule):

  ```
  update: {
    state: "current" | "newer" | "unknown" | "off",
    running: "0.34.1",      // the code this server runs
    installed: "0.34.1",    // the package.json on disk now
    latest: "0.35.0" | null,
    checked_at: ISO | null,
    restart_needed: boolean, // running != installed
    command: "tidegap update" | null,  // null when the install kind has no one-step command
    run: null | { state: "running" | "done" | "failed" | "rolled_back", target, step, line, started_at, ended_at }
  }
  ```

  `lines` of the summary gets `update`: one sentence or null, from `views/words.ts`. The extension's summary subset (`packages/cli/src/ui/jobs-api.ts`, the `summary` list) adds `update`; the field holds no task or private data.

  `POST /api/update` takes `{target: "cli" | "app" | "extension"}`, accepts the page token and a `macos` client token, answers 403 to an extension caller, needs the same confirm header as other page writes, and never runs the update in the server process. The page server can be stopped at any moment: the Mac app stops it when it quits and replaces it when `cli_version` differs from `tidegap --version` (`Connection.swift`, every 5 minutes), and an update changes that version before its self-test and rollback end. So the route takes the update lock (`update.lock` in the Tidegap home, the `install.lock` rules of `POST /api/service/install`), starts `tidegap update --worker --target <t>` with the copy the services run, detached in its own session, records the worker's pid and start time in `update-run.json`, and answers 202 with `run`. The worker runs the same code as `tidegap update`, writes each step to `update-run.json`, and outlives the server and the Mac app. A new server reads `update-run.json` for `run`. `tidegap update` in a terminal takes the same lock and writes the same file. A server whose `restart_needed` is true refuses the routes that load code at run time (`POST /api/service/install`, which imports `program.js`) with the restart sentence. All of it is specified in `docs/spec/ui-client-api.md` in PR 1.

- KTD5. **The install kind of the running copy and of the service copy.** The running copy: `realpath(process.argv[1])`:
  - under `npm prefix -g`'s `lib/node_modules/@tidegap/cli/` (the `npm` next to `process.execPath`): npm global;
  - under `pnpm root -g`: pnpm global;
  - under an `_npx` folder: npx;
  - under the user's Tidegap home `runtime/cli/`: the runtime folder;
  - inside a git checkout with `pnpm-workspace.yaml`: a source checkout (prints `git pull && pnpm build`, installs nothing);
  - anything else (Volta, yarn, bun, asdf shims): unknown; prints the path it found, says it cannot tell how this copy was installed, and installs nothing.

  The service copy: the launcher of the tick unit (`ProgramArguments` of the launchd plist, `ExecStart` of the systemd unit, the schtasks line), and the `ui_dispatcher` meta of the ledger. When the service copy differs from the running copy, `tidegap update` names both. It updates the service copy when its kind is npm global, pnpm global or the runtime folder, with the service's `node` and the `npm` next to it; otherwise it refuses with the command for that copy. Without a service, the running copy is the target.

- KTD6. **What each kind does.**

  | Kind | `tidegap update` |
  |---|---|
  | npm global | Under the tick lock and the busy test (KTD7). `npm pack` the installed exact versions into the backup folder (a failed pack refuses the update). Install the target versions into a staging folder and run `npm audit signatures` there (KTD7 step 1-2). Then `npm install -g @tidegap/cli@<exact latest>`, plus `@tidegap/mcp@<same>` when it is installed globally, with the `npm` next to the service's `node`. Self-test as in KTD7 step 3. Rollback installs the packed tarballs, with no network. |
  | pnpm global | The same with `pnpm add -g`. |
  | npx | Prints the npx command and the global install; installs nothing (AE7). |
  | runtime folder | Builds a sibling folder, checks, swaps (KTD7). |
  | Claude Code plugin | Prints `claude plugin update tidegap` (the command exists in the Claude Code CLI help). The plugin finds the CLI through `find-cli.sh`, so the CLI update is the one that matters. |
  | OpenClaw plugin | Prints `openclaw plugins update` (the command exists in the OpenClaw CLI help). |
  | MCP server | Updated with the npm or pnpm global kind. Prints that the MCP host needs a restart. |
  | Python package | Prints `pip install -U tidegap`; Python is a library and does not run the CLI. |

  The exact version comes from the check, never `@latest`, so the version the line named is the version that installs. After every kind that installs, the services step of KTD9 runs.

- KTD7. **The runtime folder swap.** The build and the checks run outside the tick lock; the lock covers only the busy test, the swap and the post-check. Every update start first reads `runtime/update-swap.json` (below): it finishes or undoes a recorded swap and removes a leftover `cli.new` or staging folder.
  1. Staging: `npm install --prefix <tmp>/stage --omit=dev @tidegap/cli@<v>` plus each SDK the old runtime had, at the version the new release records (KTD8), with the `node` from the tick unit's launcher and the `npm` next to it, so a native module (`better-sqlite3`, the SQLite backend on Node older than 22.5: `packages/core-ts/src/storage/sqlite.ts`) is built for the node the services run.
  2. `npm audit signatures` in the staging folder. There the CLI is a dependency, so its signature and provenance are checked with the rest; in the unpacked-tarball layout the CLI is the root and npm does not audit it (npm/cli `lib/utils/verify-signatures.js` audits the dependency edges of the tree). Exit code 1 (a missing or invalid signature) or an error ("found no installed dependencies to audit") stops the update.
  3. Lay out `runtime/cli.new` from the staging tree: `node_modules/@tidegap/cli` becomes `cli.new`, the other packages its `node_modules`. Self-test with the service's `node`, under a temporary empty home (never the user's ledger, so a schema change cannot touch it before the swap): `--version` prints `<v>`; `queue add` then `queue list --json` with `--db` in that home write and read a ledger, which loads the SQLite backend (`status --json` alone does not: it never opens an absent ledger, `packages/cli/src/commands/status.ts`); each kept SDK imports.
  4. Take the tick lock (`tryFileLock` on `<ledger>.tick` with `TICK_LOCK_STALE_MS`, as `runTickOnce` in `packages/cli/src/commands/tick.ts` takes it) and touch it every 10 s while held. Refuse when a task row is running (the busy test `tidegap install` makes: `taskRunning(dbPath) || tickRunning(dbPath)` in `packages/cli/src/commands/install.ts`).
  5. Write `runtime/update-swap.json` (`{from, to, step}`). Rename `runtime/cli` to `runtime/cli.prev` (one backup; an older `cli.prev` is removed first), rename `runtime/cli.new` to `runtime/cli`. A directory rename cannot replace a non-empty directory (POSIX `rename`: "or new names a directory that is not empty, rename() shall fail"), so the swap is two renames, and the journal makes the gap between them recoverable: `npx -y @tidegap/cli update --repair` or any other copy's `tidegap update` finishes or undoes it.
  6. `runtime/cli/dist/index.js --version` with the service's `node` again; on failure, rename back and exit non-zero. Remove the journal.
  7. Release the lock; run the services step (KTD9).

  The plist and unit paths point at `runtime/cli/dist/index.js` and do not change. `tidegap update --rollback` swaps `cli.prev` back under the same lock and journal.

- KTD8. **The tested SDK versions are a field in the CLI package.** `packages/cli/package.json` gets `"tidegap": {"testedSdks": {"@anthropic-ai/sdk": "<exact>", "openai": "<exact>"}}`. A check script (`scripts/check-tested-sdks.mjs`, NEW, run in `ci.yml` and in the release `verify` job next to `pnpm check:versions`) fails when the field differs from the versions `pnpm-lock.yaml` resolves for the core-ts devDependencies, which the test suite runs against. `pnpm bump` leaves it alone; a dependency update PR updates both.

- KTD9. **Services after an update.** After every kind that installs (npm, pnpm, runtime folder):
  - the tick needs nothing: launchd, systemd and schtasks start `tick --once`, a new process each run;
  - the channels listener, when its unit is loaded, is restarted (`launchctl kickstart -k` on macOS, `systemctl --user restart` on Linux): it is KeepAlive and keeps old code until then;
  - a page-started dispatcher (`tick --daemon`, pid and start time in ledger meta `ui_dispatcher`) keeps old code: it releases the tick lock between ticks, so the busy test does not see it. The update signals that recorded pid with SIGTERM only after the vetting of `docs/solutions/best-practices/vetting-a-process-by-pid-before-signalling.md` (same pid, same start time), and only between ticks (it does not hold the tick lock); the page offers "Start dispatcher" again. When the vetting fails, the update names the pid and says that it runs the old version;
  - the UI server reports `restart_needed`; the Mac app replaces a server whose `cli_version` differs from `tidegap --version` (`apps/macos/README.md`), but not while the update lock is held (U12); a `tidegap ui` started in a terminal shows the restart line on the page;
  - MCP hosts are told to restart.

  On macOS a pending `launchd-reload-pending` marker (`install.ts`) is honoured, never cleared, by the update.

- KTD10. **The Mac app: option (a) now.**

  | Option | What | Cost | Verdict |
  |---|---|---|---|
  | (a) Release archive, CLI installs | `release.yml` builds the ad-hoc app on macOS, attaches `Tidegap-macos.zip` to the GitHub Release; the update worker downloads, checks the hash, quits the app, replaces the bundle, opens it | No account, no secret; macOS may ask again for the app's permissions after each update (KTD12) | Recommended now |
  | (b) Developer ID, notarization, an updater framework | Gatekeeper-clean downloads from a browser too; updates inside the app; permissions kept across updates | Owner decision (money, account, secrets) | After the owner's decision |
  | (c) Source build stays, the button runs `install.sh` | No change to the release | Needs a source checkout and Xcode; not one step for an npm user | Kept as the developer path |

  Apple's Platform Security guide says Gatekeeper checks software that a user downloads from outside the App Store for a Developer ID signature and notarization, and asks the user before downloaded software opens for the first time. Apple's `LSFileQuarantineEnabled` key is "whether the files this app creates are quarantined by default", which points to quarantine as something the downloading app turns on; but the same guide says "Gatekeeper also tracks the provenance of files written by downloaded software". That a file Node downloads carries no quarantine attribute and that the ad-hoc app then opens with no prompt stays unverified. The plan therefore makes the update worker the only download path for option (a), extracts with `ditto -x -k`, and checks after the swap that the new app runs: a new app process reports the new version within 30 s. When it does not, the worker restores the backup and prints the manual path. The worker never removes a quarantine attribute it did not see; when one is present it stops and prints the reason. The release build is checked for both architectures (`lipo -archs` lists `arm64` and `x86_64`).

- KTD11. **The archives are trusted through the CLI package's provenance.** A hash from the same release page proves integrity, not origin. The release jobs run in this order:
  1. `macos-app` (macOS runner): builds the ad-hoc app, zips it, uploads it as a run artifact; the extension zips are built and uploaded the same way.
  2. `verify` (`needs: macos-app`): downloads the zips, writes their SHA-256 into `packages/cli/package.json` (`tidegap.assets`) before the pack step, packs.
  3. `github-release` (`needs: verify`, `contents: write` in this job only): creates the GitHub Release for the tag and uploads the same artifacts. It never rebuilds, so a re-run of a failed job keeps the hashes true; a build need not be reproducible.
  4. `npm` (`needs: github-release`): publishes with provenance, so the hashes are covered by the attestation and the assets exist before `latest` names the version.

  The update worker downloads `https://github.com/tidegap/tidegap/releases/download/v<v>/<asset>` and compares. A 404 reads as "the archive for <v> is not attached yet". `actions/attest-build-provenance` on the archives is added for people who check with `gh attestation verify`; the CLI does not need it.

- KTD12. **Relaunching the replaced app, and its permissions.** The update worker is detached (KTD4), so it outlives the app it quits. The app writes its pid and start time next to its client token when it starts; the worker reads that, asks the app to quit through its own quit (AppleScript `quit`, as `install.sh` does first), and waits for that pid to exit, up to 10 s. If it does not exit, the worker stops and asks the user to quit it; never signal by name (`docs/solutions/best-practices/vetting-a-process-by-pid-before-signalling.md`; `install.sh`'s `pkill -x` fallback is not copied). Rename the bundle to a backup next to it, move the new bundle in, `open` it. That LaunchServices runs the new bundle at the same path on `open` is unverified; the 30 s check of KTD10 catches a failure.

  Permissions: macOS records an app's designated requirement (DR) with each privacy grant, and "Ad hoc signed code ... has a DR but it's tied to that specific version of the code" (Apple TN3127). So every option (a) update is new code to macOS, and a grant keyed to the DR is asked again. The update line, the install docs and the Mac app README say so. Whether notification permission and the login item follow the bundle id, the path or the DR is unverified (`docs/solutions/best-practices/launch-at-login-in-a-menu-bar-app.md` leaves the login item open); after the relaunch the app reads `SMAppService.mainApp.status` and shows a line when launch at login was on and is no longer on. A CI runner holds no user grant and cannot answer a prompt, so this is a QA step on a real Mac, recorded in `docs/solutions/`, not a CI test.

- KTD13. **The extension.** Chrome's runtime reference says `runtime.reload()` reloads the extension, that "When an unpacked extension is reloaded, this is treated as an update", and that "Chrome already does automatic checks every few hours" for store extensions. The unpacked extension compares `chrome.runtime.getManifest().version` (the loaded copy) with the version in `fetch(chrome.runtime.getURL("manifest.json"))` (the copy on disk); when the disk is newer it shows "Newer files are ready" and a Reload button that calls `chrome.runtime.reload()`. Chrome's "When to reload the extension" table says the popup and other extension pages need no reload while the manifest and the service worker do, so extension pages are read from disk when they open; U9 still proves the manifest read with the Chromium smoke script, and when it does not hold, the popup instead compares its version with `update.installed` and shows the Reload button with the manual hint. The same table means new popup code runs beside the old service worker until Reload: the popup's messages to the worker stay compatible with the previous release. `tidegap update --extension` unpacks the release zip into a stable folder in the user's Tidegap home (`extension/chrome`, `extension/firefox`), which the user loads unpacked once; the folder is replaced by a rename so its path stays. The Safari extension ships inside the Mac app and updates with it; an ad-hoc build still needs "Allow unsigned extensions" after each Safari launch (`apps/macos/README.md`). The extension never asks the network (R6).

- KTD14. **Where the lines show.** In the words of the existing UI, no new component:
  - page: Settings › General keeps the "Version" row (`generalSection` in `packages/cli/src/ui/views/tokens.ts`, drawn by `drawGeneral` in `packages/cli/ui/settings.js`) and gets a second row "Update" with the sentence and, after PR 6, an "Update" button with the worker's progress; `shell.js` shows the same sentence once as a dismissible callout from `kit.js` when `state` is `newer` or `restart_needed` is true;
  - CLI: `tidegap status` prints the `lines.update` sentence after its last line; `tidegap --version` stays one bare line (scripts parse it);
  - plugin: the session hook prints the sentence once per session from the cache through the CLI (a command that never asks the network), next to the existing too-old line in `find-cli.sh`;
  - Mac app: the in-flight menu work shows the version; it adds the `lines.update` sentence and an "Update Tidegap" item that calls `POST /api/update`;
  - extension: the popup footer shows its version and the sentence.

### High-Level Technical Design

```mermaid
flowchart TB
  R[npm registry: @tidegap/cli latest] -->|one GET, at most daily| A[CLI asker: tick or UI server]
  A --> C[update-check.json in the Tidegap home]
  C --> S[UI server: update field + lines.update]
  C --> L[CLI: status, update --check]
  S --> P[Page: Settings and banner]
  S --> M[Mac app menu]
  S --> E[Extension popup]
  L --> H[Plugin session line]
  P -->|click| U[POST /api/update]
  M -->|click| U
  U -->|starts, detached| W[update worker: update-run.json]
  T[User types tidegap update] --> K[update core, update lock]
  W --> K
  K --> D[service copy: tick unit launcher]
  K --> N[npm or pnpm global]
  K --> F[Runtime folder swap under the tick lock]
  K --> G[App or extension archive: hash from the CLI package]
  K --> V[services: listener, dispatcher, restart line]
```

### Assumptions

- The ledger migrations stay additive, so a rollback to the older CLI reads a ledger the newer one opened. The self-test never opens the user's ledger before the swap.
- The channels listener holds no running task, so its restart loses none.
- The npm registry keeps serving `GET /{package}/latest`.
- The `node` in the tick unit's launcher still exists and has an `npm` next to it; when it does not, the update refuses and names `tidegap install` (which pins the current node).

### Sequencing

PR 1 lands first. PR 2 waits on it. Then up to three streams, each with its own source files:

| Stream | PR | Files it owns |
|---|---|---|
| A | PR 3 | `packages/cli/src/ui/views/tokens.ts`, `views/needs-you.ts`, `views/words.ts`, `packages/cli/ui/settings.js`, `shell.js`, `commands/status.ts`, `packages/claude-code-plugin/hooks/` |
| B | PR 4 | `packages/cli/src/update/` (except `check.ts`, `cache.ts`, `settings.ts`, `install-kind.ts`), `commands/update.ts`, `program.ts`, `apps/web/content/docs/03-cli.md`, `apps/web/src/app/privacy/page.tsx` |
| C | PR 5 | `apps/extension/` |

The sentences of stream B (refusals, printed commands) live in `packages/cli/src/update/words.ts`, not `views/words.ts`.

Shared by every stream, by regeneration only: `README.md` (test count block) and `apps/web/src/lib/tests.generated.ts` (`pnpm gen:tests` counts every package, the extension included), `apps/web/src/lib/docs.generated.ts` and `apps/web/public/llms-full.txt` (`pnpm gen:docs`, after a docs page change), and `CHANGELOG.md` (one `[Unreleased]` line per PR). Each stream rebases on main before its merge, takes main's version of a generated file, runs the generator and commits (`docs/solutions/workflow-issues/generated-test-counts-merge-conflict.md`). The streams may also run one after another; the order is then A, B, C.

PR 6 waits on PR 3 and PR 4. PR 7 waits on PR 6 and on the Mac app menu work.

### Unverified claims

- A file downloaded by Node carries no `com.apple.quarantine` attribute, and Gatekeeper does not assess it (Apple's `LSFileQuarantineEnabled` key points to quarantine as opt-in per app; Platform Security also says Gatekeeper tracks the provenance of files written by downloaded software).
- An ad-hoc signed app installed this way opens on Apple silicon and Intel with no prompt (the repo's own source build shows it for a local build only).
- `open` of a replaced bundle at the same path starts the new code.
- Whether notification permission and the login item follow the bundle id, the path or the designated requirement. (Settled: a grant keyed to the designated requirement does not survive an ad-hoc update, Apple TN3127.)
- `npm install` checks each tarball against `dist.integrity` (no npm document read). (Settled: `npm audit signatures` exits 1 on a missing or invalid signature, errors when nothing installed can be audited, and needs the network for its keys: npm/cli `lib/utils/verify-signatures.js`.)
- `npm audit signatures` on a global tree (`-g`); the plan does not rely on it.
- The amount of the Chrome Web Store registration fee. (Settled: Apple Developer Program, 99 USD per membership year.)
- Firefox self-distribution with `update_url`.
- The plugin argument form of `claude plugin update`.
- Windows: replacing a global install while a `tidegap` process runs.

### Sources

- `apps/web/src/app/privacy/page.tsx`, `docs/claims.md`, `apps/web/content/docs/09-config.md`, `01-install.md`, `03-cli.md`, `11-faq.md`, `apps/web/public/install.md`.
- `.github/workflows/release.yml`, `macos.yml`, `extension.yml`, `CONTRIBUTING.md` (release steps), `scripts/check-versions.mjs`, `scripts/build-test-count.mjs`, `scripts/qa/docs-drift.mjs` (K7, K11).
- `apps/macos/README.md`, `apps/macos/scripts/install.sh`, `build.sh`, `sync-runtime.sh`, `apps/macos/Tidegap/TidegapApp.swift`, `apps/macos/TidegapKit/Sources/TidegapKit/Connection.swift`, `ServerLauncher.swift`, `LaunchAtLogin.swift`, `apps/extension/README.md`.
- `docs/spec/ui-client-api.md`; `packages/cli/src/ui/api.ts`, `jobs-api.ts`, `service-install.ts`, `dispatcher.ts`, `server.ts`, `views/tokens.ts`, `views/needs-you.ts`; `packages/cli/ui/settings.js`.
- `packages/cli/src/commands/tick.ts` (tick lock), `install.ts` (launcher, busy test, reload marker), `status.ts`, `packages/cli/src/atomic-file.ts`, `packages/cli/src/index.ts`, `program.ts`, `packages/core-ts/src/storage/sqlite.ts`, `packages/claude-code-plugin/hooks/find-cli.sh`.
- `docs/solutions/tooling-decisions/trusted-publishing-release-workflow.md`, `running-claude-p-from-a-daemon.md`, `version-lockstep-check.md`, `bundling-a-node-cli.md`; `docs/solutions/best-practices/vetting-a-process-by-pid-before-signalling.md`, `loopback-web-ui-hardening.md`, `launch-at-login-in-a-menu-bar-app.md`; `docs/solutions/workflow-issues/generated-test-counts-merge-conflict.md`; `docs/solutions/logic-errors/time-of-day-bugs-and-fake-time-sweeps.md`.
- External: Apple TN3127 "Inside Code Signing: Requirements"; Apple Platform Security, "Gatekeeper and runtime protection"; Apple `LSFileQuarantineEnabled`; Apple Developer Program "What's included"; Chrome Extensions `chrome.runtime` reference, "Hello World" tutorial ("When to reload the extension"), Chrome Web Store "Register your developer account"; npm CLI `npm audit` docs, `config` docs and `lib/utils/verify-signatures.js`; `npm/registry` `REGISTRY-API.md`; Node CLI docs (`NODE_USE_ENV_PROXY`); POSIX `rename()`.

---

## Implementation Units

### PR 1: the contract

Waits on: nothing.

### U1. The `update` field, the route, the cache shape and the install kind

- **Goal:** The spec, the types, the cache reader and the install-kind detection exist. The field reads `state: "unknown"` (or `"off"`) because no asker writes the cache yet.
- **Requirements:** R1-R3, R6, R8 (the keys). Prepares AE1, AE3.
- **Dependencies:** none.
- **Files:**
  - `docs/spec/ui-client-api.md`: the `update` field in summary and status (with `run`), `lines.update`, the extension subset, `POST /api/update` (202, the worker, the update lock, `update-run.json`), the restart refusal (KTD4);
  - `packages/cli/src/update/cache.ts` (NEW): the cache path, read, atomic write with lock (stale time longer than the timeout), `updateView()`, the semver comparison (KTD2);
  - `packages/cli/src/update/settings.ts` (NEW): `TIDEGAP_UPDATE_CHECK` and `DO_NOT_TRACK` from the environment and the env file, the period constants, the default;
  - `packages/cli/src/update/install-kind.ts` (NEW): the running copy's kind from its real path (KTD5, first list); no install code;
  - `packages/cli/src/ui/api.ts`: the field after every older field; `POST /api/update` answering 501 `not_yet` until PR 6;
  - `packages/cli/src/ui/jobs-api.ts`: `update` in the extension summary list;
  - `packages/cli/test/update-cache.test.ts` (NEW), `packages/cli/test/update-install-kind.test.ts` (NEW), `packages/cli/test/ui-summary.test.ts`, `packages/cli/test/ui-jobs-api.test.ts`.
- **Approach:** KTD1, KTD2, KTD4, KTD5. `running` is the version the server read at start; `installed` reads the CLI `package.json` at most once a minute; `command` comes from the install kind.
- **Test scenarios:** missing cache → `unknown`; each off key in env and in the env file → `off`; a cache with a newer `latest` → `newer`; `latest` equal or lower → `current`; a future `checked_at` → stale; a corrupt cache → `unknown`, no throw; each path shape → its kind, unknown for a shim path; field order; the extension sees `update` and nothing new besides; `POST /api/update` from an extension origin → 403.
- **Verification:** `pnpm --filter @tidegap/cli test` passes; the gate passes.

### U2. The tested SDK record

- **Goal:** The CLI package records the SDK versions its release was tested with, and CI keeps it true.
- **Requirements:** R14.
- **Dependencies:** none.
- **Files:** `packages/cli/package.json` (`tidegap.testedSdks`), `scripts/check-tested-sdks.mjs` (NEW), `package.json` (a `check:sdks` script, and the test file in the `preflight` list), `.github/workflows/ci.yml` and the `verify` job of `.github/workflows/release.yml`, `scripts/check-tested-sdks.test.mjs` (NEW).
- **Approach:** KTD8.
- **Test scenarios:** equal → exit 0; a lockfile bump without the field → exit 1 naming the package; a missing field → exit 1.
- **Verification:** `pnpm check:sdks` passes on main's lockfile.

### PR 2: the asker

Waits on: PR 1.

### U3. The check in the tick and the UI server

- **Goal:** The cache fills at most once a day, silently offline, never when off.
- **Requirements:** R4 (the core), R5, R6, R8. AE2, AE3.
- **Dependencies:** U1.
- **Files:** `packages/cli/src/update/check.ts` (NEW: an injectable `fetch` like `packages/cli/src/usage/claude-limits.ts`), `packages/cli/src/commands/tick.ts` (after the work, stale only), `packages/cli/src/entries/ui-server.ts` (once at start, stale only), `packages/cli/test/update-check.test.ts` (NEW).
- **Approach:** KTD2, KTD3. The request carries no Tidegap header. The lock keeps two writers from asking at once.
- **Test scenarios:** fresh cache → no fetch and no module load; stale → one fetch; timeout → `error_at` set, `latest` kept; off (each key, env and env file) → no fetch; two concurrent writers with a 5 s fetch → one fetch; `npm_config_registry` honoured; a non-semver version → ignored; a `deprecated` answer → ignored.
- **Verification:** unit tests pass; `pnpm perf --check` shows equal tick counts on a fresh cache.

### U4. The privacy page and the config docs

- **Goal:** The published claims are true on the day the check ships.
- **Requirements:** R7, R8.
- **Dependencies:** U3 (same PR).
- **Files:** `apps/web/src/app/privacy/page.tsx` (the check, period, data seen by the registry, off switch; new date), `apps/web/content/docs/09-config.md` (both keys, the env file for the background service, the cache file), `CHANGELOG.md` (`[Unreleased]`, Added).
- **Approach:** R7. "Nothing else is sent" stays true by listing the check. No docs page names `tidegap update` yet (docs-drift K11 rejects a flag of a command that does not exist).
- **Test scenarios:** `pnpm --filter ./apps/web test` passes; `pnpm gen:docs` then the drift check passes.
- **Verification:** the gate passes; the privacy page names the registry call.

### PR 3: the lines (stream A)

Waits on: PR 2.

### U5. The page

- **Goal:** Settings › General and the banner show the version and the sentence.
- **Requirements:** R1-R3. AE1.
- **Dependencies:** U3.
- **Files:** `packages/cli/src/ui/views/tokens.ts`, `views/words.ts`, `views/needs-you.ts` (`lines.update`), `packages/cli/ui/settings.js`, `packages/cli/ui/shell.js`, tests next to each.
- **Approach:** KTD14. The words live in `words.ts`.
- **Test scenarios:** `newer` → the row and the callout; `current` → the row only; `off` → the row says how to turn it on; `unknown` → the could-not-reach sentence; `restart_needed` → the restart sentence.
- **Verification:** unit tests; `pnpm qa ui` once, alone.

### U6. The CLI and the plugin

- **Goal:** `tidegap status` and the plugin session line say the same sentence.
- **Requirements:** R1, R2.
- **Dependencies:** U3.
- **Files:** `packages/cli/src/commands/status.ts`, `packages/claude-code-plugin/hooks/find-cli.sh` and its session hook, tests.
- **Approach:** KTD14. `tidegap --version` is unchanged; `index.ts` and `program.ts` are not touched.
- **Test scenarios:** status with each state; `--version` unchanged byte for byte; the hook prints the sentence once and makes no network call.
- **Verification:** `pnpm --filter @tidegap/cli test`; `pnpm qa cli` once.

### PR 4: `tidegap update` (stream B)

Waits on: PR 2.

### U7. The service copy, npm and pnpm, the printed kinds

- **Goal:** `tidegap update` and `tidegap update --check` work for every kind except the runtime folder, and always target the copy the services run.
- **Requirements:** R4, R9-R13, R15, R16. AE4 (npm kind), AE7, AE9.
- **Dependencies:** U1, U3.
- **Files:** `packages/cli/src/update/service-copy.ts` (NEW: the tick unit's launcher, the `ui_dispatcher` meta), `packages/cli/src/update/run.ts` (NEW), `packages/cli/src/update/services.ts` (NEW: KTD9), `packages/cli/src/update/words.ts` (NEW), `packages/cli/src/commands/update.ts` (NEW), `packages/cli/src/program.ts`, `apps/web/content/docs/03-cli.md` (the command and its flags; docs-drift K7), `apps/web/src/app/privacy/page.tsx` (an update the user starts contacts the npm registry through npm), tests.
- **Approach:** KTD5, KTD6, KTD9. Child processes follow `docs/solutions/best-practices/channels-url-policy-and-child-process-rules.md`. The npm self-test and rollback run the installed binary with the service's `node`. Every installing kind takes the update lock, the tick lock and the busy test.
- **Test scenarios:** the service copy differs from the running copy → both named, the service copy updated or a refusal with its command; npm global with `@tidegap/mcp` → both at the exact version; a staging audit failure → nothing installed; a failed self-test → the packed old version reinstalled with the network off; a running task → refused, nothing changed; a target lower than installed → nothing installed; the listener restarted when loaded; a vetted dispatcher pid → SIGTERM between ticks, an unvetted one → named only; npx, plugins, Python, source checkout, unknown → printed only, exit 0, no process spawned.
- **Verification:** unit tests with a fake `npm`, a fake service manager and a fake dispatcher; `pnpm qa cli` once in the isolated home.

### U8. The runtime folder

- **Goal:** The runtime folder updates with backup, SDK pins, signature audit, self-test, rollback, crash recovery and restart.
- **Requirements:** R11-R16. AE4-AE6.
- **Dependencies:** U2, U7.
- **Files:** `packages/cli/src/update/runtime-swap.ts` (NEW), `packages/cli/src/commands/update.ts` (`--rollback`, `--repair`), `packages/cli/test/update-runtime.test.ts` (NEW), `apps/macos/scripts/sync-runtime.sh` (a comment pointing at the command for npm users only).
- **Approach:** KTD7-KTD9. Tests use a local registry fixture, a temp home and a fake `launchctl`.
- **Test scenarios:** a running task → refused, nothing changed; a held tick lock → refused; the lock touched during a long swap; a broken tarball (no SQLite backend for the pinned node) → rollback, old version prints; staging audit exit 1 → nothing swapped; SDK present → reinstalled at the recorded version; SDK absent → not installed; a crash after the first rename (journal present) → the next update or `--repair` restores `runtime/cli`; a leftover `cli.new` → removed; a second update replaces `cli.prev`; `--rollback` works; the reload marker stays.
- **Verification:** unit tests; `pnpm qa cli` once.

### PR 5: the extension (stream C)

Waits on: PR 2.

### U9. The popup line and Reload

- **Goal:** The popup shows its version, the sentence and, when newer files are on disk, Reload.
- **Requirements:** R1, R2, R18.
- **Dependencies:** U1.
- **Files:** `apps/extension/src/` (the popup and its words), `apps/extension/scripts/smoke-chrome.mjs` (a step that rewrites the dist manifest version and checks the button), `apps/extension/README.md`, tests.
- **Approach:** KTD13, including the fallback when the disk read is stale.
- **Test scenarios:** `newer` → the sentence; disk newer → Reload; Reload calls `chrome.runtime.reload`; no `fetch` to a non-extension URL (a test asserts the popup's fetch targets); the popup's worker messages unchanged from the previous release.
- **Verification:** the extension tests and lint; the smoke script once, alone.

### PR 6: the buttons and the update worker

Waits on: PR 3, PR 4.

### U10. The update worker, `POST /api/update` and the page button

- **Goal:** The page starts the same update as the command, on a click, in a worker that survives the server.
- **Requirements:** R9, R10, R13, R16. AE10.
- **Dependencies:** U5, U7, U8.
- **Files:** `packages/cli/src/update/worker.ts` (NEW: `tidegap update --worker`, `update-run.json`), `packages/cli/src/commands/update.ts`, `packages/cli/src/ui/api.ts` (the route replaces the 501; `run` in the field; the restart refusal), `packages/cli/src/ui/update-route.ts` (NEW), `packages/cli/ui/settings.js` (the button, its progress and its result), `docs/solutions/best-practices/loopback-web-ui-hardening.md` (the route's rules), tests.
- **Approach:** KTD4. One update at a time per machine (the update lock). The worker is detached in its own session and started with the service copy's launcher. The result names the step that failed.
- **Test scenarios:** extension origin → 403; no confirm header → 403; a running task → 409 with the sentence; a printed kind → 200 with the command and no spawn; the server is stopped during the run → the worker ends and a new server reports `run` from `update-run.json`; a second click while the lock is held → 409; `restart_needed` → `POST /api/service/install` refused with the restart sentence.
- **Verification:** unit tests; `pnpm qa ui` once, alone. Review: two rounds (it installs code).

### PR 7: the Mac app and extension archives

Waits on: PR 6 and the Mac app menu work.

### U11. The release attaches the archives

- **Goal:** Each release has the app and extension zips on its GitHub Release before npm publishes, and the CLI package carries their hashes.
- **Requirements:** R15, R17, R21.
- **Dependencies:** none in code; the owner reads the release change (KTD11 adds two jobs and `contents: write` to one job).
- **Files:** `.github/workflows/release.yml` (the `macos-app` job, the hashes into `tidegap.assets` in `verify`, the `github-release` job, `npm` needs `github-release`), `scripts/` (the hash writer), `CONTRIBUTING.md` (step 6 becomes automatic), `docs/solutions/tooling-decisions/trusted-publishing-release-workflow.md`.
- **Approach:** KTD10, KTD11.
- **Test scenarios:** a dry run on a fork or with `workflow_dispatch` and no publish: the hashes in the packed tarball equal the uploaded zips; `lipo -archs` lists `arm64` and `x86_64`; the job graph puts `github-release` before `npm`.
- **Verification:** the workflow lint; one dry run.

### U12. `tidegap update --app`, `--extension` and the app menu item

- **Goal:** The Mac app and the extension files update in one step.
- **Requirements:** R15-R18. AE8.
- **Dependencies:** U10, U11.
- **Files:** `packages/cli/src/update/app.ts` (NEW), `packages/cli/src/update/extension.ts` (NEW), `packages/cli/src/commands/update.ts`, `apps/macos/TidegapKit/` (the "Update Tidegap" item calling `POST /api/update`; the pid file; no server replacement while the update lock is held, in `Connection.swift`; the launch-at-login line after a relaunch), `apps/macos/README.md`, `apps/web/content/docs/01-install.md`, `apps/web/public/install.md`, `11-faq.md`, `apps/web/src/app/privacy/page.tsx` (the archive downloads from GitHub Releases), `packages/core-py/README.md`, `CHANGELOG.md`.
- **Approach:** KTD10-KTD13. The worker does the quit, the swap and the open. The permission and LaunchServices points of KTD12 are a QA step on a real Mac; the result goes into `docs/solutions/`.
- **Test scenarios:** a hash mismatch → nothing replaced; an asset 404 → "not attached yet", nothing replaced; the app does not quit in 10 s → stop, nothing replaced; a quarantine attribute present → stop with the reason; the new app does not report the new version in 30 s → backup restored; the app quits while the worker runs → the worker finishes; the extension folder replaced by a rename.
- **Verification:** unit tests; `swift test`; one CI run of the macOS check; the real-Mac QA step recorded.

---

## Verification Contract

| When | Command |
|---|---|
| Each unit | Its test scenarios, failing first, then passing |
| Each PR, once at its end | `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs`; `pnpm gen:tests` after new tests |
| PR 2 | `pnpm perf --check` |
| PR 3, PR 6 | `pnpm qa ui`, alone |
| PR 4 | `pnpm qa cli` |
| PR 5 | the extension tests and lint; the Chromium smoke script, alone |
| PR 7 | `cd apps/macos/TidegapKit && swift test`; one macOS CI run; one release dry run; the real-Mac QA step |
| Python | No code change; the docs drift check covers the `packages/core-py/README.md` edit |

All tests and QA use an isolated `HOME` and a temporary ledger. No test reaches the real npm registry or GitHub; the asker's `fetch` is injected and npm runs against a local fixture.

## Review

- PR 1, PR 3, PR 5: one round.
- PR 2: one round with a privacy reader (the network call).
- PR 4, PR 6, PR 7: two rounds. They install code and restart services.

## Definition of Done

- AE1-AE10 pass.
- Only the CLI asker opens a non-loopback connection on its own; a test pins the Mac app's and the extension's network targets.
- No update reports success while a service runs the old copy.
- The privacy page, the install docs and the FAQ describe the shipped behaviour, including the permission prompts after an ad-hoc app update.
- The GitHub Release is made by the workflow, with the archives, before npm publishes.
- Each feature PR has one CHANGELOG entry under `[Unreleased]`; no version bump.
- Cleanup: no `cli.new`, staging folder, swap journal or temp download is left after an update or a failed update; one `cli.prev`, one set of packed npm tarballs and one app backup at most.
