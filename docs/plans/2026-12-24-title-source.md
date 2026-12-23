---
title: Title Source - Plan
type: fix
date: 2026-12-24
topic: title-source
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# Title Source - Plan

## Goal Capsule

- **Objective:** The browser extension never receives text that Tidegap cut from a prompt or a command. It receives a title that its caller typed, as today. The page, the Mac app, the CLI, MCP and the user's own notification channels see every title as today.
- **Means:** Every task row and every job row stores who wrote its title: `typed` or `derived` (KTD1, KTD2). The UI server replaces each title that is not `typed` with words it makes from the runner name. It does this in one place, for every request of an extension caller (KTD4-KTD6).
- **Authority:** R1-R5 are fixed. The owner decisions in Scope Boundaries are fixed. The KTDs own the mechanism. A unit overrides neither.
- **Stop conditions:** Stop and report in these cases:
  - a page or Mac app body changes by one byte under a change of `title_source` (R3);
  - a CLI `queue list --json` line, an MCP answer or a channel notice changes (R4);
  - the extension route sweep finds a canary in a body (R2);
  - a perf count changes: statements, rows or modules (KTD8).
- **Execution profile:** Two PRs, in sequence.
  - PR 1 holds U1-U3: the fact, its writers and its migration in both twins. It is a ledger data-contract change, so it ships alone.
  - PR 2 holds U4-U5: the replacement point, its proof, the spec and the docs. PR 2 changes what an auth scope returns, so its review has two rounds.

---

## Product Contract

### Summary

Every task carries a title. Tidegap derives the title from the first line of the prompt or the command when the caller gives none. The browser extension shows titles in its popup, its badge tooltip, its confirm questions and its desktop notifications, so today a derived title puts prompt text into the browser. The core stores no fact that tells a typed title from a derived one. The prompt is redacted at completion, and a stored title can be either kind, so no rule at read time can tell them apart. This plan adds the fact. The server then replaces every derived title for an extension caller.

### Problem Frame

- **Where a derived title is made.** The places below make a derived title on main:
  - `enqueueProviderCall`, when there is no title, or when the typed title is blank and the code falls back to the prompt;
  - `enqueueCommandTask`, which takes `task.run` when there is no title;
  - OpenClaw's `enqueueProviderCall` call, which never passes a title;
  - the Python `enqueue_provider_call`, which always derives;
  - `replyToTask`, which writes `Re: <parent display title>`;
  - the series successor, which copies the title of its row;
  - `materializeOccurrence`, which copies the job title.
- **Where a derived job title is made.** A job title is derived from the prompt in two places: `scheduleJobInput` (MCP `schedule_task` with `repeat`, and OpenClaw) and `promptJobDefaults` (`tidegap jobs add` without `--title`).
- **Rows with no stored title.** `displayTitle` derives the title of a row whose `title` is NULL (an older ledger) from the stored body.
- **Where the extension gets titles.** Every task title the extension gets goes through `taskSummary(r)` (`title`, `display_title`). The places are:
  - the list, detail, series and act items (`listSummary`);
  - the `finished` items of `/api/summary` (`brief` in `packages/cli/src/ui/summary.ts`), which the extension's desktop notifications use;
  - the `tooltip` and `lines` sentences through `holdingTask`;
  - the confirm questions in `packages/cli/src/ui/views/actions.ts`.
- **Where the extension gets job titles.** Every job title the extension gets goes through `job.title`: the job view in `packages/cli/src/ui/jobs-api.ts`, the job-run question of `askedJobStates`, and `job_title` through `jobTitle` in `packages/cli/src/ui/api.ts`.

### Requirements

- R1. Each task stores a fact that says whether its title was typed or derived. Both twins write the fact with the same name and the same values. A shared fixture proves the parity. A client that must not show prompt text reads a row without the fact as derived (fail closed).
- R2. The extension never receives a derived title, or any other text cut from a prompt or a command, on any route. It receives a typed title as today. The server has one replacement point, not one per route.
- R3. The page token and the Mac app's token get bodies byte-equal to today. At most, the new fact may be added as a new field named in the spec.
- R4. No change to what a title is for the page, the CLI, MCP and the notifications to the user's own channels.
- R5. Twin parity, tests, the spec and the docs. Each user-visible PR has one CHANGELOG entry.

### Acceptance Examples

