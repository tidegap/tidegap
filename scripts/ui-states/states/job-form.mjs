// Mockup ids of the job-form group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

export default [
  {
    id: "job-new-prompt",
    surface: "page",
    scenario: "fresh",
    route: "#/jobs/new",
    viewport: "window",
    chrome: "title bar",
    note: "the job form, prompt: fill",
    ready: false,
  },
  {
    id: "job-new-command",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    viewport: "wide",
    chrome: "title bar",
    note: "the job form, Runs: command",
    ready: false,
  },
  {
    id: "job-cadences",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    viewport: "wide",
    note: "the job form, each Repeats value",
    ready: false,
  },
  {
    id: "job-invalid",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    viewport: "wide",
    chrome: "title bar",
    note: "blur empty fields; change the job through the API",
    ready: false,
  },
  {
    id: "job-read-only",
    surface: "page",
    scenario: "day",
    route: "#/jobs/job/{job-release}",
    viewport: "wide",
    chrome: "title bar",
    note: "an ended job; a removed job; the extension-token view",
    ready: false,
  },
];
