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
    viewport: "window",
    chrome: "title bar",
    note: "Move presets: m on a waiting row",
    steps: async ({ page }) => {
      await drawn(page);
      await page.focus('.row[data-id="seed-translate"]');
      await page.keyboard.press("m");
      await page.waitForSelector("body > .pop.mv [role=menu] .mi");
    },
    ready: true,
  },
  {
    id: "reschedule",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: "block",
    block: "#shot-stage",
    note: "Move, Pick a time: each way, then a time that has passed",
    steps: async ({ page }) => {
      await drawn(page);
      await page.evaluate(() => {
        const stage = document.createElement("div");
        stage.id = "shot-stage";
        Object.assign(stage.style, { position: "fixed", inset: "0 auto auto 0", width: "1376px", display: "flex", gap: "28px", alignItems: "flex-start", zIndex: "99", background: "var(--bg)" });
        document.body.append(stage);
      });
      const clone = () =>
        page.evaluate(() => {
          const live = document.querySelector("body > .pop");
          const part = live.cloneNode(true);
          // A clone keeps attributes, not a select's chosen value: mark the chosen option.
          const chosen = [...live.querySelectorAll("select")].map((sel) => sel.selectedIndex);
          part.querySelectorAll("select").forEach((sel, i) => {
            if (sel.options[chosen[i]]) sel.options[chosen[i]].setAttribute("selected", "");
          });
          Object.assign(part.style, { position: "static", flex: "none" });
          document.getElementById("shot-stage").append(part);
        });
      const settled = () => page.waitForTimeout(700);
      await page.focus('.row[data-id="seed-translate"]');
      await page.keyboard.press("m");
      await page.waitForSelector("body > .pop.mv [role=menu] .mi");
      // The popover may sit past the window's foot: its parts are pressed and filled in the page.
      const press = (sel, n) => page.evaluate(([s, i]) => [...document.querySelectorAll(s)].at(i).click(), [sel, n]);
      // Day and Time are the two selects of the server's choices: 0 the day, 1 the time.
      const fill = (which, value) =>
        page.evaluate(([i, v]) => {
          const el = document.querySelectorAll("body > .pop.mv select")[i];
          el.value = v;
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }, [which === "date" ? 0 : 1, value]);
      await press("body > .pop.mv .mi", -1);
      await page.waitForSelector("body > .pop.mv .mvk");
      // Exact, on tomorrow 07:30; then each other way; then a time that has passed.
      await fill("date", "2026-12-06");
      await fill("time", "07:30");
      await settled();
      await clone();
      for (const n of [1, 2]) {
        await press("body > .pop.mv .seg button", n);
        if (n === 2) {
          await fill("date", "2026-12-07");
          await fill("time", "09:00");
        }
        await settled();
        await clone();
      }
      await press("body > .pop.mv .seg button", 0);
      await fill("date", "2026-12-05");
      await fill("time", "11:00");
      await settled();
      await clone();
      await page.evaluate(() => {
        for (const el of document.querySelectorAll("#app, body > .pop")) el.style.visibility = "hidden";
      });
    },
    ready: true,
  },
];
