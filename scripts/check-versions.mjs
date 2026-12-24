#!/usr/bin/env node
/**
 * Lockstep version check, run first in `pnpm preflight`.
 *
 * `packages/core-ts/package.json` is the source of truth. Every published
 * manifest, the Mac app's MARKETING_VERSION, the README status line, the
 * llms.txt "Current release" line and the newest dated CHANGELOG heading must
 * carry the same version; the script names each file that differs and exits 1.
 * Dependency-free (Node built-ins only).
 *
 * `PLACES` is the one list of version places: `scripts/bump-version.mjs`
 * writes exactly these, so a place added here is bumped too.
 *
 * `--tag <tag>` (or `--tag=<tag>`) also fails unless the tag is
 * `v<version>` (release.yml runs it on tag refs). Tests:
 * `scripts/check-versions.test.mjs`.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const SOURCE = "packages/core-ts/package.json";

/**
 * A JSON place names its field as a list of keys; `{ name }` picks the array
 * entry with that name. A line place names a regex whose group 1 is the version.
 */
const json = (path, field = ["version"], label = path) => ({ label, path, kind: "json", field });
const line = (path, label, re) => ({ label, path, kind: "line", re });

/** Every place of the version. The first is the source of truth. */
export const PLACES = [
  json(SOURCE),
  json("packages/cli/package.json"),
  json("packages/mcp-server/package.json"),
  json("packages/mcp-server/server.json"),
  json("packages/mcp-server/server.json", ["packages", 0, "version"], "packages/mcp-server/server.json (packages[0])"),
  json("packages/openclaw-plugin/package.json"),
  json("packages/openclaw-plugin/openclaw.plugin.json"),
  json("packages/claude-code-plugin/.claude-plugin/plugin.json"),
  json(".claude-plugin/marketplace.json", ["plugins", { name: "tidegap" }, "version"]),
  line("packages/core-py/pyproject.toml", "packages/core-py/pyproject.toml", /^version = "([^"]+)"/m),
  line("README.md", "README.md (status line)", /^> \*\*Status:\*\* v(\S+)/m),
  line("apps/web/public/llms.txt", "apps/web/public/llms.txt (Current release line)", /^Current release: (\S+?)\.(?:\s|$)/m),
  line("apps/macos/Config/Base.xcconfig", "apps/macos/Config/Base.xcconfig (MARKETING_VERSION)", /^MARKETING_VERSION = (\S+)$/m),
  line("CHANGELOG.md", "CHANGELOG.md (newest dated heading)", /^## \[(\d[^\]]*)\] — \d{4}-\d{2}-\d{2}/m),
];

/** Resolves `{ name }` steps of a JSON field to array indexes; undefined when absent. */
export function resolveField(value, field) {
  const keys = [];
  for (const step of field) {
    const key = typeof step === "object" ? (Array.isArray(value) ? value.findIndex((x) => x?.name === step.name) : -1) : step;
    if (value == null || key === -1 || !(key in Object(value))) return undefined;
    keys.push(key);
    value = value[key];
  }
  return { keys, value };
}

/** The version a place holds in `text`, or "(not found)". */
export function readPlace(place, text) {
  const found = place.kind === "json" ? resolveField(JSON.parse(text), place.field)?.value : text.match(place.re)?.[1];
  return found ?? "(not found)";
}

/** Reads every place under `root`. Returns `{ expected, found, mismatches }` (found excludes the source). */
export function checkVersions(root) {
  const [source, ...rest] = PLACES;
  const read = (path) => readFileSync(join(root, path), "utf8");
  const expected = readPlace(source, read(source.path));
  const found = Object.fromEntries(rest.map((place) => [place.label, readPlace(place, read(place.path))]));
  const mismatches = Object.entries(found).filter(([, version]) => version !== expected);
  return { expected, found, mismatches };
}

function main(args) {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { expected, found, mismatches } = checkVersions(repo);
  if (mismatches.length > 0) {
    console.error(`check-versions: expected ${expected} (from ${SOURCE})`);
    for (const [file, version] of mismatches) console.error(`  ${file}: ${version}`);
    return 1;
  }

  // Accept `--tag v1.2.3` and `--tag=v1.2.3`. Any other `--tag*` spelling
  // fails, so a typo can never skip the check.
  const tagArgs = args.filter((arg) => arg.startsWith("--tag"));
  if (tagArgs.length > 1 || tagArgs.some((arg) => arg !== "--tag" && !arg.startsWith("--tag="))) {
    console.error(`check-versions: unknown or repeated tag option: ${tagArgs.join(" ")}`);
    return 1;
  }
  if (tagArgs.length === 1) {
    const tag = tagArgs[0] === "--tag" ? args[args.indexOf("--tag") + 1] : tagArgs[0].slice("--tag=".length);
    if (!tag || tag.startsWith("--")) {
      console.error("check-versions: --tag needs a value, e.g. --tag v" + expected);
      return 1;
    }
    if (tag !== `v${expected}`) {
      console.error(`check-versions: tag ${tag} does not match v${expected} (from ${SOURCE})`);
      return 1;
    }
    console.log(`check-versions: tag ${tag} matches`);
  }
  console.log(`check-versions: ${expected} everywhere (${Object.keys(found).length + 1} files)`);
  return 0;
}

// Node runs the main module from its real path, so compare real paths (a
// temp tree on macOS sits behind the /var -> /private/var link).
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
