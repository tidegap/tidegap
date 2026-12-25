---
title: "Start-up of a Node CLI: a thin entry, lazy imports, a bundle with V8's compile cache, and separate bundles for the resident processes; the packing, cache-folder, licence and routing traps"
date: 2026-12-05
last_updated: 2026-12-25
category: tooling-decisions
module: packages/cli (src/index.ts, src/program.ts, src/entries/, scripts/bundle.mjs, package.json files), packages/core-ts/src/providers/http.ts
problem_type: tooling_decision
component: tooling
severity: medium
applies_when:
  - "Changing what a CLI command imports at start-up, or adding a dependency to @tidegap/core or @tidegap/cli"
  - "Changing the files list of a published package, or how the release packs it"
  - "Moving an import from start-up to first use"
  - "Enabling a Node cache that writes to disk"
  - "Adding or changing an option of `tidegap ui` or `tidegap channels serve`, or a global option"
  - "A size budget (moduleBytes, tarball bytes) fails by a few percent after an import change"
  - "Adding a devDependency that a production dependency names as an optional peer"
  - "Adding a lazy `import()` of a module that itself imports shared code"
tags: [cli, start-up, esbuild, bundle, compile-cache, lazy-import, undici, pnpm-pack, npm-pack, files-field, third-party-notices, esm-hoisting, resident-entry, argv-routing, build-stamp, getBuiltinModule, bundle-placement, lazy-import-from-program, latin-1, two-byte-strings, devOptional, omit-dev, lazy-init-wrapper]
---

# Bundling a Node CLI

## Context

Every CLI start loaded the whole program: 287 modules (3.07 MB), about 125 ms for an ordinary command against a 27 ms `node -e 0`. `--version` paid the same, and the plugin wrapper, every new session and the Mac app (every 5 minutes) call it. PR #332 (units U6-U8 of the batch 46 plan) fixed it.

## Decision, from a measured comparison

Same window, two rounds in opposite order, mean of 9 command and hook start-ups:

| Variant | Modules | Bytes | Mean start |
|---|---|---|---|
| 0.29.1 | 287 | 3.07 MB | 124-126 ms |
| thin entry + lazy `undici` and `Intl` | 178 | 1.94 MB | 87 ms |
| + lazy command imports | 159 | 1.80 MB | 83-95 ms |
| + compile cache only | 178 | 1.94 MB | 79-81 ms |
| **single-file bundle + compile cache (shipped)** | **4** | **1.01 MB** | **54-55 ms** |

Lazy imports per command helped less than expected: `buildProgram` reads values from several command modules while it builds the commands, and every command module imports the core barrel. Resolving and reading about 180 separate files cost about 28 ms per start by itself, which only a bundle removes. `--version` now loads 1 module (30 ms).

## Traps found on the way

- **ESM static imports are hoisted, so `--version` needs its own entry.** A check of `process.argv` at the top of `index.ts` runs after every static import has loaded. `dist/index.js` is now a thin entry: a bare `--version` or `-V` prints the version from `package.json` (the bytes commander printed); anything else does `import("./program.js")`. `entry.test.ts` compares the output with commander's.
- **`pnpm pack` and `npm pack` build different file lists from the same `files` field.** The release packs with `pnpm pack`; the first package test used `npm pack`. From the same `files` field, `pnpm pack` shipped 38 `.map` files that `npm pack` left out, so the test passed and the release would not have. The `files` list now names `.js` and `.d.ts` files explicitly, and `package-files.test.ts` checks the file list from `pnpm pack`. Test a package with the tool the release uses.
- **The compile cache's default folder is the shared temp folder.** `module.enableCompileCache()` with no argument writes under the system temp folder; on Linux another user can plant entries there. The entry passes `~/.tidegap/cache/node-compile-cache` and enables the cache only when `~/.tidegap` exists, so a first run creates no folder in a home that has none. `NODE_DISABLE_COMPILE_CACHE` turns it off; a `NODE_COMPILE_CACHE` the user set wins. A folder it cannot write changes no output.
- **Inlined dependencies need a notices file.** The bundle inlines `commander` (MIT). `packages/cli/scripts/bundle.mjs` writes `dist/THIRD-PARTY-NOTICES.txt` from the bundle's inputs, and the package test checks it is in the tarball.
- **A lazy import must fail with the same error as the static one.** `undici` (110 modules) is now imported on the first call that needs a time limit. With `undici` unresolvable, the call rejects with the same `ERR_MODULE_NOT_FOUND` code and message as the static import, and never falls back to Node's `fetch` (`http-limit.test.ts`).
- **A cached import promise caches its failure.** `loading ??= import("undici")` keeps a rejected promise, so one failed import fails every later call in the process. That is the intended behaviour here (the same as a failed static import), but a lazy import that should retry must clear the cached promise on rejection.
- **A bundled module must still find its files.** Each bundled module keeps the `import.meta.url` of its own file, so `ui/`, `package.json` and `better-sqlite3` resolve as before. The core's `providers/http.js` stays outside the bundle and is imported from the installed core, so `undici` resolves from the core's own dependencies.

