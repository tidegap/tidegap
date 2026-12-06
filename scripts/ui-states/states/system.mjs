// Mockup ids of the system group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.
//
// The three ids are states of the component gallery (scripts/ui-states/gallery.html):
// no ledger, no page server. The gallery and the kit's files are answered from
// disk by the browser itself, under an origin nothing listens on, so the run
// opens no port.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..", "..");
const ORIGIN = "http://gallery.invalid";
const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript" };
/** The gallery's files by path: the gallery itself and the kit of the new page. */
export const GALLERY_FILES = {
  "/": "scripts/ui-states/gallery.html",
  "/gallery.mjs": "scripts/ui-states/gallery.mjs",
  "/kit.js": "packages/cli/ui/next/kit.js",
  "/tokens.css": "packages/cli/ui/next/tokens.css",
  "/components.css": "packages/cli/ui/next/components.css",
};

/** Opens gallery state `state` in `page`, its files answered from disk. */
export async function openGallery(page, state) {
  await page.route(`${ORIGIN}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = GALLERY_FILES[path];
    if (!file) return route.fulfill({ status: 404, body: "" });
    const ext = file.slice(file.lastIndexOf("."));
    return route.fulfill({ status: 200, contentType: `${TYPES[ext]}; charset=utf-8`, body: readFileSync(join(ROOT, file)) });
  });
  await page.goto(`${ORIGIN}/#${state}`, { waitUntil: "load" });
  await page.waitForSelector("#gallery > *");
}

export default [
  {
    id: "confirmations",
    surface: "gallery",
    scenario: "none",
    viewport: "block",
    block: "#gallery > *",
    note: "confirmation dialogs in the gallery",
    open: ({ page }) => openGallery(page, "confirmations"),
    ready: true,
  },
  {
    id: "toasts",
    surface: "gallery",
    scenario: "none",
    viewport: "window",
    chrome: "title bar",
    note: "toasts in the gallery",
    open: ({ page }) => openGallery(page, "toasts"),
    ready: true,
  },
  {
    id: "design-system",
    surface: "gallery",
    scenario: "none",
    viewport: "block",
    block: "#gallery > *",
    note: "tokens and components in the gallery",
    open: ({ page }) => openGallery(page, "design-system"),
    ready: true,
  },
];