- AE1. A task queued with `--title "Mail triage"` appears in the extension as `Mail triage`: in its list, its notification and its confirm question.
- AE2. A Claude Code task queued without a title appears in the extension as `Claude Code task`. The same task appears on the page, in the Mac app, in `tidegap queue list --json`, in MCP `check_queue_status` and in a Telegram notice with its prompt's first line, as today.
- AE3. Three rows show their replacement words in the extension: a row an older version wrote (no fact), a row the Python core wrote, and a row whose fact holds an unknown value.
- AE4. A job added with `tidegap jobs add --prompt …` and no `--title` shows as `Claude Code job` in the extension, and its runs show as `Claude Code task`. A job whose title the caller passed shows that title, and so do its runs.
- AE5. A reply to a task with a derived title, with no title of its own, is derived. A reply with its own title is typed. A series successor and a job run keep the fact of the row or the job they copy.
- AE6. The route sweep finds no canary in any extension body. A canary is a string that every prompt and every command in the ledger carries. The sweep covers every route the spec lets the extension call, a confirm question, a tooltip and a notification's source included.

### Scope Boundaries

Owner decisions, not revisited:

- fail closed;
- the server words what a client shows;
- at most 3 plan units per PR, and a schema change is its own first PR;
- no version bump;
- a new release of the extension is not needed (it already shows `display_title`).

Considered and not built:

- **A backfill of old rows.** A row written before PR 1 has no fact. Its prompt is redacted once it finishes, and a typed title can equal the prompt's first line. No rule can tell the two kinds apart, so the backfill would guess. Old rows read as derived (R1). A job keeps showing its replacement words until someone edits its title, and its later runs copy the job's new fact.
- **A `title_source` field in page, Mac app, CLI or MCP bodies.** R3 allows one field, but no client of those surfaces reads it. Leaving it out keeps their bodies byte-equal and costs no bytes per row. Evidence that would change this: a client that styles a derived title in a different way.
- **A short task id in the replacement words** (`Claude Code task 3f2a`). An id means nothing to a person. The popup row already carries its time, its status and **Open in Tidegap**.
- **A title option for the Python core's `enqueue_provider_call`.** The Python core has no title option today, so it writes `derived` only. Adding the option is a separate parity feature.
- **Hiding error text.** The extension's `failure_line` already never quotes an error. A job's `status_line` already hides secret names. Neither is a title.

### Deferred to Follow-Up Work

- Typed titles of rows written before PR 1 show their replacement words in the extension until the rows age out of the popup. The docs say so (R5).

---

## Planning Contract

### Key Technical Decisions

- KTD1. **The storage form: a column, `tasks.title_source TEXT` (NEW), with the values `typed` and `derived`.** A NULL value, or any other value, reads as `derived`. The column is an identity column: it is written once at insert, like `title`. Both twins add it with their idempotent column check (`ensureColumns` through `columnAdder` in TS, `_VISIBILITY_COLUMNS` in Python). Three alternatives were weighed and rejected:
  - *A key in `body_json`.* The lean list reads reduce the body to `{provider}` when a title is set (`finishedColumns`, `listUnreadFailures`). Each of them would need one more `json_extract` per row. A closure row has no body. The fact would mix display metadata into the run spec, and jobs would still need their own place for it.
  - *A detail of the `created` event.* Each list read would need a join or a subquery per row.
  - *No stored fact, derived when read.* Impossible, because the prompt is redacted at completion. It would also force the full body per row.

  The column adds no statement and no index. It adds 5 to 7 bytes per row to each `SELECT *` read (KTD8).
- KTD2. **Jobs get the same column, `jobs.title_source TEXT` (NEW), TS only.** The `jobs` table is TS only (`packages/core-py/README.md`, "Jobs run on the Node daemon"). Three rules apply:
  - `createJob` decides the value. `JobInput.title` becomes optional. A missing title on a `prompt` job is derived in the core from `template.prompt`, through the same `validTitle`, and stored as `derived`. A title the caller passes is `typed`. A command job still needs its title.
  - `scheduleJobInput` and `promptJobDefaults` stop filling the title from the prompt. They pass it only when the caller typed one, so each job title source is decided in one place.
  - `updateJob` sets `typed` only when `patch.title` differs from the stored title. A page form saved with its title unchanged keeps the source.
