// Mockup ids of the notifications group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

export default [
  {
    id: "settings-channels",
    surface: "page",
    scenario: "channels",
    route: "#/settings/notifications",
    viewport: "wide",
    chrome: "browser bar",
    note: "Notifications",
    ready: false,
  },
  {
    id: "telegram",
    surface: "page",
    scenario: "telegram",
    route: "#/settings/notifications",
    viewport: "wide",
    note: "Telegram, each of the four steps",
    ready: false,
  },
  {
    id: "apps",
    surface: "page",
    scenario: "day",
    route: "#/settings/extension",
    viewport: "wide",
    note: "Browser extension: page token; Mac window token",
    ready: false,
  },
];
