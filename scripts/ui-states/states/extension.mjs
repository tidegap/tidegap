// Mockup ids of the extension group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

export default [
  {
    id: "extension-popup",
    surface: "extension",
    scenario: "day",
    viewport: "wide",
    chrome: "browser bar",
    note: "the popup with an extension token",
    ready: false,
  },
  {
    id: "extension-options",
    surface: "extension",
    scenario: "none",
    viewport: "wide",
    chrome: "browser bar",
    note: "the options page",
    ready: false,
  },
];
