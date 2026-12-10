// Mockup ids of the extension group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.
//
// extension-popup: the built popup (apps/extension/dist/chrome, run
// `pnpm --filter @tidegap/extension build` first) opened as a page on the
// page server's own origin, so it reaches the API as the extension does, with
// an extension client token. A shim stands in for the browser's extension
// API (storage, runtime, tabs) and draws the popup where the mockup does: at
// the browser bar's right edge over the page. The token never leaves this
// process and the page: it is not printed and not in a picture.
//
// extension-options: the built options page the same way, its shim holding
// storage, the host permission (granted unless the variant refuses it) and
// notifications; the token is only in the masked field.

import { readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";

import { ROOT } from "../../qa/env.mjs";
import { runCli, sql } from "../scenarios.mjs";

const DIST = join(ROOT, "apps/extension/dist/chrome");
const TYPES = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json" };
/** A port nothing listens on and Chrome refuses to call: the page server is not running. */
const NO_SERVER_PORT = 9;

/** The browser's extension API, as much as the popup uses; `cfg` is what storage.local holds. */
function shim(cfg) {
  const store = { ...cfg };
  globalThis.chrome = {
    storage: { local: { get: async () => ({ ...store }), set: async (patch) => void Object.assign(store, patch) } },
    runtime: { sendMessage: async () => ({}), openOptionsPage() {}, getURL: (p) => `/__ext/${p}` },
    tabs: { create() {} },
  };
  // Where the browser draws the popup: right under the toolbar button, over the page.
  document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent =
      "html{background:var(--surface-2);min-height:100%}" +
      "body{position:absolute;right:8px;top:6px;margin:0;border-radius:12px;box-shadow:0 0 0 1px var(--line),var(--shadow-pop)}";
    document.head.append(style);
  });
}

/** The browser's extension API as the options page uses it: storage, the host permission (granted or not) and notifications. */
function optionsShim({ cfg, grant }) {
  const store = { ...cfg };
  globalThis.chrome = {
    storage: { local: { get: async () => ({ ...store }), set: async (patch) => void Object.assign(store, patch) } },
    runtime: { getURL: (p) => `/__ext/${p}` },
    permissions: { request: async () => grant, contains: async () => grant },
    notifications: {},
  };
}

/** Serves dist/chrome under /__ext/ and opens the popup with `cfg` in its storage. */
async function openPopup(hook, cfg) {
  await openPage(hook, "popup/popup.html", shim, cfg);
}

/** Serves dist/chrome under /__ext/ and opens `path` with `init(arg)` run first. */
async function openPage({ page, base }, path, init, arg) {
  await page.route(`${base}/__ext/**`, (route) => {
    const rel = normalize(new URL(route.request().url()).pathname.slice("/__ext/".length));
    if (rel.startsWith("..")) return route.fulfill({ status: 404, body: "" });
    try {
      return route.fulfill({ status: 200, contentType: TYPES[extname(rel)] ?? "application/octet-stream", body: readFileSync(join(DIST, rel)) });
    } catch {
      return route.fulfill({ status: 404, body: "" });
    }
  });
  await page.addInitScript(init, arg);
  await page.goto(`${base}/__ext/${path}`, { waitUntil: "load" });
}

const port = (base) => Number(new URL(base).port);
/** The popup has its first answer: the skeleton is gone. */
const answered = (page) => page.locator("#loading").waitFor({ state: "hidden" });

/** The fields a 0.32.0 server does not send (apps/extension/test/compat-0.32.test.js), by route. */
const NEWER = {
  summary: ["needs_you", "badge", "tooltip", "lines", "jobs"],
  item: ["action_states", "action_note", "when_short", "action_line", "failure_line"],
};

