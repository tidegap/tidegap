#!/usr/bin/env node
// Capture the homepage "See it" product views from a real `tidegap ui`.
//
//   node scripts/capture-screens.mjs [--port <n>]
//
// Seeds a scenario of `pnpm ui:shot` (scripts/ui-states/scenarios.mjs) into an
// isolated home (scripts/qa/env.mjs: temp HOME, launchctl and friends
// shimmed, no provider secrets) on the fixed clock of
// scripts/ui-states/clock.mjs, serves it with the built CLI's page server on
// --port (default 47690; never 47821), and writes, in the dark theme at 2x:
//
//   apps/web/public/screens/tidegap-ui.webp        the Agenda, 1280x800 (`day`)
//   apps/web/public/screens/tidegap-ui-phone.webp  the Agenda, 640x800 (`day`)
//   apps/web/public/screens/extension-popup.webp   the extension popup, as
//                                                  `pnpm ui:shot extension-popup`
//                                                  opens it (`usage`)
//
// The seed's one Gemini task asks Claude here, so no "no Gemini key" warning
// covers the views. The home's simulated service manager adds a test-mode
// line to every status answer; the capture drops it, so the views show what
// a person with a running service sees. The real ~/.tidegap,
// ~/.config/tidegap, ~/.claude and launchd labels are fingerprinted before
// and after; a change fails the run.
//
// Needs `pnpm build` first (and the extension's build for the popup). Renderer: playwright-core with the installed
// Google Chrome (`channel: "chrome"`), or the browser at TIDEGAP_CHROME_PATH,
// as in scripts/render-images.mjs. WebP is encoded by Chrome's canvas encoder
// at quality 0.8, so no image tool is needed. Captures run locally and are
// committed; CI does not capture.

import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { chromium } from "playwright-core";

import { compareProof, ROOT, snapshotRealState } from "./qa/env.mjs";
import { SHOT_NOW } from "./ui-states/clock.mjs";
import { sql } from "./ui-states/scenarios.mjs";
import extensionStates from "./ui-states/states/extension.mjs";
import { DEFAULT_PORT, REAL_PORT, startScenario, TIME_ZONE } from "./ui-states/shot.mjs";

const OUT = join(ROOT, "apps/web/public/screens");
const QUALITY = 0.8;

const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const port = Number(option("--port") ?? DEFAULT_PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65435 || port === REAL_PORT) {
  console.error(`capture-screens: --port is a number from 1024 to 65435, not ${REAL_PORT}`);
  process.exit(2);
}

/** Encode a PNG buffer to WebP in the page's canvas. */
async function toWebp(page, png) {
  const dataUrl = `data:image/png;base64,${png.toString("base64")}`;
  const webp = await page.evaluate(
    async ({ dataUrl, quality }) => {
      const img = new Image();
      img.src = dataUrl;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d").drawImage(img, 0, 0);
      return canvas.toDataURL("image/webp", quality);
    },
    { dataUrl, quality: QUALITY },
  );
  if (!webp.startsWith("data:image/webp")) throw new Error("capture-screens: this Chrome cannot encode WebP");
  return Buffer.from(webp.split(",")[1], "base64");
}

function write(name, bytes) {
  const path = join(OUT, name);
  writeFileSync(path, bytes);
  console.log(`${relative(ROOT, path)}  ${statSync(path).size} bytes`);
}

// Seeds written in this process read the same zone as the page.
process.env.TZ = TIME_ZONE;

/** The mixes' one Gemini task would put "there is no Gemini key" over the views (the home has no keys); here it asks Claude. */
function noGemini(ctx) {
  const { changes } = sql(ctx.db, (d) =>
    d.prepare("UPDATE tasks SET body_json = replace(replace(body_json, '\"gemini-2.5-flash\"', '\"claude-haiku-4-5\"'), '\"gemini\"', '\"anthropic\"') WHERE task_id = 'seed-digest'").run(),
  );
  if (changes !== 1) throw new Error("capture-screens: the seed has no Gemini task seed-digest to turn into a Claude one");
}

/** Seeds `scenario` (plus `prepare`), serves it, and runs `fn(page, hook)` in a dark 2x window of `viewport`. */
async function capture(browser, { scenario, prepare, viewport }, fn) {
  const cacheDir = mkdtempSync(join(tmpdir(), "tidegap-capture-"));
  const run = await startScenario(
    { scenario, prepare: async (ctx) => (noGemini(ctx), prepare?.(ctx)) },
    { port, now: SHOT_NOW, cache: new Map(), cacheDir },
  );
  try {
    const srv = await run.serve("FR");
    const context = await browser.newContext({ viewport, deviceScaleFactor: 2, colorScheme: "dark", reducedMotion: "reduce", timezoneId: TIME_ZONE, locale: "en-GB" });
    try {
      await context.clock.setFixedTime(SHOT_NOW);
      // The home's simulated service manager adds a test-mode line to every status answer; a person never sees it.
      await context.route(
        (url) => url.pathname === "/api/view/status",
        async (route) => {
          const res = await route.fetch();
          const body = await res.json();
          delete body.test_mode;
          await route.fulfill({ response: res, json: body });
        },
      );
      const page = await context.newPage();
      await fn(page, { page, base: srv.base, token: srv.token, built: run.built, db: run.db, env: run.env, home: run.home });
    } finally {
      await context.close();
    }
  } finally {
    await run.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
}

const shot = (target) => target.screenshot({ animations: "disabled", caret: "hide" });
const settle = async (page, ms) => {
  await page.waitForTimeout(ms);
  await page.evaluate(() => document.fonts.ready);
};

const before = snapshotRealState();
const browser = await chromium.launch(
  process.env.TIDEGAP_CHROME_PATH ? { executablePath: process.env.TIDEGAP_CHROME_PATH } : { channel: "chrome" },
);
try {
  await capture(browser, { scenario: "day", viewport: { width: 1280, height: 800 } }, async (page, { base, token }) => {
    await page.goto(`${base}/#token=${token}&view=agenda`, { waitUntil: "load" });
    await page.waitForSelector("#content .grp", { timeout: 15_000 });
    await settle(page, 800);
    write("tidegap-ui.webp", await toWebp(page, await shot(page)));
    await page.setViewportSize({ width: 640, height: 800 });
    await settle(page, 500);
    write("tidegap-ui-phone.webp", await toWebp(page, await shot(page)));
  });

  // The popup as `pnpm ui:shot extension-popup` opens it; the picture is the popup alone.
  const popup = extensionStates.find((e) => e.id === "extension-popup");
  await capture(browser, { scenario: popup.scenario, prepare: popup.prepare, viewport: { width: 600, height: 760 } }, async (page, hook) => {
    await popup.open(hook);
    await popup.steps(hook);
    await settle(page, 800);
    write("extension-popup.webp", await toWebp(page, await shot(page.locator("body"))));
  });
} finally {
  await browser.close();
}
const changed = compareProof(before, snapshotRealState()).filter((p) => p.status === "changed");
for (const p of changed) console.error(`capture-screens: FAIL isolation: the real ${p.item} changed during the run`);
if (changed.length) process.exit(1);
console.log("capture-screens: real state unchanged");
