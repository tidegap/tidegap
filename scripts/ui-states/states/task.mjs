// Mockup ids of the task group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

import { sql } from "../scenarios.mjs";

/**
 * The seeded receipts of `ids` as an unsigned receipt: ui-seed signs with a
 * made-up signer key, which the task view cannot verify and answers 500 for
 * (an open point of the redesign's task pane PR); the pane then shows
 * "unsigned".
 */
export function unsign(db, ids) {
  sql(db, (d) => {
    const q = d.prepare("UPDATE tasks SET receipt_json = json_remove(receipt_json, '$.signature', '$.signerPublicKey', '$.signedAt') WHERE task_id = ?");
    for (const id of ids) q.run(id);
  });
}

/** Waits until the pane drew its answer: the heading of a task, of a task not here, or of a load that failed. */
const paneDrawn = (page) => page.waitForSelector("#pane .pnb h2", { timeout: 15_000 });

/** Opens a task from its Agenda row, so the pane knows its list ("2 of 14 today", Previous, Next). */
async function fromRow(page, id) {
  await page.waitForSelector(`#content .row[data-id="${id}"]`, { timeout: 15_000 });
  await page.click(`#content .row[data-id="${id}"] .tt`);
  await paneDrawn(page);
}

export default [
  {
    id: "task-scheduled",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: "window",
    chrome: "title bar",
    note: "task pane, waiting: opened from its row",
    steps: ({ page, ids }) => fromRow(page, ids.waiting),
    ready: true,
  },
  {
    id: "task-running",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: "window",
    chrome: "title bar",
    note: "task pane, Claude Code running: opened from its row",
    steps: ({ page, ids }) => fromRow(page, ids.running),
    ready: true,
  },
  {
    id: "task-batch",
    surface: "page",
    scenario: "day",
    route: "#/agenda/task/{submitted}",
    viewport: "window",
    chrome: "title bar",
    note: "task pane, batch",
    steps: ({ page }) => paneDrawn(page),
    ready: true,
  },
  {
    id: "task-completed",
    surface: "page",
    scenario: "day",
    route: "#/journal/task/{attachments}",
    viewport: "window",
    chrome: "title bar",
    note: "task pane, completed, with attachments and the receipt",
    steps: ({ page }) => paneDrawn(page),
    ready: true,
  },
  {
    id: "task-reply",
    surface: "page",
    scenario: "day",
    route: "#/journal/task/{question}",
    viewport: "window",
    chrome: "title bar",
    prepare: (ctx) => unsign(ctx.db, ["seed-reply"]),
    variants: [
      { name: "typing", window: 0 },
      { name: "sent", window: 1 },
    ],
    note: "task pane, question and reply: R, type; then Cmd+Enter opens the new task",
    steps: async ({ page, variant }) => {
      await paneDrawn(page);
      await page.keyboard.press("Shift+R");
      await page.waitForSelector("#pane .reply textarea:focus");
      await page.keyboard.type("First, in a short box above the areas. Then the rest as you wrote it.");
      if (variant !== "sent") return;
      const before = await page.evaluate(() => location.hash);
      await page.keyboard.press("Meta+Enter");
      await page.waitForFunction((was) => location.hash !== was, before, { timeout: 10_000 });
      await paneDrawn(page);
    },
    ready: true,
  },
  {
    id: "task-failed",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: "window",
    chrome: "title bar",
    note: "task pane, failed model: opened from its Needs you row",
    steps: ({ page, ids }) => fromRow(page, ids.failed),
    ready: true,
  },
  {
    id: "task-failed-command",
    surface: "page",
    scenario: "day",
    route: "#/agenda/task/{failed-command}",
    viewport: "window",
    chrome: "title bar",
    variants: [
      { name: "pane", window: 0 },
      { name: "confirm", window: 1 },
    ],
    note: "task pane, failed command; Run again… asks first",
    steps: async ({ page, variant }) => {
      await paneDrawn(page);
      if (variant !== "confirm") return;
      await page.click("#pane .acts .btn >> text=Run again…");
      await page.waitForSelector(".scrim .dlg");
    },
    ready: true,
  },
  {
    id: "task-job-run",
    surface: "page",
    scenario: "day",
    route: "#/agenda/task/{job-run}",
    viewport: "window",
    chrome: "title bar",
    note: "task pane, failed job run",
    steps: ({ page }) => paneDrawn(page),
    ready: true,
  },
  {
    id: "task-cancelled",
    surface: "page",
    scenario: "day",
    route: "#/journal/task/{cancelled}",
    viewport: "window",
    chrome: "title bar",
    note: "task pane, cancelled",
    steps: async ({ page }) => {
      await paneDrawn(page);
      // The mockup draws the History open.
      await page.evaluate(() => {
        const history = document.querySelector('#pane [data-section="history"]');
        if (history && !history.open) history.querySelector("summary")?.click();
      });
    },
    ready: true,
  },
  {
    id: "task-missing",
    surface: "page",
    scenario: "day",
    route: "#/agenda/task/missing-task",
    viewport: "window",
    chrome: "title bar",
    variants: [
      { name: "not-here", window: 0 },
      { name: "failed", window: 1, stubs: [{ path: "/api/view/task/", kind: "500" }] },
    ],
    note: "task pane, missing; then not loaded (500)",
    steps: ({ page }) => paneDrawn(page),
    ready: true,
  },
];