/** Answers of the seed's server cut to the 0.32.0 shape: no words view, no field 0.32.0 lacks. */
async function asTidegap032({ page, base }) {
  await page.route(`${base}/api/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/view/words") return route.fulfill({ status: 404, contentType: "application/json", body: '{"error":"not found"}' });
    const res = await route.fetch();
    const body = await res.json();
    if (url.pathname === "/api/summary") for (const k of NEWER.summary) delete body[k];
    for (const item of [...(body.tasks ?? []), ...(body.jobs ?? [])]) for (const k of [...NEWER.item, "status_line"]) delete item[k];
    return route.fulfill({ response: res, json: body });
  });
}

/** Throws unless the popup's list shows its top: the picture starts where the popup opens. */
async function fromTop(page) {
  const top = await page.locator("main").evaluate((m) => m.scrollTop);
  if (top !== 0) throw new Error(`the popup's list is scrolled by ${top}px`);
}

export default [
  {
    id: "extension-popup",
    surface: "extension",
    // The day with Claude's limit read: the header draws the limit line as the mockup does.
    scenario: "usage",
    viewport: "window",
    chrome: "browser bar",
    note: "the popup with an extension token, from its top; variants: the Later menu on the last row shown, the states before an answer, a refused act, a 0.32.0 server",
    // An extension client token, made in the scenario's home; kept in `built`, never printed.
    prepare: (ctx) => ({ extToken: JSON.parse(runCli(ctx, ["clients", "add", "--name", "Browser", "--kind", "extension", "--json"])).token }),
    async open(hook) {
      const v = hook.variant;
      const token = v === "no-token" ? "" : v === "bad-token" ? "tgc_not_a_token_of_this_page" : hook.built.extToken;
      const p = v === "server-down" ? NO_SERVER_PORT : port(hook.base);
      if (v === "empty") {
        // Nothing waiting: every task of the queue that is not a job's run ends cancelled
        // (the ledger directly: a running task cannot be cancelled through the page).
        const list = await (await fetch(`${hook.base}/api/tasks?status=queued,scheduled,running,submitted&limit=500`, { headers: { authorization: `Bearer ${hook.token}` } })).json();
        const ids = list.tasks.filter((t) => !t.job_id).map((t) => t.task_id);
        sql(hook.db, (d) => {
          const q = d.prepare("UPDATE tasks SET status = 'cancelled' WHERE task_id = ?");
          for (const id of ids) q.run(id);
        });
      }
      if (v === "old-tidegap") await asTidegap032(hook);
      await openPopup(hook, { port: p, token });
    },
    async steps({ page, db, variant }) {
      if (["no-token", "bad-token", "server-down"].includes(variant)) {
        await page.locator("#status").waitFor({ state: "visible" });
        return;
      }
      await answered(page);
      if (variant !== "menu" && variant !== "refused") return fromTop(page);
      if (variant === "refused") {
        // The task starts between the question and the answer: the server refuses the cancel.
        const row = page.locator("#rows li[data-task]").filter({ has: page.locator('button[data-action="cancel"]:not([disabled])') }).first();
        const id = await row.getAttribute("data-task");
        await row.locator('button[data-action="cancel"]').click();
        sql(db, (d) => d.prepare("UPDATE tasks SET status = 'running' WHERE task_id = ?").run(id));
        await page.locator(`#rows li[data-task="${id}"] [data-confirm] .yes`).click();
        await page.locator("#action-msg.bad").waitFor({ state: "visible" });
        return;
      }
      // Later on the last row the popup shows without scrolling: its menu must open whole, never cut by the popup's edge.
      const id = await page.locator("main").evaluate((m) => {
        const box = m.getBoundingClientRect();
        const shown = [...m.querySelectorAll("#rows li[data-task]")].filter((li) => {
          const later = li.querySelector('button[data-action="later"]:not([disabled])');
          return later && later.getBoundingClientRect().bottom <= box.bottom;
        });
        return shown.at(-1)?.dataset.task ?? null;
      });
      if (!id) throw new Error("no row with Later in the popup's first screen");
      await page.locator(`#rows li[data-task="${id}"] button[data-action="later"]`).click();
      await page.locator("#rows .pop").waitFor({ state: "visible" });
      const cut = await page.locator("main").evaluate((m) => {
        const box = m.getBoundingClientRect();
        const pop = m.querySelector("#rows .pop").getBoundingClientRect();
        return pop.top < box.top - 0.5 || pop.bottom > box.bottom + 0.5 ? `${Math.round(pop.top)}..${Math.round(pop.bottom)} outside ${Math.round(box.top)}..${Math.round(box.bottom)}` : null;
      });
      if (cut) throw new Error(`the Later menu is cut by the popup's edge: ${cut}`);
    },
    variants: [{}, { name: "menu" }, { name: "empty" }, { name: "no-token" }, { name: "bad-token" }, { name: "server-down" }, { name: "refused" }, { name: "old-tidegap" }],
    ready: true,
  },
  {
    id: "extension-options",
    surface: "extension",
    scenario: "day",
    viewport: "window",
    chrome: "browser bar",
    note: "the options page after Test connection; variants: first open, a saved token, a refused token, the server not running, a refused save, no access to 127.0.0.1",
    prepare: (ctx) => ({ extToken: JSON.parse(runCli(ctx, ["clients", "add", "--name", "Browser", "--kind", "extension", "--json"])).token }),
    async open(hook) {
      const v = hook.variant;
      const cfg = v === "empty" ? {} : { port: v === "server-down" ? NO_SERVER_PORT : port(hook.base), token: v === "bad-token" ? "tgc_not_a_token_of_this_page" : hook.built.extToken };
      await openPage(hook, "options/options.html", optionsShim, { cfg, grant: v !== "no-access" });
    },
    async steps({ page, variant }) {
      await page.locator("#token[type=password]").waitFor({ state: "attached" });
      if (variant === "empty" || variant === "saved") return;
      if (variant === "refused") {
        await page.fill("#port", "70000");
        await page.click("#save");
        await page.locator("#port-err").waitFor({ state: "visible" });
        await page.mouse.move(0, 0);
        return;
      }
      if (variant === "no-access") {
        await page.click("#save");
        await page.locator("#status.w").waitFor({ state: "visible" });
        await page.mouse.move(0, 0);
        return;
      }
      await page.click("#test");
      await page.waitForFunction(() => !document.getElementById("test").disabled && document.getElementById("status").textContent !== "Testing…");
      // The pointer off the button: the picture shows its resting state, not hover.
      await page.mouse.move(0, 0);
    },
    variants: [{}, { name: "empty" }, { name: "saved" }, { name: "bad-token" }, { name: "server-down" }, { name: "refused" }, { name: "no-access" }],
    ready: true,
  },
];
