---
title: "A network request the user did not ask for: the review list that found the real gaps"
date: 2026-12-25
category: best-practices
module: packages/cli/src/update (check.ts, cache.ts, settings.ts), scripts/qa/env.mjs, scripts/ui-seed.mjs, apps/web/src/app/privacy/page.tsx, apps/web/content/docs/09-config.md
problem_type: best_practice
component: tooling
severity: high
applies_when:
  - "A feature makes a network request on its own, on a timer or at start, with no user action"
  - "A feature reads a URL from the environment and sends a request to it"
  - "A feature adds an off switch for outbound traffic"
  - "A script or test environment starts the CLI or the page server"
  - "The privacy page or the config docs describe what the product sends"
tags: [network, outbound, privacy, update-check, registry, redirect, off-switch, do-not-track, credentials, qa-env, codeql]
---

# A network request the user did not ask for

## Context

#445 added the product's first request that the user did not start: once a day, the tick and the page server ask the npm registry for the `latest` version of `@tidegap/cli`. The request is small (`GET <registry>/@tidegap%2fcli/latest`, no body, no Tidegap header, no identifier). The work unit passed its tests, and the review still found six gaps, each with a fix in the merged PR. The list below is the review list to run on the next request of this kind. URL rules for requests the user typed (webhooks, ntfy) are in `channels-url-policy-and-child-process-rules.md`; this note is about the request the product makes by itself.

## The list

- **Follow no redirect.** A redirect sends the request to a host nobody chose. `askRegistry` passes `redirect: "manual"`, and any status other than 200, a 3xx included, is the error `http`; the body is cancelled, not read.
- **Cap the answer.** The `latest` document is a few kB. The body is read to at most `MAX_ANSWER_BYTES` (1 MiB), then cancelled with the error `bad-response`. Without the cap, a broken or hostile registry could fill the tick's memory.
- **Strip a URL taken from the environment.** `npm_config_registry` can carry a user name, a password (often a token), a query or a fragment. `latestUrl` keeps only the origin and the path, http and https only; anything else gives the public registry. `.npmrc` is not read. The first version built the path with a `.replace`, and CodeQL raised `js/incomplete-sanitization`; the path segment is now a literal.
- **Read the off switch before the request code loads, and off means no trace.** `checkForUpdateWhenStale` (`cache.ts`) tests the environment first, then the cache, then the env file's off keys, and only then loads `check.ts`. With the check off there is no module load, no lock file, no cache, and no `~/.tidegap` folder created. The first version read the env file after the load. The off keys are `TIDEGAP_UPDATE_CHECK` (0, false, off, no) and `DO_NOT_TRACK` (1, true, on, yes), in the environment or in the env file, because a shell export does not reach the background service.
- **Turn it off in every test and QA environment, explicitly, and check each script that starts the program.** The vitest global setup, `createQaEnv` (`scripts/qa/env.mjs`, also used by perf) and the spawn tests set `TIDEGAP_UPDATE_CHECK=off`. The review found one more: `scripts/ui-seed.mjs --serve` filtered every `TIDEGAP_*` variable out of the child's environment, so its `tidegap ui` would have asked the real registry. Search for each place that builds a child environment, not only for the shared helper.
- **Publish one sentence per fact, each with the code line behind it.** The privacy page and `09-config.md` say what is sent, to which host, when, what is kept, and how to turn it off. The work unit wrote a table "published sentence -> code line"; the review used it and found a sentence that was wrong ("as with any npm call" said npm sends the same headers; it does not). Write the table first, then the page.

## Why each item matters

Each gap was invisible to a test of the happy path: a redirect, a 2 MiB answer, a token in an environment variable, an env-file off switch and a seed script all need a test that someone thought to write. The fixes added 15 tests to `packages/cli/test/update-check.test.ts`, among them a loopback suite with Node's own fetch: default headers only, a 302 not followed, a 2 MiB body cut, and a server that never answers gets its socket closed on the timeout.

## Related

- `channels-url-policy-and-child-process-rules.md`: requests to URLs the user typed.
- `../logic-errors/an-unrefd-timeout-times-nothing-out.md`: the defect the same review found in the request's timeout.
- `../tooling-decisions/bundling-a-node-cli.md`: why `check.ts` imports nothing at run time.
