// Mockup ids of the shell group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

import { unsign } from "./task.mjs";

/** The seeded new result that asks a question (the `narrow` mockup's task). */
const SEED_RESULT = "seed-reply";

/** Waits until the page drew its window (the word list and the shell's views are in). */
const framed = (page) => page.waitForSelector(".app .sbf .stat", { state: "attached", timeout: 10_000 });

/**
 * A dialog or a popover drawn alone pairs with the mockup's content block at
 * the design page's width: copies of the drawn parts (`selectors`, in order)
 * side by side on one stage of that width, as the mockup lays them out.
 */
async function stage(page, selectors) {
  await page.evaluate((list) => {
    const stage = document.createElement("div");
    stage.id = "shot-stage";
    Object.assign(stage.style, { position: "fixed", inset: "0 auto auto 0", width: "1376px", display: "flex", gap: "28px", alignItems: "flex-start", zIndex: "99", background: "var(--bg)" });
    for (const sel of list) {
      const part = document.querySelector(sel).cloneNode(true);
      Object.assign(part.style, { position: "static", flex: "none" });
      if (sel.includes(".stat")) {
        const box = document.createElement("div");
        box.className = "sb";
        Object.assign(box.style, { width: "208px", borderRadius: "10px", padding: "8px", border: "1px solid var(--line)" });
        box.append(part);
        stage.append(box);
      } else stage.append(part);
    }
    for (const el of document.querySelectorAll("#app, .scrim, .pop")) el.style.visibility = "hidden";
    document.body.append(stage);
  }, selectors);
}

export default [
  {
    id: "not-ready",
    surface: "page",
    scenario: "service-off",
    route: "#/agenda",
    viewport: "window",
    chrome: "title bar",
    variants: [
      { name: "service-off", window: 0 },
      // The event stream answers 500: the page has lost its link and retries.
      { name: "disconnected", window: 1, stubs: [{ path: "/api/events", kind: "500" }] },
    ],
    note: "service off (banner, sidebar status); the connection lost (the stream answers 500)",
    steps: async ({ page, variant }) => {
      await framed(page);
      if (variant === "disconnected") await page.waitForSelector(".notices .ban", { timeout: 10_000 });
      else await page.waitForSelector(".notices .ban.d", { timeout: 10_000 });
    },
    ready: true,
  },
  {
    id: "loading-error",
    surface: "page",
    scenario: "day",
    // The mockup's view: its title shows in every state, the word list loaded or not.
    route: "#/journal",
    viewport: "window",
    variants: [
      { name: "loading", window: 0, stubs: [{ path: "/api/", kind: "hold" }] },
      { name: "failed", window: 1, stubs: [{ path: "/api/", kind: "500" }] },
      // The needs-you view answers the first load, then 500: a change makes the page refetch it.
      { name: "refresh-failed", window: 2, stubs: [{ path: "/api/view/needs-you", kind: "500-after-load" }] },
    ],
    chrome: "title bar",
    note: "loading (held), load failed (500), refresh failed (500 after load, after a result is marked unread and read)",
    steps: async ({ page, base, token, ids, variant }) => {
      if (variant === "loading") return void (await page.waitForSelector("#app[data-state=loading] .skel"));
      if (variant === "failed") return void (await page.waitForSelector("#app[data-state=failed] .ec"));
      await framed(page);
      // The event stream opens right after the first load; the change comes after it.
      await page.waitForTimeout(1500);
      // One of the two is a change, whatever the seed left the result as.
      for (const act of ["unread", "read"]) {
        const res = await fetch(`${base}/api/tasks/${encodeURIComponent(ids.completed)}/${act}`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
        if (!res.ok) throw new Error(`ui:shot: ${act} answered ${res.status}`);
      }
      await page.waitForSelector(".notices .ban.q", { timeout: 10_000 });
    },
    ready: true,
  },
  {
    id: "shortcuts",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: "block",
    block: "#shot-stage",
    note: "the shortcuts dialog: ?",
    steps: async ({ page }) => {
      await framed(page);
      await page.keyboard.press("?");
      await page.waitForSelector(".dlg .kcols");
      await stage(page, [".dlg"]);
    },
    ready: true,
  },
  {
    id: "readiness",
    surface: "page",
    scenario: "service-off",
    route: "#/agenda",
    viewport: "block",
    block: "#shot-stage",
    note: "the readiness dialog: the sidebar status opens it",
    steps: async ({ page }) => {
      await framed(page);
      await page.click(".sbf .stat .stb");
      await page.waitForSelector(".dlg .probs");
      await stage(page, [".sbf .stat", ".dlg"]);
    },
    ready: true,
  },
  {
    id: "usage",
    surface: "page",
    scenario: "usage",
    route: "#/agenda",
    viewport: "block",
    block: "#shot-stage",
    note: "the Claude limits panel: the sidebar's Claude limit opens it",
    steps: async ({ page }) => {
      await framed(page);
      await page.click(".sbf .stat[data-tone] .stb >> nth=-1");
      await page.waitForSelector(".pop .upn .uw");
      await stage(page, [".sbf .slot:nth-child(2) .stat", ".pop"]);
    },
    ready: true,
  },
  {
    id: "link-expired",
    surface: "page",
    scenario: "fresh",
    route: "#/agenda",
    viewport: "window",
    token: false,
    chrome: "browser bar",
    note: "no token in the link",
    steps: ({ page }) => page.waitForSelector("#app[data-state=link-expired] .gone"),
    ready: true,
  },
  {
    id: "narrow",
    surface: "page",
    scenario: "day",
    route: "#/agenda",
    viewport: "window",
    chrome: "browser bar",
    variants: [
      { name: "agenda", window: 0 },
      { name: "task", window: 1 },
    ],
    note: "420 px: the top bar, the search, the bottom bar; a task opens full width from its Needs you row, with its back bar",
    // The seeded result's receipt carries a made-up signer key the task view answers 500 for (see states/task.mjs).
    prepare: (ctx) => unsign(ctx.db, [SEED_RESULT]),
    steps: async ({ page, variant }) => {
      await page.waitForSelector(".app .tabbar a[aria-current=page]", { timeout: 10_000 });
      await page.waitForSelector(".ntop .tpill .pl");
      if (variant === "task") {
        await page.waitForSelector("#content .grp");
        // From its Needs you row when the list draws it (the pane then knows its list), else by its address in the new results.
        await page.evaluate((id) => {
          const row = document.querySelector(`#content .row[data-id="${id}"] .tt`);
          if (row) row.click();
          else location.hash = `#/agenda/task/${encodeURIComponent(id)}?group=results`;
        }, SEED_RESULT);
        await page.waitForSelector("#pane .pnb h2", { timeout: 15_000 });
      }
    },
    ready: true,
  },
];
