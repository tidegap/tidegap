// Mockup ids of the rows group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

import { join } from "node:path";

import { withStore } from "../scenarios.mjs";

const HOUR = 3_600_000;
/** The waiting command task the `row-menu` mockup draws; the day scenario has none. */
const COMMAND_TASK = "rows-command-waiting";

/** The rows whose menus the mockup draws, in its order: a waiting run of a series, a failed run of a job, a waiting command task. */
const MENUS = ["seed-weekly-limits~2", "day-calsync-run", COMMAND_TASK];

export default [
  {
    id: "row-menu",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: "block",
    block: "#shot-stage",
    note: "the row menu of each row kind (right-click), side by side",
    prepare: async (ctx) => {
      const work = join(ctx.home, "projects", "site");
      await withStore(ctx.db, (s) =>
        s.upsert({
          taskId: COMMAND_TASK,
          title: "Rebuild the search index",
          status: "scheduled",
          region: "FR",
          originHost: "cli",
          originCwd: work,
          enqueuedAt: new Date(ctx.now - HOUR).toISOString(),
          scheduledFor: new Date(ctx.now + 6 * HOUR).toISOString(),
          deadline: new Date(ctx.now + 8 * HOUR).toISOString(),
          bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "make index", cwd: work, secrets: [], origin: "cli" } }),
        }),
      );
      return { ids: { "command-waiting": COMMAND_TASK } };
    },
    steps: async ({ page }) => {
      await page.waitForSelector("#content .grp", { timeout: 15_000 });
      await page.evaluate(() => {
        const stage = document.createElement("div");
        stage.id = "shot-stage";
        Object.assign(stage.style, { position: "fixed", inset: "0 auto auto 0", width: "1376px", display: "flex", gap: "28px", alignItems: "flex-start", zIndex: "99", background: "var(--bg)" });
        document.body.append(stage);
      });
      for (const id of MENUS) {
        await page.click(`.row[data-id="${id}"] .tt`, { button: "right" });
        await page.waitForSelector("body > .pop [role=menu]");
        await page.evaluate(() => {
          const part = document.querySelector("body > .pop").cloneNode(true);
          Object.assign(part.style, { position: "static", flex: "none" });
          document.getElementById("shot-stage").append(part);
        });
        await page.keyboard.press("Escape");
        await page.waitForSelector("body > .pop", { state: "detached" });
      }
      await page.evaluate(() => {
        for (const el of document.querySelectorAll("#app, body > .pop")) el.style.visibility = "hidden";
      });
    },
    ready: true,
  },
];
