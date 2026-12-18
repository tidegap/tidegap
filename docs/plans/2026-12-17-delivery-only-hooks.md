---
title: Delivery Only Mode - Plan
type: feat
date: 2026-12-17
topic: delivery-only-hooks
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Delivery Only Mode - Plan

## Goal Capsule

- **Objective:** A task queued from a Claude Code session brings its result back to that session even when the full Tidegap plugin is off there: an idle session wakes on a `--wake` task, a busy one gets the notice with its next prompt. The mode adds nothing to the session's context until such a task finishes.
- **Means:** `tidegap delivery on` writes four user-level Claude Code hooks that run copies of the plugin's own delivery scripts (KTD1).
- **Authority:** the requirements R1-R8 below are owner decisions; the KTDs own the mechanism; a unit overrides neither.
- **Stop conditions:** stop and report when a Claude Code fact this plan cites turns out false in a test or the live check (the facts are listed under Sources with their page); when the settings write cannot keep a key, the BOM or the newline; when two concurrent hooks print the same notice twice.
- **Execution profile:** two PRs of three units each, then one install step on the maintainer's machine for a dedicated install agent (U8). No PR bumps a version or cuts a release. Each unit is one dispatch; the PR's review runs once at its end.

---

## Product Contract

### Summary

A new CLI command, `tidegap delivery on`, adds the four delivery hooks of the plugin (session capture, the notice, the wake waiter) to the user's Claude Code settings, pointed at copies of the same scripts under `~/.tidegap/hooks/`. `tidegap delivery off` removes exactly those entries. A per-session lock in the CLI makes the notice and the wake deliver once when the plugin's hooks also run. `tidegap delivery` and `tidegap status` say whether delivery is on and why not.

### Problem Frame

Delivery today rides on the plugin's hooks. A user who keeps the plugin off in most projects (to keep its skills, prompt hint and cron guard out of the context) gets no notice and no wake there. Since #397 the CLI says so ("wake: not armed in this session ..."), but it can only point at `tidegap queue wait <id>`, a manual workaround.

### Requirements

Delivery

- R1. A task queued from a Claude Code session brings its result back into that session when the full plugin is off there. An idle session wakes (`--wake`); a busy session gets the notice with its next prompt. This holds for command tasks and for recurring jobs bound with `jobs add --wake`.
- R2. The mode holds delivery only: session capture (`SessionStart`, `SessionEnd`), the wake waiter (`Stop`), the notice (`UserPromptSubmit`). No skills, no prompt hint, no cron guard, no session-start text, no MCP server.
- R3. The mode adds nothing to a session's context until a task of that session finishes. The cost of a turn with the mode on and nothing to deliver is measured and stated (hook run time, tokens added; the target is zero tokens).
- R4. Where the full plugin is also on, nothing is delivered twice and no second waiter stays. One rule, tested.

Signal and switch

- R5. The #397 signal (`hookDelivery` in `packages/cli/src/session/delivery.ts`) reads "on" in this mode, so `queue add`, `jobs add` and the MCP server print no "not armed" line.
- R6. One command switches the mode on and one switches it off. Both are reversible and say what they changed. A write to the user's Claude Code settings is atomic and keeps every other key, comment-free JSON, the newline and the BOM (the safe settings write of #391). `tidegap status` says whether delivery is on, and why not.
- R7. No silent partial path. When a hook cannot find the CLI, the user learns it once, as `session-start.sh` does now.
- R8. The docs, the `--wake` help and the "not armed" line of #397 name this mode as the way to get delivery.

### Key Decisions

- **R1-R8 are fixed owner decisions** (session-settled: user-directed - chosen over leaving delivery to the full plugin: users keep the plugin off where its context cost is unwanted). Governs R1-R8.
- **`tidegap status` carries the "why not"; no `doctor` command is added.** The CLI has no `doctor` command today (`packages/cli/src/program.ts`); R6 names `status / doctor`, and `status` is the existing readiness report. Governs R6.

### Acceptance Examples

