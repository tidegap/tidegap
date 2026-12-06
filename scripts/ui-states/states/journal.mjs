// Mockup ids of the journal group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

export default [
  {
    id: "journal",
    surface: "page",
    scenario: "day",
    route: "#/journal/task/{completed}",
    viewport: "wide",
    chrome: "browser bar",
    note: "the Journal with a result in the pane",
    ready: false,
  },
  {
    id: "journal-find",
    surface: "page",
    scenario: "volume",
    route: "#/journal?q=inbox%20summary",
    viewport: "window",
    chrome: "title bar",
    note: "search at volume; then the Job and Date filters",
    ready: false,
  },
  {
    id: "journal-empty",
    surface: "page",
    scenario: "fresh",
    route: "#/journal",
    viewport: "wide",
    chrome: "title bar",
    note: "nothing yet; then day with q=invoice larch for no match",
    ready: false,
  },
];
