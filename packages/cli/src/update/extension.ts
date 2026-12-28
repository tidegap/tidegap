/**
 * `tidegap update --extension` (updates plan KTD13): the release's extension
 * zip of this CLI's version, checked against the SHA-256 this package
 * records, unpacked into the stable folder `extension/<browser>` in the
 * Tidegap home, which the person loads unpacked once. The folder is replaced
 * by renames, so its path stays and the browser finds the new files there;
 * the earlier files stay as `<browser>.prev` (one backup), and the backup
 * before them goes only after the new files are in place and read back.
 * The browser is never touched: the popup sees the newer files on disk and
 * offers Reload (U9).
 *
 * Chrome's folder is always updated; Firefox's only when it exists. A folder
 * that holds this version, or a newer one, is neither fetched nor replaced.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import { extensionAsset, fetchAndUnpack, hashFor, type ExtensionBrowser } from "./archive.js";
import { isNewerVersion } from "./cache.js";
import { resolveContext, withUpdateSession, type Resolved, type UpdateContext } from "./run.js";
import { words } from "./words.js";

/** The stable folder of one browser's unpacked extension. */
export const extensionDir = (tidegapHome: string, browser: ExtensionBrowser): string => join(tidegapHome, "extension", browser);

const BROWSER_NAME: Record<ExtensionBrowser, string> = { chrome: "Chrome", firefox: "Firefox" };

/** The `version` of the `manifest.json` in `dir`, or undefined. */
function manifestVersion(c: Resolved, dir: string): string | undefined {
  try {
    const v = (JSON.parse(c.readFile(join(dir, "manifest.json"))) as { version?: unknown }).version;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The extension zip's root is the extension's root: its `manifest.json` is a top-level entry. */
const extensionShape = (names: string[]): string | undefined => (names.includes("manifest.json") ? undefined : "no manifest.json at its top");

/** Chrome, and Firefox when its folder exists. */
const browsersOf = (c: Resolved): ExtensionBrowser[] => ["chrome", ...(c.exists(extensionDir(c.tidegapHome, "firefox")) ? (["firefox"] as const) : [])];

/** The "Nothing to install" sentence when the browser's folder holds `version` or newer, else undefined. */
function currentLine(c: Resolved, browser: ExtensionBrowser, version: string): string | undefined {
  const dir = extensionDir(c.tidegapHome, browser);
  const found = manifestVersion(c, dir);
  return found !== undefined && (found === version || isNewerVersion(found, version)) ? words.extensionCurrent(BROWSER_NAME[browser], found, dir, version) : undefined;
}

/** The sentences when every browser's folder holds `version` or newer, else undefined. */
export function extensionCurrentLine(c: Resolved, version: string): string | undefined {
  const lines = browsersOf(c).map((b) => currentLine(c, b, version));
  return lines.every((l) => l !== undefined) ? lines.join(" ") : undefined;
}

/** `tidegap update --extension`. Returns the exit code. */
export async function runExtensionUpdate(ctx: UpdateContext): Promise<number> {
  const c = resolveContext(ctx);
  const browsers = browsersOf(c);
  const hashes = browsers.map((b) => hashFor(c, extensionAsset(b, c.running)));
  if (hashes.some((h) => h === undefined)) return c.err(words.noHashes(c.running)), 1;
  return withUpdateSession(c, c.host.defaultDbPath(), async (s) => {
    const current = extensionCurrentLine(c, c.running);
    if (current) return c.out(current), 0;
    s.begin(c.running, "extension download");
    const lines: string[] = [];
    for (const [i, browser] of browsers.entries()) {
      const kept = currentLine(c, browser, c.running);
      if (kept) {
        lines.push(kept);
        continue;
      }
      const line = await updateOne(c, browser, hashes[i]!, (step) => s.step(step));
      if (!line.ok) return s.end("failed", [...lines, line.text].join(" "), 1);
      lines.push(line.text);
    }
    return s.end("done", lines.join(" "), 0);
  });
}

async function updateOne(c: Resolved, browser: ExtensionBrowser, sha256: string, step: (s: string) => void): Promise<{ ok: boolean; text: string }> {
  const what = `${BROWSER_NAME[browser]} extension`;
  const dir = extensionDir(c.tidegapHome, browser);
  const prev = `${dir}.prev`;
  mkdirSync(join(c.tidegapHome, "extension"), { recursive: true, mode: 0o700 });
  // In the Tidegap home, so every rename below stays on one file system.
  const tmp = mkdtempSync(join(c.tidegapHome, ".update-extension-"));
  chmodSync(tmp, 0o700);
  let keepTmp = false;
  try {
    step("extension download");
    const got = await fetchAndUnpack(c, { asset: extensionAsset(browser, c.running), sha256, what, tmp, shape: extensionShape });
    if (typeof got === "string") return { ok: false, text: got };
    step("extension check");
    const found = manifestVersion(c, got.tree);
    if (found !== c.running) return { ok: false, text: words.wrongVersion(what, found ?? "(none)", c.running) };

    step("extension swap");
    const had = existsSync(dir);
    const older = join(tmp, "older");
    const moved: [string, string][] = [];
    const move = (from: string, to: string) => {
      renameSync(from, to);
      moved.push([from, to]);
    };
    try {
      if (had && existsSync(prev)) move(prev, older);
      if (had) move(dir, prev);
      move(got.tree, dir);
      if (manifestVersion(c, dir) !== c.running) throw new Error("the new files did not read back");
    } catch (e) {
      // Undo in reverse: the earlier files back in place, the backup before them back as the backup.
      for (const [from, to] of moved.reverse()) {
        try {
          renameSync(to, from);
        } catch {
          // A copy may still sit in the temp folder: it stays.
          keepTmp = true;
          return { ok: false, text: words.extensionSwapBroken((e as Error).message, dir, tmp) };
        }
      }
      return { ok: false, text: words.extensionSwapFailed((e as Error).message, dir) };
    }
    // Firefox's folder is updated only when it exists, so only Chrome's can be placed new; a backup means the folder was loaded before.
    return { ok: true, text: had || existsSync(prev) ? words.extensionUpdated(BROWSER_NAME[browser], c.running, dir) : words.extensionPlaced(c.running, dir) };
  } finally {
    // The backup before the earlier files goes only here, after the new files read back.
    // A remove that fails changes no outcome: the files are in place or the sentence says what is not.
    try {
      if (!keepTmp) rmSync(tmp, { recursive: true, force: true });
    } catch {
      // A leftover temp folder in the Tidegap home; the outcome above stands.
    }
  }
}