- AE1. Covers R1, R2. Given the plugin is off and `tidegap delivery on` ran, when a session queues `--runner command --wake` and goes idle, then the session starts a turn by itself after the task finishes, and that turn holds the notice.
- AE2. Covers R4. Given the plugin and the mode are both on, when a task of the session finishes and the user sends a prompt, then exactly one notice reaches the context, and after the next turn's end exactly one waiter of that session runs.
- AE3. Covers R3. Given the mode is on and no task of the session finished, when the user sends a prompt and the turn ends, then every delivery hook exits 0 with empty stdout and stderr and starts no `node` process.
- AE4. Covers R6. Given a settings file with a BOM, CRLF line ends, no final newline, four-space indent and other hooks, when `delivery on` then `delivery off` run, then the file is byte-identical to the start.
- AE5. Covers R7. Given the mode is on and no `tidegap` CLI can be found, when a new session starts, then the user sees one line that names the install command, and Claude's context gets nothing.

### Scope Boundaries

Non-goals, considered and not built:

- A second missing-CLI line when the plugin and the mode are both on and the CLI is gone: the user may see two lines at one start. No delivery is lost or doubled; a guard would need a shared state file written by a shell without the CLI. Changes if users report it.
- A session that was running before the plugin was switched on keeps reading "not armed" until its next start (#397 known case). The same holds for `delivery on` in a running session until its next `/clear` or start; the command says so.
- A project-scope install (`.claude/settings.json`): delivery follows the user, not the repository. Project scope would also be committed into other people's checkouts.
- Cloud sessions: they do not read the local `~/.claude/settings.json` (hooks page, "Hook locations"), the same as for the plugin.

### Deferred to Follow-Up Work

- None.

---

## Planning Contract

### Key Technical Decisions

- KTD1. **Carrier: a CLI command writes user-level settings hooks (option B).** `tidegap delivery on` writes four handlers into the user's Claude Code settings (`SessionStart`, `SessionEnd`, `Stop` with `asyncRewake`, `UserPromptSubmit`). They run copies of the plugin's own scripts in `~/.tidegap/hooks/`. Reasons:
  - It reaches every user of the CLI: npm installs and the Mac app's runtime, with or without the marketplace.
  - On and off are one CLI command each, with the readback R6 asks for; the CLI owns the logic and the texts; the hooks only call it (the plugin's standing rule).
  - The scripts have one source, `packages/claude-code-plugin/hooks/`, so the plugin and the mode cannot drift.
  - Rejected: (A) a hooks-only second plugin `tidegap-delivery` in the same marketplace. It needs the marketplace and `claude plugin install`; `status` would have to resolve `enabledPlugins` over four scopes (project settings override user settings, settings-reference "enabledPlugins"). A second plugin is cached apart from the first, so it would need its own copy of the scripts. R4 would still be needed.
  - Rejected: (C1) hooks that call `tidegap` directly, without the shell scripts: every prompt would start `node` and load the CLI, where the shell scripts exit before any `node` starts when there is nothing to deliver (R3). (C2) a project-scope file: see Scope Boundaries.
- KTD2. **One Claude settings module for every write to the user's Claude Code settings.** The reader, the inspection, the guarded commit and the atomic write leave `packages/cli/src/commands/statusline-setup.ts` for a shared module. The statusline hook and the delivery command both use it. Its rules:
  - It parses JSON only and refuses a file that is not a JSON object (comments, JSONC, broken JSON) with the reason and no write.
  - It keeps the BOM, the line end (LF or CRLF), the final newline or its absence, and the file's indent (detected from the first indented line, else two spaces), as `setEnvFileKeys` of #391 does in `packages/cli/src/commands/env-file.ts`.
  - It keeps the existing guards: the re-read before the write (refused when the file changed since the inspection), the `.tidegap.bak` backup, the file mode, the write through a symlink to its target, the temp file with exclusive create, the rename.
  - It reads the path from `CLAUDE_CONFIG_DIR` when set, else `~/.claude/settings.json`. Claude Code keeps all settings under `CLAUDE_CONFIG_DIR` (env-vars, `CLAUDE_CONFIG_DIR`). Today `claudeSettingsPath` ignores it.
- KTD3. **A Tidegap entry is a command hook whose command runs a script inside the Tidegap hooks folder.** `on` is idempotent: it replaces the Tidegap entries of each event and adds the missing ones, and never touches another handler. `off` removes exactly the Tidegap entries. It then removes a matcher group or an event list that became empty, and the `hooks` object when nothing is left in it. Every other key keeps its value and its order.
- KTD4. **R4 rule: one delivery per session at a time.** The CLI holds a per-session delivery lock around read, print and claim. It does so in both delivery paths: `queue notices --hook` (the prompt) and the rewake step of `queue notices --wait --rewake` (the wake). A process that does not get the lock prints nothing and exits 0. The lock lives in the CLI, so it holds for any mix of carriers.
  - Why it is needed: matching hooks run in parallel, and a plugin's copy of a handler stays separate from a settings copy (hooks, "Hook handler fields"). With both carriers on, two notice hooks start for one prompt. Each prints first and claims after (`docs/solutions/best-practices/session-notices-claim-once-per-finish.md`), so without the lock both would print.
  - The loser of a lock taken after the winner's claim finds the rows already claimed and prints nothing. The at-least-once rule of the notice stays: a winner that runs out of time records nothing, so the next prompt repeats the notice.
  - Waiters: two `Stop` hooks start two waiters. The existing pid-file ranking keeps the newest, and the older one exits 0 at its next poll (5 s), long before the 61 s wake floor (`packages/cli/src/handoff/waiter.ts`). An exit 0 of an `asyncRewake` hook is no wake (hooks, "Command hook fields": it wakes "on exit code 2"). The lock covers the rare tie.
  - Capture: both carriers write the same capture file with an atomic rename, which needs no rule.
- KTD5. **Session identity: the environment first in the CLI, the start time against reuse.**
  - `currentSession` in `packages/cli/src/handoff/session.ts` prefers a valid `CLAUDE_CODE_SESSION_ID` over the capture. Claude Code sets it in Bash tool and hook subprocesses, keeps it equal to the hook's `session_id` and updates it on `/clear` (env-vars, `CLAUDE_CODE_SESSION_ID`). This closes #397 known case 2 (`/clear` with the plugin off bound the task to the old id).
  - The MCP server keeps the capture first: an MCP subprocess "retains the ID it was spawned with" (same entry).
  - A capture written before its `claude` process started is stale and ignored. `packages/cli/src/session/capture.ts` already reads the process table, so it compares the capture's `written_at` with the process start time. This closes #397 known case 1 (a stale capture with a reused pid).
- KTD6. **Update path: the CLI ships the scripts, `delivery on` copies them, the tick keeps the copies current.**
  - The CLI build copies the delivery scripts from the plugin folder into the CLI package, so npm installs and the Mac app runtime both carry them.
  - `delivery on` writes them to `~/.tidegap/hooks/` with a manifest that names the CLI version; the settings point at that stable folder, so an upgrade needs no settings write.
  - When the folder exists and its manifest names another version, the tick replaces the copies (one small file read per tick when nothing changed). `tidegap delivery` reports copies that are missing or out of date.
- KTD7. **R7 in this mode: the capture script prints the missing-CLI line on a new session, as a `systemMessage`.**
  - The delivery `SessionStart` handler runs `session-capture.sh start` with one extra argument. With it, the script also prints the missing-CLI line once, when the session is new (`source` is `startup` or absent) and no CLI is found.
  - The line is a JSON `systemMessage`, "shown to the user" (hooks, "JSON output"); plain stdout of `SessionStart` would be added to Claude's context (hooks, "Exit code 0"), against R3.
  - The line's text lives in `find-cli.sh`, beside the plugin's line, because the CLI is absent by definition. It names notices and wakes, not the `/tidegap` commands the mode does not have.
- KTD8. **`tidegap delivery` is the state report; `tidegap status` adds one line and one JSON field.** The report says on or off and, when not fully on, the first reason that applies:
  - no Tidegap entries in the settings file;
  - the settings file is unreadable or not a JSON object;
  - `disableAllHooks: true` in the user settings (settings-reference, `disableAllHooks`);
  - a script copy is missing or out of date (KTD6);
  - the hooks would find no CLI (the same lookup as `find-cli.sh`: `tidegap` on `PATH`, else the runtime CLI with a `node`).
  It also says when the full plugin is on in the user settings, as information. The line does not change the exit code of `status`: delivery is optional.

### High-Level Technical Design

The R4 rule with both carriers on, for one prompt and one turn end:

```mermaid
sequenceDiagram
    participant CC as Claude Code
    participant P as plugin hook
    participant D as delivery hook
    participant CLI as tidegap CLI
    CC->>P: UserPromptSubmit (parallel)
    CC->>D: UserPromptSubmit (parallel)
    P->>CLI: queue notices --hook
    D->>CLI: queue notices --hook
    Note over CLI: per-session lock (KTD4)
    CLI-->>P: winner: print notice, claim
    CLI-->>D: loser: print nothing, exit 0
    CC->>P: Stop (asyncRewake)
    CC->>D: Stop (asyncRewake)
    Note over CLI: two waiters, pid-file ranking keeps the newest
    CLI-->>P: older waiter exits 0 at its next poll (no wake)
    CLI-->>D: newest waiter: lock, print, claim, exit 2 (one wake)
```

The settings entries `delivery on` writes (directional; the values come from the plugin's `hooks/hooks.json` and a test keeps them equal):

| Event | Script in `~/.tidegap/hooks/` | Timeout | Flags |
|---|---|---|---|
| `SessionStart` | `session-capture.sh start` plus the missing-line argument (KTD7) | 5 | |
| `SessionEnd` | `session-capture.sh end` | 5 | |
| `Stop` | `session-wake.sh` | 1987200 | `asyncRewake: true` |
| `UserPromptSubmit` | `session-notice.sh` | 10 | |

`find-cli.sh` is copied too; the scripts source it from their own folder.

### Measured cost of a turn with nothing to deliver (R3)

Measured on this branch's base with the plugin's current scripts, which the mode reuses unchanged on these paths. Each script ran 25 times with a temp `HOME`, `PATH=/usr/bin:/bin` and no marker, on a macOS development machine; the times include the `/bin/sh` start (6.1 ms median for an empty script):

| Hook | Runs | Median | p90 | Output |
|---|---|---|---|---|
| `session-notice.sh` (each prompt) | `UserPromptSubmit` | 10.1 ms | 17.6 ms | 0 bytes |
| `session-wake.sh` (each turn end, in the background) | `Stop` | 11.0 ms | 17.4 ms | 0 bytes |
| `session-capture.sh start` (once per session) | `SessionStart` | 40.0 ms | 61.7 ms | 0 bytes |
| `session-capture.sh end` (once per session) | `SessionEnd` | 20.6 ms | 30.1 ms | 0 bytes |

Tokens added: zero. Claude Code adds a hook's plain stdout or its JSON fields to the context (hooks, "Exit code 0"); these paths print nothing. A hooks-only carrier adds no skill, agent or command listing (plugins/overview, "What an enabled plugin adds to your sessions"). With the plugin also on, a prompt costs both notice hooks, which run in parallel. U5 keeps a test with these budgets.

### Assumptions

- The tick may write into `~/.tidegap/hooks/` (KTD6): the folder is Tidegap's own, and the tick already writes `~/.tidegap/sessions/`.
- A managed `allowManagedHooksOnly` blocks user and plugin hooks alike (settings-reference, `allowManagedHooksOnly`). `tidegap delivery` reports it only when it can read the managed settings file; the file's place per OS is checked against the Claude Code docs in U3.
- `delivery on` in a running session takes effect at that session's next `/clear` or start. Claude Code "normally" picks up direct edits to settings hooks through its file watcher (hooks, "Disable or remove hooks"); the capture still needs a `SessionStart`. The live check confirms the `/clear` case.

### Sequencing

PR 1 lands the parts that change no user-visible capability: the settings module, the R4 lock and the session identity. PR 2 then adds the command, which is safe only with the lock already on main (otherwise a user with both carriers would get two notices).

### Sources

Claude Code docs, read for this plan:

- Hooks, https://code.claude.com/docs/en/hooks:
  - "Hook handler fields": matching hooks run in parallel; a handler defined in several settings files runs once, but "a plugin's or skill's copy of the same handler stays separate".
  - "Command hook fields": `asyncRewake` is a field of every command hook. It runs in the background and wakes Claude on exit code 2; Claude Code still enforces `timeout` on it.
  - "Hook locations": `~/.claude/settings.json` covers all projects; plugin hooks merge with user and project hooks; cloud sessions do not read the local user settings.
  - "Exec form": a plugin's hook scripts can read `CLAUDE_PLUGIN_ROOT`; settings hooks do not get it, so the copied scripts must find `find-cli.sh` from their own path (they already do).
  - `SessionStart` `source` is one of `startup`, `resume`, `clear`, `compact` or `fork`.
  - "Exit code 0": plain stdout of `UserPromptSubmit` and `SessionStart` becomes context.
  - "JSON output": `systemMessage` is a warning shown to the user; the events that discard it are listed (`SessionStart` is not among them).
  - "Workspace trust": an interactive session holds back hooks from every settings file, the user's own included, until the folder is trusted; `-p` sessions treat the folder as trusted.
- Settings, https://code.claude.com/docs/en/settings: precedence (managed, command line, project local, shared project, user).
- Settings reference, https://code.claude.com/docs/en/settings-reference: `enabledPlugins` (project settings override user settings), `disableAllHooks`, `allowManagedHooksOnly`.
- Environment variables, https://code.claude.com/docs/en/env-vars:
  - `CLAUDE_CODE_SESSION_ID` is set in Bash, hook and stdio MCP subprocesses. In Bash and hooks it equals the hook input's `session_id` and is updated on `/clear`; an MCP subprocess keeps the id it was spawned with.
  - `CLAUDE_CONFIG_DIR` moves all settings.
- Authentication, https://code.claude.com/docs/en/authentication: with `CLAUDE_CONFIG_DIR` set, the credentials (and the macOS Keychain entry) are keyed to that folder, so a session in a fresh config folder needs its own login.
- CLI reference, https://code.claude.com/docs/en/cli-reference: `--settings` (a file or inline JSON, lists merge), `--setting-sources`.
- Plugins overview, https://code.claude.com/docs/en/plugins/overview: what an enabled plugin adds per turn.
- Plugin dependencies, https://code.claude.com/docs/en/plugins/dependencies: a dependency installs automatically only on Claude Code v2.1.319 or later (weighed against option A).

Repository:

- `packages/claude-code-plugin/hooks/hooks.json` and the scripts `session-capture.sh`, `session-notice.sh`, `session-wake.sh`, `session-start.sh`, `find-cli.sh`.
- `packages/cli/src/session/delivery.ts` (`hookDelivery` and the #397 lines), used in `packages/cli/src/commands/queue-add.ts`, `packages/cli/src/commands/jobs.ts` and `packages/mcp-server/src/server.ts`.
- `packages/cli/src/handoff/session.ts`, `packages/mcp-server/src/origin.ts`, `packages/cli/src/session/capture.ts`.
- `packages/cli/src/commands/statusline-setup.ts` (the current settings writer), `packages/cli/src/commands/env-file.ts` and `packages/cli/src/atomic-file.ts` (#391).
- `docs/solutions/best-practices/wake-an-idle-session-from-a-stop-hook.md`, `docs/solutions/best-practices/session-notices-claim-once-per-finish.md`, `docs/solutions/developer-experience/qa-isolation-proof-ignores-claude-code-settings-writes.md`.

---

## Implementation Units

### PR 1: settings module, delivery lock, session identity

Waits on: nothing.

### U1. One Claude settings module

**Goal:** every write to the user's Claude Code settings goes through one module that keeps the file's bytes outside the change.

**Requirements:** R6.

**Dependencies:** none.

**Files:**
- `packages/cli/src/claude-settings.ts` (new)
- `packages/cli/src/commands/statusline-setup.ts`
- `packages/cli/test/claude-settings.test.ts` (new)
- `packages/cli/test/statusline-setup.test.ts`

**Approach:**
1. Move the reader, the inspection core, the guarded commit and the atomic write out of `statusline-setup.ts` (KTD2).
2. Add the byte rules of KTD2: BOM, line end, final newline, indent.
3. Resolve the path from `CLAUDE_CONFIG_DIR` (KTD2); the statusline hook gets the same path.
4. Update the module comment that says nothing else writes the settings file.

**Patterns to follow:** `setEnvFileKeys` in `packages/cli/src/commands/env-file.ts` for the BOM and the line ends; `writeSettings` for the backup, mode and symlink.

**Test scenarios:**
- Covers AE4 (in part). A file with a BOM, CRLF, no final newline and a four-space indent, changed in one key, keeps all four traits.
- A plain LF file with a final newline and a two-space indent comes back in the same shape.
- A file with `//` comments, a JSON array and broken JSON are each refused with a reason, and the file and its folder stay unchanged.
- A file changed between the inspection and the commit is refused.
- A settings file that is a symlink: the target changes, the link stays.
- `CLAUDE_CONFIG_DIR` set: the module reads and writes `settings.json` under it.
- The statusline install and remove tests pass unchanged.

**Verification:** the statusline flows behave as before, and the new module's tests pass.

### U4. Per-session delivery lock (R4)

**Goal:** a finished task's notice reaches a session once, whatever number of Tidegap hook carriers run.

**Requirements:** R4.

**Dependencies:** none.

**Files:**
- `packages/cli/src/handoff/notices.ts` or a new `packages/cli/src/handoff/delivery-lock.ts`
- `packages/cli/src/commands/queue-watch.ts` (`runQueueNotices`)
- `packages/cli/src/handoff/waiter.ts` (the rewake delivery step)
- `packages/cli/test/` tests for both paths
- `scripts/plugin-hooks.test.mjs`

**Approach:**
1. Take the lock of KTD4 with `tryFileLock` from `packages/cli/src/atomic-file.ts`, in a folder under `~/.tidegap/sessions/` that no marker reader scans.
2. The lock is stale only when its holder is gone or past the notice deadline: the default 3 s staleness is shorter than the 5 s hook deadline, so pass a staleness rule (the `LockStaleness` parameter).
3. Hold it from the read of the session's rows to the claim, in both paths; release it in a `finally`.

**Execution note:** start with a failing test that runs two `queue notices --hook` processes at once against one ledger and counts the printed notices.

**Test scenarios:**
- Covers AE2. Two concurrent `queue notices --hook` runs for one session with one finished task: one prints the notice, the other prints nothing and exits 0; the task has one `notified` event.
- A second run after the first one's claim prints nothing.
- A holder that died leaves a lock that the next run takes over.
- A winner that runs past its deadline records nothing, and the next prompt prints the notice again (the at-least-once rule stays).
- Two waiters started for one session: one exit 2 with the notice, one exit 0, and one pid file left.
- Different sessions do not block each other.

**Verification:** the R4 tests pass in the CLI suite and in `scripts/plugin-hooks.test.mjs`.

### U5. Session identity and the cost test

**Goal:** a task binds to the session that queued it after `/clear` and after a pid is reused, and the no-delivery cost stays measured.

**Requirements:** R3, R5.

**Dependencies:** none.

**Files:**
- `packages/cli/src/handoff/session.ts`
- `packages/cli/src/session/capture.ts`
- `packages/cli/src/session/delivery.ts` (doc comments only)
- `packages/cli/test/session-capture.test.ts`, `packages/cli/test/session-delivery.test.ts`
- `scripts/plugin-hooks.test.mjs`

**Approach:**
1. `currentSession` takes a valid `CLAUDE_CODE_SESSION_ID` first (KTD5); `packages/mcp-server/src/origin.ts` stays capture-first.
2. `readCapture` ignores a capture whose `written_at` is older than its `claude` process's start time (KTD5).
3. `hookDelivery`'s comments say "Tidegap's hooks (the plugin or the delivery mode)".
4. Extend the existing latency tests in `scripts/plugin-hooks.test.mjs` to the capture script and to the empty-output rule.

**Test scenarios:**
- After `/clear` (the env id is new, the capture holds the old one), the CLI binds the task to the new id, and `hookDelivery` reads "off" with the plugin off.
- The env id and the capture agree: `hookDelivery` reads "on" (R5).
- A capture written before its process's start time is ignored; one written after is used.
- An invalid env id (wrong characters, wrong length) falls back to the capture.
- Covers AE3. With no marker, `session-notice.sh`, `session-wake.sh` and `session-capture.sh start|end` exit 0 with empty stdout and stderr, start no `node`, and finish inside the existing budget (median of 5 runs under 100 ms beyond the spawn cost).

**Verification:** the #397 tests still pass, with the two known cases now asserted as fixed.

### PR 2: the delivery command, its scripts, the texts

Waits on: PR 1, needed before this group can start: U2 and U3 build on the settings module of U1 and are safe only with the lock of U4 on main.

Reason for a separate PR: the owner's rule of at most three plan units per PR.

### U2. Delivery scripts ship with the CLI

**Goal:** every CLI install carries the delivery scripts, and the copies the settings point at stay current across upgrades.

**Requirements:** R1, R2, R7.

**Dependencies:** U1.

**Files:**
- `packages/cli/scripts/bundle.mjs` (copy the scripts into the package)
- `packages/cli/package.json` (`files`)
- `packages/claude-code-plugin/hooks/session-capture.sh` (the missing-line argument, KTD7)
- `packages/claude-code-plugin/hooks/find-cli.sh` (the delivery text of the missing line)
- `packages/cli/src/delivery/scripts.ts` (new: the hook table, the copy, the manifest, the refresh)
- `packages/cli/src/commands/tick.ts` (the refresh call)
- `scripts/perf/budgets/packages.json` (pack-cli file count and its note)
- `scripts/plugin-hooks.test.mjs`, `packages/cli/test/` tests

**Approach:**
1. The build copies `find-cli.sh`, `session-capture.sh`, `session-notice.sh` and `session-wake.sh` from the plugin folder into the CLI package (KTD6). The plugin folder stays the only source.
2. A table in the CLI names the four handlers. A test asserts that its timeouts and its `asyncRewake` flag equal the plugin's `hooks/hooks.json` entries for the same scripts.
3. The copy writes each file atomically and the manifest last; the refresh runs in the tick when the manifest names another CLI version (KTD6).
4. Add the missing-line argument of KTD7 to `session-capture.sh`; the plugin's own call does not pass it, so the plugin's behaviour does not change.

**Test scenarios:**
- The packed CLI contains the four scripts, byte-identical to the plugin's.
- The hook table matches the plugin's `hooks.json` for the shared scripts; a changed timeout in either fails the test.
- Covers AE5. With the argument, no CLI found and `source` `startup`: one JSON object with `systemMessage` naming the install command, nothing else on stdout; with `source` `clear`, `resume` or `compact`: nothing.
- Without the argument, the capture script's output and exit are unchanged.
- The tick replaces copies whose manifest names another version, and does nothing when the folder is absent.

**Verification:** `pnpm perf --check` passes with the new file count recorded in the budget note.

### U3. `tidegap delivery on | off` and the state report

**Goal:** one command switches delivery on, one switches it off, and both say what they changed; `tidegap delivery` and `tidegap status` say whether delivery is on and why not.

**Requirements:** R1, R5, R6.

**Dependencies:** U1, U2.

**Files:**
- `packages/cli/src/commands/delivery.ts` (new)
- `packages/cli/src/program.ts`
- `packages/cli/src/commands/status.ts`
- `packages/cli/test/delivery.test.ts` (new)
- `scripts/qa/cli-flows.mjs` (a new step)

**Approach:**
1. `delivery on`: copy the scripts (U2), then write the entries through U1 (KTD3). Print the settings file, the entries added or replaced, the backup path and the scripts folder. `--dry-run` prints the plan and writes nothing.
2. `delivery off`: remove the Tidegap entries (KTD3) and the scripts folder, then print the same report.
3. `tidegap delivery` (and `--json`) reports the state and the first reason of KTD8; `tidegap status` adds one line and one JSON field, with no exit-code change.
4. Both write commands refuse, with the reason and no write, a settings file U1 refuses.

**Test scenarios:**
- Covers AE4. `on` then `off` on a file with other hooks, a BOM, CRLF, no final newline and a four-space indent leaves it byte-identical.
- `on` twice adds nothing the second time and says so.
- `on` keeps a user's own handler on the same event, and `off` keeps it too.
- `off` with no Tidegap entries changes nothing and says so.
- `disableAllHooks: true`, a missing script copy and a missing CLI each give their reason in `tidegap delivery` and in `status --json`.
- With the plugin listed as on in `enabledPlugins`, the report says both carriers are on.
- QA step (`pnpm qa cli`, isolated `HOME` and `CLAUDE_CONFIG_DIR`): `delivery on` in a temp home, then the copied `session-notice.sh` fed the hook JSON of a session whose wake task completed prints the notice; `delivery off` restores the file. The run's isolation proof stays clean.

**Verification:** the QA step passes, and the isolation proof shows no change to the real settings file.

### U7. Texts, help and docs name the mode (R8)

**Goal:** a user who reads the "not armed" line, the `--wake` help or the docs learns that `tidegap delivery on` gives delivery without the plugin.

**Requirements:** R5, R8.

**Dependencies:** U3.

**Files:**
- `packages/cli/src/session/delivery.ts` (`wakeNotArmedLine`, `noticeOffLine`, `jobWakeNotArmedLine`)
- `packages/cli/src/program.ts` (`--wake` help of `queue add`, `jobs add`, `jobs edit`)
- `apps/web/content/docs/12-handoff.md`, `apps/web/content/docs/10-jobs.md`, `apps/web/content/docs/04-tools.md`
- `packages/cli/README.md`, `packages/claude-code-plugin/README.md`
- `CHANGELOG.md` (under `[Unreleased]`)
- `CONCEPTS.md` (a "Delivery only mode" entry)
- the docs-drift checks under `scripts/qa/` that pin these texts

**Approach:**
1. Each #397 line names `tidegap delivery on` as the way to get delivery and keeps `tidegap queue wait <id>` as the one-off.
2. The handoff page gets a "Delivery only" section: what the mode installs, where, how to switch it off, the R4 rule and the R3 cost.
3. Regenerate the generated docs and test lists with the repo's generators; never hand-edit them.

**Test scenarios:**
- The MCP server's `schedule_task` with `wake_session` in a session without hooks returns the new line.
- The docs-drift keys that quote these lines pass with the new text.

**Verification:** the gate passes, including `pnpm gen:docs:check` and `node scripts/qa/docs-drift.mjs`.

### U8. Install on the maintainer's machine (after PR 2 merges)

Not a PR. A dedicated install agent runs it once, after PR 2 is merged and the maintainer's Tidegap runs a build that includes it (the release is the maintainer's call).

**Goal:** the maintainer's own sessions get delivery where the plugin is off, with a tested way back.

**Approach:**
1. Record the state before: `tidegap --version`, `tidegap delivery --json`.
2. Back up the user's Claude Code settings file to a dated copy outside every repository, and record a content hash of it.
3. Run `tidegap delivery on --dry-run`, then `tidegap delivery on`.
4. Read back:
   - `tidegap delivery --json` reads on, with no reason;
   - the settings file holds the four Tidegap entries;
   - every other key and every non-Tidegap hook equals the backup (compare parsed JSON, not bytes; Claude Code rewrites `enabledPlugins` and other keys on its own, as `docs/solutions/developer-experience/qa-isolation-proof-ignores-claude-code-settings-writes.md` records);
   - `tidegap status` shows the delivery line.
5. On any failed readback, roll back: `tidegap delivery off`, compare with the backup. If they differ, restore the backup copy through a temp file and a rename. Report either way.

The agent does not queue tasks, call `launchctl`, or touch the maintainer's queue, jobs or plugin settings.

**Verification:** the readback output in the agent's report; the live check below by the maintainer.

---

## Verification Contract

- The gate (repo `CLAUDE.md`): `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs`.
- Unit tests: `pnpm --filter @tidegap/cli test`, `pnpm --filter @tidegap/mcp test`, `node --test scripts/plugin-hooks.test.mjs`.
- QA: `pnpm qa cli` (the U3 step, isolated `HOME` and `CLAUDE_CONFIG_DIR`; the run's isolation proof must stay clean).
- Package: `pnpm perf --check` (pack-cli file count, U2), `pnpm check:versions` (no version change).
- Live check. An agent cannot run it in an isolated home: a real interactive session needs a login, and with a fresh `CLAUDE_CONFIG_DIR` the credentials are keyed to that folder (authentication docs). A `-p` session cannot stay idle to be woken. So the live proof is the maintainer's check after U8, in a project where the full plugin is off:
  1. Ask the agent to queue a 30-second `--runner command --wake` task; end the turn and send nothing. The session starts a turn by itself after the task finishes, and that turn holds the notice (AE1).
  2. Queue a task without `--wake`; after it finishes, send a prompt. The notice comes once.
  3. Run `/clear`, queue a `--wake` task, end the turn. The wake reaches the new session.
  4. In a project where the plugin is on, repeat step 2. One notice; `tidegap delivery` says both carriers are on (AE2).
  5. After U8's install, a new session in a folder whose CLI is not found shows one line and adds nothing to the context (AE5). This step is optional on the maintainer's machine.

---

## Definition of Done

- R1-R8 each hold, with the tests named in the units passing.
- R3: the empty-output test (U5) passes, and the plan's cost table is in the handoff docs (U7).
- R4: the concurrent-hook tests (U4) pass.
- #397 known cases 1 and 2 are asserted fixed (U5).
- The gate, the unit tests, `pnpm qa cli` and `pnpm perf --check` pass on each PR.
- No version bump; `CHANGELOG.md` changes only under `[Unreleased]`.
- No dead code from abandoned attempts is left in the diff.
- U8: the install agent's readback shows delivery on and the settings file otherwise unchanged; the maintainer's live check passes.
