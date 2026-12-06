// Mockup ids of the agenda group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

export default [
  {
    id: "agenda",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: ["mac", "wide"],
    chrome: "title bar",
    note: "the healthy Agenda",
    ready: false,
  },
  {
    id: "agenda-many",
    surface: "page",
    scenario: "volume",
    route: "#/agenda",
    viewport: "wide",
    chrome: "browser bar",
    note: "the Agenda at volume",
    ready: false,
  },
  {
    id: "agenda-empty",
    surface: "page",
    scenario: "fresh",
    route: "#/agenda",
    viewport: "window",
    chrome: "title bar",
    note: "the Agenda with nothing queued",
    ready: false,
  },
  {
    id: "later",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: "wide",
    chrome: "title bar",
    note: "Move presets: m on a waiting row",
    ready: false,
  },
  {
    id: "reschedule",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: "wide",
    note: "Move, Pick a time, each mode",
    ready: false,
  },
];
