// Mockup ids of the jobs group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

export default [
  {
    id: "jobs",
    surface: "page",
    scenario: "day",
    route: "#/jobs",
    viewport: "wide",
    chrome: "browser bar",
    note: "Jobs in each state",
    ready: false,
  },
  {
    id: "jobs-many",
    surface: "page",
    scenario: "jobs200",
    route: "#/jobs",
    viewport: "window",
    chrome: "title bar",
    note: "Jobs at 200",
    ready: false,
  },
  {
    id: "jobs-empty",
    surface: "page",
    scenario: "fresh",
    route: "#/jobs",
    viewport: "wide",
    chrome: "title bar",
    note: "no jobs: the templates",
    ready: false,
  },
  {
    id: "job-history",
    surface: "page",
    scenario: "day",
    route: "#/jobs/job/{job-calsync}",
    viewport: "window",
    chrome: "title bar",
    note: "the job pane with its runs",
    ready: false,
  },
  {
    id: "job-run-now",
    surface: "page",
    scenario: "day",
    route: "#/jobs",
    viewport: "wide",
    note: "Run now on a running and an idle job",
    ready: false,
  },
];
