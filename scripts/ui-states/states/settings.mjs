// Mockup ids of the settings group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

export default [
  {
    id: "settings",
    surface: "page",
    scenario: "day",
    route: "#/settings/general",
    viewport: ["window", "wide", "desk", "narrow"],
    chrome: "title bar",
    note: "Settings, General",
    steps: ({ page }) => page.waitForSelector("#content .sbody .seg", { timeout: 15_000 }),
    ready: true,
  },
  {
    id: "settings-region",
    surface: "page",
    scenario: "day",
    route: "#/settings/region",
    viewport: "wide",
    note: "Grid region; with --region PL; search Atlantis",
    ready: false,
  },
  {
    id: "settings-limits",
    surface: "page",
    scenario: "day",
    route: "#/settings/limits",
    viewport: "wide",
    note: "Run limits: open a cell editor; narrow",
    ready: false,
  },
];
