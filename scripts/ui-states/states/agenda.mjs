// Mockup ids of the agenda group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

/** Waits until the Agenda drew its answer: its groups, or the empty Agenda. */
const drawn = (page) => page.waitForSelector("#content .grp, #content .empty", { timeout: 15_000 });

export default [
  {
    id: "agenda",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: ["mac", "wide"],
    chrome: "title bar",
    note: "the healthy Agenda",
    steps: ({ page }) => drawn(page),
    ready: true,
  },
  {
    id: "agenda-many",
    surface: "page",
    scenario: "volume",
    route: "#/agenda",
    viewport: "wide",
    chrome: "browser bar",
    note: "the Agenda at volume",
    steps: ({ page }) => drawn(page),
    ready: true,
  },
  {
    id: "agenda-empty",
    surface: "page",
    scenario: "fresh",
    route: "#/agenda",
    viewport: "window",
    chrome: "title bar",
    note: "the Agenda with nothing queued",
    steps: ({ page }) => drawn(page),
    ready: true,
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
