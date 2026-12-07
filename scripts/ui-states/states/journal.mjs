// Mockup ids of the journal group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

/** Waits until the Journal drew its answer: its days, its no-match state or its empty state. */
const drawn = (page) => page.waitForSelector("#content .jr-g, #content .empty", { state: "attached", timeout: 15_000 });

export default [
  {
    id: "journal",
    surface: "page",
    scenario: "day",
    route: "#/journal/task/{completed}?group=journal",
    viewport: ["wide", "narrow"],
    chrome: "browser bar",
    note: "the Journal with a result in the pane",
    steps: async ({ page }) => {
      await drawn(page);
      await page.waitForSelector(".pn .pnb, .pn h2", { timeout: 15_000 }).catch(() => {});
    },
    ready: true,
  },
  {
    id: "journal-find",
    surface: "page",
    scenario: "volume",
    route: "#/journal?q=inbox%20summary&date=7d",
    viewport: "window",
    chrome: "title bar",
    note: "search at volume, Last 7 days, the Date filter open",
    steps: async ({ page }) => {
      await drawn(page);
      await page.click('[data-filter="date"]');
      await page.waitForSelector(".pop .jr-dm", { timeout: 5_000 });
    },
    ready: true,
  },
  {
    id: "journal-empty",
    surface: "page",
    scenario: "fresh",
    route: "#/journal",
    viewport: ["window", "mac"],
    chrome: "title bar",
    note: "nothing finished yet",
    steps: ({ page }) => drawn(page),
    ready: true,
  },
];