- KTD3. **Who counts as typing.** A title is `typed` when the caller passed a non-blank title field. That covers:
  - `queue add --title`;
  - MCP `schedule_task` `title`;
  - the `title` of library `defer` and `enqueueProviderCall`;
  - the page form;
  - `jobs add --title`.

  Tidegap cannot tell a person from an agent. A title an agent passes is a label it chose to be shown, and notifications already show it.

  Each writer sets the value as follows:
  - `enqueueProviderCall` and `enqueueCommandTask`: `typed` when `deriveTitle(opts.title)` gives text, `derived` when the title falls back to the prompt or `task.run`, and no value when there is no title at all.
  - The closure `defer`: `typed`, or no value.
  - `replyToTask`: `typed` with its own title, else the parent's value, else `derived`.
  - The series successor: copies `record.titleSource`.
  - `materializeOccurrence`: takes `job.titleSource`.
  - The Python `enqueue_provider_call`: `derived` when it derives a title.

  An older writer, of either twin, leaves NULL, and NULL reads as `derived`.
- KTD4. **One replacement point: `packages/cli/src/ui/titles.ts` (NEW).** It holds the following:
  - a request scope, an `AsyncLocalStorage` (NEW to the repo) that marks an extension request;
  - `shownTaskTitle(r)` (NEW), which `taskSummary` calls for `title` and `display_title`;
  - `shownJobTitle(job)` (NEW), which the job view, `askedJobStates` and `jobTitle` call.

  Outside the scope both functions return today's values, so the CLI, MCP, the channels, the page and the Mac app are unchanged (R3, R4). `handleApi` enters the scope once, when `ctx.caller === "extension"`. Every route, and every route added later, runs inside the scope. Every task title the extension can reach already goes through `taskSummary`. `queue list --json` is its only caller outside the UI, and that call is outside the scope.

  Two options were rejected:
  - *Threading `ctx` into the views*, about eight sites: that is one change per site.
  - *A store wrapper*: the view reads take the raw handle (`TaskStore.handleOf`).

  The server has no cache that holds a title across callers: its only module caches are the forecast `WeakMap`s. The module states this rule, and U5's order test guards it.
- KTD5. **The replacement words, made by the server.**
  - A task: `<runner> task`. The runner is named by `RUNNER_NAMES` in `packages/cli/src/ui/views/needs-you.ts`, from the source `taskProviderModel` reads, with its first letter in upper case (`Claude Code task`, `Anthropic task`, `Command task`). A task with no known runner is `Task`.
  - A job: `<runner> job`.
  - In the list item, `title` becomes `null` and `display_title` carries the words. The extension already shows `display_title || title || task_id`.
  - The sentences that quote a title (`Waits for “…”`, the confirm questions, `Run “…” once more now?`) quote the words.
  - A typed title is unchanged, and so is its redaction.
- KTD6. **What "derived" covers for the extension.** These all get the replacement words:
  - `title_source` is not `typed`;
  - the row has no stored title, so `displayTitle` would derive one from the body;
  - a job run's `job_title`, when the job's own source is not `typed`.

  A row with no title and no body (a closure) keeps its task id, as today.
- KTD7. **Mixed versions.**
  - An older reader ignores the column.
  - An older writer leaves NULL, which fails closed.
  - An older tick that materializes a run leaves NULL on it, which fails closed.
  - A Python status write never touches the column, because it is insert-only in both twins.
  - The extension is protected from the first server that runs PR 2. An older server sends titles as today. Nothing in the extension changes.
- KTD8. **Size budgets.** The estimate below comes from gzip of a representative 1.8 KB of the added core source: about 630 bytes alone, less inside the tarball.
  - **pack-core** (max 428,000, CI 427,333): it probably exceeds its 667 bytes of headroom.
  - **pack-openclaw** (max 192,400, CI 192,084): it bundles the core and may exceed its 316 bytes.
  - **pack-cli**: PR 2 adds about 0.5 KB, well inside its 2 % headroom.
  - **rowBytes**: the perf seed queues its template task and job with `--title`, and its SQL clones copy the column. Every seeded row therefore reads 5 more bytes (`typed`). `ui-commit` `clientTaskRowBytes` (20,106 rows, about 91 bytes per row) grows about 5.5 %, past its 3 % margin. The other `rowBytes` budgets grow by up to the same 5 bytes per row.

  Counts do not move: statements, rows, modules, prepares. The rule: U2 runs `pnpm perf --check` once and raises each failed byte budget. A tarball budget goes to CI's measurement plus about 0.15 %. A `rowBytes` budget goes to the measurement plus 3 %. Each raise gets one note sentence that names this change, as the earlier raises did (`scripts/perf/README.md`). A failed count is a stop condition, not a raise.

### High-Level Technical Design

