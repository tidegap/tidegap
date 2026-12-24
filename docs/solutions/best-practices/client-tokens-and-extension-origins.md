---
title: Client tokens, not extension-ID allowlists, for native clients of a local web UI
date: 2026-10-17
category: best-practices
module: packages/cli/src/ui (server.ts, clients.ts), docs/spec/ui-client-api.md
problem_type: best_practice
component: tooling
severity: high
last_updated: 2026-12-24
applies_when:
  - "A browser extension or native app must call a loopback HTTP server"
  - "Matching URL paths for an access rule in a hand-written router"
  - "A native client opens the page on a given view, or shows a count next to a filtered list"
tags: [loopback, client-tokens, extension-origin, path-normalisation, auth-bypass, jobs, no-body, pagination, one-shot-request, badge, allow-list, default-deny, second-review]
---

# Client tokens and extension origins

PR #63 gave the extension (#64) and the Mac app (#65, #66) a way into `tidegap ui`. The full rules are in `loopback-web-ui-hardening.md`; this doc keeps the reasons and the bug review found.

## Decision: a revocable client token, not an origin allowlist

- The page token is random per run and lives in a URL fragment. A client needs a token that survives restarts.
- `tidegap clients add` mints a `tgc_` token, shown once. The registry keeps only its SHA-256 (file mode 0600, atomic write). The server re-reads the file on change, so `revoke` applies on the next request.
- **Why not allow only known extension IDs:** the ID is not stable. Firefox and Safari give each install a random UUID; Chrome's ID changes between an unpacked and a store build. An ID is also not a secret: any local process can send any `Origin`.
- So the origin only keeps **web pages** out (extension origins are accepted on `/api/*` and never on static files or with the page token). The token is the authentication.

## The bypass found in review

Rule: `/api/clients*` accepts the page token only; a client token must never mint or revoke clients. The check compared the raw request path with `startsWith("/api/clients")`. The router drops empty segments, so `/api//clients` reached the same handler and skipped the check. A client token could then mint a new client.

Fix (`server.ts`): compare **normalised segments** (empty segments dropped), the same way the router does. Test double slashes everywhere a path rule exists: `/api//clients`, `/api/clients//`, `/api///clients`, `/api//clients/<id>/revoke` (`ui-server.test.ts`).

General rule: an access check and the router that dispatches must share one path normalisation. If they parse separately, one of them can be fooled.

## Update 2026-10-17 (PR #81)

A client token gets 403 on `POST /api/tasks` and `/reply`; creating work needs the page token. A leaked client token can then read and reschedule but not queue new prompts. The Mac app and extension lost Quick add for this reason. Telegram side: `telegram-channel-security.md`.

## Update 2026-10-19 (PR #96)

A third rule class: `/api/integrations*` accepts the page token or a client token of kind `macos`, and never an extension origin. The check looks at the origin, so a `macos` token used from an extension still gets 403; an `extension` client token gets 403 there too. Same normalised-segment split as the other path rules. Details: `telegram-channel-security.md`, `docs/spec/ui-client-api.md`.

## Update 2026-10-19 (owner decision D1)

`POST /api/tasks/<id>/reply` moved from page-only to the page-and-Mac-app class, next to `/api/integrations*`: the page token or a `macos` client token, never an extension origin. `POST /api/tasks` stays page-only.

Why: a reply continues a task an agent already created; it does not queue new work from nothing. The Mac app is the user's own desktop surface, and QA (K1, S2.15/S3.9) showed the reply form failing with "forbidden" there. The extension keeps the narrower rule because its token sits in a browser profile. Accepted cost: a stolen `macos` token can now queue a follow-up prompt on any finished task and, with run-now (open to client tokens since R22), have the daemon run it soon. The reply keeps the parent's origin (`keepOrigin`), so it runs in the parent's origin session with that session's tools. There is no rate limit on reply for any token. It still cannot create a task from nothing.

