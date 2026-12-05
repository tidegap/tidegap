#!/usr/bin/env node
/**
 * `tidegap`. A bare `--version` or `-V` prints `package.json`'s version
 * without the program. `channels serve` and `ui` try their resident entry
 * (`entries/`), which runs only exact argv shapes; else `program.ts` runs.
 * Both load by `import()`: static imports are hoisted.
 */

import { existsSync, readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

/** True when node runs this file (a `bin` link, `node .../dist/index.js`), not when a module imports it. */
const isDirect = (() => {
  try {
    const argv1 = process.argv[1];
    if (!argv1) return false;
    return import.meta.url.endsWith(argv1) || import.meta.url.includes("/cli/dist/index.js");
  } catch {
    return false;
  }
})();

/** What commander's `.version()` prints: `../package.json`'s version, else `0.0.0`. */
function cliVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * V8's compile cache in `~/.tidegap/cache/node-compile-cache` (not the shared
 * temp folder), only where `~/.tidegap` exists; an unwritable folder is
 * skipped. NODE_COMPILE_CACHE wins, NODE_DISABLE_COMPILE_CACHE=1 turns it off.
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
    process.stdout.write(`${cliVersion()}\n`);
  } else {
    enableCompileCache();
    const entry = args[0] === "ui" ? import("./entries/ui-server.js") : args[1] === "serve" && args[0] === "channels" ? import("./entries/channels-serve.js") : undefined;
    // An entry that fails to load leaves the argv to the program (`--help` still works).
    if (!(await entry?.catch(() => undefined))?.runEntry(args, cliVersion)) {
      const { runCli } = await import("./program.js");
      runCli(process.argv);
    }
  }
}
