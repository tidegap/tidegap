---
title: "Replacing a released page whole: map every released link, make old files answer 404, and list what each deleted test guarded"
date: 2026-12-15
category: workflow-issues
module: packages/cli/ui (shell.js OLD_ROUTES, index.html), packages/cli/src/ui/server.ts (static map), packages/cli/test (ui-shell, ui-page-static), scripts/qa/ui
problem_type: workflow_issue
component: development_workflow
severity: medium
applies_when:
  - "A new page, view set or client replaces a released one in one PR"
  - "A PR deletes tests together with the code they covered"
  - "Released apps (an older Mac app, browser extension) still open links into the page"
tags: [redesign, migration, deep-links, old-routes, deleted-tests, test-coverage, static-files, 404, released-clients]
---

# Replacing a released page whole

## Context

#392 made the redesigned page the only page: the switch `TIDEGAP_UI_NEXT` went away, the old page's 28 files, its tests and its browser flows were deleted, and the new page's files moved up into `packages/cli/ui`. The released Mac app 0.32 and browser extension 0.32 keep running against a new server, and both open links into the page.

Three kinds of loss do not show in a green test run of such a PR: a released link that lands nowhere, an old file that still answers, and a behaviour whose only test was deleted.

## Released links: a table, read once

- Every link a released client or a document can open is a row of `OLD_ROUTES` (`packages/cli/ui/shell.js`), rewritten once to the nearest new view. A token link `#token=<t>&view=<v>` goes through the same table. Unknown links go to `#/agenda`. `ui-shell.test.ts` holds each row.
- Collect the rows from the released clients' source, not from the old page's router. The review found the Mac app 0.32's Settings link (`view=settings`), which the first table did not have; it now opens Settings › Notifications.
- An id taken from an old link is a path segment. An id of dots only (`#/task/..`, `%2E%2E`) opens the view alone, never another API path (review fix).
- The API keeps its shape for the released clients. Routes only the old page used (`/api/forecast`, `/api/series/<id>`) stay, because a released client may call them.

## Old files: 404, and the map is the list

- The old files answer 404 (`ui-page-static.test.ts`, "the old page's paths, the old ui/next paths and other spellings answer 404"); a stale file does not stay half-served. The pack listing test checks that the package carries every page file and nothing of the old page.
- The static map and the folder are one list: a test checks that the map lists exactly the files in `ui/` and that `index.html` links each of them but the avatar. The avatar of the Telegram bot was missing from the map behind the switch and answered 404; the test now holds it.
- A browser asks for `/favicon.ico` on its own. A page with no icon logs a 404 in the console of every visit; the page declares an empty icon (`<link rel="icon" href="data:,">`). Found by the review's browser visit, not by a test.
- Proof on the packed tarball, unpacked in an isolated home: each of the 45 page files answers 200, and a visit of every view logs no console error.

## Deleted tests: what did each one guard?

The tests deleted with the old page guarded behaviours, not files. Some of these behaviours the new page has too. Before the merge, build a table with one row per deleted test: the deleted test, the behaviour it guarded, and the test that guards it now, or "not guarded".

The table for #392 found these behaviours not guarded by any test: a case for every task action key the server sends, the Copy chip and the clipboard failure, the plain-http warning of a channel, the job form's debounce and out-of-order answers, an older jobs-list answer that replaces a newer one, an event without ids while the page is hidden, a failed catch-up, the region search ranking, and Reconnect for an old hook install. #394 added one small test per behaviour and checked each fails with its behaviour removed. The table also found six old browser-flow checks that were still valid but not ported; the review had them ported into `scripts/qa/ui` before the merge (Move with a passed time, a job's end by date and by count, a job run's Open job, the status bar's Start it and Connect Claude Code).

Left open: Open on an attachment in the Mac app 0.32's window does nothing (WebKit refuses `about:blank` there). The page cannot tell the 0.32 window from a browser; see the downloads part of `../best-practices/webkit-page-routing-as-a-tested-state-machine.md`.

## Rules

- A replacement PR carries three lists: the released links and where each lands, the removed files (each tested to answer 404), and the deleted tests with what guards each behaviour now.
- "All tests pass" says nothing about the tests that were deleted. A row "not guarded" is a test to write before the merge, or a named gap in the PR.
- A test file is the best source of what a behaviour was. Read the deleted test before you delete it.

## Related

- `../developer-experience/deterministic-ui-screenshots.md` (the pictures of the new page)
- `renaming-a-published-multi-package-project.md` (the other change that has to keep released clients working)
