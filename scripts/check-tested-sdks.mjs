#!/usr/bin/env node
/**
 * Tested SDK record check (`pnpm check:sdks`), run in CI and in the release
 * `verify` job.
 *
 * `packages/cli/package.json` carries `tidegap.testedSdks`: the exact version
 * of each provider SDK the release was tested with. The runtime update stages
 * these versions next to the CLI. The SDKs are the CLI's peer dependencies.
 * The core's tests run against the versions `pnpm-lock.yaml` resolves for the
 * `packages/core-ts` devDependencies; the CLI's tests (and its bundle, which
 * leaves the SDKs to Node) load the copy pnpm installs for `packages/cli` as
 * an auto-installed peer. The script fails, naming each package, when the
 * record differs from any importer that resolves the SDK, or falls outside
 * the CLI's peer range.
 *
 * `pnpm bump` does not touch the field; a dependency update PR updates the
 * lockfile and the field together. Dependency-free (Node built-ins only).
 * Tests: `scripts/check-tested-sdks.test.mjs`.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const CLI_MANIFEST = "packages/cli/package.json";
export const LOCKFILE = "pnpm-lock.yaml";
export const IMPORTER = "packages/core-ts";

const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];
const unquote = (key) => key.replace(/:$/, "").replace(/^(['"])(.*)\1$/, "$2");

/**
 * The versions the lockfile resolves for each importer, as
 * `{ importer: { name: version } }` over its dependencies, devDependencies
 * and optionalDependencies, with pnpm's peer suffix (`(zod@4.6.7)`) cut off.
 * A line scan of the `importers:` block: the lockfile layout is pnpm's v9
 * format, two-space indent per level.
 */
export function lockedVersions(lockText) {
  const importers = {};
  let section = "";
  let importer = null;
  let name = null;
  for (const line of lockText.split(/\r?\n/)) {
    if (/^\S/.test(line)) section = line === "importers:" ? "importers" : "";
    else if (section && /^ {2}\S/.test(line)) [section, importer] = ["importer", unquote(line.trim())];
    else if ((section === "importer" || section === "deps") && /^ {4}\S/.test(line)) [section, name] = [SECTIONS.includes(unquote(line.trim())) ? "deps" : "importer", null];
    else if (section === "deps" && /^ {6}\S/.test(line)) name = unquote(line.trim());
    else if (section === "deps" && name && /^ {8}version: /.test(line)) (importers[importer] ??= {})[name] = line.trim().slice("version: ".length).replace(/\(.*$/, "");
  }
  return importers;
}

/** `version` (exact `x.y.z`) against a `>=x.y.z` range; `null` for any other range shape. */
function atLeast(version, range) {
  const parse = (v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
  const [have, min] = [parse(version), parse(range.replace(/^>=\s*/, ""))];
  if (!/^>=/.test(range) || !min) return null;
  if (!have) return false;
  const i = have.findIndex((n, k) => n !== min[k]);
  return i === -1 || have[i] > min[i];
}

/**
 * Compares the record with the lockfile. The SDKs are the CLI's peer
 * dependencies. Returns a list of problems, one string per package; empty
 * when the record is true.
 */
export function checkTestedSdks(manifest, lockText) {
  const peers = manifest.peerDependencies ?? {};
  const recorded = manifest.tidegap?.testedSdks;
  if (!recorded || typeof recorded !== "object") return [`${CLI_MANIFEST}: no tidegap.testedSdks field`];
  if (!/^lockfileVersion: '9\./m.test(lockText)) return [`${LOCKFILE}: not lockfileVersion 9.x, the layout this check reads`];
  const locked = lockedVersions(lockText);
  const problems = [];
  for (const [sdk, range] of Object.entries(peers)) {
    const tested = locked[IMPORTER]?.[sdk];
    if (!tested) {
      problems.push(`${sdk}: not a dependency of ${IMPORTER} in ${LOCKFILE}`);
      continue;
    }
    if (recorded[sdk] !== tested) {
      problems.push(`${sdk}: recorded ${recorded[sdk] ?? "(missing)"}, ${LOCKFILE} resolves ${tested}`);
      continue;
    }
    const inRange = atLeast(tested, range);
    if (inRange === null) problems.push(`${sdk}: peer range ${range} is not a >=x.y.z range this check reads`);
    else if (!inRange) problems.push(`${sdk}: recorded ${tested} is outside the CLI's peer range ${range}`);
    for (const [other, versions] of Object.entries(locked)) {
      if (other !== IMPORTER && sdk in versions && versions[sdk] !== tested) {
        problems.push(`${sdk}: ${LOCKFILE} resolves ${versions[sdk]} for ${other}, ${tested} for ${IMPORTER}; set the ${other} line to ${tested}, then run pnpm install --lockfile-only --fix-lockfile`);
      }
    }
  }
  for (const extra of Object.keys(recorded).filter((key) => !(key in peers))) {
    problems.push(`${extra}: recorded but not a peer dependency of the CLI`);
  }
  return problems;
}

function main() {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
  const manifest = JSON.parse(readFileSync(join(repo, CLI_MANIFEST), "utf8"));
  const problems = checkTestedSdks(manifest, readFileSync(join(repo, LOCKFILE), "utf8"));
  if (problems.length > 0) {
    console.error(`check-tested-sdks: ${CLI_MANIFEST} tidegap.testedSdks differs from ${LOCKFILE}`);
    for (const problem of problems) console.error(`  ${problem}`);
    return 1;
  }
  const record = Object.entries(manifest.tidegap.testedSdks).map(([sdk, version]) => `${sdk}@${version}`);
  console.log(`check-tested-sdks: ${record.join(", ")} match ${LOCKFILE}`);
  return 0;
}

// Node runs the main module from its real path, so compare real paths (a
// temp tree on macOS sits behind the /var -> /private/var link).
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
