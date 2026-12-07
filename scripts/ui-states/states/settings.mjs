// Mockup ids of the settings group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

/** Each region picture: the state its variant names, reached the way a person reaches it. */
async function regionSteps({ page, base, token, variant, size }) {
  await page.waitForSelector("#content .sbody .rg-a", { timeout: 15_000 });
  const type = async (text) => {
    await page.click("#content .rg-q");
    await page.keyboard.type(text);
  };
  if (variant === undefined) {
    // Search with matches, one picked: the item's Use button and the server's note.
    await type("pol");
    await page.waitForSelector("#content .rg-list [data-value=PL]", { timeout: 10_000 });
    await page.click("#content .rg-list [data-value=PL]");
    await page.waitForSelector("#content [data-k=ruse]");
  } else if (variant === "no-match") {
    await type("Atlantis");
    await page.waitForSelector("#content .rg-nm", { timeout: 10_000 });
  } else if (variant === "set-here") {
    const res = await fetch(`${base}/api/settings/region`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ zone: "PL" }) });
    if (!res.ok) throw new Error(`settings-region: storing PL answered ${res.status}`);
    // The settings event makes the open page read its answer again.
    await page.waitForSelector("#content [data-k=rauto]", { timeout: 10_000 });
  } else if (variant === "locked") {
    await page.waitForSelector("#content .rg-acts .dw .why", { timeout: 10_000 });
  }
  if (size.width === 1440) {
    // The block picture: the section, as drawn, on a stage as wide as the mockup's block (1376 px).
    await page.evaluate(() => {
      const stage = document.createElement("div");
      stage.id = "shot-stage";
      Object.assign(stage.style, { position: "fixed", inset: "0 auto auto 0", width: "1376px", zIndex: "99", background: "var(--bg)" });
      stage.append(document.querySelector("#content .sbody"));
      document.body.append(stage);
    });
  }
}

export default [
  {
    id: "settings",
    surface: "page",
    scenario: "day",
    route: "#/settings/general",
    viewport: ["window", "wide", "desk", "narrow"],
    chrome: "title bar",
    note: "Settings, General",
    steps: ({ page }) => page.waitForSelector("#content .sbody .seg", { timeout: 15_000 }),
    ready: true,
  },
  {
    id: "settings-region",
    surface: "page",
    scenario: "day",
    route: "#/settings/region",
    viewport: ["block", "wide", "narrow"],
    block: "#shot-stage",
    note: "Grid region: search and pick; automatic; set here; locked by --region PL; no match. The isolated home has no feed key, so every state shows the sample curve.",
    // The page server starts without --region, so the region resolves from the zone (Europe/Paris) as a person's would.
    region: null,
    steps: regionSteps,
    variants: [
      {},
      { name: "automatic" },
      { name: "no-match" },
      { name: "set-here" },
      { name: "locked", region: "PL" },
    ],
    ready: true,
  },
  {
    id: "settings-limits",
    surface: "page",
    scenario: "day",
    route: "#/settings/limits",
    viewport: "wide",
    note: "Run limits: open a cell editor; narrow",
    ready: false,
  },
];