## Resident entries: three bundles, not one (PR #346)

The two processes that stay up all day, the Telegram listener (`channels serve`) and the page server (`ui`), loaded the whole 1.0 MB program. `scripts/bundle.mjs` now writes three bundles: `dist/program.js`, `dist/entries/channels-serve.js` and `dist/entries/ui-server.js`. Each holds only the code it runs, so the core code they share is in each of them.

- **The executable routes before commander parses, and only exact shapes.** `dist/index.js` (still the `bin`, the file the units and the Mac app run, and the process name `ps` and the Mac app match) imports an entry for `ui` and `channels serve`. The entry runs the argv only when every word is an option it knows, each at most once, each value a plain word (`--port` digits only); anything else (`--help`, `--opt=value`, an unknown or repeated option, a global option) goes to the program, so commander's text and exit codes stay. An entry that fails to load also leaves the argv to the program, so `ui --help` still prints. The program's own `ui` and `channels serve` import the same entry and call its action: one action on both paths. `resident-entry.test.ts` pins the program's option tables for both commands and the root's, and checks that every argv an entry accepts gives the options commander gives. An option added to the program fails that test until the entry learns it or leaves it to the program.
- **Two copies of the core in one process are harmless only while the program runs nothing before the action.** On the program path (`tidegap ui --port=1`), the program's copy of the core is loaded and the entry's copy runs. That is safe because neither copy has a module top level with side effects (no `process.on`, no global dispatcher, no `process.title`), the program has no `preAction` hook, and only plain options cross from one copy to the other. A hook or a top-level side effect added to the program would run in a copy the entry never sees.
- **One stamp on the three bundles.** `bundle.mjs` writes nothing until all three are built and puts one hash of every file they read on each first line (`// @tidegap/cli build <16 hex>`). The same sources give the same bundles, clean or incremental. `package-files.test.ts` checks that the built and the packed bundles carry one stamp, so a bundle left from another build (an `rsync` of part of `dist`, `tsc --watch` replacing one, an old `dist/entries` in a pack) fails it. The version is not a build-time constant: every bundle reads `package.json` at run time.
- **Separate bundles beat code splitting here.** One esbuild build with shared chunks loaded more code in every process (channels 465 → 710 KB, `status` 4 → 7 files) and a higher listener RSS at 60 s. Separate bundles cost size on disk instead: tarball 486 → 760 KB, unpacked 1.63 → 2.57 MB, the runtime folder 4.65 → 5.59 MB; a cold start (empty compile cache) is still faster (`status` 72 → 59 ms). The two entries share 450 KB of code (the listener has only 5 KB of its own), so a shared chunk or one bundle for both would save about 450 KB unpacked, but each gives back an enforced gain: a chunk is one more file for the listener (modules 3 → 4), one bundle loads the page server's 130 KB into the listener (466 → 597 KB).
- **Network built-ins load on first use.** `node:http`, `node:https`, `node:dns` and `node:tls` come from `process.getBuiltinModule` (Node 20.16+, the engines floor is 20.18.1) at the first send, not at start: `node:http` alone cost about 8 ms per CLI start. It is synchronous, so two first sends at once need no guard, and it bypasses ESM loader mocks, which no test uses for these modules.

## What belongs in which bundle: one import moves code, and a test must say where it lives

