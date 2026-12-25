---
title: Hardening a loopback web UI in a CLI (tidegap ui) — DNS rebinding, token in the fragment, no CORS, fixed static map
date: 2026-10-15
last_updated: 2026-12-25
category: best-practices
module: packages/cli/src/ui (server.ts, events.ts, api.ts, clients.ts, discovery.ts)
problem_type: best_practice
component: tooling
severity: high
applies_when:
  - "A CLI starts a local HTTP server that shows or changes user data"
  - "Adding a live-update stream (SSE) or a provider-backed endpoint to such a server"
  - "Letting a browser extension or a native app call such a server"
  - "A route of such a server reads a settings, env or secrets file, or waits on a file lock"
tags: [loopback, dns-rebinding, csrf, sse, bearer-token, csp, tidegap-ui, macos-privacy, guarded-folder, file-lock]
---

# Hardening a loopback web UI in a CLI

Binding to 127.0.0.1 is not enough. Any web page in the user's browser can reach a loopback server.
`tidegap ui` (`packages/cli/src/ui/server.ts`) layers these defenses. Keep all of them when you change it.

## Rules

- **Bind 127.0.0.1 only.** No host option exists.
- **Host allow-list against DNS rebinding.** Accept `127.0.0.1`, `localhost`, `[::1]`, with no port or this server's port. Anything else gets 403. A rebinding page sends its own hostname in `Host`.
- **Origin allow-list.** When `Origin` is sent, it must name the same loopback host, or be a browser extension origin (below). Any other origin, `null` included, gets 403.
- **Bearer token, random per run.** The token travels in the URL fragment (`#token=...`), which browsers never send to a server. The page reads it and keeps it in memory only. It checks `Authorization: Bearer` on every `/api/*` request, SSE included. Compare in constant time: hash both sides, then `timingSafeEqual` (equal length by construction).
- **Client tokens, a second scope (native clients).** The browser extension and the Mac app need a token that outlives one run. `tidegap clients add` (or the page's "Connect an app") mints a `tgc_` token and shows it once. The registry `ui-clients.json` (0600, atomic write) keeps only its SHA-256. The server hashes the bearer once and compares it with every stored hash in constant time, without stopping at the first match. It re-reads the registry when the file changes, so a revoke applies on the next request. A malformed registry means "no clients"; the server stays up. A client token never reaches `/api/clients*`: only the page token mints or revokes. A client token also gets 403 on `POST /api/tasks` (agents create tasks). `POST /api/tasks/<id>/reply` takes the page token or a `macos` client token, never an extension origin (D1, 2026-10-19).
- **Extension origins: `/api/*` only, client token only.** `chrome-extension://`, `moz-extension://` and `safari-web-extension://` plus an id are accepted. With the page token they get 403, so a leaked page link cannot be replayed from an extension; static files get 403 too. `/api/integrations*` (Settings → Integrations, bot token setup) is a third class: the page token or a `macos` client token, and never an extension origin, so a `macos` token pasted into an extension still gets 403. The routes never return the bot token (last 4 characters only) and are rate-limited per server. The origin is not authentication (any local process can send any `Origin`); it only keeps web pages out. The token stays the authentication. An origin allowlist keyed to the extension id does not work: Firefox and Safari use a random per-install UUID. The full matrix is in `docs/spec/ui-client-api.md`.
- **Discovery file without a secret.** `ui.json` (0600) names the pid and port for the Mac app and holds no token. It is removed on close only when it names this pid.
- **Accepted risk: port squatting on the fixed port 47821.** While `tidegap ui` is down, a process that binds the port first receives the extension's bearer token. Accepted for a single-user Mac on 2026-10-17; revoke the client if you suspect it. Signed requests would remove it and were not built.
- **A title reaches an extension only through `titles.ts`.** A derived title is the first line of a prompt or a command; an extension caller gets the runner's words for it. `handleApi` runs an extension request inside `asExtension`, and every answer an extension can reach builds its `title`, `display_title` or job title with `shownTaskTitle` or `shownJobTitle` (page-only views read the stored title). A task refusal goes through `shownTaskRefusal` and a job refusal through `shownJobRefusal`; both fail closed for an extension: an allow-list of core's sentences that name only ids, states, times and numbers (the caller's own input only as an ISO instant the server parsed), the auto-pause refusal without its error line, anything else `Tidegap refused this action.` A sentence core adds or rewords needs a rule there. The summary's readiness notes go through `shownReadiness`: the `TIDEGAP_CLAUDE_BIN` note names the setting, not its path, and an unknown note is left out, as `/api/status` is refused to an extension for its paths. A new route or view never branches on the caller for a title, and never spreads a task or job record into an answer (`{...record}` carries the raw title past the one point). `test/ui-extension-titles.test.ts` sweeps every route the spec allows an extension with a canary prompt and fails on a route it has no request for.
- **One request scope, entered where the caller is decided (#422, #424).** The scope is one `AsyncLocalStorage` run in `handleApi`; no route asks who called. A scope like this is proved, not assumed: two requests in flight at once (one page, one extension) each get their own answer; a request that fails leaves no scope behind; and no cache keeps a value built inside the scope. The readiness cache hands every request in flight the promise the first request made, so a test starts one slow readiness read from an extension request, joins page requests to it, and checks that each caller still gets its own titles. A guard written as "deny the extension" (the spend refusal on `/api/usage`, the `/api/status` refusal) is safe only because `server.ts` decides `ctx.caller` in one place and defaults to the narrowest caller: anything that is not the page token, or a `macos` token from a non-extension origin, is `extension`. A second place that sets the caller, or a default to the page, turns every such guard into a leak.
- **No CORS headers.** Other origins cannot read responses.
- **CSP plus `nosniff`, `no-referrer`, `no-store`.** `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'none'`.
- **Fixed static file map** (`/`, `/app.js`, `/app.css`). No request path reaches the disk, so there is no traversal surface. New front-end modules are added to the map one by one; the rule still holds.
- **State changes only by POST.** A GET on a mutating route returns 405. A link or image tag cannot change state.
- **Writes need a JSON content type and a size cap (ui v2).** Routes that read a body (quick add, cancel, reschedule, reply, clients) accept only `Content-Type: application/json` (415 otherwise) and at most 64 KiB (413). A cross-site HTML form cannot send that type without a CORS preflight, and the server answers no preflight. Bodies are strict JSON objects; an unknown field is 400. Body-less routes (read, unread, run-now, dispatcher/start, clients revoke) refuse a non-empty body, which keeps the v1 page's bare mark-read POST working.
- **Bearer header, never a cookie.** Every POST carries `Authorization: Bearer`. A cookie would ride along on cross-site requests; the header cannot.
- **Write, never dispatch.** The server's `Scheduler` has no provider adapters, so an action can only change the ledger. A refused action returns 409 with the core's one-line rule. "Start dispatcher" spawns the same `tidegap` binary as a separate detached process.
- **Never open a file in a folder macOS guards, and prove it by tracing (#252).** On macOS a read under `~/Documents`, `~/Desktop`, `~/Downloads` or iCloud Drive can wait on a privacy prompt with no timeout, and the page hangs. A settings, env or secrets file that is a link into such a folder answers 409 `guarded_folder` (file, folder, fix) on the settings, integrations and job secrets routes; other readers skip it. `openable(path, guard)` in `packages/cli/src/providers/macos-privacy.ts` decides with `lstat`/`readlink` only. The guard is threaded through `RegionInputs`, `IntegrationsConfig` and `ApiContext`, so each reader receives it rather than calling a global. Acceptance for "never opens X" is a trace of every `fs` call while each route runs with the files linked into `~/Documents`, not a reading of the code: the first pass guarded the obvious routes, and the review's trace of 13 routes found four more readers (the queue action scheduler's run limits, readiness, the quota and usage settings, the old-names notice). Tests: `packages/cli/test/ui-settings-guarded.test.ts` (`~/Documents` stays empty; on Linux nothing is refused). A new reader of a config file takes the `guard` argument and gets a row in that test.
- **A request never waits long on a file lock (#252).** `withFileLock` takes a per-process wait budget. `tidegap ui` sets 250 ms before it serves, so a contended settings write answers the existing "Try again" 500 and other requests wait no longer; the CLI keeps 5 s. `docs/spec/ui-client-api.md` documents both.
- **A route that replaces an install asks for a click, names nothing and runs detached.** `POST /api/update` needs `X-Tidegap-Confirm: update` on top of the origin and token checks: a cross-site form cannot set a custom header, and a cross-site fetch with one needs a preflight the server never answers. The body names no version, package, path or command; the server picks the service copy and the latest release. It allows 3 attempts in 10 minutes and one run at a time (the update lock). The worker runs in its own session from the copy's own `node` and script as an argv array, no shell, with provider keys and every Tidegap key but the release check switch and the runtime folder removed from its environment, so it outlives the server that started it. Its state file holds its pid and start time; a reader vets both against `ps` before it believes "running", else the run reads as failed at the step it reached (`vetting-a-process-by-pid-before-signalling.md`, "A state file that says running proves nothing").
- **The update route, as the reviews left it (#450).** Three points the first version did not have:
  - **Page or Mac class only.** `POST /api/update` sits in the page-or-Mac set of `server.ts`: an extension token, or any token from an extension origin, gets 403 before the confirm header is read. A browser extension has no reason to start an install.
  - **No side effect before the checks.** Origin, token, class and confirm header all answer before the route reads the run file, counts an attempt, takes the lock or loads the update code. The limiter counts only requests that passed every check and found no live run, so a refused request cannot use up the 3 starts.
  - **An old server knows at once that it is old.** After the worker replaced the copy on disk, the page server still runs the old code, and its routes that load code from disk (the service install, the update route itself) must refuse with `restart_needed`. The server read the installed version at most once a minute, so for up to 60 s after a finished update it still answered as current. `updateSource` (`packages/cli/src/update/cache.ts`) now reads the installed version again as soon as the run's state changes. Any cache of "what is on disk" in a long-lived process is invalidated by the event that changes the disk, not only by its timer.
- **Generic error bodies.** Never return exception text. Refusals are 409 with the core's rule; anything else is 500 with a fixed body (see `../logic-errors/compare-and-set-task-transitions.md`).

## Live updates (SSE)

- The server polls the store (`data_version` poll, `pollMs`) and keeps a per-task fingerprint map (`events.ts`). It emits an event only for tasks whose fingerprint changed or vanished. There are no DB triggers or file watchers.
- The browser re-renders on `tasks` events. It also re-renders on the `hello` event after a **reconnect**, because changes made while the stream was down emit nothing.
- Guard the poll callback so one thrown error does not kill the stream.

## Provider quota

The forecast endpoint calls a provider. The page asks on every change event, and each client polls `/api/summary` every minute. Cache each answer for a short time per request key (`forecastCache` in `api.ts`, WeakMap keyed by context); `/api/forecast` and `/api/summary` share it. Without it, a busy ledger burns the user's quota. A feed failure in the summary is a field (`forecast_ok: false`), not a 5xx.

## Why it matters

Review of PR #45 found missing Host/Origin checks, error text in bodies, an unguarded poll and an uncached forecast. Each looked safe on a "local only" assumption.

## Related

- `client-tokens-and-extension-origins.md`: why client tokens, and the `/api//clients` normalisation bypass.

## Front end

Browser-side rules (text-only rendering, token in memory, optimistic writes, SSE reconnect) are in
`dependency-free-task-ui-patterns.md`.