```mermaid
flowchart TD
  W[writers: queue add, MCP, page, defer, reply, successor, job run, Python] -->|title + title_source at insert| L[(tasks.title_source / jobs.title_source)]
  L --> R[record reads: SELECT * and the lean column lists]
  R --> S[taskSummary / job views]
  S --> D{request in extension scope?}
  D -- no: page, Mac app, CLI, MCP, channels --> T[title as today]
  D -- yes --> F{source is typed?}
  F -- yes --> T
  F -- no, NULL or other --> X[server words: Claude Code task / job]
```

### Assumptions

- One ledger serves one machine. The UI server is the only process that answers the extension.
- The extension shows only what the server sends, `display_title || title || task_id` (`apps/extension/src/popup/model.js`, `apps/extension/src/lib/notify.js`), so no extension change is needed.
- `taskSummary` stays the only path from a task record to a title in `packages/cli/src/ui`. U5's sweep fails when a new path leaks.

### Sequencing

PR 1, then PR 2. PR 2 reads `TaskRecord.titleSource`, which PR 1 creates.

### Sources

- `docs/solutions/best-practices/shared-sqlite-ledger-migrations.md`: idempotent columns in both cores, and insert-only identity columns.
- `docs/solutions/best-practices/loopback-web-ui-hardening.md`, `docs/spec/ui-client-api.md`: the scope matrix and the extension field allow-lists.
- `packages/core-ts/src/scheduler.ts`: `enqueueProviderCall`, `enqueueCommandTask`, `insertProviderCall`, `identityFields`, `replyToTask`, `materializeOccurrence`.
- `packages/core-ts/src/jobs.ts`: `createJob`, `updateJob`, `validTitle`.
- `packages/core-ts/src/schedule-job.ts`: `scheduleJobInput`.
- `packages/cli/src/commands/jobs.ts`: `promptJobDefaults`.
- `packages/cli/src/commands/queue.ts`: `taskSummary`.
- `packages/cli/src/ui/api.ts`: `handleApi`, `listSummary`, `jobTitle`.
- `packages/cli/src/ui/jobs-api.ts`: `EXTENSION_FIELDS`, `extensionJob`.

---

## Implementation Units

### PR 1: the fact

Waits on: nothing.

### U1. Tasks store their title source (TS core)

- **Goal:** Every TS task writer stores `title_source`. Every record read returns it.
- **Requirements:** R1, R4, R5. Prepares AE1-AE5.
- **Dependencies:** none.
- **Files:**
  - `packages/core-ts/src/types.ts`: `TitleSource` (NEW) and `TaskRecord.titleSource` (NEW);
  - `packages/core-ts/src/storage/sqlite.ts`: the schema comment, `ensureColumns`, the column list, the record-to-column map, `rowToRecord`, and insert-only in the upsert;
  - `packages/core-ts/src/storage/view-reads.ts`: `listUnreadFailures`, `JOURNAL_PLAIN_COLUMNS`, and any other explicit-column task read the implementer finds with `rg "SELECT task_id" packages/core-ts/src/storage`;
  - `packages/core-ts/src/scheduler.ts`: the writers of KTD3, except the job run;
  - `packages/core-ts/src/index.ts`: export the type;
  - `packages/core-ts/test/fixtures/title-source.json` (NEW);
  - `packages/core-ts/test/title-source.test.ts` (NEW);
  - `packages/core-ts/test/storage.test.ts`.
- **Approach:** KTD1, KTD3. The fixture has two tables:
  - `writes`: cases of path, input title and prompt or command, the expected title and `title_source`, and the twins that run each case;
  - `reads`: stored values (`typed`, `derived`, NULL, `other`) and the source a reader returns.
- **Execution note:** Write the storage test first. Seed a ledger without the column with raw SQL, open it, and assert the column exists and old rows read with no source.
- **Test scenarios:**
  - Each `writes` case: provider call typed, provider call with no title, provider call with a blank title, command task typed, command task with no title, closure with and without a title, reply with and without its own title under a typed parent and under a derived parent, series successor.
  - The title text of each case equals main's text (R4).
  - An upsert of a status change keeps `title_source`.
  - An older ledger migrates once. A second store on the same file opens cleanly.
  - `listUnreadFailures` and the Journal read return the source.
- **Verification:** `pnpm --filter @tidegap/core test` passes. The fixture's TS cases pass.

### U2. Jobs store their title source, and the size budgets (TS core and CLI)