Verdict (review of #109): no mitigation now. The token sits in a 0600 file in a 0700 directory and the server binds loopback only, so whoever can read the token already runs code as this user; reply adds no capability across a trust boundary. Revisit if a `macos` token can ever leave the machine or the server binds beyond loopback: then drop `keepOrigin` for client-token actors, or refuse run-now on a reply a client token created.

The same verdict, applied to the result file (review of #428): the write of `output_path` takes an allowed folder from the stored body (`handoff.cwd`) without checking it again. Only a program that can write the 0600 ledger can make such a row, and that program can queue a command row anyway, so the guard would add nothing across a trust boundary; the protected-folder rules still apply at the write. No own PR: the check goes into the next change that touches `writeOutputFile`.

Two lessons:

- A permission rule that hides an action must also reach the action flags. `actions` was computed without the caller, so every client saw `reply: true` and got a 403 on Send. The server now passes `canReply` into the API context, and `actions.reply` is `false` for a caller that cannot reply.
- The reply check uses the same normalised-segment split as the router; `/api/tasks/<id>//reply` and `/api//tasks/<id>/reply` are tested for the extension token.

## Update 2026-10-26 (jobs in the Mac app and extension, PRs #154, #156, #157)

- **Body-less routes take no body at all, not even `{}`.** `POST /api/jobs/<id>/pause`, `/resume` and `/run-now` are body-less, like task run-now. `checkBody(req, "none")` answers 400 "this route takes no body" to any non-empty body (`packages/cli/src/ui/server.ts:264`; rule in `loopback-web-ui-hardening.md`). The plan text for the Mac app (U12) first described these calls with a body; #156 corrected it before the client shipped. The Swift client passes `body: nil` (`APIClient.jobAction`), and a test checks that `pauseJob` sends no body. Check `docs/spec/ui-client-api.md` for the body shape of each route before writing a client call.
- **Filter first, then cut to the display limit.** The popup hides job runs from its task list (the Jobs section shows them). It asks for `limit=100` active tasks (`ACTIVE_PAGE`, `apps/extension/src/lib/api.js:77`), drops rows with a `job_id`, then keeps `TASK_LIMIT` rows (`apps/extension/src/popup/model.js:46`). Asking for exactly the display limit would show fewer tasks, or none, when job runs fill the page.

## Update 2026-10-27 (PR #171, apps follow-ups)

- **A count and a filtered list must agree in words.** The extension badge counts the summary's `active` tasks, job runs included; the popup list hides job runs. With only job runs queued, the badge showed a number over "No tasks queued". `emptyText(active, listed)` (`apps/extension/src/popup/model.js`) now says "No other tasks queued." when `active` is larger than the listed rows. No API change was needed.
- **A "open the page on this view" request is an event, not state.** The Mac app kept the last view request (a job form) in its model, so a page window that was closed and created again opened that form again. Now each request carries an id; the page window reports the id after it sets the hash (or when the load fails), and `AppModel.viewApplied(id)` drops only that request, so a newer one keeps waiting. The model also drops it when the connection goes away. A recreated window opens the Agenda. The one-shot path has no automated test (no app test target).
- **Read the run status a client acts on from every in-flight state.** `Job.isRunning` in TidegapKit counted only `running`, so Run now stayed visible for a Batch run (`submitted`). It counts both now; the menu line reads "in a provider batch, by HH:MM" from the run's deadline, and "running since HH:MM" from `next_run.started_at`, with "running now" for a server without the key.

## Update 2026-12-18 (PR #404): a less trusted caller gets an allow-list, never a cut

- **A deny-list leaked.** The first fix for the extension token set the fields it named (command, prompt, folder) to `null` and sent the rest of the full object. The review found error lines, run output, secret names, a session id and the pause reason text still in the body. Every field added later would have gone out too. The fix is default-deny: `EXTENSION_FIELDS` and `picked()` in `packages/cli/src/ui/jobs-api.ts` list what the extension may read, and a field nobody listed is not sent. A task's detail for the extension is its list row; an unknown failure cause is a fixed sentence. Check every released client version against the list before you cut: it must read only listed fields.
- **The caller kind comes from the token.** Another signal (the request origin) can only lower it, never raise it. No query or header changes it; a test sends the raising parameters and expects the cut answer.
- **A second, independent reader found one more door.** After the allow-list, a second review followed every route an extension token can reach and found that the Retry confirmation of a failed command task still carried the command and the folder (also on main). Its states now go through the same list (`EXTENSION_FIELDS.task_action_states`). When the fix is a list of allowed fields, review the routes, not the list: a door is a route that builds its body from a helper outside the list.

