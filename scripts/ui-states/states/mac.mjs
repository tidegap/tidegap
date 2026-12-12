// Mockup ids of the mac group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

export default [
  {
    id: "mac-menubar",
    surface: "mac-native",
    scenario: "none",
    viewport: "mac",
    note: "menu bar title, tooltip and menu: model snapshot (title and tooltip: TidegapKit MenuSnapshotTests)",
    ready: false,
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
