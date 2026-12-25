// The popup's version line, update sentence and Reload offer. Pure: no DOM and
// no extension API, so it is tested directly (test/popup-update.test.js).
//
// The popup never asks the network for a version. It reads two things:
// - the summary's `update` field (docs/spec/ui-client-api.md, "The update
//   field"), which the local server reads from its own cache;
// - its own manifest on disk (`runtime.getURL("manifest.json")`), which an
//   unpacked extension compares with the loaded copy (`runtime.getManifest()`).

/** The numeric core of a version ("0.35.0-rc.1" → [0, 35, 0]); junk → null. */
export function versionParts(v) {
  if (typeof v !== "string" || v.length > 64) return null;
  const m = /^v?(\d{1,9}(?:\.\d{1,9}){0,3})(?:[-+][0-9A-Za-z.+-]*)?$/.exec(v.trim());
  return m ? m[1].split(".").map(Number) : null;
}

/** True when `a` is a greater version than `b`; junk on either side reads false. */
export function isNewer(a, b) {
  const x = versionParts(a);
  const y = versionParts(b);
  if (!x || !y) return false;
  for (let i = 0; i < 4; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

/** "Extension 0.34.2" from the loaded manifest (`version_name` when the build set one); "" without one. */
export function versionText(manifest) {
  const v = manifest?.version_name || manifest?.version;
  return typeof v === "string" && v ? `Extension ${v}` : "";
}

const text = (v) => (typeof v === "string" && v ? v : null);

/**
 * The sentence when a newer release exists, or null. The server's
 * `lines.update` when it sends one; else built from the `update` field when
 * its state is `newer`. `unknown`, `off`, `current` and a server without the
 * field (an older CLI) give null.
 */
export function updateLine(summary) {
  const said = summary?.lines && typeof summary.lines === "object" ? text(summary.lines.update) : null;
  if (said) return said;
  const u = summary?.update;
  if (!u || typeof u !== "object" || u.state !== "newer") return null;
  const latest = text(u.latest);
  const installed = text(u.installed);
  if (!latest || !installed || !isNewer(latest, installed)) return null;
  const step = text(u.command);
  return `Tidegap ${latest} is out. You have ${installed}.${step ? ` To update, run ${step}.` : ""}`;
}

export const RELOAD_HINT =
  "If the version stays the same, reload Tidegap on the browser's extensions page.";
/** The hint when the browser has no `runtime.reload`, so the popup shows no button. */
export const MANUAL_RELOAD = "Reload Tidegap on the browser's extensions page.";

/**
 * The Reload offer, or null: { line, hint, button }.
 * - `disk` is the version in the manifest on disk, or null when the read
 *   failed. Newer than `loaded` → "Newer files are ready".
 * - Only when the disk read failed: `installed` (the summary's
 *   `update.installed`, the CLI on disk) newer than `loaded` gives the same
 *   offer with the manual hint, since the popup cannot see the files.
 * `canReload` false (no `runtime.reload`) keeps the line, drops the button
 * and tells the manual step.
 */
export function reloadOffer({ loaded, disk, installed, canReload = true }) {
  if (!versionParts(loaded)) return null;
  if (disk != null) {
    if (!isNewer(disk, loaded)) return null;
    return { line: `Newer files are ready: ${disk}.`, hint: canReload ? null : MANUAL_RELOAD, button: canReload };
  }
  if (!isNewer(installed, loaded)) return null;
  return {
    line: `Tidegap ${installed} is installed. This extension runs ${loaded}.`,
    hint: canReload ? RELOAD_HINT : MANUAL_RELOAD,
    button: canReload,
  };
}
