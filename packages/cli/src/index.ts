#!/usr/bin/env node
/**
 * `tidegap` — the executable. A bare `--version` or `-V` (the plugin
 * wrapper's gate, SessionStart, the Mac app) prints the version read from
 * this package's `package.json` without loading the program; any other argv
 * imports `program.ts`, where every command lives. Static imports are
 * hoisted, so the program is imported dynamically.
 */

import { readFileSync } from "node:fs";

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

if (isDirect) {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-V")) {
    process.stdout.write(versionLine());
  } else {
    const { runCli } = await import("./program.js");
    runCli(process.argv);
  }
}
