// Mockup ids of the timeline group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

import { SHOT_NOW } from "../clock.mjs";
import { sql } from "../scenarios.mjs";

const HOUR = 3_600_000;
const WAITING = "status IN ('scheduled', 'queued')";
/** Waiting, and in a provider batch (counted, without a row). */
const PENDING = "status IN ('scheduled', 'queued', 'submitted')";

/** Waits until the Timeline drew its answer: its list (rows or the empty state) or its error card. */
const drawn = (page) => page.waitForSelector("#content .tl-l .row, #content .tl-l .empty, #content .tl-bl, #content .ec", { state: "attached", timeout: 15_000 });

/** The marker with the most tasks, pressed: its rows light up in the list. */
async function pressBusiest(page) {
  const id = await page.evaluate(() => {
    const count = (m) => Number(m.querySelector(".mkn")?.textContent || 1);
    const ms = [...document.querySelectorAll(".tl-ch .mk")].filter((m) => count(m) > 1).sort((a, b) => count(b) - count(a));
    return ms[0]?.getAttribute("data-marker") ?? null;
  });
  if (!id) return;
  await page.click(`.tl-ch .mk[data-marker="${id}"]`);
  await page.waitForSelector(".tl-l .row.lit", { timeout: 5_000 });
  await page.evaluate(() => document.querySelector("#content")?.scrollTo(0, 0));
}

/**
 * The day's waiting rows, 40 more of them: copies of a waiting task spread over the next two days, ten at one
 * hour (the volume scenario's many-at-one-hour case, on the day mix and its live forecast).
 */
function manyWaiting(db, now) {
  sql(db, (d) => {
    const row = d.prepare(`SELECT * FROM tasks WHERE ${WAITING} AND job_id IS NULL ORDER BY task_id LIMIT 1`).get();
    const cols = Object.keys(row);
    const insert = d.prepare(`INSERT INTO tasks (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`);
    const titles = ["Summarize the support threads", "Translate the release notes", "Draft the weekly digest", "Review the open pull requests", "Tidy the changelog"];
    const top = Math.ceil(now / HOUR) * HOUR;
    d.exec("BEGIN");
    for (let i = 0; i < 40; i++) {
      const at = i < 10 ? top + 15 * HOUR : top + (2 + ((i * 7) % 54)) * HOUR;
      const copy = { ...row, task_id: `shot-many-${String(i).padStart(2, "0")}`, title: `${titles[i % titles.length]} (${i + 1})`, scheduled_for: new Date(at).toISOString(), deadline: new Date(at + 6 * HOUR).toISOString() };
      insert.run(...cols.map((c) => copy[c]));
    }
    d.exec("COMMIT");
  });
}

/** Nothing waiting: the day's waiting rows gone (the home is put back before the next picture). */
function noneWaiting(db) {
  sql(db, (d) => {
    d.exec(`DELETE FROM task_events WHERE task_id IN (SELECT task_id FROM tasks WHERE ${PENDING})`);
    d.exec(`DELETE FROM tasks WHERE ${PENDING}`);
  });
}

export default [
  {
    id: "timeline",
    surface: "page",
    scenario: "day",
    route: "#/timeline",
    viewport: ["window", "wide", "narrow"],
    chrome: "title bar",
    note: "the Timeline with a marker selected; a waiting task in the pane; no forecast (the view answers 500: the error card); nothing waiting; many waiting",
    variants: [
      { name: undefined, window: 0 },
      { name: "pane", window: 1 },
      { name: "failed", window: 0, stubs: [{ path: "/api/view/timeline", kind: "500" }] },
      { name: "empty", window: 0 },
      { name: "many", window: 0 },
    ],
    open: async (hook) => {
      const { page, base, token, ids, variant, db } = hook;
      if (variant === "many") manyWaiting(db, new Date(SHOT_NOW).getTime());
      if (variant === "empty") noneWaiting(db);
      const route = variant === "pane" ? `timeline/task/${encodeURIComponent(ids.waiting)}` : "timeline";
      await page.goto(`${base}/#token=${token}&view=${encodeURIComponent(route)}`, { waitUntil: "load" });
    },
    steps: async ({ page, variant }) => {
      await drawn(page);
      if (variant === "pane") await page.waitForSelector(".pn .pnb, .pn h2", { timeout: 15_000 });
      else if (variant !== "failed" && variant !== "empty") await pressBusiest(page);
    },
    ready: true,
  },
];
