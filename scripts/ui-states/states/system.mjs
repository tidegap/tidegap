// Mockup ids of the system group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

export default [
  {
    id: "confirmations",
    surface: "gallery",
    scenario: "none",
    viewport: "wide",
    note: "confirmation dialogs in the gallery",
    ready: false,
  },
  {
    id: "toasts",
    surface: "gallery",
    scenario: "none",
    viewport: "wide",
    chrome: "title bar",
    note: "toasts in the gallery",
    ready: false,
  },
  {
    id: "design-system",
    surface: "gallery",
    scenario: "none",
    viewport: "wide",
    note: "tokens and components in the gallery",
    ready: false,
  },
];