- **Goal:** A job's title source is decided in the core. Its runs copy it. The budgets hold.
- **Requirements:** R1, R4, R5. AE4.
- **Dependencies:** U1.
- **Files:**
  - `packages/core-ts/src/types.ts`: `JobRecord.titleSource` (NEW);
  - `packages/core-ts/src/storage/sqlite.ts`: the jobs `columnAdder`, the job column list and map, `rowToJob`;
  - `packages/core-ts/src/jobs.ts`: `JobInput.title` becomes optional, `createJob`, `updateJob`, and the run's `title_source` in the `materializeOccurrence` call;
  - `packages/core-ts/src/scheduler.ts`: `materializeOccurrence`;
  - `packages/core-ts/src/schedule-job.ts`;
  - `packages/cli/src/commands/jobs.ts`: `promptJobDefaults`;
  - `packages/core-ts/test/jobs.test.ts`, `packages/core-ts/test/schedule-job.test.ts`, `packages/cli/test/jobs-cli.test.ts`;
  - `scripts/perf/budgets/packages.json`, and the `rowBytes` budget files that `--check` fails.
- **Approach:** KTD2, KTD8.
- **Test scenarios:**
  - `createJob` without a title on a prompt job: the title equals main's title, with source `derived`.
  - `createJob` with a title: `typed`.
  - A command job without a title: the same error as main.
  - `scheduleJobInput` with a blank title gives `derived`.
  - `jobs add` without `--title` stores main's title with `derived`. `jobs add --title` stores `typed`.
  - `updateJob` with the same title keeps the source. A new title gives `typed`.
  - A run copies its job's source. A job with NULL gives a run with NULL.
- **Verification:**
  - `pnpm --filter @tidegap/core test` and `pnpm --filter @tidegap/cli test` pass.
  - `pnpm perf --check` passes after the KTD8 raises. Its counts are unchanged.

### U3. The Python twin stores and keeps the source

- **Goal:** The Python core migrates, writes and keeps `title_source` like the TS core.
- **Requirements:** R1, R5. AE3.
- **Dependencies:** U1 (the fixture).
- **Files:**
  - `packages/core-py/src/tidegap/scheduler.py`: `_VISIBILITY_COLUMNS`, the `_ensure_task_visibility_columns` docstring, the insert of `_upsert_in_tx` (not its update set), `_column_values`, `_row_to_record`, `enqueue_provider_call`;
  - `packages/core-py/src/tidegap/types.py`: `TaskRecord.title_source` (NEW);
  - `packages/core-py/tests/test_title_source.py` (NEW);
  - `packages/core-py/tests/test_task_visibility.py`;
  - `packages/core-py/README.md`.
- **Approach:** KTD1, KTD3, KTD7. The test runs the fixture's cases marked for the Python twin and its `reads` table.
- **Test scenarios:**
  - A provider call writes `derived`. A closure writes NULL.
  - A ledger that TS wrote with `typed` keeps the value after a Python status change.
  - A ledger without the column migrates. A race loser does not fail.
- **Verification:** In `packages/core-py`, `.venv/bin/python -m pytest` and `.venv/bin/ruff check .` pass.

### PR 2: the extension gets no derived title

Waits on: PR 1, needed before this group can start: its code reads `TaskRecord.titleSource` and `JobRecord.titleSource`. It stays a separate PR because a ledger data-contract change ships alone (owner decision).

### U4. The replacement point

- **Goal:** Every request of an extension caller gets the replacement words for each title that is not typed, through one module.
- **Requirements:** R2, R3, R4. AE1-AE5.
- **Dependencies:** U1, U2.
- **Files:**
  - `packages/cli/src/ui/titles.ts` (NEW);
  - `packages/cli/src/commands/queue.ts`: `taskSummary`;
  - `packages/cli/src/ui/api.ts`: `handleApi` enters the scope, and `jobTitle`;
  - `packages/cli/src/ui/jobs-api.ts`: the job view's `title`;
  - `packages/cli/src/ui/views/jobs.ts`: `askedJobStates`;
  - `packages/cli/test/ui-extension-titles.test.ts` (NEW).
- **Approach:** KTD4-KTD6. No route branches on the caller for titles.
- **Execution note:** Start with the failing test: an extension list item of a derived task carries its prompt's first line.
- **Test scenarios:**
  - Extension list item, detail, series and act answer:
    - for a derived task: `title: null` and `display_title` with the words;
    - for a typed task: as today;
    - for a NULL row and an `other` row: the words.
  - Summary `finished`, `tooltip` and `lines` with a long-running derived task.
  - The Cancel and Run now confirm questions.
  - A job's `title` and its run-now question.
  - The `job_title` of a run.
  - A request with no scope (a direct `taskSummary` call) returns today's values.
