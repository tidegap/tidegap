// Mockup ids of the jobs group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

/** Waits until the Jobs list drew its answer: a row, or the empty block. */
const listDrawn = (page) => page.waitForSelector("#content .jb, #content .jem", { timeout: 15_000 });
/** Waits until the job pane drew its answer: the heading of a job, of a job not here, or of a load that failed. */
const paneDrawn = (page) => page.waitForSelector("#pane .pnb h2", { timeout: 15_000 });

export default [
  {
    id: "jobs",
    surface: "page",
    scenario: "day",
    route: "#/jobs",
    viewport: ["wide", "narrow"],
    chrome: "browser bar",
    note: "Jobs in each state",
    steps: ({ page }) => listDrawn(page),
    ready: true,
  },
  {
    id: "jobs-many",
    surface: "page",
    scenario: "jobs200",
    route: "#/jobs",
    viewport: "window",
    chrome: "title bar",
    note: "Jobs at 200, filtered by \"inbox\"",
    steps: async ({ page }) => {
      await listDrawn(page);
      await page.fill("#content .jf .inp", "inbox");
      await page.waitForSelector("#content .jfm:not(:empty)", { timeout: 15_000 });
    },
    ready: true,
  },
  {
    id: "jobs-empty",
    surface: "page",
    scenario: "fresh",
    route: "#/jobs",
    viewport: "window",
    chrome: "title bar",
    note: "no jobs: the templates",
    steps: ({ page }) => listDrawn(page),
    ready: true,
  },
  {
    id: "job-history",
    surface: "page",
    scenario: "day",
    route: "#/jobs/job/{job-calsync}",
    viewport: ["window", "wide", "narrow"],
    chrome: "title bar",
    variants: [
      { name: "pane", window: 0 },
      { name: "remove", window: 0 },
    ],
    note: "the job pane with its runs; Remove job… asks first",
    steps: async ({ page, variant }) => {
      await paneDrawn(page);
      if (variant !== "remove") return;
      await page.click("#pane .jpa .more");
      await page.click(".pop .mi >> text=Remove…");
      await page.waitForSelector(".scrim .dlg");
    },
    ready: true,
  },
  {
    id: "job-run-now",
    surface: "page",
    scenario: "day",
    route: "#/jobs",
    viewport: "wide",
    note: "Run now on an idle job (the toast) beside one whose run starts within 5 minutes (grey, its reason)",
    steps: async ({ page, ids }) => {
      await listDrawn(page);
      await page.click(`#content .jr[data-id="${ids["job-inbox"]}"] .jac .btn >> text=Run now`);
      await page.waitForSelector(".toast", { timeout: 15_000 });
    },
    ready: true,
  },
];
