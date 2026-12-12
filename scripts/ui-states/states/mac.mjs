// Mockup ids of the mac group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const KIT = fileURLToPath(new URL("../../../apps/macos/TidegapKit", import.meta.url));

/** Draws the native views offscreen (TidegapKit's test target) into `out`; answers the list of pictures matching `pattern`. */
function nativeSnapshot(pattern, { out }) {
  const run = spawnSync("swift", ["test", "--filter", "MenuSnapshotTests"], {
    cwd: KIT,
    env: { ...process.env, TIDEGAP_MENU_RENDER_DIR: out },
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`ui:shot: MenuSnapshotTests failed (exit ${run.status})`);
  const pictures = readdirSync(out).filter((f) => pattern.test(f)).sort();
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
    snapshot: (ctx) => nativeSnapshot(/^mac-(title|menu)-.*\.png$/, ctx),
  },
  {
    id: "mac-window-states",
    surface: "mac-native",
    scenario: "none",
    viewport: "mac",
    chrome: "title bar",
    note: "window states: offscreen renders of WindowStateView (TidegapKit MenuSnapshotTests, WindowStateTests)",
    ready: true,
    snapshot: (ctx) => nativeSnapshot(/^mac-window-.*\.png$/, ctx),
  },
  {
    id: "mac-first-run",
    surface: "mac-native",
    scenario: "none",
    viewport: "mac",
    chrome: "title bar",
    note: "first run: the pairing view and the launch-at-login sheets (TidegapKit MenuSnapshotTests)",
    ready: true,
    snapshot: (ctx) => nativeSnapshot(/^mac-first-run-.*\.png$/, ctx),
  },
  {
    id: "mac-settings",
    surface: "mac-native",
    scenario: "none",
    viewport: "mac",
    chrome: "title bar",
    note: "App Settings: offscreen renders of AppSettingsForm (TidegapKit MenuSnapshotTests)",
    ready: true,
    snapshot: (ctx) => nativeSnapshot(/^mac-app-settings.*\.png$/, ctx),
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