- **One import pulls a whole module tree into a bundle, and the size gate shows it only as a small rise.** The redesign's server words and action states (`packages/cli/src/ui/views/`) belong to the page server. In #358 `packages/cli/src/commands/jobs.ts` imported the views directly, so the CLI program (`status` and every other command) carried the view code too. The only signal was `ui-commit@20k moduleBytes` +1.9 % over budget, and the first proposal was to raise the budget. Review traced it to that import: after the fix `program.js` was 5 KB smaller. Before you raise a size budget, find which bundle grew and through which import (esbuild's metafile names the importer).
- **Pin the placement with a content test, not with a size budget.** Since #362 `package-files.test.ts` checks one fixed sentence from each view module: present in `dist/entries/ui-server.js`, absent from `dist/program.js` and `dist/entries/channels-serve.js`. A budget moves for many reasons; a missing or present sentence names the leak.
- **Code that belongs to the program and is used rarely by a resident process: import it lazily from the program's bundle.** The page's "Start it with the Mac" button runs the CLI's install code. A static import would copy it into the page server's bundle (about 11 KB, and two copies of one action). `service-install.ts` does `await import("../program.js")` on the first click, and `bundle.mjs` keeps that path external; the test above checks the install text is in the program only and the page server holds the dynamic import.
- **A lazy `import()` of a module that statically imports shared code makes every bundle bigger, not smaller.** In #445 the daily version check was a lazily loaded module, so that a fresh cache loads no network code. Its first version also held the stale test, the lock and the cache write, so it imported shared modules that the program imports statically too. esbuild keeps one copy of a module in a bundle; when that module is reached both statically and through a dynamic `import()`, it wraps the module and everything it reaches in a lazy-init function. That added about 15 kB to every bundle, and the size gate showed it only as a rise of under 2 %. Fix: the stale test, the lock and the cache write sit next to the caller (`checkForUpdateWhenStale` in `packages/cli/src/update/cache.ts`), and the lazy module (`packages/cli/src/update/check.ts`) imports nothing at run time; its types come through `import type`, which esbuild drops. Rule: a module behind a lazy `import()` is a leaf: it takes what it needs as arguments. Its header says so, so the next change does not add an import to it.
- **Code moved to its own entry comes back through a shared words module (#450).** `tidegap update` lives in `dist/entries/update.js`, and `package-files.test.ts` checks that its sentences are absent from the other bundles. The page's Update route imported a few sentences from `update/words.ts`, and that one import carried every update sentence into `ui-server.js`: five CI jobs failed on the package-files test. The fix splits the words: `update/page-words.ts` holds only what the page server says, and `words.ts` spreads it, so both say the same sentence. The environment deny list that the update and the route share sits in `update/tool-env.ts` the same way: one constant, no imports. Rule: a module that two bundles need is its own small file with no imports of its own, never a part of one side's big module.

## Latin-1-only bundles (#361)

One character above U+00FF anywhere in a bundle makes V8 keep the whole source string two-byte: about 0.9 MB more heap per process. esbuild escapes strings and templates (`charset: "ascii"`), but not regex literals or `String.raw` sources, and 35 such characters sat in the notice text normalizer. They are now written as `\u` escapes in the source, and `bundle.mjs` refuses to write a bundle that holds a code unit above U+00FF, naming the character and its context. Measured: `status` peak RSS -1.6 MB, channels heap 11.7 → 11.0 MB.

## A devDependency that is also an optional peer survives `--omit=dev` (#337)

0.30.0 added the two provider SDKs to the CLI's `devDependencies`. `@tidegap/core`, a production dependency, names both as optional peers. npm marks a package reached by a dev edge from the root and by a `peerOptional` edge from a production package as `devOptional` (not `dev`), and `--omit=dev` keeps a `devOptional` package unless optional packages are omitted too. A runtime folder built by `npm install --omit=dev` inside the unpacked CLI grew from 6 MB / 601 files to 68 MB / 8,617 files, and API tasks started making real SDK calls where 0.29.1 failed "not installed". Global and `npx` installs were not affected, so only the install the product's own runtime uses showed it. The SDK devDependencies are gone (pnpm still resolves the optional peers in the workspace). Guard: the `pnpm perf` workload `install-unpacked-cli` packs, unpacks and installs the CLI and requires the exact set of installed package names (`@tidegap/core`, `undici`).

## Proof that nothing changed for users

stdout, stderr and exit code byte-identical to 0.29.1 for 25 command lines, with no ledger and with a 1,000-task ledger (50 of 50), from the build and again from a `pnpm pack` + global install copy. `plan` and `grid` need the clock text masked and `Math.random` seeded (the window pick breaks ties randomly).

## Related

- `../best-practices/measure-the-installed-product-before-optimizing.md`
- `../developer-experience/performance-gate-counts-not-time.md` (module counts exact, bytes +3 %)
- `trusted-publishing-release-workflow.md`
