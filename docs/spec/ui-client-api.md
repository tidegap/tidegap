# `tidegap ui` client API

The contract the browser extension and the Mac app code against. Both are clients of the local `tidegap ui` server. They never read `queue.db`. Source: `packages/cli/src/ui/` (`server.ts`, `api.ts`, `jobs-api.ts`, `clients.ts`, `discovery.ts`, `summary.ts`, `views/`). Tests: `packages/cli/test/ui-*.test.ts`.

Available from CLI 0.19.0. The job routes (`/api/jobs*`, "Jobs" below), the `jobs` and `next_job_run` summary fields, the task item's `job_id` and `job_title`, and the stream's `jobs` flag are available from the release after 0.19.0; older servers answer 404 on `/api/jobs*` and omit the fields. A 0.18 server answers 401 to every client token, because it checks the bearer before it routes. Readiness, `later_options`, `POST /api/tasks/<id>/postpone` and the client-token 403 on task creation arrive with the coherence batch (the release after 0.19.0); a 0.19.0 server lacks them, so treat a missing `readiness` or `later_options` as "not supported" and hide the line or the Later menu. `POST /api/tasks/<id>/retry`, `actions.retry`, the detail's attempt fields and `/api/settings/limits` are available from the release after 0.20.0; older servers answer 404 on the routes and omit the fields, so show Retry only when `actions.retry` is `true`.

## Finding the server

- Default address: `http://127.0.0.1:47821/`. `tidegap ui` tries port 47821 first. When the port is taken, it serves on a free port and prints a warning; clients configured for 47821 do not find it. `--port <n>` sets a port and does not fall back (`--port 0` takes any free port).
- Discovery file: while the server runs, `~/.tidegap/ui.json` (mode 0600) holds:

  ```json
  { "version": 1, "pid": 4242, "port": 47821, "url": "http://127.0.0.1:47821/", "started_at": "2026-10-17T09:00:00.000Z", "cli_version": "0.19.0" }
  ```

  It holds no token. The server removes it on a clean stop, only when the `pid` is its own. A file left by a crash names a dead pid: check the pid before you trust the port.
- The extension cannot read files. It uses port 47821, with an override in its options. The Mac app reads `ui.json`.

## Authentication

Every `/api/*` request, the event stream included, sends `Authorization: Bearer <token>`. No cookie is set or read.

| Token | Where it comes from | Lifetime |
|---|---|---|
| page | random per run, in the link that `tidegap ui` prints (`#token=…`) | until the server stops |
| client (`tgc_…`) | `tidegap clients add --name <n> --kind extension\|macos [--json]`, or "Connect an app" in the page | until revoked |

- `tidegap clients add --json` prints `{"client_id": "…", "token": "tgc_…"}`. The token is shown once.
- The registry `~/.tidegap/ui-clients.json` (mode 0600) stores `{id, name, kind, token_sha256, created_at}` per client, never the token. The server re-reads it when it changes, so `add` and `revoke` apply without a restart.
- `tidegap clients list` shows ids, kinds and names. `tidegap clients revoke <id>` removes a client; its next request gets 401.

### Origin and scope matrix

| `Origin` header | page token | client token | no or bad token |
|---|---|---|---|
| absent | all routes | all routes except the page-only and agent-facing ones (403); the page-and-Mac-app ones with a `macos` client token only (403 for an `extension` one) | 401 |
| `http://<loopback>:<this port>` | all routes | all routes except the page-only and agent-facing ones (403); the page-and-Mac-app ones with a `macos` client token only | 401 |
| `chrome-extension://`, `moz-extension://`, `safari-web-extension://` + an id of letters, digits and `-` | 403 | `/api/*` except the page-only, agent-facing and page-and-Mac-app ones (403) | 401 |
| anything else, `null` included | 403 | 403 | 403 |

- Page-only: `/api/clients*`. Agent-facing: `POST /api/tasks`. A client token never creates a task (owner rule: only agents create tasks).
- Page and Mac app: `/api/integrations*`, `/api/settings*`, `/api/usage/statusline` (Connect Claude Code), `/api/service*` ("Start it with the Mac"), `POST /api/tasks/<id>/reply`, `GET /api/tasks/<id>/attachments/<n>`, and job authoring: `POST /api/jobs`, `POST /api/jobs/<id>/update`, `POST /api/jobs/<id>/remove`, `POST /api/jobs/preview`, `GET /api/jobs/secrets` (owner decision D1, 2026-10-19: the Mac app may continue a finished task; the extension may not). The page token, or a client token of kind `macos`, and never from an extension origin, whatever the token. The rule checks the origin, so a `macos` token pasted into an extension still gets 403.
- `<loopback>` is `127.0.0.1`, `localhost` or `[::1]`. The `Host` header must name one of them, with no port or this server's port; anything else gets 403.
- An extension origin with a path, a port or an empty id is "anything else".
- An extension origin gets 403 on every static file (`/`, `/app.js`, …).
- Static files: the server reads them once when it starts. A text file goes gzip-compressed (`content-encoding: gzip`, `vary: accept-encoding`) when `Accept-Encoding` lists `gzip` with a `q` above 0; otherwise the headers are as before. Every file keeps `cache-control: no-store`, with no `ETag`, `Last-Modified` or 304.
- The server sends no CORS headers. An MV3 extension with `host_permissions` for `http://127.0.0.1/*` fetches without CORS in Chrome and Firefox.

## Embedding the page

The Mac app shows the page in a `WKWebView`. The page keeps its token in memory only, so the app gives it the token again on every load. The token travels only in the fragment of the link the app loads: never in a script message, storage or a log.

- **Link.** `http://127.0.0.1:<port>/#token=<client token>[&view=<view>]`. The page reads the token, then replaces the address with `#/<view>` (default `agenda`), so the token leaves the address and the history. `view` is `agenda`, `timeline`, `journal`, `jobs`, `settings`, `jobs/new` or `jobs/<id>`; anything else opens the Agenda.
- **Reload.** The app cancels every main-frame reload of a server address whose fragment does not start with `token=` (the context menu's Reload, Cmd-R, the page's `location.reload()`) and loads the link instead. Once the page has read the token, the app sets the previous `#/<view>` again when it has only letters, digits and `/ _ ~ . - ? = & ,`, at most 256 characters; otherwise the page opens the Agenda. A reload whose address carries `#token=` goes through: that is the page's own reload after a new link.
- **A new link in a loaded page.** When the address gets a `#token=` fragment (the app's link loaded as a fragment navigation, or a new link pasted into an expired browser tab), the page reloads and reads it.
- **`expired`.** When the page has no token or the server answers 401, and `window.webkit.messageHandlers.tidegap` exists, the page posts the string `expired` to it, at most once per page load, and shows "Reconnecting to Tidegap…" with a Reload button. The message carries no data and gets no reply. The app accepts only that exact string, only from the main frame of the server's origin (`http`, the server's host and port). It loads the link again when its last load of the link is at least 30 seconds old. Otherwise it checks its connection: a 401 there shows the app's Reconnect state, so a refused token never reloads in a loop.
- A page without the handler (a browser) shows "This link expired." and the `tidegap ui` instruction.

## Routes for clients

### `GET /api/summary[?since=<iso>]`

One answer for a compact client.

```json
{
  "generated_at": "2026-10-17T10:00:00.000Z",
  "region": "FR",
  "region_source": "setting",
  "counts": { "queued": 2, "scheduled": 1, "running": 1, "submitted": 1 },
  "active": 5,
  "unread": 1,
  "next_run": { "task_id": "…", "title": "…", "scheduled_for": "2026-10-17T13:00:00.000Z" },
  "clean_window": { "start": "2026-10-17T14:00:00.000Z", "end": "2026-10-17T17:00:00.000Z", "band": "clean", "g": 104, "now": false, "fallback": false },
  "forecast_ok": true,
  "finished": [
    { "task_id": "…", "title": "…", "status": "completed", "completed_at": "2026-10-17T09:58:00.000Z" },
    { "task_id": "…", "title": "…", "status": "failed", "completed_at": "2026-10-17T09:41:00.000Z", "error": "stopped: command time limit 5 min" }
  ],
  "cursor": "2026-10-17T09:58:00.000Z",
  "readiness": { "ready": false, "line": "Tasks will not run: no tick daemon. Run `tidegap install`.", "problems": [ … ], … },
  "limits": { "line": "Claude 5h: 72%, resets 16:30", "status": "ok", "window": "five_hour", "pct": 72, "resets_at": "2026-10-17T14:30:00.000Z" },
  "jobs": { "active": 2, "paused": 1 },
  "next_job_run": { "job_id": "job-3f9a1c2e", "title": "Mail triage", "at": "2026-10-18T01:00:00.000Z" }
}
```

- `readiness` is the readiness object (see "Readiness" below), the same as in `/api/status`.
- `jobs` counts the active and paused jobs. `next_job_run` is the active job whose queued or scheduled run starts first, its planned run or an extra run that Run now added (`at`: its planned hour, else its earliest start), or `null`.
- `limits` is the Claude Code limit state in one line (see "Limits" below). A 0.19 server has no `limits`; `limits: null` means the read failed. Show `line` under the header when it is a non-empty string; show nothing otherwise.
- After every field above come `needs_you`, `badge` and `tooltip` (from the release after 0.32.0; older servers omit them, so feature-detect `needs_you`). The fields above keep their values and their order:
  - `needs_you`: `{"count": 3, "failed": 2, "late": 1, "new_results": 12}`. `failed` counts unread failed tasks (opening or dismissing one marks it read). `late` counts queued or scheduled tasks that are due and have not started: all of them while the background service is not running (`readiness` has `no_daemon` or `daemon_not_loaded`), else those whose due time is at least two check intervals (`readiness.ticker.interval_s`, 300 s without `readiness`) ago, so a task due now (Run now, Retry, a reply) is never late at once. `new_results` counts unread completed tasks. `count` is `failed + late`: the number the menu bar and the badge show.
  - `badge`: `{"text": "3", "tone": "attention"}`, the badge rule's steps 3 to 6 and the `!` (see "Badge rule"). `tone` is `warn` (tasks will not run), `attention` (a number), `clean` (`now`) or `none`.
  - `tooltip`: the menu bar tooltip, one string per line: `Tidegap`, the sentence of the first readiness problem when not ready (`Tasks will not run: the background service is off.`), the clean window (`Clean now until 17:00 · FR`, `Clean 04:00–09:00 · FR`, `Cleanest 14:00 · FR`, `Forecast unavailable`), the counts (`3 need you · 12 new results · 1 running · 23 waiting`, `1 needs you`, zeros left out, `Nothing waiting` when all are zero) and the Claude limit when read (`Claude 5h 72% · resets 16:30`).
  - `tz` (optional query parameter): the IANA time zone the tooltip's times are written in; an unknown zone or none takes the server's.
  - When the server cannot build them, the three are left out and the fields above answer as before; a client then keeps its own rule, as against an older server.

- `active` is the sum of `counts`. `unread` counts completed or failed tasks nobody has opened.
- `next_run` is the queued or scheduled task with the earliest `scheduled_for`, or `null`.
- `clean_window` comes from a 24-hour forecast for the server's default region, cached for 10 minutes and shared with `/api/forecast`. It is the first run of consecutive `very_clean` or `clean` hours that ends after now, including the hours of that run that already passed. `band` is `very_clean` only when every hour is very clean. `g` is the lowest intensity in the window (gCO2e/kWh). `now` is true when the window contains now.
- With no clean hour, `clean_window` is the single cleanest hour after now, with `fallback: true`. A fallback window feeds the badge and the menu header, never a "clean window" notification.
- A forecast failure gives `clean_window: null` and `forecast_ok: false`, with status 200.
- `finished` is present only when `since` is given: completed or failed tasks with `completed_at` after `since`, newest first, at most 20. When more than 20 finished after `since`, it lists the oldest of them: at most 20, cut so that tasks with the same `completed_at` stay in one answer (more than 20 only when more than 20 share the first instant). The next poll with the new cursor lists the rest.
- A failed task's `finished` item carries `error`: the first non-empty line of its error, secrets redacted, made one line and cut to 140 characters plus `…`. It is the line the channel notices show (`firstErrorLine` in `@tidegap/core`). A completed task and a failed task with an empty error have no `error`. Available from the release after 0.20.0; older servers never send it, so treat it as optional.
- A failed `finished` item that can be retried by hand without a confirm (`actions.retry` of the task, and no `command` task: its retry runs the command again, so a client shows the command and asks first) carries `"retry": true`; every other item has no `retry`. Available from the release after 0.20.0. The Mac app offers Retry on the failed-task notification only then.
- `cursor`: store it and send it back as `since` next time. It is the server's clock, so client clock skew does not matter. Without `since` it is `generated_at`. With `since` it is the newest `completed_at` listed, or `since` itself when nothing finished.
- A `since` that is not an ISO-8601 instant gets 400.

Polling `summary` with the stored cursor gives each finished task once (AE3). Task titles are untrusted text (they come from prompts): render them as text only and truncate them in notifications.

### Readiness

"Will queued tasks run?" One object, the same in `/api/summary`, `/api/status` and `tidegap status --json`; the MCP `schedule_task` reply ends with its `line` (or `Runs at <time> local.` when ready). Source: `packages/core-ts/src/readiness.ts`.

```json
{
  "ready": false,
  "problems": [
    { "code": "no_daemon", "message": "Tasks will not run: no tick daemon.", "fix": "tidegap install" },
    { "code": "no_runner", "message": "Tasks will not run: 2 openai tasks have no runner.", "fix": "add OPENAI_API_KEY to ~/.config/tidegap/env", "provider": "openai", "tasks": 2 }
  ],
  "line": "Tasks will not run: no tick daemon. Run `tidegap install`.",
  "notes": [],
  "ticker": { "daemon": "not_installed", "last_tick_at": null, "interval_s": 60, "recent": false, "slept_s": 0, "last_exit": null },
  "runners": { "source": "snapshot", "providers": ["claude-code", "anthropic"], "unknown": [] }
}
```

