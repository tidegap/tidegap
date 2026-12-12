// Mockup ids of the mac group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const KIT = fileURLToPath(new URL("../../../apps/macos/TidegapKit", import.meta.url));

/** Draws the menu bar item and its menu offscreen (TidegapKit's test target) into `out`; answers the list of pictures. */
function menuSnapshot({ out }) {
  const run = spawnSync("swift", ["test", "--filter", "MenuSnapshotTests"], {
    cwd: KIT,
    env: { ...process.env, TIDEGAP_MENU_RENDER_DIR: out },
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`ui:shot: MenuSnapshotTests failed (exit ${run.status})`);
  const pictures = readdirSync(out).filter((f) => /^mac-(title|menu)-.*\.png$/.test(f)).sort();
  return pictures.join("\n") + "\n";
}

export default [
  {
    id: "mac-menubar",
    surface: "mac-native",
    scenario: "none",
    viewport: "mac",
    note: "menu bar title, tooltip and menu: offscreen renders of the model (TidegapKit MenuSnapshotTests, MenuModelTests)",
    ready: true,
    snapshot: menuSnapshot,
  },
  {
    id: "mac-window-states",
    surface: "mac-native",
    scenario: "none",
    viewport: "mac",
    chrome: "title bar",
    note: "window states: model snapshot",
    ready: false,
  },
  {
    id: "mac-first-run",
    surface: "mac-native",
    scenario: "none",
    viewport: "mac",
    chrome: "title bar",
    note: "first launch sheets: model snapshot",
    ready: false,
  },
  {
    id: "mac-settings",
    surface: "mac-native",
    scenario: "none",
    viewport: "mac",
    chrome: "title bar",
    note: "App Settings window: model snapshot",
    ready: false,
  },
  {
    id: "mac-notifications",
    surface: "mac-native",
    scenario: "none",
    viewport: "mac",
    note: "notifications: model snapshot",
    ready: false,
  },
];