- **Verification:** `pnpm --filter @tidegap/cli test` passes.

### U5. The proof, the spec and the docs

- **Goal:** Tests prove R2 on every route the spec allows, and R3 and R4 on every other surface. The spec and the docs say what the extension gets.
- **Requirements:** R2, R3, R4, R5. AE2, AE6.
- **Dependencies:** U4.
- **Files:**
  - `packages/cli/test/ui-extension-titles.test.ts`;
  - `packages/mcp-server/test/server.task-visibility.test.ts`;
  - `docs/spec/ui-client-api.md`: a "Titles for an extension caller" paragraph by the scope matrix, the `title` and `display_title` rows of the task item, and the sentence "Task titles are untrusted text (they come from prompts)";
  - `apps/web/content/docs/05-apps.md`: the Browser extension section;
  - `apps/extension/README.md`;
  - `docs/solutions/best-practices/loopback-web-ui-hardening.md`;
  - `CHANGELOG.md`.
- **Approach:** Two tests.
  - **The sweep.** It seeds every kind of KTD3 row, plus a NULL row, a failed row, a running row that holds the tick and an unread finished row. Every prompt and every command carries a canary string. The test reads the route list from the spec's `GET`/`POST /api/...` lines and keeps the extension-allowed routes. It fails on an allowed route it has no request for. It calls each route with an extension token and asserts that no body holds the canary.
  - **The invariance test.** It sends the same requests with the page token and a `macos` token, the extension ones first. It also runs `queue list --json` and MCP `check_queue_status`. It then sets every row's and job's `title_source` to `typed`, then `derived`, then NULL by SQL, and asserts that each body stays byte-equal.
- **Test scenarios:**
  - The sweep passes. A test-only leak (a route that returns `r.title` directly) fails it.
  - The invariance test passes for the page, the Mac app, the CLI and MCP.
  - A spec route with no request in the sweep fails the sweep.
- **Verification:**
  - Run the gate once.
  - Run `pnpm qa ui` once, alone.
  - Run `pnpm perf --check` once.

---

## Docs and CHANGELOG

PR 1: no CHANGELOG entry. Nothing changes that a user can see. The job title text is unchanged (the tests of U2).

PR 2, under `## [Unreleased]`, `### Security`:

- "**The browser extension no longer receives text from your prompts or commands.** When a task or job has no title of its own, Tidegap makes one from the first line of its prompt or command. Before, the extension showed that line in its popup, its tooltip, its confirm questions and its notifications. Now the server sends the runner's name for such a title, for example `Claude Code task` or `Claude Code job`. A title you or your agent pass (`--title`, MCP `title`, the page) shows as before. The page, the Mac app, the CLI, MCP and your notification channels show every title as before. Tasks and jobs queued before this version have no record of who wrote their title, so the extension shows the runner's name for them too."

The pages that change, all in U5: `docs/spec/ui-client-api.md`, `apps/web/content/docs/05-apps.md`, `apps/extension/README.md`, `docs/solutions/best-practices/loopback-web-ui-hardening.md`. In U3: `packages/core-py/README.md`. After a site page edit, run `pnpm gen:docs`.

---

## Verification Contract

- Each unit: the tests in its scenarios, failing first, then passing.
- Each PR, once at its end:
  - `pnpm build && pnpm typecheck && pnpm gen:tests:check && pnpm gen:docs:check && node scripts/qa/docs-drift.mjs`;
  - `pnpm gen:tests` after new tests;
  - `pnpm perf --check`.
- The Python half (U3): `.venv/bin/python -m pytest` and `.venv/bin/ruff check .` in `packages/core-py`.
- PR 1: `pnpm qa cli` and `pnpm qa mcp` once.
- PR 2: `pnpm qa ui` once, alone.
- All tests and QA use an isolated `HOME` and a temporary ledger.

## Review

- PR 1: one round. A ledger contract change, two twins.
- PR 2: two rounds. It changes what the extension scope returns. The second round reads the sweep's route list against the spec and the router.

## Definition of Done

- PR 1:
  - Both twins write and keep the fact, and the fixture pins it.
  - Titles and every body are unchanged.
  - The budgets pass, with each raise noted.
  - No CHANGELOG entry.
- PR 2:
  - AE1-AE6 pass.
  - Page, Mac app, CLI and MCP bodies are byte-equal under any `title_source`.
  - The spec names the extension's title rule.
  - One CHANGELOG entry.
- All: no version bump, no experimental code left in the diff.
