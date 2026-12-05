---
title: "Start-up of a Node CLI: a thin entry, lazy imports, then a single-file bundle with V8's compile cache; the packing, cache-folder and licence traps"
date: 2026-12-05
category: tooling-decisions
module: packages/cli (src/index.ts, src/program.ts, scripts/bundle.mjs, package.json files), packages/core-ts/src/providers/http.ts
problem_type: tooling_decision
component: tooling
severity: medium
applies_when:
  - "Changing what a CLI command imports at start-up, or adding a dependency to @tidegap/core or @tidegap/cli"
  - "Changing the files list of a published package, or how the release packs it"
  - "Moving an import from start-up to first use"
  - "Enabling a Node cache that writes to disk"
tags: [cli, start-up, esbuild, bundle, compile-cache, lazy-import, undici, pnpm-pack, npm-pack, files-field, third-party-notices, esm-hoisting]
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

## Proof that nothing changed for users

stdout, stderr and exit code byte-identical to 0.29.1 for 25 command lines, with no ledger and with a 1,000-task ledger (50 of 50), from the build and again from a `pnpm pack` + global install copy. `plan` and `grid` need the clock text masked and `Math.random` seeded (the window pick breaks ties randomly).

## Related

- `../best-practices/measure-the-installed-product-before-optimizing.md`
- `../developer-experience/performance-gate-counts-not-time.md` (module counts exact, bytes +3 %)
- `trusted-publishing-release-workflow.md`