- `ready` is true when `problems` is empty. Show nothing extra when ready.
- `line` is the one sentence to show when not ready (the page banner, the Mac menu line, the extension popup line). It is `null` when ready.
- `problems[].code` is one of `no_daemon`, `daemon_not_loaded`, `daemon_stale`, `long_run`, `no_runner`, always in that order. `fix` is a command when it starts with `tidegap `, else one instruction. `provider` and `tasks` appear on `no_runner` only. `long_run` (from the release after 0.20.0) means a run the tick dispatched has lasted more than two tick intervals, so due tasks wait; it carries `task_id`, and its `fix` is `tidegap queue cancel <id>`. Ignore a code you do not know and show `line`.
- The page server reads readiness once for many requests: an answer is reused for up to 30 seconds while the ledger's change count and the meta a tick writes (its time, the runners it saw, its sleep reading) stay the same, so a task, a job or a tick shows at once. `POST /api/service/install` and `POST /api/dispatcher/start` drop the kept answer, and the next read probes the background service and the runners anew. What the key does not see (a tick turning late, a run turning long, the service unloaded or a key added outside Tidegap) shows at most 30 seconds later, on top of the 30 seconds the service and runner probes keep their own answers.
- `notes` holds lines that are not problems, for example `first tick within 5 minutes` right after an install.
- `ticker.daemon` is `loaded`, `installed` (unit file present, load state not probed), `installed_not_loaded`, `not_installed` or `unknown`. `recent` is true when no ticker problem is raised: the time awake since `last_tick_at` is at most two intervals (three after a sleep). `slept_s` is the time the machine slept since the last tick; it is not counted. It is 0 when unknown, and when the gap is at most two intervals (the sleep counter is read only for a longer gap). `last_exit` is the launchd unit's last exit code when known, else `null`. A sleep that explains a gap adds a note such as `the tick daemon paused while the Mac slept (11:05–11:24)`.
- `runners.source` is `snapshot` (the last tick's adapters), `probe` (the server's own lookup) or `unknown` (no runner fact; no `no_runner` problem is raised).
- Every field is untrusted for markup: render as text.

### Limits

The `limits` object of `/api/summary`: the Claude Code subscription limit of this machine's login, formatted once on the server so every client shows the same text. Source: `packages/cli/src/usage/document.ts`.

- `line`: `Claude 5h: 72%, resets 16:30` for the current window with the highest percent (the reset as `Mon 16:30` when it is not today, in the server's local time, which is the client's on the same machine). A last good value served after a failed read, or older than the server's 10-minute reuse time, ends with `(as of HH:MM)`. When every window has reset since the reading: `Claude: limits reset since last seen`, with `window`, `pct` and `resets_at` null. With no limit state: `Claude: limits unavailable (<cause>)`, where cause is `not_logged_in`, `api_key`, `token_expired`, `keychain_unavailable`, `rate_limited`, `network` or `api_error`. With limit reads off (`TIDEGAP_USAGE=off`), or with no reading ever (cause `no_data`, for example no status line hook): `""`.
- `status`: `ok`, `unavailable` or `disabled`.
- `window`, `pct`, `resets_at`: the window the line names (`five_hour` or `seven_day`), its percent used (can pass 100) and its reset (ISO-8601); `null` when the line names none.
- The server waits at most 2 seconds for the limit read on this route (Keychain and usage API together). Past that it answers with the reading it last finished, or `limits: null` when it has none yet; the read goes on in the background, and the next poll gets its result. Concurrent polls share one read.

When `limits` has a reset, the `after_limit_reset` item of `later_options` (below) is available on Claude Code subscription tasks (providers `claude-code` and `anthropic`), with the reset plus 5 minutes as its start. Otherwise it keeps the "needs the reset time" fallback.

### `GET /api/usage[?spend=1]`

The `usage/v1` document: the same as `tidegap usage --json` and MCP `tidegap_usage`. Page or client token. `POST` gets 405.

```json
{
  "schema": "usage/v1",
  "generated_at": "2026-10-17T12:00:00.000Z",
  "claude": {
    "status": "ok",
    "source": "statusline",
    "fetched_at": "2026-10-17T11:58:00.000Z",
    "age_s": 120,
    "stale": false,
    "five_hour": { "pct": 72, "resets_at": "2026-10-17T14:30:00.000Z" },
    "seven_day": { "pct": 40, "resets_at": "2026-10-20T07:00:00.000Z" },
    "scoped": [{ "model": "Fable", "pct": 55, "resets_at": "2026-10-20T07:00:00.000Z" }]
  },
  "codex": {
    "status": "ok",
    "as_of": "2026-10-17T11:40:00.000Z",
    "plan_type": "plus",
    "five_hour": { "pct": 33, "resets_at": "2026-10-17T15:00:00.000Z", "window_minutes": 300 },
    "seven_day": { "pct": 43, "resets_at": "2026-10-21T10:00:00.000Z", "window_minutes": 10080 }
  },
  "target_reset": { "at": "2026-10-17T14:30:00.000Z", "window": "five_hour", "exhausted": false },
  "line": "Claude 5h: 72%, resets 16:30"
}
```

