// Mockup ids of the settings group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

import { appendFileSync } from "node:fs";
import { join } from "node:path";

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

/**
 * Each limits picture: the mockup's stored values (two saves through the page's
 * own endpoint, one ignored line in the settings file), then the editor state
 * its variant names, opened the way a person opens it.
 */
async function limitsSteps({ page, base, token, home, variant, size }) {
  if (size.width === 1440) {
    // The block picture: the section on a stage as wide as the mockup's block (1376 px); a rule, so redraws keep it.
    // A constructed sheet (the page's policy allows no inline style element).
    await page.evaluate(() => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync("#content .sbody{position:fixed;inset:0 auto auto 0;width:1376px;min-height:520px;z-index:99;background:var(--bg)}.pop{z-index:100}");
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    });
  }
  await page.waitForSelector("#content .sbody .lm", { timeout: 15_000 });
  if (variant === "defaults") return;
  appendFileSync(join(home, ".tidegap", "config"), "TIDEGAP_RETRIES_OLLAMA=ten\n");
  for (const body of [
    { setting: "command_timeout", runners: [], value: "45m" },
    { setting: "retries", runners: ["anthropic"], value: "2" },
  ]) {
    const res = await fetch(`${base}/api/view/limits`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`settings-limits: storing ${body.setting} answered ${res.status}`);
  }
  // The settings event makes the open page read its answer again.
  await page.waitForSelector("#content .sbody .lm-ig", { timeout: 10_000 });
  if (variant === "changed") return;
  // The cell as a person sees it: the table's, or the card's in a narrow column.
  const cell = (ri, ci) => page.locator(`[data-k=lt-${ri}-${ci}]:visible, [data-k=lc-${ri}-${ci}]:visible`).first();
  if (variant === "no-limit") {
    await cell(1, 0).click();
    await page.click(".pop.lm-ed button:has-text('No limit')");
    await page.waitForSelector(".pop.lm-ed .call");
    return;
  }
  await cell(2, 1).click();
  await page.fill(".pop.lm-ed [data-k=lin]", variant === "saving" ? "45m" : "0");
  await page.click(".pop.lm-ed [data-k=lsave]");
  await page.waitForSelector(variant === "saving" ? ".pop.lm-ed [data-k=lsave][aria-busy=true]" : ".pop.lm-ed .err", { timeout: 10_000 });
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
    viewport: ["block", "wide", "narrow"],
    block: "#content .sbody",
    note: "Run limits: the mockup's values (command time limit 45 min and Anthropic retries 2 set here, one ignored line) with a refused 0 in the Claude Code model time limit; defaults; changed values; No limit's warning; saving (the request held).",
    steps: limitsSteps,
    variants: [{}, { name: "defaults" }, { name: "changed" }, { name: "no-limit" }, { name: "saving", stubs: [{ path: "/api/view/limits", kind: "hold" }] }],
    ready: true,
  },
];
