#!/usr/bin/env node
/**
 * `tidegap` — the executable. A bare `--version` or `-V` (the plugin
 * wrapper's gate, SessionStart, the Mac app) prints the version read from
 * this package's `package.json` without loading the program; any other argv
 * imports `program.ts`, where every command lives. Static imports are
 * hoisted, so the program is imported dynamically.
 */

import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

/** True when this file is the script node runs (a global `bin` link, `node .../dist/index.js`), not a module another one imports. */
const isDirect = (() => {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    return import.meta.url.endsWith(argv1) || import.meta.url.includes("/cli/dist/index.js");
  } catch {
    return false;
  }
})();

/** The bytes commander's `.version()` prints: the version of `../package.json`, else `0.0.0`. */
function versionLine(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return `${pkg.version ?? "0.0.0"}\n`;
  } catch {
    return "0.0.0\n";
  }
}

/**
 * V8's compile cache (Node 22.1+) in `~/.tidegap/cache/node-compile-cache`,
 * never Node's default under the temp folder (`/tmp` is shared between users
 * on Linux), and only where `~/.tidegap` exists, so a fresh home gets no
 * folder. Node keys each entry by the file's content and the Node version; a
 * folder it cannot write is skipped without a word. NODE_COMPILE_CACHE set by
 * the user wins; NODE_DISABLE_COMPILE_CACHE=1 turns it off.
 */
function enableCompileCache(): void {
  if (process.env.NODE_DISABLE_COMPILE_CACHE || typeof nodeModule.enableCompileCache !== "function") return;
  try {
    const dir = join(homedir(), ".tidegap");
    if (existsSync(dir)) nodeModule.enableCompileCache(join(dir, "cache", "node-compile-cache"));
  } catch {
    // a cache that cannot be written only costs the compile
  }
}

if (isDirect) {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-V")) {
    process.stdout.write(versionLine());
  } else {
    enableCompileCache();
    const { runCli } = await import("./program.js");
    runCli(process.argv);
  }
}