- `claude.status`: `ok`, `unavailable` (with `error: {cause, message}`) or `disabled`. `source`: `statusline` (Claude Code's status line input, through `tidegap usage hook`), `api` (a live usage API read, only with `TIDEGAP_USAGE_OAUTH=1`) or `cache` (an earlier API read). `stale: true` marks a last good value; `error` then names why there is no newer one. `scoped` lists per-model weekly windows (usage API only).
- `codex` comes from the newest Codex session log with a limit reading (`$CODEX_HOME` or `~/.codex`, `sessions/` only). `status`: `ok`, `not_found` (no Codex logs) or `no_limits`. `as_of` is the time of that reading, which can be old. A window that reset since then has `pct: null` and `state: "reset_since_seen"`.
- `target_reset` is the time "after limit reset" waits for; absent with no limit state.
- `?spend=1` (or `?spend=true`) adds `claude_spend` and `codex.sessions`. The server then scans the Claude Code logs of the current 5-hour window, which can take a few seconds; ask for it on a user's click, never on a poll. Concurrent requests of the same kind share one read, so repeated clicks start one scan. The scan yields between chunks, so `/api/summary` and the event stream keep answering during it.
- `codex.sessions` (with spend only): the Codex sessions active in the current 5-hour window, newest first, at most five: `{ "session_id": "…", "last_activity": "<ISO-8601>", "tokens": { "input", "cached_input", "output", "reasoning_output", "total" } }`.

```json
"claude_spend": {
  "window": { "start": "2026-10-17T09:30:00.000Z", "basis": "five_hour", "label": "current 5 h window" },
  "total": { "input": 1200, "output": 3400, "cache_write": 50000, "cache_read": 900000, "cost_usd": 1.23 },
  "by_model": [{ "model": "claude-sonnet-5", "input": 1200, "output": 3400, "cache_write": 50000, "cache_read": 900000, "cost_usd": 1.23 }],
  "sessions": [{ "session_id": "…", "project": "repo", "last_activity": "2026-10-17T11:50:00.000Z", "input": 1200, "output": 3400, "cache_write": 50000, "cache_read": 900000, "cost_usd": 1.23 }],
  "unpriced_models": [],
  "files_scanned": 12,
  "note": "API list-price estimate, not billed"
}
```

- `window.basis` is `five_hour` (the window of the 5-hour limit) or `trailing_5h` (the last 5 hours, when the limit is unknown).
- `sessions[].project` is the folder name of the session's working directory, not its path. No prompt, reply or tool text is in the document: the scan reads only types, timestamps, ids, model names and token counts.
- The scan has caps: 2,000 files, 4 GiB and 15 seconds, newest logs first. When one stops it, `truncated` is `files`, `bytes` or `time` and the totals miss the oldest logs; otherwise `truncated` is absent.
- `cost_usd` is an API list-price estimate (cache write 1.25x input for 5 minutes and 2x for 1 hour, cache read 0.1x), not what the subscription bills. `null` for a model with no price; such models are listed in `unpriced_models`. `sessions` are the five most recent.
- A read or scan failure gives 502 `usage unavailable`. Project and model names are untrusted text: render them as text only.

### `GET /api/status`

`readiness` (above) is part of this contract. The other fields (`daemon`, `db_path`, `default_region`, `region_source`, `last_tick_at`, `dispatcher`, `quota`, and `env_guarded` when `~/.config/tidegap/env` lies in a guarded folder) serve the page and can change with it.

### `GET /api/tasks[?status=<s>[,<s>…]&limit=<n>&unread=1&series=<id>&kind=<k>]`

The task list. Answer: 200 `{"last_tick_at": "<iso>"|null, "tasks": [<item>, …]}`.

- `status`: a comma list of `queued`, `scheduled`, `submitted`, `running`, `completed`, `failed`, `cancelled`. Absent = all. A client's queue view asks for `queued,scheduled,submitted,running`.
- `limit`: 1 to 1000, keeps the newest by enqueue time. `unread=1`: finished tasks nobody opened. `series`: one series, in occurrence order. `kind`: `absolute` or `quota_reset`. An unknown value gets 400.

An item:

```json
{
  "task_id": "…", "title": "…"|null, "display_title": "…", "status": "scheduled",
  "origin_host": "mcp"|null, "deadline": "<iso>"|null, "deadline_kind": "absolute", "quota_provider": null,
  "scheduled_for": "<iso>"|null, "not_before": "<iso>"|null, "completed_at": null, "read_at": null,
  "region": "FR", "series_id": null, "repeat": "none", "provider": "anthropic", "model": "…",
  "parent_task_id": null, "estimated_carbon_g": 1.2, "carbon_g": 1.2, "intensity_g_per_kwh": null,
  "job_id": null, "job_title": null,
  "actions": { "cancel": true, "stopSeries": false, "reschedule": true, "runNow": true, "later": true, "reply": false, "markRead": false, "retry": false },
  "later_options": [
    { "preset": "1h", "label": "One hour later", "not_before": "2026-10-17T15:00:00.000Z", "available": true },
    { "preset": "tonight", "label": "Tonight", "not_before": "2026-10-17T19:00:00.000Z", "available": true },
    { "preset": "tomorrow_morning", "label": "Tomorrow morning", "not_before": "2026-10-18T06:00:00.000Z", "available": true },
    { "preset": "after_limit_reset", "label": "After limit reset", "not_before": null, "available": false, "reason": "needs the reset time" }
  ]
}
```

- `actions` says which buttons to enable. It depends on the caller: `reply` is `false` for a caller that cannot reply (an `extension` client token, or any token from an extension origin), so the client hides the reply form. `later` follows the same rule as `reschedule`: a queued or scheduled provider-call task. `retry` is `true` for a failed provider-call task that is no run of a job, a `command` task included, unless it stopped during its Batch submit; absent on older servers.
- `later_options` lists the four presets in this order, for every task. `not_before` is the earliest start the preset would write (ISO-8601; show it in local time), `null` when `available` is false. `reason` (only when unavailable) is one line to show as the disabled item's hint, for example `already planned for 23:00`, `less than one hour of tonight is left`, `needs the reset time`, or the task's state.
- `not_before` on the item is the stored earliest start, `null` when none.
- `job_id` and `job_title` name the job a task is a run of (the job's current title), `null` for other tasks. Show a job badge on such rows.
- `states=1` (from the release after 0.32.0; older servers ignore it) adds `action_states` and `action_note` after every other field of each item, here and on `GET /api/tasks/<id>`; without it the answer is byte for byte the one before. `tz` sets the zone of the times in them. See "Action states".

### Action states

`action_states` maps each action of this task, for this caller, to `{"allowed": true}` or `{"allowed": false, "reason": "<sentence>"}`. An action the caller can never have on this task is absent: draw it grey with the reason when `allowed` is `false`, and not at all when absent. An action that asks first carries `confirm: {"title", "body", "keep", "go", "command"?, "folder"?}`, the question's words (`keep` is the way back). An action a surface undoes for 5 seconds instead of asking carries `undo: {"line", "kept"}`: send nothing until the window ends; `line` is the toast with Undo, `kept` the toast after Undo. A surface never decides on its own whether to ask. Every undo has this one shape; Move's choices add `send`, the request to send unchanged once the window ends (see the Move view). The keys are those of `actions`.

- `runNow`, `reschedule`, `later`: a waiting task that is no `command` task. `runNow` is `{"allowed": false, "reason": "Tasks cannot run now: the background service is off."}` while the background service is not running (`no_daemon` or `daemon_not_loaded`); Move, Later, Retry and Reply stay allowed then, since they only set a time; `retry` and `reply` then carry `note`, the grey line that says so (`Tasks cannot run now: Retry queues it, and it starts once the background service runs.`). An allowed state may carry `note` in general: what the act does now when that differs from its label. A running task has the three with `Run now and Move are off while a task runs.`, a task in a provider batch with `Already sent to the provider`.
- `reply`: a completed task that is no `command` task, for the page and the Mac app; never for an extension.
- `retry`: as `actions.retry`; a `command` task's carries `confirm` with the command in `command` and its folder in `folder` (`~` when it names none).
- `stopSeries` carries `confirm` (`Stop this series?`).
- `cancel` (from the release after 0.32.0): on a queued or scheduled task it carries `undo` (`Cancelled “…”.` · `Kept “…”.`) and no question; once the window ends the page sends `POST /api/tasks/<id>/cancel` with `{"waiting": true}`, which the server refuses (409) when the task started meanwhile, so a run is never stopped without its question; on a running task and on one in a provider batch, which no undo brings back, it carries `confirm`: `Cancel this task?` (`Cancel this run?` for a job's run) · `Yes, cancel` · `Keep`, with a body that says what Cancel does: a running one has its run stopped, one in a provider batch may still be run and billed by the provider. Both say what follows: a repeating task's series goes on, a job makes its next run by itself.
- `action_note` is the one line that explains the actions a task lacks, or `null`:
  - a `command` task: `A command task runs at the time it was given. It cannot be moved, run early or replied to.` The page does not offer Run now, Move or Later on a waiting `command` task; the routes still accept them (released behaviour, unchanged here);
  - a cancelled task, a cancelled `command` task and a cancelled run of a job, each with its own line;
  - a failed task the provider may have run and billed (its Batch submit was cut off, or its batch was lost): `No Retry: the provider may have run this task and billed it. …`;
  - a failed run of a job: `This is failure N of 3; after 3 in a row the job pauses itself.` on the latest run of an active job, else `null`. Its `retry` is `{"allowed": false, "reason": "The job retries its runs. Next try 05:42."}` (the next try where the job's next run is known), with its own reason for a job that paused itself, one paused by you, and an ended or removed job.

### `POST /api/tasks/<id>/postpone`

"Later". `Content-Type: application/json`, strict keys, exactly one of `preset`, `until`, `delay_minutes`:

| Key | Rule |
|---|---|
| `preset` | `1h`, `tonight`, `tomorrow_morning` or `after_limit_reset` |
| `until` | ISO-8601 instant: an exact time ("Pick a time") |
| `delay_minutes` | integer 1 to 10080: not before the planned start plus this |
| `reset_at` | ISO-8601 instant in the future; only with `preset: "after_limit_reset"`. Wins over the server's own limit reading and is remembered for later tasks |

Rules (KTD4):

- A task never moves earlier. The planned start is `scheduled_for` if in the future, else a future `not_before`, else now. A target at or before it gets 409 with `already planned for <HH:MM>`.
- `1h` and `delay_minutes` count from the planned start, not from now. They keep a later deadline.
- `tonight` is 22:00 to 06:00 local (after midnight: now to 06:00), unavailable with less than one hour left. `tomorrow_morning` is 09:00 to 12:00 local tomorrow. Both set the deadline to the window end.
- `after_limit_reset` starts 5 minutes after the reset: `reset_at`, else the server's Claude limit reading, else a still-future `reset_at` given before. With none: 409 `needs the reset time`.
- `until` pins the exact time. A `quota_reset` task becomes `absolute`.

Answer: 200 with the task's list item (above). 404 for an unknown id, 400 for a bad body, 409 with the refusal line when the core refuses (not movable, earlier than planned, no reset time, the row changed meanwhile).

### `POST /api/tasks/<id>/cancel`

Body `{}` or `{"series": true}` (also end the repeating series). `{"waiting": true}` (from the release after 0.32.0) cancels only a task that still waits (queued or scheduled): one that started is refused with 409 `It started before the undo time ended, so it was not cancelled. Cancel it again to stop its run.` A page sends it after Cancel's undo window. Answer: 200 with the list item; cancelling a finished task returns it unchanged. 409 when the core refuses.

### `POST /api/tasks/<id>/run-now`

No body. Marks a queued or scheduled provider-call task due for the next tick (`actions.runNow`). The server never dispatches; the next tick runs it. Answer: 200 with the list item; 409 when the task cannot run now.

A run of a job waits while another run of the same job is running or submitted, and starts at a tick after that run ends. Then the answer also has `"waits_for": "<task id>"`, the id of that other run; show it, for example "waits for another run of its job (<task id>)". Absent when the task does not wait, and on servers up to 0.25.0.

### `POST /api/tasks/<id>/retry`

No body. Retries a failed task by hand (`actions.retry`): the task is `scheduled`, due now, with a `rescheduled` event (`reason: retry`), and the next tick runs it as attempt 1 of a new count. A manual retry ignores the deadline. The server never dispatches. Any token may call it, as `run-now`. Answer: 200 with the list item; 409 with the refusal line for a task that is not failed, a run of a job (the job retries its runs itself) or a run that stopped during its Batch submit. A command task runs its command again: show the command and ask before you send. Available from the release after 0.20.0; an older server answers 404.

### `GET /api/events`

Server-sent events. `hello` on connect, then `tasks` with `{"ids": [...]}` when tasks change, and `appearance` with `{"theme"}` when the stored theme changes, and `settings` with `{"section"}` (`region`, `limits` or `notifications`) after a successful write of the grid region, a run limit, a notification channel, the daily summary or Telegram's events, from any open page or Mac window: read that Settings section again (from the release after 0.32.0; ignore an event you do not know). Such a write also makes the next status read probe anew. When a job row changes (created, edited, paused, resumed, removed, or a run recorded), the event carries `"jobs": true` (`ids` may then be empty): refetch `/api/jobs` too. The same shape, empty `ids` with `"jobs": true`, also comes once after a stream opens when the ledger changed after a recent API answer and the server cannot name the changes: refetch everything. Refetch the summary on `tasks`, and on `hello` after a reconnect. A stream opened with a client token ends when that token is revoked (the server checks it before each event and each keep-alive); the reconnect then gets 401.

### `GET /api/tasks/<id>`: `events[]`

The task detail carries `events`: the task's audit trail, the newest 50, oldest first. Every change of the task writes one event in the same transaction as the change.

```json
"events": [
  { "at": "<iso>", "kind": "created", "actor": "agent:mcp", "details": { "deadline": "<iso>", "provider": "anthropic", "model": "…" } },
  { "at": "<iso>", "kind": "expedited", "actor": "client:Mac menu",
    "details": { "from": { "scheduled_for": "<iso>", "not_before": "<iso>", "deadline": "<iso>" }, "to": { "scheduled_for": "<iso>", "not_before": null, "deadline": "<iso>" } } }
]
```

- `kind`: `created`, `rescheduled`, `postponed`, `expedited` (run now), `cancelled`, `dispatched`, `completed`, `failed`, `attempt_failed` (a failed run the retry policy queued again; the task is `scheduled` again, so it is no outcome), `deferred`, `replied`, `notified` (the Claude Code session that queued the task was told it finished), `result_file` (the tick wrote the task's result file, or could not), `progress` (a line a long `command` run printed while it ran), `session_notice` (the job sweep made a run of a job bound to a Claude Code session a notice for it). Ignore an unknown kind.
- `actor`: `page`, `client:<name>` (the client's registry name), `agent:<host>`, `cli`, `tick`, `telegram`, `openclaw` or `system`.
- `details` keys (snake_case, each optional): `from` / `to` (`scheduled_for`, `not_before`, `deadline`) for `rescheduled`, `postponed` and `expedited`; `preset`; `reason` (`deadline`, `retry`, `quota_sweep`, or a deferral message); `provider`, `model`; `error` (first line); `retry_at`; `batch_id`; `child_task_id` (on `replied`); `parent_task_id`; `series`; `via` (`prompt`, `wait`, `rewake` or `cli`), `session_id` and `completed_at` (on `notified`); `path`, `written`, then `bytes` or `error` (on `result_file`); `line` and `seq` (on `progress`); `reasons` (`failed`, `matched`, `ended`), `wake` and `completed_at` (on `session_notice`); `attempt`, `failure_class` (`timeout`, `exit`, `transient` or `interrupted`), `error` and `retry_at` (on `attempt_failed`); `attempts` and `failure_class` (also `permanent`, `after_command` or `batch_submit_interrupted`) on the `failed` event of a provider-call run; `limits` on `dispatched` (each time limit as `value_s` and `retries` as `value`, with its `source`); `planned_mode` (`fork` or `fresh`: the plan before the run; the receipt's `session` says how it ran) on `created` and `dispatched` of every `claude-code` task, `profile`, `tools` and `cwd` on those of a `claude-code` task with handoff fields, and `cwd` on those of a one-off command.

The detail also carries the attempt fields (from the release after 0.20.0; older servers omit them):

```json
"limits": { "command_timeout": { "value_s": 1800, "source": "default" }, "retries": { "value": 1, "source": "default" }, "retry_delay": { "value_s": 1800, "source": "default" } },
"limits_from": "dispatch",
"attempt": 2,
"retries": 1,
"next_attempt_at": "<iso>",
"command": "./deploy-check.sh"
```

- `limits`: the task's run limits, each time limit as `value_s` (seconds or `"none"`) and `retries` as `value`, with its source (`task`, `setting:<runner>`, `setting` or `default`). `limits_from` is `dispatch` (recorded by its newest run) or `now` (what a run that starts now gets).
- `attempt`: the number of the current or next attempt in this count (a manual retry starts a new count). `retries`: the automatic retries the policy allows, or `null`.
- `next_attempt_at`: while a retry the policy queued waits, when it is planned to start; else `null`.
- `command`: the command of a one-off `command` task, else `null`.

The detail also carries the result texts (`summary_text` and `summary_error` from the release after 0.20.0; older servers omit them):

- `result_text`: the run's output, as the command printed it or the model wrote it, else `null`. It is what `--wake match`, the Result button and `queue show` read.
- `summary_text`: the reply of a command job's LLM step (`--summarize`), written for a person, else `null`.
- `summary_error`: why that step gave no summary (`summarize: …`, or `summarize provider <p> is not configured`), else `null`. The run still completed with its output in `result_text`.

It also carries a command run's files (from the release after 0.22.0; older servers omit them):

- `attachments`: the files the run's command wrote into `TIDEGAP_ATTACH_DIR` that were kept, in order: `{ "index": 1, "name": "funnel.png", "type": "image/png", "bytes": 49152, "expired": false }`. `index` starts at 1 and names the file in the route below. `type` is one of `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `application/pdf`, `text/csv`, `text/plain`, `application/json`, `image/svg+xml`. `expired` is `true` once the file is gone (attachments are kept 30 days). `[]` for a run without files.
- `attachments_skipped`: the files that were not kept, `{ "name": "huge.png", "reason": "over 10 MB" }`. `[]` when none.

The rest of the detail body is not part of this contract.

### `GET /api/tasks/<id>/attachments/<n>`

The bytes of attachment `n` (its `index`). The page token or a `macos` client token, never from an extension origin (403). `n` is a number from 1; an index out of range, an expired file or anything else gives 404, and any method but `GET` gives 405.

- PNG, JPEG, GIF and WebP answer with their own `Content-Type`, for an inline image.
- Every other type answers `application/octet-stream` with `Content-Disposition: attachment; filename*=UTF-8''<name>` (RFC 5987).
- Every answer carries `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox; default-src 'none'`, and no CORS header.

The page fetches the file with its bearer header and shows an image through a `blob:` URL; the page's own policy allows `img-src blob:` for that.

### Other routes

The page's other routes (`GET /api/tasks/<id>` apart from `events`, `GET /api/forecast`, `POST /api/tasks/<id>/reschedule`, `/read`, `/unread`, `GET /api/series/<id>`, `POST /api/dispatcher/start`) take a client token too. They are not part of this contract and can change with the page.

## Jobs

A job runs a prompt, or a command plus an optional LLM step, at the cleanest hour on a cadence. Each run is an ordinary task (`job_id` set), so task routes, events and receipts apply to runs. The server only writes the ledger; `tidegap tick` runs every run. CLI twin: `tidegap jobs`.

| Route | Token | Body | Answer |
|---|---|---|---|
| `GET /api/jobs[?status=active,paused]` | page, client | none | 200 `{"jobs": [Job], "run_limits": {…}}`; `status` is a comma list of `active`, `paused`, `removed`, `ended` (default `active,paused`). `run_limits` maps each runner (`command`, `claude-code`, `anthropic`, `openai`, `gemini`, `ollama`) to the time limits a job that sets none gets now, in the `limits` shape of `Job` |
| `GET /api/jobs/<id>` | page, client | none | 200 `Job` plus `"recent": [Run]` (the newest 5) |
| `GET /api/jobs/<id>/history?limit=20&before=<task_id>` | page, client | none | 200 `{"runs": [Run], "next_before": "<task_id>" \| null}`, newest first; `limit` 1 to 100; pass `next_before` as `before` for the next page |
| `POST /api/jobs/<id>/pause` | page, client | none | 200 `Job`; cancels the pending run |
| `POST /api/jobs/<id>/resume` | page, client | none | 200 `Job`; one run from now, no backlog |
| `POST /api/jobs/<id>/run-now` | page, client | none | 200 `Job`; adds one extra run, due on the next tick; the planned run keeps its time |
| `POST /api/jobs` | page, `macos` | `JobInput` | 201 `Job` |
| `POST /api/jobs/<id>/update` | page, `macos` | partial `JobInput` plus `"revision"` | 200 `Job`; 409 with `"code": "stale_revision"` when `revision` is not the job's current one (checked before the keys are read and again when the change is written) |
| `POST /api/jobs/<id>/remove` | page, `macos` | none | 200 `{"job_id": "…", "status": "removed"}`; history stays |
| `POST /api/jobs/preview` | page, `macos` | `JobInput` schedule fields (`cadence`, `window`, `time_zone`) | 200 `{"guarantee", "first_run": {"earliest", "deadline", "planned_at", "intensity_g_per_kwh"}}`; nothing is written. `planned_at` and `intensity_g_per_kwh` are `null` when the forecast fails |
| `GET /api/jobs/secrets` | page, `macos` | none | 200 `{"names": ["IMAP_PASSWORD"]}`; names only. 409 `guarded_folder` on macOS when `~/.config/tidegap/job-secrets.json` lies in or links into a guarded folder (see Routes for the page and the Mac app) |

`Job`:

```json
{
  "job_id": "job-3f9a1c2e", "title": "Mail triage", "status": "active", "revision": 4,
  "cadence": { "kind": "daily" }, "window": { "start": "00:00", "end": "08:00" }, "time_zone": "Europe/Berlin",
  "guarantee": "runs every day between 00:00 and 08:00",
  "runner": "command",
  "command": "himalaya envelope list --page-size 50 --output json",
  "prompt": "Read the JSON. Say which messages need a reply today and why.",
  "provider": "claude-code", "model": null, "tools": "none", "cwd": "~", "secrets": ["IMAP_PASSWORD"], "missing_secrets": [],
  "caps": { "command_timeout_s": 1800, "llm_timeout_s": 1800, "retries": 1, "retry_delay_s": 1800, "max_budget_usd": 1.0, "output_cap_bytes": 10485760 },
  "caps_set": [],
  "limits": { "command_timeout": { "value_s": 1800, "source": "default" }, "llm_timeout": { "value_s": 1800, "source": "default" }, "retries": { "value": 1, "source": "default" }, "retry_delay": { "value_s": 1800, "source": "default" } },
  "notify": "every_run",
  "next_run": { "task_id": "job-3f9a1c2e~4", "status": "scheduled", "earliest": "2026-10-23T22:00:00.000Z", "deadline": "2026-10-24T06:00:00.000Z",
                "scheduled_for": "2026-10-24T01:00:00.000Z", "intensity_g_per_kwh": null, "via_batch": false,
                "started_at": null, "deferred_until": null },
  "last_run": { "task_id": "job-3f9a1c2e~3", "outcome": "ok", "started_at": "2026-10-23T01:12:00.000Z",
                "completed_at": "2026-10-23T01:13:05.000Z", "late": false, "preview": "3 messages need a reply; invoice from Hetzner due Monday" },
  "consecutive_failures": 0, "pause_reason": null,
  "ends": { "until": "2026-11-17", "runs_left": null }, "ended_at": null, "end_reason": null, "wake": null, "origin_host": "page",
  "created_at": "2026-10-20T09:00:00.000Z", "updated_at": "2026-10-23T01:13:06.000Z",
  "actions": { "edit": true, "pause": true, "resume": false, "run_now": true, "remove": true }
}
```

- `status`: `active`, `paused`, `removed` or `ended` (the job reached its end date or ran its runs; it keeps its history, and only `remove` applies). `cadence.kind`: `daily`, `weekdays`, `weekly` (with `days`, e.g. `["mon", "thu"]`) or `hours` (with `every`, 2 to 168). `window` (local `HH:MM`, may cross midnight) only with `daily`, `weekdays` or `weekly`; `null` when none.
- `guarantee` is the schedule in words: `runs every day between 00:00 and 08:00`, or `runs at least every 24 h, never sooner than 12 h after the last run` without a window.
- `runner`: `prompt` (`prompt`, `provider`, `model`, `tools`: `none`, `files` or `web`) or `command` (`command` runs with `/bin/sh -c`; `prompt`, `provider` and `model` are its optional LLM step, which has no tools; `null` when absent; `tools` is always `none`).
- `caps` are the values the next run gets: each time limit in seconds, or `"none"` for no limit, and `null` for a limit the job's runs do not have (a prompt job runs no command; a command job without an LLM step calls no model); `retries` (0 to 10) and `retry_delay_s`, the retry policy of each slot (retry k waits the delay times 2^(k−1)). `caps_set` lists the run-limit keys the job sets itself; the others follow the run-limit settings at each run (`tidegap limits`). `limits` gives each time limit and the retry policy the next run gets with its source: `task` (the job's own), `setting:<runner>`, `setting` or `default`. The retries of a slot are runs `<id>r`, `<id>r2`, and on.
- `secrets` are names of job secrets the command gets as environment variables. `missing_secrets` lists the ones the secrets file lacks; it is empty when the file could not be read, and `GET /api/jobs` then carries `secrets_guarded`, the `guarded_folder` sentence (only the list carries it; a job's own answer has the empty list). Values are never in an answer; they are set with `tidegap jobs secrets set <NAME>` only.
- `next_run` is the run that comes first, `null` when there is none (a paused or removed job): a `running` or `submitted` run, else the one due first of the planned run and an extra run that Run now added. An extra run's id ends in `x` (`job-3f9a1c2e~4x`, its retries `~4xr`, `~4xr2`); it does not move the planned run. `status` is `queued`, `scheduled`, `running` or `submitted`; `scheduled_for` is the planned hour, `null` until planned. `started_at` is when a `running` or `submitted` run was dispatched (its last `dispatched` event), else `null`. `deferred_until` is when a `queued` or `scheduled` run that waits for a usage limit may try again (the `retry_at` of its newest `deferred` event while that is in the future, no dispatch came after it and the run still waits for it; Run now clears it), else `null`.
- `last_run` is the newest run that ran, planned or extra (`outcome`: `ok` or `failed`), `null` before the first one. A cancelled or skipped run is never `last_run`. `started_at` is that run's own dispatch. `late` is `true` when the run finished after its deadline; it names no cause. `preview` is at most 300 characters, default-redacted, `null` for a run that redacts its receipt. It is the run's summary on one line when its LLM step wrote one, else its output (or a failed run's first error line).
- `pause_reason`: `manual`, or `auto: <first error line>` after three failed runs in a row (the job then sends one `task_failed` notice on the channels).
- `notify`: `every_run`, `failures` or `summary` (results only in the daily summary).
- `ends` is the job's end condition, `null` for a job with none: `until` is the end date as given (`YYYY-MM-DD`, the last local day in `time_zone` a run may start, or an ISO instant a run must start before), `runs_left` the runs before the job ends (a retry is part of its run; a skipped run and an extra run from Run now do not count); either is `null` when not set. `ended_at` and `end_reason` (`until` or `count`) are set on an ended job, else `null`. An ended job sends one notice on the channels, whatever `notify` says, in place of its last run's own.
- `wake` is `null` for a job bound to no session, else `{"on": "failures" | "match", "pattern": "^ALERT" | null, "session_id": "…"}`: the Claude Code session the job wakes, on a run that failed for good (`failures`) or on a completed run whose output matches `pattern` (`match`). Only the CLI (`tidegap jobs add|edit --wake`) and MCP `schedule_task` set it, from inside that session; `wake` is no `JobInput` key, and a page edit keeps it.
- `actions` say which buttons to show, for this caller: `edit` and `remove` are `false` for an extension token or any token from an extension origin; `run_now` is `false` while a run is running, or while one is due or starts within 5 minutes; on an ended job every action but `remove` is `false`.
- `states=1` on `GET /api/jobs` and `GET /api/jobs/<id>` (from the release after 0.32.0) adds `action_states` after every other field of each `Job`, in the shape of "Action states" above, with the keys of `actions`: `edit` and `remove` only for a caller that may author jobs; `pause` on an active job, `resume` on a paused one; `run_now` on an active job (`A run is running now`, `A run already starts at 14:35, within 5 minutes.`, `A secret is missing`, `Claude limit until 16:30` when it may not) and on a paused one (`Resume it first`); `remove` carries `confirm` with what the removal does: its queued and scheduled runs are cancelled, a running one finishes, its finished runs stay. A job whose stored template does not parse (`pause_reason` `corrupt template`) has only `remove`. A removed job has none. Without `states=1` the answer is the one before. After `action_states` come `group` (`needs_you`, `running`, `planned`, `paused` or `ended`, the Jobs list's group by the rule of `GET /api/view/jobs`) and `status_line`, the job's one line for a menu or a popup in the caller's `tz`: `2 runs failed · next Mon 05:00` (a run with no hour planned yet names its window's start, in the job's zone with its short name when that is not the caller's; inside its window `now until 06:00`), `paused after 3 failures`, `paused`, `running since 14:02`, `retry 14:42`, `Claude limit until 16:30`, `MAIL_PASSWORD is not set`, `waits for the next chance`, `next 02:00 · last ok 03:00`, `ended 30 Nov`.

`Run`: `{"task_id", "status", "scheduled_for", "started_at", "completed_at", "receipt_id", "carbon_g", "via_batch", "late", "error", "preview"}`. `late` follows the `last_run.late` rule (`false` for a run that has not finished). `receipt_id` is the id `tidegap verify` takes (the run's task id), `null` without a receipt. `error` and `preview` follow the `last_run.preview` rule.

New keys may be added to `Job` and `Run`; a client ignores keys it does not know.

`JobInput`: the snake_case keys of `Job` that a caller sets: `title`, `cadence`, `window`, `time_zone` (IANA; default the server's zone), `runner`, `prompt`, `command`, `provider` (default `claude-code`), `model`, `tools`, `cwd` (default `~`), `secrets`, `caps` (any of the six keys; `command_timeout_s` and `llm_timeout_s` take seconds from 1 to 604800 or `"none"`, and `0` gets 400 with a sentence that names `none`; `retries` takes 0 to 10 and `retry_delay_s` seconds from 1 to 604800; `null` removes the job's own value so the setting applies, and puts a budget or output cap back to its default; a create stores only the keys it sends), `notify` (default `every_run`), `until` (`YYYY-MM-DD` or an ISO instant with `Z` or an offset; a day before today in the job's zone or a past instant gets 400) and `count` (runs from now, 1 to 1000). `title`, `cadence`, `runner` and the runner's text (`prompt` or `command`) are required on create. An update sends only the keys it changes plus `revision`; `window: null` removes the window, `until: null` and `count: null` remove the end, an end the next run would start at or after ends the job at once, and a changed `runner` starts the template from the keys given. Any other key gets 400.

Errors: 400 for an invalid input, with the rule (`every N hours needs a whole N from 2 to 168`); 403 for an extension on an authoring route; 404 for an unknown id; 405 for a wrong method; 409 when the job's state refuses the action (`job is paused`, `job is already paused`, `job is not paused`, `an occurrence is already running`, `a run is already starting at 10:00 (job-3f9a1c2e~4)`, `job was removed`) or the revision is stale (`{"error": "job changed meanwhile (revision N); reload it and try again", "code": "stale_revision"}`: re-read the job and apply the edit to it; key on `code`, not the sentence); 413, 415 as for every body route; 429 over 60 job writes per minute per token (create, update, remove, pause, resume and run now count; an extension token's pause, resume and run now count too), or over 20 previews per minute per token (a preview reads a live forecast, so it has its own limit; a form should debounce it).

## Agent-facing routes

### `POST /api/tasks`

Creates a task. Agents create tasks (MCP `schedule_task`, `tidegap` CLI); this route stays for the page token, tests and scripts. **A client token gets 403.**

`Content-Type: application/json`, a body of at most 64 KiB, strict keys:

| Key | Required | Rule |
|---|---|---|
| `prompt` | yes | 1 to 32 000 characters, not blank |
| `deadline` | no | ISO-8601 instant in the future; default now + 24 h |
| `title` | no | at most 200 characters |
| `provider` | no | `anthropic` (default), `openai`, `gemini`, `ollama` |
| `model` | no | 1 to 200 characters; default `TIDEGAP_DEFAULT_MODEL` for Anthropic, else the provider's default model |
| `llm_timeout_s` | no | the task's LLM time limit: seconds from 1 to 604 800 (7 days), or `"none"`; `0` is refused with a sentence that names `none`; `null` or absent follows the settings. Not applied if the task runs through the provider Batch API (`anthropic` or `openai` with a deadline over 24 h away): a Batch run has no time limit |
| `retries` | no | automatic retries, 0 to 10; `null` or absent follows the settings |
| `retry_delay_s` | no | seconds from 1 to 604 800; `null` or absent follows the settings |

Answer: 201 with the task's list item. The new id goes to the event stream. The server schedules the task and never dispatches it; `tidegap tick` runs it.

## Views for the page

`GET /api/view/<name>` (from the release after 0.32.0): answers that carry what the page draws, ready to draw, so the page counts, sorts and words nothing itself. The page token and a `macos` client token without an extension origin may read every view; an extension token (or any token from an extension origin) only `words`, and gets 403 on every other known view. An unknown view is 404, any method but GET 405.

- `tz`: the IANA time zone the page runs in. Every time in an answer is written in it, with 24-hour times; an unknown zone or none takes the server's.
- `version`: each answer that reads the ledger carries the ledger's change count it was read at.
- `as_of`: every 200 answer ends with the time it was made, in `tz` (`14:31`), for "As of 14:31" and "lost its link at 14:31"; a page shows the last one it received and formats no time itself.

| View | Answer |
|---|---|
| `words` | `{"version": "<12 hex>", "words": {…}}`: every fixed label the page shows, keyed by group (`nav`, `status`, `states`, `agenda`, `tags`, `acts`, `pane`, `move`, `shortcuts`, `held`, `events`, `jobs`, `form`, `settings`, `loading`). `shortcuts.lines` holds the dialog's lines per column (`moveAround`, `selectedTask`), each a list of parts in order, `{"key": "⇧C"}` drawn as a key cap and `{"text": " Stop series…"}` as words, beside the flat words of the same lines. `events` is the "N new events" pill: `one` (`1 new event`), `many` (`{n} new events`, the number goes in for `{n}`) up to `max` (`99`), `more` (`99+ new events`) past it, and `show`, its button. `held` words a Cancel or Move held for its 5 seconds: the row's tag (`cancelling` `Cancelling…`, `moving` `Moving…`), its count (`undoIn` `Undo in {n} s`) and the count beside the toast's Undo (`left` `{n} s`), the whole seconds left put in for `{n}`. A page may put a number into a server sentence's `{n}`; it never counts or words one itself. `loading.failed` has the heading of a failed load per view (`agenda`, `journal`, `jobs`, `timeline`, `settings`, `task`, `job`: `Could not load finished tasks.`), with `loading.answeredError` and `loading.noAnswer` for the line under it. `version` changes whenever a word does; read the list once and cache it by version |
| `needs-you` | `{"version", "tz", "count", "failed", "late", "new_results", "readiness_line", "failed_groups", "failed_more", "failed_more_line", "late_groups", "jobs_need_you"}`: the counts of `/api/summary`'s `needs_you`; `readiness_line` the sentence of the first readiness problem, or `null`; `failed_groups` the newest 100 unread failures merged by the first line of their error (`{cause, count, task_ids, title, line}`, the newest first; `line` is `Same cause · 3 failed` or `null`); `failed_more` the unread failures past those 100 (`failed` stays the exact count) and `failed_more_line` its sentence (`30 older failures are not listed here.`) or `null`; `late_groups` the late tasks by cause (`{cause, count, task_ids, line}`, `cause` one of `cannot_run`, `waits_for`, `asleep`, `not_started`, in that order). `jobs_need_you` is the count beside Jobs in the sidebar: the active and paused jobs the Jobs list puts under Needs you, by the same rule; it reads only the jobs that may need you (one statement, no row while every job is healthy) |
| `status` | "Will tasks run?" `{"version", "tz", "state", "tone", "title", "line", "banner", "dialog", "can_open_settings", "install", "timeline_hint"}`. `timeline_hint` is the Timeline's word in the sidebar: `clean now` while the hour under way is in a clean run, else the cleanest forecast hour ahead (`cleanest 03:00` within a day, `cleanest Mon 04:00` beyond); `null` without a forecast or on a sample curve (a sample is never shown as a measurement). It reads the server's forecast cache the Agenda and the Timeline share (no second feed call) and changes with the 60 s refetch. `state` is `run`, `may_not_run` (only some tasks are stopped, or may be: a missing runner, a late check, a long run), `will_not_run` (nothing starts: the background service is off) or `unknown` (the readiness read failed); `tone` `ok`, `attention` or `warn`; `title` and `line` the sidebar status (`Tasks will not run` · `Background service is off`). `banner` is `null` while tasks run, else `{title, body, fixes, why}`. `dialog` is `{title, line, problems, notes, details_title, details}`: `problems[]` in fix order, each `{code, tone, text, hint, fixes}` (`tone` `danger` when nothing starts until it is fixed: the background service is off; `warn` when it stops some tasks or may: a missing runner, a late check, a long run); a fix is `{kind, label}` with `kind` `start` (`POST /api/dispatcher/start`), `install` (`POST /api/service/install`), `open_task` or `cancel_task` (with `task_id`; `cancel_task` also carries `confirm`, the held task's own Cancel question, in the shape of "Action states"), each button with `state` (`{allowed: true}` or `{allowed: false, reason}`), or `copy` with `value` and an optional `lead` line. A fix the server cannot offer is absent (no `install` on Windows). `details[]` are `{label, value, copy?}` (the last check, how often, started from this page, the log and data files). `can_open_settings` says whether this caller may open Settings (the page hides the link until it knows). `install` is the outcome of the last "Start it with the Mac" on this server, `{state: running\|done\|failed, line, command?}`, or `null`. The words never name an internal part; `readiness.line` in `/api/summary` and `/api/status` is unchanged |
| `agenda` | The Agenda, ready to draw: `{"version", "tz", "generated_at", "title", "sub", "dense", "needs_you", "strip", "filter", "jumps", "groups", "jobs_line", "empty"}`. `sub` is `23 waiting · next run 15:00` (waiting counts queued, planned and provider-batch tasks, late ones included; the next run is the first planned time after now), `23 waiting · none can start` while the background service is off, or `Nothing waiting`. `dense` is `true` from 30 tasks in all (needs you, running, waiting; the `agenda` mockup is drawn open, `agenda-many` dense): jump chips, sub-heads, Running and every day but Today folded. `needs_you` is `{count, failed, late, new_results}`, the counts of `/api/summary`'s `needs_you` and the needs-you view, from the same reader. `strip` is `{region, lead, text, ribbon, ribbon_label, link, sample}`: `Grid FR` · `clean now until 17:00`, `ribbon` the forecast hours ahead (at most 72: `{at, band, now, label}`), `sample` the sentence of a sample curve or `null`. `filter` is `{query, open, placeholder, line}` (`?q=` filters by title, job or runner; `line` says how many match and, when a bound was reached, what was searched: `Searched only the newest 100 failures, the newest 1,000 new results and the waiting tasks planned before Mon 14 Dec 08:00.`). `strip` and `filter` are `null` on the empty Agenda. `jumps` are `{group, label, count}` (empty unless `dense`). `groups` come in this order: `needs_you`, `running`, one `day:<YYYY-MM-DD>` for each of the next 7 days with tasks, `later`. A group is `{id, kind, title, sub, count, cleanest, line, folded, expand, acts, sections}`: `cleanest` is `{text: "cleanest 15:00", band}` or `{text: "forecast not available yet", band: null}` (days and Later only); a day the forecast covers only in part says where its forecast ends: `cleanest 03:00 · forecast until 17:00` (the Timeline's day lines use the same words); `line` `null` in every group (the status banner says what stops tasks; `needs_you` is drawn only with something in it); `expand` the show act of a folded group; `acts` its group acts. `needs_you` adds `cut_lines`, where entry `i` is the line under its list when only its first `i` items are drawn (`2 more need you`), `null` when nothing is left out. Today and Tomorrow are open (Today only when `dense`), by date. `sections` are `{id, title, items, more, note}` (`needs_you` has `failed`, `results`, `late`, titled `Failed · 5` when `dense`; the others one untitled section; `note` a sentence that opens nothing, as `30 older failures are not listed here.`). New results show 3, or 2 when `dense`. An item is a task row `{kind: "task", task_id, status, state, time, title, line, tags, band, meta, unread, job_id, acts, action_states, action_note}` (the row menu is not on the row: `GET /api/view/task/<id>?menu=1` answers it when it opens; a waiting row planned ahead has `line` `cleanest hour before today 23:59`, none for a picked time, a reply or a `command` task) (`acts` are the row's two or three buttons, each `{key, label, state}`; `key` is an `action_states` key, `dismiss`, `open_task` with `task_id`, or `open_job` with `job_id` on a failed job run; a waiting task without a planned time has `time` `""` and `line` `not planned yet`), a series' next run `{kind: "projected", task_id, time, title, tags, meta}`, or a bucket `{kind: "bucket", group, time, title, line, tags, band, count, acts}` (an hour with 3 or more tasks: `10 tasks at 21:00`, `7 tasks from 15:00 to 15:50`, `3 tasks start within 5 minutes`, `3 tasks not planned yet`; failures with one cause: `Same cause · 3 failed`; late tasks with one cause). An act is a button `{key, label, state}`, a show act `{key: "show", label, group, cursor}` or a group act `{key: "bulk", label, state, bulk: {act, group, ids}}`. `more` is `{label, group, cursor, count, line}` (`Show 1 more today`, `Show 4 more failures`: `count` counts tasks; `line` `showing 4 of 31`). `jobs_line` is `{text, link}` or `null` (`Jobs: 4 active, 1 paused, 2 ended · next Nightly report at Sun 02:00`, or `Jobs: 12 · 4 need you (1 paused after 3 failures)` with the count of the Jobs list's Needs you; its jobs are the Jobs list's, ended ones too, so its count is the Jobs header's); `empty` the fresh-install steps, or `null`. `?group=<id>[&cursor=<c>]` answers one page of a group: `{"version", "tz", "group", "items", "more"}`, at most 50 items, `more` `{cursor}` or `null`; a cursor is opaque. Days, hours and results page by the last row shown, so a cursor stays exact while tasks are added; `failed`, `late` and `running` page by position in their bounded lists. Group ids: `needs_you` has no pages; `failed`, `failed:<key>`, `results`, `late`, `late:<cause>`, `running`, `day:<date>`, `later`, `hour:<date>T<HH>`, `hour:<date>Tsoon`, `hour:<date>Tunplanned`. 400 for an unknown group or a bad cursor. Reads: the due rows (as `needs-you`), one count per planned time of the other waiting rows, the waiting rows in another time form or without a planned time (none from a current writer), the pending run of each active job, and only the rows it shows |
| `journal` | The Journal, ready to draw: `{"version", "tz", "generated_at", "title", "sub", "total", "new_results", "matches", "acts", "search", "filters", "clear", "groups", "end", "jump", "empty", "no_match"}`: every finished task (completed, failed, cancelled), newest finish first. `sub` is `20,412 finished · 11 new` (`new` counts unread completed tasks, the sidebar's new results), `4 matches in 20,412 finished tasks` with a search or a filter, `0 matches in 20,412`, or `Nothing finished yet`. `acts` holds Mark all read, a group act `{key: "bulk", label, state, bulk: {act: "read", group: "results", ids}}` for `POST /api/view/bulk` (the newest 200 unread completed tasks; `Mark the newest 200 read` past them; grey with `No new results.` when there are none). Parameters: `q` (a search, at most 200 characters), `status` (`completed`, `failed`, `cancelled`), `job` (a job id), `date` (`today`, `yesterday`, `7d`, `30d`) or `from` and `to` (days, `YYYY-MM-DD`, both included), `runner` (`anthropic`, `openai`, `gemini`, `ollama`, `claude-code`, `command`), `new=1` (unread completed only), `limit` (1 to 1,000, default 1,000), and `cursor` (from `end.more`) or `jump` (a day). `search` is `{query, placeholder, line}`: a search finds the text as written (A to Z in either case; `%`, `_` and quotes are plain characters) in titles, prompts and job names first, then in results and errors to fill the rest; `line` says so (no full-text index). `filters` are `{key, label, value, on, options}` for `status`, `job`, `date` (adds `between` `{label: "Or between", from, to}` for the pickers), `runner` and `new` (`Status: All`, `Job: Inbox summary – work`, `Date: Last 7 days`, `Date: 28 Nov to 5 Dec`, `Runner: Any`, `New only`); `clear` is `{label: "Clear filters"}` or `null`. `groups` are days in the caller's zone, `{id: "day:<YYYY-MM-DD>", title, sub, count, items}`: `Today` with `Sat 5 Dec · 14`, `Yesterday` with `Fri 4 Dec · 41`, else the date with the count; `count` is the day's exact count under the filters even when a page holds only part of it; rows without a readable finish time come last under `Date unknown`. An item is `{kind: "task", task_id, status, state, time, title, line, tags, band, meta, unread, job_id}` with `marks` `{title, line}` (`[start, end)` ranges of the search text) under a search: `line` is the first line of the result (a command job's summary), the plain failure sentence, or `null`; for a match only in the result it is the words around the match (`…and the inbox summary job missed Friday`). `tags` `Failed`, `Cancelled`, `Job run`; `band` the receipt's; `meta` the receipt's grams (`0.4 g`; `0.4 g · sample data` on a sample curve), the runner of a failure, or `nothing ran`. Rows carry no acts: the pane answers them. `end` is `null` without rows, else `{line, more, jump}`: `Showing the newest 1,000 of 20,412 finished tasks.` with `more` `{label: "Load 1,000 older", cursor}` and `jump` `{label: "Jump to a date…"}` (no jump under a search), or `That is all 4 matches. Search covered all 20,412 finished tasks.` at the end. `jump` is `{day, date, line}` after `?jump=`: the page starts at the end of that day; `line` is `No task finished on Wed 2 Dec. The list starts with the tasks before it.` or `null`. `empty` (no finished task) is `{title, body, action}` with `action` `{key: "agenda", label: "3 tasks wait in the Agenda"}`; `no_match` is `{title: "No task matches these filters.", body, action: {key: "clear", label: "Clear filters"}}` (`Nothing failed with “invoice larch” in its title, prompt, job or result. Search covers all finished tasks.`). A cursor stays exact while tasks finish: pages go by the last row shown. 400 for a bad parameter or cursor. Reads: the jobs (for the job filter and job names), the page's rows (at most `limit` plus one) from the rows whose finish time is in both cores' form, the finished rows without a finish time or in another form (none from a current writer), one statement for every count, and the ids of Mark all read |
| `timeline` | The Timeline, ready to draw: `{"version", "tz", "generated_at", "title", "sub", "source", "sample", "chart", "chart_line", "legend", "list"}`. `sub` is `France (FR) · grams of CO₂e per kWh · next 72 hours` (fewer hours when the forecast holds fewer). `source` is `Source: ENTSO-E, live · updated 14:00`, or `null` on a sample curve, when `sample` is `{title: "Sample curve: synthetic, not a measurement.", body}`. `chart` is `null` without a forecast (`chart_line` `Forecast unavailable. The list below is still current.`), else `{aria, scale, days, ticks, bands, curve, now, deadlines, markers, empty_line}` with every position between 0 and 1 (`x` from the first forecast hour to the end of the last, `y` from the top of the scale to 0 g): `scale` `{y, label}` (`0`, `100`, `200`), `days` `{x, label: "Sun 6 Dec", cleanest, band}` at each midnight (`cleanest` as the Agenda's day header), `ticks` `{x, label}` (the first hour after now, then `00:00` and `12:00`), `bands` `{x0, x1, band, word}` runs behind the curve, `curve` `{x, y}`, `now` `{x, label: "Now 14:32"}`, `deadlines` `{x, count, aria}` (`2 tasks must finish by Sun 08:00`), `markers` one per hour with waiting tasks `{id, x, y, count, label, hollow, band, aria, selected}` (`label` the count from 2; `hollow` for the tasks that start within 5 minutes, drawn at now; `selected` `selected: Sun 03:00 · 6 tasks`; `id` `hour:<date>T<HH>`, the same as the list rows' `marker`), `empty_line` `No tasks in the next 72 hours.` or `null`. `legend` is `{bands: [{band, word}], note}`. `list` is `{title: "Waiting, by run time", count, count_text, items, more, empty}`: items in run order, each an Agenda task row with `marker` (its hour's marker id, `null` without a planned time) and `time` with its day beyond today (`Sun 03:00`), its `line` saying why its hour was picked; an hour of 3 or more shows 2 and `{kind: "more", label: "Show 4 more at Sun 03:00", group, marker, count}`; at most 50 items, `more` `{label: "Show 30 more", cursor, count}` or `null`; `empty` `No waiting tasks.` or `null`. `?cursor=<c>` answers the next page and `?hour=hour:<key>[&cursor=]` the tasks of one hour: `{"version", "tz", "items", "more"}`. 400 for a bad hour or cursor. Reads: the due rows (as `needs-you`), one count per planned time of the other waiting rows (the markers), one count per deadline of the waiting rows (the ticks), the waiting rows in another time form or without a planned time, the active and paused jobs, and only the rows it shows |
| `usage` | The Claude limit control and its panel, from `/api/usage`: `{"tz", "control", "panel"}`. `control` is `{state, title, short, line, action, pct, tone}` (`Claude 5h · 72%` · `Resets 16:30`; `short` the narrow bar's label, `Claude 72%`, `Claude 72% · old`, `Claude ?`, or `Claude` without a current percent; `state` `ok`, `old`, `setup`, `unknown` or `reset`; `tone` `ok`, `amber` from 85 %, `red` from 95 %, `old` or `none`), or `null` when limit reads are off. `panel` is `{title, note, claude, codex, show_spend, spend, setup, other_way}`; `claude` and `codex` carry `{sub, windows: [{label, pct, text, resets, tone}], message}`. `?spend=1` adds `spend` (the spend table: `{title, sub, header, groups, note}`; a log scan of a few seconds: ask on a click only). `?setup=1` adds `setup` when the reading is missing or an old status line reading: what Connect Claude Code does for the current statusLine state (`{state, text, hint, action, after, command, connected, failed}`); without it the server never reads Claude Code's settings file. A server without a usage source answers `{"tz", "control": null, "panel": null}`; a failed read is a `control` that says so, never a 5xx |
| `jobs` | The Jobs list: `{"version", "tz", "generated_at", "title", "sub", "need_you", "dense", "columns", "new_job", "filter", "states", "sort_line", "groups", "none_line", "empty"}`. `sub` is `12 jobs · 4 need you`. One rule groups each job: `needs_you` (a failing job, `2 runs in a row failed: “…”. One more failure pauses the job.`; a job that paused itself, `Paused itself after 3 failed runs in a row: …`; a missing secret with `copy` `tidegap jobs secrets set NAME`; held by the Claude limit; a stored template that does not parse), `running` (a run runs or sits in a provider batch), `planned` (a planned run, a retry planned, a run late because the computer was off or asleep or tasks cannot run), `paused` (paused by you), `ended`; Needs you in the order just given, then each group by next run, then title (by Unicode code point, the same in every locale), then id. Without `dense` paused and ended share `paused_and_ended`. `dense` is `true` from 30 jobs: `columns` add Repeats, `states` are the state buttons `{key, label, count, selected}` (`All 200 · Needs you 6 · …`; `?state=<group>` keeps one group; when that group has no job, `groups` is empty and `none_line` says so, `No job is running.`, else `none_line` is `null`), and only Needs you opens; a closed group has `expand` `{label: "Show 171", group}`. Each group is `{id, title, count, line, open, expand, rows, more}`, its rows 50 at a time: `?group=<id>&cursor=<c>` answers `{version, tz, group, rows, more}`. A cursor is opaque: it names the last row shown, so a job whose next run moves between two pages makes no other job skip a page; 400 for a bad cursor. `?q=` filters by title, what the job runs and where (`Claude Code · work-inbox`, `Command · triage.sh`), never the command line; `filter.line` is `14 match` and each group's `line` `2 of 6 match`. A row is `{job_id, title, state, group, runs, schedule, schedule_short, badge, about, line, short, next, last, action_states, run_now_toast}`: `schedule` `Every weekday, 05:00–07:00` (the job's zone after the times when it is not the caller's) and `schedule_short` the same in the dense list's Repeats column (`Weekdays, 05:00–07:00`; the one word list, only the weekday form is shorter), `badge` `3 runs left`, `about` the second line without a problem (`Every day · ends after 14 Dec`, `… · on a failure it wakes Claude Code session 5e55a0b1 (set from Claude Code)`, `… · last said: “…”`), `line` the problem or state line in the shape of a readiness problem, `{text, tone, hint, copy}` (`text` what is so, `hint` what happens next or what to do, drawn after it, `copy` a command to copy; `hint` and `copy` `null` when none), or `null`, `short` the dense list's state word (`paused itself`, `secret not set`), `next` `{text, sub, band}` (`Mon 03:00` with its forecast band; a window with no hour planned yet in the job's zone, its day too, with the zone's short name when it is not the caller's: `Mon, 05:00–07:00` · `hour picked when the forecast covers it`, inside the window `now until 06:00`; `running since 14:02` · `30 min`, `after 16:30`, `retry 14:42`, `next chance`, `none while paused`, `ended`), `last` `{text, tone}` (`ok today 05:02 · 2.1 g`, `failed today 05:12`, `no runs yet`), `action_states` as on `/api/jobs?states=1` (Remove only on an ended or broken row; the pane has it), `run_now_toast` the toast after Run now. `empty` (no jobs) is `{title, text, new_job, templates: [{id, title, line}], ask}`; open a template with `GET /api/view/job-form?template=<id>`. No answer of this view carries a command line |
| `job/<id>` | The job pane: `{"version", "tz", "job_id", "title", "state", "group", "line", "guarantee", "facts", "prompt", "command", "action_states", "run_now_toast", "runs"}`. `state`, `group` and `line` as on a Jobs row; `action_states` as on a row, with Remove (its `confirm` asks: it cannot be undone; Pause, Resume and Run now ask nothing). `guarantee` is one sentence (`Runs every weekday between 00:00 and 08:00, at the cleanest hour.`); `facts` `[{label, value}]` (Repeats, Next run, Runs on, Folder, Tell me); `command` is `{text, note}` only for a caller that may edit jobs, cut to 4,000 characters, else `null`. `runs` is `{title, count, live, empty, items, more}`: `title` `Runs · 214 · 38.4 g CO₂e in all`: a run is one occurrence of the job that finished (completed, failed or cancelled), its retries are attempts of it, not runs; the grams are those of every attempt; the same count as an ended row's line and Remove's question, `live` the planned or running run `{task_id, label, text, sub, band}`, `empty` `No runs yet. The first run is planned Mon 03:00.`, `items` the newest 20 by the time they show, their finish, `{task_id, outcome, tone, when, grams, receipt, said, note}` (`when` `today 03:00`, `Fri 07:10`, `2 Dec 01:00`; `outcome` `ok`, `ok, late`, `failed`, `cancelled`; `note` the retries of the run, `retried 02:30 ✓`, `retried 2 times, 03:00, failed again`, `retry planned 05:42`, or `Ran late: …`; `grams` of all its attempts), `more` `{label: "Show 20 older", line: "209 older runs", cursor}`; `?cursor=<c>` answers `{version, tz, job_id, runs: {items, more}}`. A removed job answers with `state` `removed` and no acts; an unknown id is 404 `{error, text: "This job does not exist any more."}` |
| `job-form` | The job form before anything is typed: `{"version", "tz", "hints", "title", "job_id", "revision", "values", "read_only", "zone", "limits_line", "templates", "save"}` for a new job (`?template=<id>` fills `values` from a template), plus `guarantee` and `conflict` (`{title, body, action, save_off}`) for `?job=<id>`. `values` holds only keys `POST /api/jobs` takes, so the form saves what it was given; `caps_set` (for `?job=<id>`) names the limits the job sets itself. `read_only` is `null` or `{line, remove?}`: an ended job (`This job ended 30 Nov: its runs are done. An ended job cannot be edited.`, with Remove), a removed one, or a caller that may not edit jobs (its `values.command` is `null`). `zone` is `{value, label}` (`Paris (CET) · this Mac`); `limits_line` `Limits: from Settings · 30 min, 1 retry after 30 min`. 404 `{error, text}` for an unknown job |
| `settings` | Settings (from the release after 0.32.0): `{"title", "nav", "general", "region", "limits"}`. `nav` is the section list in order, each `{id, label, hint, tone, aria}`: `general` (`System theme`), `region` (the zone code), `limits` (`defaults` or `2 set here`), `notifications` (the number of channels that need the person with `tone: "danger"`, else the number connected; from stored settings only: opening Settings never asks Telegram), `extension` (the number of connected extensions). `general` is `{title, intro, appearance, version, this_page, help, what_is_where}`; `appearance` is the `GET /api/settings/appearance` answer with its `label`. `region` is `{title, state, zone, answer, pills, line, notes, details, change, use_auto, search}`: `state` `automatic`, `approximate`, `fallback`, `set_here`, `set_at_start` (`--region`) or `set_by_key_file` (`TIDEGAP_DEFAULT_REGION`); `answer` `France (FR)`; `pills` `[{text, tone}]` (`Automatic`, `Set here`, `Set at start`, and `Sample curve` while the data is not live); `line` where it came from and whether the data is live; `notes` `[{text, tone, link}]` (locked, approximate with "Request your region", the sample curve with "How to add the key"); `details` the start option or the key name under Details, or `null`; `change` and `use_auto` carry an action state (`Locked by the start option`). `search` is the list under Change region for `q` (up to 64 characters): `{label, placeholder, query, auto, items, no_match, note}`, ranked on the server (an exact code first, then a code or name that starts with `q`, then the rest in catalog order); each item `{value, label, detail, current, use, done}` (`Use Poland (PL)`; `done` the sentence once stored), stored with `POST /api/settings/region {"zone": value}`; `no_match` `No grid zone matches “Atlantis”. …`. `limits` is `{title, intro, columns, rows, ignored, set_here}`: rows `All runners`, then one per runner, model runners whose cells read alike merged (`OpenAI, Gemini, Ollama`); each cell `{applies, setting, value, source, label, editable, editor}` (`30 min` · `default`, `all runners` or `set here`; a limit that does not apply is `{applies: false, value: "—", source: "does not apply"}`; an all-runners default that differs per runner names each, grouped as the CLI's help groups them: `Claude Code 30 min · Anthropic, OpenAI, Gemini, Ollama 10 min`); `editor` `{title, hint, draft, no_limit, use_default, cancel, save, write, done}`, where `write` is the body to send to `POST /api/view/limits` with the typed text. A config file in a folder macOS guards gives `region` and `limits` as `{"blocked": "<sentence>"}`; a server without settings routes gives `null` |
| `channels` | Settings › Notifications (from the release after 0.32.0): `{"title", "intro", "digest", "channels", "desktop"}`. `digest` `{label, at, line, save, done}` (`for channels with “Daily summary” on · last sent today 09:00` or `Not sent yet.`). `channels` lists every kind, set-up ones first (connected, then failing, with a problem or waiting, then off), then the kinds not set up, each `{kind, label, mark, line, state, state_label, tone, summary, problem, warning, events, quiet, settings, acts, form, docs}`; `state` `connected`, `failing`, `problem`, `pairing`, `not_paired`, `off` or `not_set_up` (`Connected`, `Failing`, `Problem`, `Waiting for Telegram`, `Not paired`, `Off`, `Not set up`). A failing channel's `problem` says the server's sentence and when it retries; each act is `{label, state, method?, path?, body?, done?, option?, refetch?, opens?}`: the page sends `path` with `body` as it is, asks `state.confirm` first, opens a form for `opens`, and only refetches for `refetch`. `form` is the one-step form from the kind's descriptor; a secret field never carries its value or any part of it, only `stored` (`Stored. Leave empty to keep it.`). Telegram adds `intro`, `token` (the three steps and the Bot token field; Connect sends `token` then `then`), `pairing` (`code`, `command`, `link`, `open`, `countdown {expires_at, seconds_left, line: "{t} left"}`), `bot` (`@bot · token ends in 4f2a`), `paired_with` (the chat's label, never its id), `commands`, `last`, `problems` (`Another program reads this bot's messages.`, `Commands do not work: the listener is not running.`, `Telegram refused this token.`; each with its acts), `manual` (a computer without a listener service), `avatar` and `lookup_error` (`Telegram did not answer just now, so the bot's name is missing. Open this section again to retry.` when Telegram gave no answer about the bot within 5 seconds, else `null`; the answer is kept 10 minutes). A settings or secrets file in a guarded folder, or a server without the notification routes, gives `{"title", "blocked": "<sentence>"}` |
| `tokens` | Settings › Browser extension (from the release after 0.32.0): `{"title", "intro", "tokens", "empty", "error", "connect"}`. `tokens` are the live access tokens in the order they were made, then the revoked ones, newest first: `{id, name, kind, kind_label, state, state_label, line, revoke}` (`Browser extension · added 2 days ago · last used 5 min ago`, `Mac app · paired by itself on 14 Nov · in use now`, `Revoked 1 Dec · its token no longer works`); `revoke` carries its question and `done`, and is grey in the Mac window (`Works in a browser only: …`), since `/api/clients*` takes the page token only. `connect` holds the words of "Connect the browser extension" and `create` (`POST /api/clients` with `body`; grey in the Mac window). No token or hash is ever in the answer. "Last used" comes from `ui-clients-use.json` beside the registry (by client id, at most one write a minute per token, a failed write ignored); a revoke keeps the token's name, kind and time there (the newest 20), so a request never rewrites `ui-clients.json` |


`POST /api/view/job-form/check` (from the release after 0.32.0) is the job form's check, for the page token and a `macos` client token (403 for an extension); it reads only. `Content-Type: application/json`, `{"fields": <JobInput as typed>, "touched": ["title", "window", …]}` (`"*"` for every field, on Save). `fields` are the JSON values `POST /api/jobs` takes (a number as a number: `"6"` is refused as the save refuses it; an empty optional field is `null`), plus the edit form's `revision`, which it leaves out. The form's own checks come first; when they find nothing, the check runs the create's own rule (the route's parse and the core's `validateJobInput`, which `createJob` runs), so a form it accepts is one `POST /api/jobs` accepts. 200 `{"tz", "errors", "save", "guarantee", "first_run", "folder_hint", "zone"}`: `errors` maps a field (`title`, `runner`, `provider`, `model`, `tools`, `prompt`, `command`, `secrets`, `cwd`, `cadence`, `cadence.days`, `cadence.every`, `window.start`, `window.end`, `time_zone`, `until`, `count`, `notify`, `caps`, or a key that is not part of a job) to its sentence, touched fields only (`Give the job a title.`, `Pick at least one day.`, `Use a time from 00:00 to 23:59.`, `Every N hours needs a whole N from 2 to 168.`, `Unknown time zone.`, `Enter the command to run.`, `Enter the prompt.`, `Use ~ or a full path.`); `save` is `{allowed: true}` or `{allowed: false, reason}` (`Fix 3 fields to save: Title, Days, Window end`, or `Fill in Title, Prompt to save.` while no field with an error was touched); `guarantee` the schedule in one sentence or `null`; `first_run` `{text, tone}` (`First run Mon 7 Dec 03:00 · very clean · 31 g/kWh · picked from the forecast; later runs pick their own hour`; `tone` `warn` with `Could not check the first run: …` when the forecast is not available) or `null` on a read-only server or a schedule with errors; `folder_hint` the macOS privacy line for a folder in Documents, Desktop or Downloads (macOS only) or `null`; `zone` `{value, label}`, `null` for an unknown zone. It has its own limit, apart from the 20 job previews of `POST /api/jobs/preview`: 120 checks per minute per access token and page server (429 past them), sized for typing: the page checks a field when it is left and the schedule while it is typed, debounced to at most a few a second. The save routes stay `/api/jobs`.

`GET /api/view/task/<id>` (from the release after 0.32.0) is the task pane, for the page token and a `macos` client token (403 for an extension). `{"version", "tz", "task_id", "status", "runner", "job_run", "repeats", "head", "acts", "action_states", "action_note", "marked_read", "sections"}`. `runner` is `model`, `claude_code` or `command`. `head` is `{state, title, line, parts, band, position, unread}`: `title` the task's title in full (rows show the cut one): one line, cleaned, at most 300 characters; `parts` the status line as the mockups draw it, in order, each `{text}`, `{band}` (the grid band of the hour) or `{mark: {text, tone}}` (the receipt's mark, as in `receipt`): waiting `runs today 15:00` · band · `must finish by today 23:59` (a due task: `starts within 5 minutes` · `Anthropic · sonnet-4-5`), running `since 12:57 · 95 min` · `must finish by 17:00`, batch `sent 09:10` · band · `answer by Mon 09:00`, completed `ran today 13:02 · 41 min` · `2.1 g CO₂e` (only with a measured value or the forecast's estimate) · band · mark, failed `today 07:36 after 2 tries` · `OpenAI · gpt-5-mini`, cancelled `by you on this page, today 14:06` · `nothing ran, no carbon`; `line` the words of `parts` joined with ` · `; `position` is where the pane sits in the list it was opened from (read before `open=1` marks the task read, so an unread result opened from New results knows its neighbours; a read result has left that list), when the request names it with `?group=<id>` (the id of the Agenda group or section the row came from: `failed`, `failed:<key>`, `results`, `late`, `late:<cause>`, `running`, `day:<date>`, `later`, `hour:…`): `{text, previous, next}`, `text` `2 of 14 today` (`2 of 5 failed`, `1 of 3 with this cause`, `4 of 9 on Tue 8 Dec`; an hour's bucket says no day), `previous` and `next` the neighbouring task ids in the Agenda's order or `null`. It reads what the Agenda reads plus at most 1,000 rows of the group; `null` without `group`, for a task not in that group, or past those rows. `acts` are the pane's buttons in order, each `{key, label, state}`: an `action_states` key (Retry of a `command` task reads `Run again…`; `markRead` or `markUnread`), one `copy` with `section` (the text the pane leads with: `result` or `output` of a finished task, `error` of a failed one, `prompt` or `command` of a cancelled one), `open_job` and `run_job_now` with `job_id` on a failed job run (which has no Retry: `action_note` says `No Retry on a job's run: the job retries by itself. Next try 05:42, before 08:00. This is failure 1 of 3; …`), `open_task` with `task_id`; a running task has Cancel alone, its state carrying `note` `Run now and Move are off while a task runs.` (no grey twins; `action_states` still has them for the row menu); a task in a provider batch has Cancel first, then Run now and Move grey with their reason; Cancel reads `Cancel task` (`Cancel this run` for a job's run or a series) and its state is `action_states.cancel` (its undo or its question, as on the row); a `copy` of a section the pane shows only the start of carries `full: true` (fetch `?full=<section>` first). `sections` come in this order, each `{id, title, …}`, only those that apply: `failure` (`sentence`, `help`, `copy` `{lead, value}` or `null`, `tried` `Tidegap tried twice, 30 minutes apart.` or `null`, `body` the callout's second line: `tried` then `help`), `attempts` (`lines`: `Attempt 1 · 07:06 · too many requests (temporary)`), `error` (`folded: true`, the raw message: "The provider's message"), `summary` or `summary_missing`, `result` or `output` (a `command` task), `why` (`Why 15:00: it is the cleanest hour from now before the deadline, 34 g/kWh, 58% less than now. Estimated 0.4 g CO₂e.`; a pin: `you picked this exact time`; a reply: the reply note), `batch`, `progress` (a running command's last 20 lines, `seq` of the newest, `new_lines` `3 new lines` after `?since=<seq>`), `hidden` (a running prompt), `command` (`command`, `more`, `folder`: the command is a text section, `?full=command` answers it whole), `prompt` (`copy`: the section's Copy act on a waiting task, else `null`) and `schedule` (`rows` `{label, value}`; a waiting task reads its prompt first, a batch task its schedule first; none while it runs), `conversation` (`turns` `{who, role, text, more}`, each turn a text section whose `more.full` is `turn:<n>`, the last answer left out when it is the Result; `reply` `{placeholder, note, send, key, state, sent}` or `null`, `sent` the toast once the reply is taken: `Reply queued · starts within 5 minutes.`; `note`; `earlier`), `attachments` (`title` `Attachments · 4`; `items` `{name, save_name, size, image, path, line, acts}`: `save_name` the base name a download is saved under (no folder parts, its type's extension), `size` the kind and size `PNG · 84 KB`, `path` the file's API route, `null` when it cannot open; `line` `Expired: files are kept 30 days` (the retention sweep's days) or `Not attached: …` (`this file type is not kept` for an unknown type); acts `open_file` for a file the browser shows itself (PNG, JPEG, GIF, WebP) and `save_file`: Save is `Saving works in the browser` in a Mac window whose user agent lacks `TidegapMac/<version> (downloads)`), `receipt` (`text` `Ran 13:02 in France (FR) at 31 g/kWh · 2.1 g CO₂e, 9% under the estimate`, `mark` `{text, tone}`: `mock (synthetic, not a measurement)` (`warn`) for mock grid data, else the verifier's outcome on the stored receipt (as `tidegap verify`): `signed ✓` (`ok`), `unsigned` (`muted`), `changed after it was signed` (`warn`), or `not verified: its signature cannot be read` (`warn`, a signer key the verifier cannot read); `numbers` behind `numbers_label`; no token count for a `command` task), `from` (`line`, `hint`, `copy` `{text, value}`: the resume command as a chip, `acts`), `history` (`lines`), `details` (`folded: true`, `rows` `{label, value, copy?}`: the id, paths and limits live only here). A section whose builder cannot read what is stored answers `{id: "unreadable", title, text: "Tidegap could not read this part of the task. The rest of it is shown."}` in its place; the rest of the pane still answers 200. A `command` task has no conversation. Task text (results, prompts, errors, output, names) is text with control characters, bidirectional overrides and line separators removed, never markup. A text section is `{text, more}`: at most 40 lines or 8,000 characters, `more` `{label: "Show all 38 lines", hidden, full}` or `null`; A final newline starts no line. `?full=<section>` (`result`, `output`, `summary`, `prompt` (not while the task runs), `error`, `command`, `turn:<n>`) answers `{"version", "tz", "task_id", "section", "text", "more"}` with up to 5,000 lines (`more` then says how many are not shown). `?menu=1` answers the row menu alone, read when it opens: `{"version", "tz", "task_id", "menu"}`, `menu` in order, each `{key, label, state, shortcut, hint?, copy?, job_id?}`: `open` (`↵`), Run now (`n`), Move… (`m`), Retry (`Run again…` for a `command` task), Reply (`R`), on a failed job run `run_job_now` (its state is the Jobs view's own `run_now`, the same in the pane) and `open_job` (`Open job “Nightly report”`), `copyCommand` for a `command` task else `copyTitle` with the text to copy (`copy`, at most 2,000 characters), Mark read or unread (`u`), `dismiss` (`⌫`) on an unread failure, Cancel (`c`; `Cancel this run` for a job's run or a series), Stop series… (`⇧C`, `hint` `Asks first. Ends the daily repeat.`); the states are the row's `action_states`, so a grey item keeps its reason. `?open=1` marks an unread completed or failed task read in the same request, once (`marked_read`; the change reaches `/api/events`). 404 for an unknown task: `{"error": "not found", "title": "This task is not here.", "line", "acts"}`.

`GET /api/view/move/<id>` (from the release after 0.32.0) is Move, for the page token and a `macos` client token. `{"version", "tz", "task_id", "title", "state", "presets", "pick", "note"}`: `state` is the task's `later` action state (when it is not allowed, `presets` is empty and `pick` `null`); a task that can never move (a `command` task) is 409 `{"error", "reason"}` with the task's `action_note`. `presets` are One hour later, Tonight, Tomorrow morning and After the Claude limit resets (core presets, in the server's local day), each `{preset, label, time, line, runs, grams, sample, band, hours, state}`: `time` when it starts from (`22:00`, `tomorrow 09:00`), `line` the hours it would run at (`Runs Sun 6 Dec at 03:00 · very clean 31 g/kWh`, or `between 02:00 and 05:00` when several hours are as clean, since the write picks one of them), drawn as its parts: `runs` the hours alone, `band`, and `grams` (`31 g/kWh`) only when the forecast has a value for that hour, never from the sample curve or a value the feed left out (no `0 g/kWh`); from the sample curve `sample` is `Sample curve: synthetic, not a measurement.`; `hours` the first and the last as ISO times; an allowed preset carries `undo` `{line, kept, send}`, the one undo shape (`Moved to Sun 6 Dec · runs 03:00.` · `Kept “…”.`), with `send` `POST /api/tasks/<id>/postpone` `{preset}`; a task with a carbon limit counts only the hours under it, as the write does, and a preset with none under it is off with `No hour then keeps this task under its carbon limit of 0.5 g CO₂e.`; a repeating task's preset past its next run is off with the picked time's words; After the Claude limit resets is absent for a task that does not run on Claude; an unknown limit reset is off with `Tidegap does not know when your limit resets: Claude Code does not share its limits yet.` and `act` `{key: "connect_claude_code", label: "Connect it"}`; a preset that would not move it later says when it runs. `note` belongs to the presets: a surface draws it with them, never with Pick a time (an exact time may be earlier). `pick` has the three ways (`exact`, `day`, `before`, each `{mode, label, hint, fields}`), the field labels, its `head` (`Pick a time`) and the presets' `hint` beside it (`exact or cleanest`), the first `values` (`day`, `time`, `finish_by`), the `choices` a surface offers in two selects, ready to draw in the server's forms and the caller's zone (`days`: `{value: "2026-12-05", label: "Today"}`, `Tomorrow`, then `Mon 7 Dec`, for 14 days or up to a repeating task's next run, and a far deadline's day; `times`: `{value, label}` in 24-hour form every 30 minutes, with a first value between them), and the button words. `?mode=exact|day|before&day=YYYY-MM-DD&time=HH:MM` checks a picked time in `tz`: 200 `{…head, "mode", "line", "runs", "grams", "sample", "band", "hours", "error": null, "go": {"allowed": true}, "undo"}` (`undo.send` is `POST /api/tasks/<id>/reschedule` with `{at}`, `{day_start, day_end}` or `{deadline}`; a day ends at 23:59, so "Cleanest that day" never lands on the next day's 00:00), or `{"error": {"field", "text"}, "go": {"allowed": false, "reason": "Move needs a later time"}}` with `That time has passed. Pick a time after 14:32.`, `That day is over. Pick a later day.`, a repeating task past its next run, the carbon limit's sentence, or `Pick a valid day and time.`. It writes nothing.

**Storage of the jobs views.** They read through four read-only `TaskStore` methods: `listJobsThatMayNeedYou` (the sidebar count), `listJobRuns` and `jobRunTotals` (the job pane's runs, their count and grams), `listTaskEventsOf` (the deferral events of waiting runs). Each has a parity test against the full read; they are TypeScript only: no schema change, and the Python core has no consumer (the page server is Node only).

`POST /api/view/bulk` (from the release after 0.32.0) is the Agenda's group act, one request each, for the page token and a `macos` client token (403 for an extension). `Content-Type: application/json`, strict keys: `{"act": "read"|"dismiss"|"retry", "group", "version", "ids"}`, copied from the act's `bulk` and the answer's `version`: `read` takes `results`, `dismiss` `failed`, `retry` `failed` or `failed:<key>`; `ids` 1 to 200 (a duplicate is one row). `version` is a check: a value ahead of the ledger is 400; the ids, each checked against its state now, decide what changes, and `group` only says which act they came from. Read and dismiss check and mark in one write transaction (only unread `completed` rows for `read`, unread `failed` rows for `dismiss`); retry goes row by row through the single Retry's scheduler call (never a `command` task, which asks before it runs again). 200 `{"version", "done", "already", "skipped": [{task_id, title}], "line"}`: `already` counts rows already in the state asked for (a second identical request is harmless and says so), `skipped` the rows that changed otherwise; `line` is one sentence (`Marked 20 results read.`, `2 results were already read.`, `1 of 3 could not be retried: “…” changed meanwhile. 2 tasks run within 5 minutes.`; a removed task is counted, not quoted). A retry that fails for another reason stops: 500 `{"error", "done", "line"}` with the number done (`Stopped after 1 task of 3: …`), and the rows written still reach the change feed. 400 for a bad body; 405 for `retry` on a read-only server; 429 over 20 group acts per minute per caller and page server. The changed rows reach `/api/events` as `tasks`. The design asks for no undo of a group act (undo covers Cancel and Move).

`POST /api/view/limits` (from the release after 0.32.0) is the Run limits editor's save, for the page token and a `macos` client token (403 for an extension). `Content-Type: application/json`, strict keys `{"setting", "runners", "value"}`, copied from the cell's `editor.write` plus `value`: the typed text in the CLI's grammar (`45m`, `1.5h`, `none`, `2`) or `null` for the default. `runners` `[]` stores the all-runners key, a list stores `<KEY>_<RUNNER>` for each, in one write (every key lands or none does). The text is parsed on the server; a refused value is 400 `{"error", "code": "invalid", "field"}` with the editor's sentence (`0 is not a time limit; use No limit instead.`) and nothing written. 200 `{"limits", "done"}`: the new section and what changes from when (`Model time limit for OpenAI, Gemini is now 45 min. Runs that start from now get it; running tasks keep theirs.`). Same writer, file rules and guard as `POST /api/settings/limits`; 429 over 30 saves a minute per server, counted together with `POST /api/settings/limits`.

`POST /api/view/telegram-events` (from the release after 0.32.0) changes the paired Telegram chat's events and quiet hours: `{"events"?, "quiet"?}` as `POST /api/integrations/channels/<id>/settings` (its checks and its rate limit), without the chat id, which never leaves the server. 200 the `channels` view plus `done`; 409 `not_paired` when no chat is paired (also while a new pairing runs). Quiet hours are 22:00 to 09:00 on the computer that sends the messages; each send reads the settings anew, so a change applies to the next message, one held by quiet hours included.

**Change feed.** An open Agenda refetches on `tasks` (any `ids`), on `jobs: true`, and on `hello` after a reconnect; an `appearance` event changes no list. It does not merge an event into the list it shows. The refetch is one request, `GET /api/view/agenda` with the same `tz` and `q`; a page opened with Show N more is fetched again from its group's start. While the person reads, the page holds the refetch behind the `3 new events · Show` pill and refetches on Show (R9).

## Routes for the page only

A client token gets 403 on these.

| Route | Body | Answer |
|---|---|---|
| `GET /api/clients` | none | 200 `{"clients": [{id, name, kind, created_at}]}` |
| `POST /api/clients` | `{"name": "…", "kind": "extension"\|"macos"}`; `kind` defaults to `extension` | 201 `{"client": {…}, "token": "tgc_…"}` |
| `POST /api/clients/<id>/revoke` | none | 200 `{"revoked": "<id>"}`; 404 for an unknown id |

## Routes for the page and the Mac app

The reply to a task, Settings → Grid region, Settings → Run limits, Settings → Integrations, the theme, "Start it with the Mac", and Connect Claude Code in the Usage popover. The page token or a `macos` client token without an extension origin; every other caller gets 403 (see the matrix). Integrations: the bot token is saved to `~/.config/tidegap/env`, every other channel secret to `~/.config/tidegap/channel-secrets.json`; neither is ever returned: a status shows a hint only (last 4 characters, plus the host for a URL). An integrations error body is `{"error": "<one sentence>", "code": "<code>"}`, plus `field` (the field at fault) and `delivery` (the mapped delivery code) on the channel routes; the sentence says what to do next. The channel routes' full contract (types, Connect semantics, error codes): `docs/plans/2026-10-19-channels-api-contract.md`.

| Route | Body | Answer |
|---|---|---|
| `POST /api/tasks/<id>/reply` | `{"text": "…", "deadline"?: "<iso>"}` | 201 with the child task's list item; 409 when the task cannot take a reply (`actions.reply`); 429 over 30 per minute per token |
| `GET /api/usage/statusline` | none | 200 `{"state", "reason"?, "settings", "command"}`: Claude Code's statusLine state (see [Connect Claude Code](#connect-claude-code)) |
| `POST /api/service/install` | none | "Start it with the Mac" (from the release after 0.32.0): runs the code of `tidegap install` without a prompt, with this server's launcher and ledger; the click is the person's yes. 200 `{"state": "done", "line"}`; 409 `{"error", "code": "busy"}` while one runs; 409 `{"error", "code": "refused", "command": "tidegap install"}` when the service manager refuses it, or before anything is written when the service could not run this server's launcher (a file missing on disk, or on macOS a folder macOS guards: Documents, Desktop, Downloads, iCloud Drive); 500 `{"error", "code": "internal", "command"}`; 400 with a body; 404 on Windows; 429 over 5 per minute per server. The outcome also shows in the status view's `install` |
| `GET /api/settings/appearance` | none | 200 `{"theme": "system"\|"light"\|"dark", "choices": [{value, label}], "note", "system_now": {light, dark}}` (from the release after 0.32.0) |
| `POST /api/settings/appearance` | `{"theme": "system"\|"light"\|"dark"}` | 200 as GET after the write. Stored as `TIDEGAP_UI_THEME` in `~/.tidegap/config`; `system` removes the line; an older Tidegap ignores it. 400 `invalid` for another value, a missing `theme` or another key; 409 `guarded_folder`; 429 over 30 per minute. A change sends `event: appearance` with `{"theme"}` on `/api/events`. The new page's `index.html` is served with `data-theme` set to the stored theme; the released page is served as it is |
| `POST /api/usage/statusline` | none | 200 `{"result", "state": "connected"}` after registering the usage hook; 400 with a body; 409 with the one-line rule when the settings file cannot be read or changed during the write (the file is unchanged); 500 with a fixed body |
| `GET /api/integrations` | none | 200 `{"telegram": TelegramStatus, "kinds": KindDescriptorData[], "channels": ChannelStatus[], "digest"?: DigestStatus}` |
| `POST /api/integrations/telegram/token` | `{"token": "…"}` | 200 status; 400 bad format (`format`); 409 refused by Telegram (`refused`) or the bot has a webhook (`webhook`); 502 Telegram unreachable (`network`); 429 |
| `POST /api/integrations/telegram/pair` | none | 202 status with `pairing`; 200 with the running session when one is active; 409 no token (`no_token`) or refused; 429 |
| `POST /api/integrations/telegram/pair/cancel` | none | 200 status |
| `POST /api/integrations/telegram/test` | none | 200 `{"sent": true}`; 409 not paired (`not_paired`); 502 Telegram error; 429 |
| `POST /api/integrations/telegram/listener/start` | none | 200 status after a restart of the listener unit (unload, then load); 409 not paired or no unit on this platform (`manual`); 429 |
| `POST /api/integrations/telegram/disconnect` | `{"forget_token"?: boolean}` | 200 status. Removes the paired chat and stops the listener; `forget_token` also deletes the token lines from the env file |
| `POST /api/integrations/channels/connect` | `{"kind", "fields"?, "events"?, "quiet"?, "clear"?}` | One step: empty fields take the stored values (except the optional secrets named in `clear`, which are removed), validate, URL policy, test message, then save and enable. 200 `{"channel"}`; 400 `invalid` (with `field`); 404 `unknown_kind`; 409 `test_failed`; 502 `unreachable`; 429. Nothing is saved on failure |
| `POST /api/integrations/channels/<id>/test` | none | 200 `{"sent": true, "channel"}`; 404 `not_found`; 409 `not_connected`, `test_failed` or `telegram`; 502 `unreachable`; 429. The result is the channel's last delivery |
| `POST /api/integrations/channels/<id>/disconnect` | none | 200 `{"channel"}`; settings and secrets stay |
| `POST /api/integrations/channels/<id>/remove` | none | 200 `{"removed": true}`; deletes the row, its secrets and its last delivery |
| `POST /api/integrations/channels/<id>/settings` | `{"events"?, "quiet"?}` | 200 `{"channel"}`; 400 `invalid` (`field` `events` or `quiet`). Also takes Telegram ids (`telegram-<chat id>`) |
| `POST /api/integrations/digest` | `{"at": "HH:MM"}` | 200 `{"digest": DigestStatus}` after the write; the same check as `tidegap channels digest --at` (00:00 to 23:59, two digits each). 400 `invalid` with `field: "at"` for another value, a missing `at` or another key; 429 |
| `GET /api/settings/region` | none | 200 `RegionSetting` |
| `GET /api/settings/limits` | none | 200 `LimitsSetting` (from the release after 0.20.0; older servers answer 404) |
| `POST /api/settings/limits` | `{"setting": "<name>", "runner": null \| "<runner>", "value_s": <seconds> \| "none" \| null}`; for `retries`, `"value": <0-10> \| null` instead of `value_s` | 200 `LimitsSetting` after the write. Stores `<KEY>` (`runner: null`) or `<KEY>_<RUNNER>` in `~/.tidegap/config`; `null` removes the line, so the next layer applies. 400 `invalid` with a fixed sentence for an unknown setting, a runner the setting does not take, another key or a value outside the grammar (`value_s: 0`: "0 is not a time limit; use none for no time limit."); 429 |
| `POST /api/settings/region` | `{"zone": "<zone>" \| "auto"}` | 200 `RegionSetting` after the write. A catalog zone in any case, or `UK`, is stored as `TIDEGAP_DEFAULT_REGION` in `~/.tidegap/config`; `auto` removes the key. 400 `unknown_zone` (`error`: "Unknown zone UA. Closest: PL. Request a region: <link>"); 400 `invalid` for a missing or non-string `zone` or another key; 429 |

`TelegramStatus`:

| Field | Meaning |
|---|---|
| `state` | `not_configured`, `token_saved`, `pairing`, `paired` or `error` |
| `token_hint` | last 4 characters of the saved token |
| `bot_username` | the bot's username from `getMe` (cached 10 minutes) |
| `profile_set` | `true` when the bot's short description, description and command menu were set (`setMyShortDescription`, `setMyDescription`, `setMyCommands`, from `HELP_TEXT`); tried on token save and on Connect, best effort |
| `profile_error` | one sentence when the last profile attempt failed; never blocks saving or pairing |
| `pairing` | `{code, bot_username, link, expires_at}` while pairing; `link` is `https://t.me/<bot>?start=<code>` |
| `chat` | `{channel_id, label?}` of the paired chat |
| `listener` | paired only: `{state, message?}` with `state` `running`, `not_running`, `conflict`, `unauthorized` or `manual` (no listener unit, Windows) |
| `error` | the sentence for state `error` |

`RegionSetting` (the same object as `tidegap region show --json`, plus `catalog`):

| Field | Meaning |
|---|---|
| `effective` | the zone in use now |
| `source` | `flag` (`tidegap ui --region`), `env` (`TIDEGAP_DEFAULT_REGION` in the environment or `~/.config/tidegap/env`), `setting` (`~/.tidegap/config`), `timezone` or `fallback` (GB) |
| `name` | the zone name, for a catalog zone |
| `dataSource` | `{id: neso\|entsoe\|watttime-eia\|electricitymaps, label, keyVar?, live}`; `live: false` means the sample curve until `keyVar` is set |
| `stored` | the raw stored value, or `null`. With a `flag` or `env` source it can differ from `effective`; it applies when the override is removed |
| `ignored` | a stored value that is not a catalog zone and was skipped |
| `timeZone` | the server's IANA time zone, or `null` |
| `detected` | the time-zone guess, whatever the source: `{region, source: timezone\|fallback, timeZone?, approximate?}` |
| `approximate` | `{country, note}` when `effective` is an approximate guess (Kyiv → PL, `country: "UA"`) |
| `requestUrl` | a prefilled GitHub region request, when `effective` is approximate or the GB fallback |
| `catalog` | the 31 zones: `{zone, name, country, countryName, operator, dataSource}` |

`LimitsSetting` (the run limits; names, keys and defaults in the docs' Run limits reference):

| Field | Meaning |
|---|---|
| `settings` | one entry per setting, in this order: `command_timeout`, `llm_timeout`, `retries`, `retry_delay` |
| `settings[].setting`, `name`, `kind`, `key` | the registry name, the CLI name (`command-timeout`), `time_limit`, `delay` or `count`, and the all-runners key (`TIDEGAP_COMMAND_TIMEOUT`) |
| `settings[].per_runner` | `true` when `<KEY>_<RUNNER>` lines are read; `command_timeout` has one runner and no per-runner key |
| `settings[].all` | the stored all-runners value, or `null` |
| `settings[].runners[]` | `{runner, effective, source, stored, default}`: the value a run of that runner gets now and its source (`setting:<runner>`, `setting` or `default`), the stored `<KEY>_<RUNNER>` value or `null`, and the built-in default |
| `ignored` | `[{key, value, reason}]`: lines under a run-limit key that are not used (`TIDEGAP_COMMAND_TIMEOUT=0`); the next layer applies |
| `no_time_limit_warning` | the sentence to show under a time limit set to `none` |

A value is `{"value_s": <seconds> | "none"}` for a duration and `{"value": <count>}` for `retries`. A stored change applies on the next tick, request or tool call; a task already running keeps the limits it started with.

A stored change, or an edit of `TIDEGAP_DEFAULT_REGION` in `~/.config/tidegap/env`, applies without a restart: the server resolves the region on each request, and `tidegap tick`, queue writes and the Telegram listener on each tick or task. Tasks already queued keep their region.

`ChannelStatus`: `{id, kind, state: connected|disconnected|error, target, fields, secrets: {<field>: hint}, events, quiet: night|off, last?: {at, ok, code?, fails?, retry_at?}, error?, warning?: "cleartext"}`. After a failed event send a channel backs off: `fails` counts the failed runs in a row and events skip the channel until `retry_at` (1 minute, then 2, 4 … at most 1 hour); a success clears both. `kinds` lists the ready kinds that run on this platform, Telegram included; `channels` lists every set-up channel of those kinds, Telegram rows included.

`DigestStatus`: `{at: "HH:MM", last?: "<iso>"}`. `at` is the daily summary's local send time (default `09:00`). `last` is the time a summary last reached at least one channel; it is absent when none has, and a day with nothing to report does not set it. Servers before the daily summary omit `digest`: a client treats its absence as "no daily summary" and hides the chip.

Rate limits per server: token 5 per minute, pair 3 per 10 minutes, test 1 per 10 s, listener start 3 per minute; channels connect 10 per minute, channel test 1 per 10 s per id, settings 30 per minute; region writes 30 per minute; run-limit writes 30 per minute; digest writes 30 per minute; replies (`POST /api/tasks/<id>/reply`) 30 per minute per token. Over the limit: 429 `{"error": "Wait N seconds and try again.", "code": "rate_limited", "retry_after_s": N}`. A file or ledger failure is 500 `{"error": "Tidegap could not save the change. Try again.", "code": "internal"}`; so is a write that waited 250 ms for a settings file another Tidegap process is writing (the server holds other requests no longer than that). The MCP server has no tool for these routes: agents never handle the bot token or a channel secret.

On macOS the server never opens a settings or secrets file that lies in or links into `~/Documents`, `~/Desktop`, `~/Downloads` or iCloud Drive (`~/Library/Mobile Documents`): a privacy prompt nobody sees would hold the request. It follows links with `lstat` and `readlink` only. Then `/api/settings*` (for `~/.tidegap/config`), every `/api/integrations*` route (for `~/.config/tidegap/env` or `channel-secrets.json`) and `GET /api/jobs/secrets` answer 409 `{"error": "<sentence>", "code": "guarded_folder"}`, and nothing is read or written. The sentence names the file and the folder under `~` and the fix, for example "~/.tidegap/config links into ~/Documents, a folder macOS guards with a privacy prompt, so Tidegap does not open it here. Move the file back to ~/.tidegap, or remove the link." A file that lies in the folder itself gets "… is in ~/Documents, … Move the file out of ~/Documents." The other routes skip such a file and take its "no file" answer: the region resolves from the next source (the environment, then the time-zone guess); an env file there is not read, so its grid keys and default region are not used (a key it set before it moved there is dropped), and `GET /api/settings/region` and `GET /api/status` carry the sentence as `env_guarded`; the quota, run-limit and usage settings come from the environment and the defaults; `readiness` in `/api/status` and `/api/summary` sees only the provider keys in the environment.

### Connect Claude Code

`/api/usage/statusline` serves the Usage popover's Connect Claude Code button. It reads and edits only the `statusLine` key of `~/.claude/settings.json`, through the same code as `tidegap usage install-hook`. The click is the user's yes; nothing else on the page writes the file.

- `state`: `absent` (no statusLine command), `other` (the user's own command; Connect wraps it and it keeps working), `connected` (the Tidegap usage hook, or a command with `usage hook` that Tidegap did not write and never rewrites), `legacy` (a hook an older version stored: unguarded, or guarded with an older guard text), `stale` (a hook whose node or script path is gone) or `unreadable`, with `reason`: `is not valid JSON`, `is not a JSON object`, `has a statusLine in another format` or `cannot be read (<errno code>)`. The reason is a fixed phrase, never file content.
- `settings` is always `"~/.claude/settings.json"`. `command` is `<node> <script> usage install-hook` with the server's own paths: the page shows it as a copy chip when Connect cannot work.
- `result`: `registered`, `wrapped`, `updated` (an older or moved hook; a wrapped command is kept) or `already` (nothing is written).
- The stored command is guarded: `sh -c '<guard>' tidegap-usage-hook <node> <script> -- '<user command>'`. The guard reads Claude Code's input once and gives it to `usage hook`, whose output and exit code it drops. Then it runs the user's command itself with the same input, and the user's output and exit code are the status line's. When the node or the script is gone, only the user's command runs. So a Tidegap that fails, moves or is removed never changes the status line. The guard reads the input for at most 2 s (a cut read skips Tidegap) and stops `usage hook` with TERM after 2 s and KILL after 3 s, so a Tidegap that hangs, or an input left open, delays the status line by a few seconds at most. `tidegap usage install-hook --remove` restores the user's command.
- No answer carries any other value of the settings file. The page reads the state only when the dialog opens with no reading or an old statusline reading, never on a poll.

## Errors

Every error body is `{"error": "<one line>"}`, never a stack or a path from a provider.

| Status | When |
|---|---|
| 400 | bad JSON, an unknown key, an invalid field, a body on a body-less route, a bad `since` |
| 401 | no token, an unknown token, a revoked token |
| 403 | a foreign `Host` or `Origin`; the page token from an extension origin; a client token on `/api/clients*` or `POST /api/tasks`; an `extension` client token, or any token from an extension origin, on `POST /api/tasks/<id>/reply`, `/api/integrations*`, `/api/settings*`, `/api/usage/statusline` or a job authoring route; a static file from an extension origin |
| 404 | unknown route or id |
| 405 | wrong method, for example `POST /api/summary` |
| 409 | the core refused the action (for example no window meets a carbon budget, Later would run the task earlier, or a job is paused); on macOS, `guarded_folder` for a settings or secrets file in a folder macOS guards |
| 413 | body over 64 KiB |
| 415 | a body route without `Content-Type: application/json` |
| 429 | an integrations, settings, reply or job authoring route over its rate limit, with `retry_after_s` |
| 500 | anything else, with a fixed message |

## Badge rule (KTD6)

From the release after 0.32.0 the server applies steps 3 to 6 and the `!` itself and sends the result as `badge` in `/api/summary`, with `needs_you.count` in place of `active` in step 3 (failed and late tasks only; new results go in the tooltip). Draw `badge.text` when the summary has `badge`; a client keeps steps 1 and 2, which only it can see, and the rule below for an older server. With `badge`, the not-ready text is `!` alone or `! 2` with the number.

Both clients use one priority order:

1. No token: `?`.
2. Server unreachable: `off`.
3. `active > 0`: the count, capped at `99+`.
4. `clean_window.now`: `now`.
5. A window later: time to its start (`45m`, `5h`).
6. No forecast: empty.

The tooltip or menu header carries the full line, for example `3 queued · clean 14:00-17:00 FR`.

The Mac menu bar title shows only the queue, never a clean-window time: empty when nothing is queued or running, the queued count (`3`, capped at `99+`), and `●` while a task runs (`● 2` with two more waiting). Rules 1, 2 and the `!` below apply as written. The clean window and region are in its tooltip and window subtitle.

Not ready: when `readiness.ready` is `false` (rules 3 to 6 only), the text gets a `!` in front (`!3`, `!now`, `!` alone when the text is empty), the extension badge turns amber, and the tooltip or menu shows `readiness.line` first. A server without `readiness` (0.19.0) never adds the `!`.

## Known risk: port squatting

Accepted for a single-user Mac (decision of 2026-10-17). While `tidegap ui` is down, any process that binds 127.0.0.1:47821 first receives the extension's bearer token on its next poll. That includes a process of another macOS account or a sandboxed app, neither of which can read `queue.db`. The token stays valid until revoked. Web pages stay blocked by the Host, Origin and token checks. If you suspect it, revoke the client (`tidegap clients revoke <id>`) and connect it again. The alternative, signed requests (a timestamped HMAC keyed by the token's SHA-256), was considered and not built.
