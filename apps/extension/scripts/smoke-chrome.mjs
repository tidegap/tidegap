#!/usr/bin/env node
// Chrome smoke run for the extension (U12; actions and readiness U11). Loads dist/chrome into the
// Playwright Chromium against a seeded, throwaway `tidegap ui`, drives the
// QA steps and prints `PASS` or the failed step names.
//
//   node apps/extension/scripts/smoke-chrome.mjs --out <dir> [--headed]
//
// Needs: `pnpm build` (the CLI), `pnpm --filter @tidegap/extension build`,
// and Chromium for playwright-core (`node node_modules/playwright-core/cli.js
// install chromium`). Branded Google Chrome no longer loads unpacked
// extensions from the command line, so this uses the bundled Chromium.
//
// Everything runs in a temp HOME with provider and grid secrets removed, so
// the forecast is the synthetic mock and nothing reaches a real ledger.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const EXT_DIR = resolve(here, "../dist/chrome");
const ROOT = resolve(here, "../../..");
const CLI = join(ROOT, "packages/cli/dist/index.js");
const CORE = join(ROOT, "packages/core-ts/dist/index.js");
const MANIFEST = join(EXT_DIR, "manifest.json");

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
if (outIdx < 0 || !args[outIdx + 1]) {
  console.error("smoke: --out <dir> is required (screenshots go there).");
  process.exit(2);
}
const OUT = resolve(args[outIdx + 1]);
const HEADED = args.includes("--headed");
for (const [path, hint] of [
  [CLI, "pnpm build"],
  [join(EXT_DIR, "manifest.json"), "pnpm --filter @tidegap/extension build"],
]) {
  if (!existsSync(path)) {
    console.error(`smoke: ${path} is missing; run \`${hint}\` first.`);
    process.exit(2);
  }
}
mkdirSync(OUT, { recursive: true });

const { chromium } = await import("playwright-core");
const { TaskStore } = await import(pathToFileURL(CORE).href);

const work = mkdtempSync(join(tmpdir(), "tidegap-ext-smoke-"));
const home = join(work, "home");
const db = join(work, "queue.db");
mkdirSync(home, { recursive: true });
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/API_KEY|TOKEN|SECRET|PASSWORD|WATTTIME|ELECTRICITY|EIA_|OLLAMA|EBB_|TIDEGAP_/i.test(k)),
);
env.HOME = home;

const cli = (...argv) => execFileSync(process.execPath, [CLI, ...argv], { env, encoding: "utf8" });

function freePort() {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
}

const failed = [];
async function step(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failed.push(name);
    console.log(`FAIL ${name}: ${String(err?.message ?? err).split("\n")[0]}`);
  }
}
function expect(cond, message) {
  if (!cond) throw new Error(message);
}

let server = null;
let context = null;
// The dist manifest as built; step 3ac rewrites its version and puts this back.
const manifestText = readFileSync(MANIFEST, "utf8");
try {
  // Seed the ledger and start the server on a free port (47821 may be the real one).
  execFileSync(process.execPath, [join(ROOT, "scripts/ui-seed.mjs"), "--db", db], { env, stdio: "ignore" });
  const port = await freePort();
  server = spawn(process.execPath, [CLI, "ui", "--no-open", "--db", db, "--region", "FR", "--port", String(port)], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error("tidegap ui did not start in 20 s")), 20_000);
    server.stdout.on("data", (d) => {
      if (String(d).includes("tidegap ui:")) {
        clearTimeout(timer);
        ok();
      }
    });
    server.once("exit", (code) => fail(new Error(`tidegap ui exited with ${code}`)));
  });
  const { client_id: clientId, token } = JSON.parse(cli("clients", "add", "--name", "smoke", "--kind", "extension", "--json"));
  const apiGet = async (path) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${token}` } });
    return res.json();
  };
  const seeded = await apiGet("/api/summary");
  const activeList = (await apiGet("/api/tasks?status=queued,scheduled,running,submitted&limit=20&states=1")).tasks;
  // What the popup draws: the server's action state, else the booleans of 0.32.
  const allowed = (x, act) => (x.action_states ? x.action_states[act]?.allowed === true : x.actions?.[act] === true);

  // 3a. The extension loads and its service worker registers.
  const profile = join(work, "profile");
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: !HEADED,
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`],
  });
  let extId = "";
  await step("3a service worker registers", async () => {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker", { timeout: 15_000 }));
    extId = new URL(worker.url()).host;
    expect(/^[a-p]{32}$/.test(extId), `unexpected extension id ${extId}`);
  });
  if (!extId) throw new Error("no extension id; later steps cannot run");
  const extUrl = (path) => `chrome-extension://${extId}/${path}`;

  // Extension pages can message the background and read the badge.
  const page = await context.newPage();
  await page.goto(extUrl("options/options.html"));
  const poll = () => page.evaluate(() => chrome.runtime.sendMessage({ type: "poll" }));
  const badge = () => page.evaluate(() => chrome.action.getBadgeText({}));
  const openPopup = async () => {
    const p = await context.newPage();
    await p.goto(extUrl("popup/popup.html"));
    return p;
  };

  await step("3b options: save and test connection", async () => {
    await page.fill("#port", String(port));
    await page.fill("#token", token);
    await page.click("#save");
    await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("Saved"), null, { timeout: 5_000 });
    await page.click("#test");
    await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("Connected"), null, { timeout: 10_000 });
    await page.screenshot({ path: join(OUT, "options.png") });
  });

  // A temp HOME has no tick daemon, so a coherence-batch server says "not ready".
  const notReady = seeded.readiness?.ready === false;
  await step("3c poll sets the badge to the active count (with ! when not ready)", async () => {
    const res = await poll();
    expect(res?.state === "ok", `poll state ${res?.state}`);
    const text = await badge();
    // The server's badge when it sends one; else the rule of 0.32.
    const want = seeded.badge?.text ?? `${notReady ? "!" : ""}${seeded.active > 99 ? "99+" : String(seeded.active)}`;
    expect(text === want, `badge "${text}", want "${want}"`);
  });

  await step("3d popup lists the active tasks and the clean window", async () => {
    const p = await openPopup();
    await p.waitForSelector("#rows li", { timeout: 10_000 });
    const titles = await p.$$eval("#rows li .row-title", (els) => els.map((e) => e.textContent));
    // Job runs are drawn under Jobs, not as rows.
    const own = activeList.filter((t) => !t.job_id);
    expect(titles.length === own.length, `${titles.length} rows, want ${own.length}`);
    for (const t of own) expect(titles.includes(t.display_title), `missing row "${t.display_title}"`);
    const line = await p.textContent("#window");
    expect(line.trim().length > 0, "clean-window line is empty");
    await p.screenshot({ path: join(OUT, "popup.png") });
    await p.close();
  });

  await step("3e popup shows the readiness line and no quick add", async () => {
    expect(seeded.readiness && typeof seeded.readiness.ready === "boolean", "summary has no readiness (server without the coherence batch)");
    expect(notReady, "a temp HOME with no daemon should not be ready");
    const p = await openPopup();
    await p.waitForSelector("#rows li", { timeout: 10_000 });
    const line = await p.$eval("#readiness", (el) => (el.hidden ? "" : el.textContent));
    // The page banner's sentence when the server names it; 0.32's readiness line otherwise.
    const want = seeded.lines?.readiness ?? seeded.readiness.line;
    expect(line === want, `readiness line "${line}", want "${want}"`);
    const quickAdd = await p.$$("form, textarea, #add, #prompt");
    expect(quickAdd.length === 0, "a quick-add element is still in the popup");
    await p.screenshot({ path: join(OUT, "readiness.png") });
    await p.close();
  });

  const used = new Set();
  const pickRow = (pred) => {
    const t = activeList.find((x) => !used.has(x.task_id) && pred(x));
    expect(t, "no seeded task fits this step");
    used.add(t.task_id);
    return t;
  };
  const taskById = async (id) => (await apiGet("/api/tasks")).tasks.find((x) => x.task_id === id);
  const rowSel = (id) => `#rows > li[data-task="${id}"]`;
  const waitMsg = (p, prefix) =>
    p.waitForFunction((want) => document.getElementById("action-msg").textContent.startsWith(want), prefix, { timeout: 10_000 });

  await step("3f Later moves a task to a preset", async () => {
    const t = pickRow((x) => allowed(x, "later") && x.later_options?.some((o) => o.available));
    const option = t.later_options.find((o) => o.available);
    const p = await openPopup();
    await p.waitForSelector(rowSel(t.task_id), { timeout: 10_000 });
    await p.click(`${rowSel(t.task_id)} [data-action="later"]`);
    const disabled = await p.$$eval(`${rowSel(t.task_id)} .pop .mi:disabled`, (els) => els.length);
    const reasons = await p.$$eval(`${rowSel(t.task_id)} .pop .mi-why`, (els) => els.length);
    expect(disabled === reasons, `${disabled} disabled presets, ${reasons} reasons shown`);
    await p.screenshot({ path: join(OUT, "later.png") });
    await p.click(`${rowSel(t.task_id)} [data-preset="${option.preset}"]`);
    await waitMsg(p, "Moved");
    await p.close();
    const after = await taskById(t.task_id);
    expect(after.not_before && Date.parse(after.not_before) >= Date.parse(option.not_before), `not_before ${after.not_before}, want ${option.not_before}`);
  });

  // A temp HOME has no background service, so the server refuses Run now with its reason
  // (the confirm and the post of Run now are covered by the unit tests and by 3m).
  await step("3g Run now is refused while the service is off: disabled, the server's reason beside it", async () => {
    const t = pickRow((x) => !x.job_id && x.action_states?.runNow && !x.action_states.runNow.allowed && x.status !== "running" && x.status !== "submitted");
    const reason = t.action_states.runNow.reason;
    const p = await openPopup();
    await p.waitForSelector(rowSel(t.task_id), { timeout: 10_000 });
    expect(await p.isDisabled(`${rowSel(t.task_id)} [data-action="runNow"]`), "Run now is enabled");
    const why = await p.textContent(`${rowSel(t.task_id)} .why`);
    expect(why.includes(reason), `reason "${why}", want "${reason}"`);
    await p.close();
  });

  await step("3h Cancel asks, then cancels the task", async () => {
    const t = pickRow((x) => allowed(x, "cancel") && x.status !== "running" && x.status !== "submitted");
    const p = await openPopup();
    await p.waitForSelector(rowSel(t.task_id), { timeout: 10_000 });
    await p.click(`${rowSel(t.task_id)} [data-action="cancel"]`);
    await p.click(`${rowSel(t.task_id)} [data-confirm="cancel"] .no`);
    expect((await p.$$(`${rowSel(t.task_id)} [data-confirm]`)).length === 0, "Keep did not close the confirm");
    expect((await taskById(t.task_id)).status !== "cancelled", "Keep cancelled the task");
    await p.click(`${rowSel(t.task_id)} [data-action="cancel"]`);
    await p.click(`${rowSel(t.task_id)} [data-confirm="cancel"] .yes`);
    await waitMsg(p, "Cancelled");
    await p.waitForFunction((sel) => !document.querySelector(sel), rowSel(t.task_id), { timeout: 5_000 });
    await p.close();
    const after = await taskById(t.task_id);
    expect(after.status === "cancelled", `status ${after.status}`);
  });

  // New look (U30): each step opens its own popup and seeds what it reads.
  const popupFor = async (scheme = "light") => {
    const p = await openPopup();
    await p.emulateMedia({ colorScheme: scheme });
    await p.waitForSelector("#loading", { state: "hidden", timeout: 10_000 });
    return p;
  };

  await step("3q every control has a name; Tab follows the drawing order; no control is cut", async () => {
    const p = await popupFor();
    const nameless = await p.$$eval("button, a[href], input", (els) => els.filter((e) => e.offsetParent && !(e.getAttribute("aria-label") || e.textContent.trim())).length);
    expect(nameless === 0, `${nameless} controls without a name`);
    const drawn = await p.$$eval("button:not([disabled])", (els) => els.filter((e) => e.offsetParent).map((e) => e.getAttribute("aria-label") || e.textContent.trim()));
    const tabbed = [];
    for (let i = 0; i < drawn.length; i++) {
      await p.keyboard.press("Tab");
      tabbed.push(await p.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent.trim()));
    }
    expect(JSON.stringify(tabbed) === JSON.stringify(drawn), `Tab order differs from the drawing at ${tabbed.findIndex((t, i) => t !== drawn[i])}`);
    // Nothing is cut: no text box is clipped across its width. A title ends in an ellipsis on purpose, its full text in `title`.
    const cut = await p.$$eval(".row-title, .row-meta, .why, .hint, .btn, .mh, #window, #limits", (els) =>
      els.filter((e) => e.offsetParent && e.scrollWidth > e.clientWidth + 1 && !(e.classList.contains("row-title") && e.getAttribute("title") === e.textContent)).length,
    );
    expect(cut === 0, `${cut} text boxes are cut`);
    const width = await p.evaluate(() => document.body.getBoundingClientRect().width);
    expect(width === 360, `popup width ${width}`);
    await p.close();
  });

  await step("3r a refused act is drawn disabled with its reason as text beside it", async () => {
    // Seed: one task running, so its Run now and Later are refused with a reason.
    const t = activeList.find((x) => !x.job_id && x.status === "running") ?? activeList.find((x) => !x.job_id && !used.has(x.task_id));
    used.add(t.task_id);
    if (t.status !== "running") {
      const store = new TaskStore({ dbPath: db });
      try {
        store.upsert({ ...store.get(t.task_id), status: "running" });
      } finally {
        store.close();
      }
    }
    const p = await popupFor();
    const row = rowSel(t.task_id);
    await p.waitForSelector(row, { timeout: 10_000 });
    const off = await p.$$eval(`${row} button[data-action]:disabled`, (els) => els.map((e) => e.getAttribute("aria-describedby")));
    expect(off.length > 0, "the running task has no refused act");
    const why = await p.$eval(`${row} .why`, (e) => ({ id: e.id, text: e.textContent, shown: !!e.offsetParent }));
    expect(why.shown && why.text.length > 0, "no visible reason");
    expect(off.every((id) => id === why.id), "a refused act does not point at its reason");
    await p.close();
  });

  await step("3s the page's words and states only: no Settings route, no stream", async () => {
    const p = await context.newPage();
    const paths = [];
    p.on("request", (r) => paths.push(new URL(r.url()).pathname + new URL(r.url()).search));
    await p.goto(extUrl("popup/popup.html"));
    await p.waitForSelector("#loading", { state: "hidden", timeout: 10_000 });
    const api = paths.filter((x) => x.startsWith("/api/"));
    expect(!api.some((x) => x.startsWith("/api/settings") || x.startsWith("/api/events") || x.includes("stream")), `asked ${api.join(", ")}`);
    expect(api.some((x) => x === "/api/view/words"), "the words view was not read");
    expect(api.some((x) => x.startsWith("/api/tasks?") && x.includes("states=1")), "tasks without states=1");
    expect(!(await p.content()).includes(token), "the token is in the popup's DOM");
    await p.close();
  });

  await step("3t both themes follow the browser's colour scheme", async () => {
    const bg = async (scheme) => {
      const p = await popupFor(scheme);
      const c = await p.evaluate(() => getComputedStyle(document.body).backgroundColor);
      await p.close();
      return c;
    };
    const [light, dark] = [await bg("light"), await bg("dark")];
    expect(light !== dark, `same background ${light} in both schemes`);
  });

  // Options in the new look (U31): each step opens its own page with the
  // stored settings of 3b (the real server's port and token) and leaves them so.
  const optionsFor = async (scheme = "light") => {
    const p = await context.newPage();
    const paths = [];
    p.on("request", (r) => paths.push(new URL(r.url()).pathname));
    await p.emulateMedia({ colorScheme: scheme });
    await p.goto(extUrl("options/options.html"));
    await p.waitForFunction(() => document.getElementById("token").value !== "", null, { timeout: 5_000 });
    return Object.assign(p, { paths });
  };
  const statusIs = (p, start) => p.waitForFunction((s) => document.getElementById("status").textContent.startsWith(s), start, { timeout: 10_000 });
  const testDone = (p) => p.waitForFunction(() => !document.getElementById("test").disabled && document.getElementById("status").textContent !== "Testing…", null, { timeout: 10_000 });

  await step("3v options: names, Tab follows the drawing, every field one width and one right edge", async () => {
    const p = await optionsFor();
    const nameless = await p.$$eval("button, input", (els) => els.filter((e) => !(e.labels?.[0]?.textContent.trim() || e.getAttribute("aria-label") || e.textContent.trim())).length);
    expect(nameless === 0, `${nameless} controls without a name`);
    const want = ["port", "token", "show", "notify-finished", "notify-window", "save", "test"];
    const tabbed = [];
    for (let i = 0; i < want.length; i++) {
      await p.keyboard.press("Tab");
      tabbed.push(await p.evaluate(() => document.activeElement?.id));
    }
    expect(JSON.stringify(tabbed) === JSON.stringify(want), `Tab order ${tabbed.join(",")}`);
    const edges = await p.$$eval("#port, #token, #status, .hint", (els) => [...new Set(els.map((e) => { const r = e.getBoundingClientRect(); return `${Math.round(r.left)}-${Math.round(r.right)}`; }))]);
    expect(edges.length === 1, `fields and hints end at ${edges.join(", ")}`);
    const cut = await p.$$eval(".hint, .why, .btn, label", (els) => els.filter((e) => e.offsetParent && e.scrollWidth > e.clientWidth + 1).length);
    expect(cut === 0, `${cut} text boxes are cut`);
    await p.close();
  });

  await step("3w options: the token stays masked in its field only; Show reveals it, Save masks it again", async () => {
    const p = await optionsFor();
    expect((await p.getAttribute("#token", "type")) === "password", "the stored token is not masked");
    expect(!(await p.content()).includes(token), "the token is in the page's DOM outside its field value");
    await p.click("#show");
    expect((await p.getAttribute("#token", "type")) === "text" && (await p.getAttribute("#show", "aria-pressed")) === "true", "Show did not reveal");
    await p.click("#save");
    await statusIs(p, "Saved");
    expect((await p.getAttribute("#token", "type")) === "password", "Save left the token shown");
    await p.click("#test");
    await statusIs(p, "Connected.");
    expect(!(await p.content()).includes(token), "the token is in the DOM after Test connection");
    expect(!p.paths.some((x) => x.startsWith("/api/settings")), "the options asked a Settings route");
    await p.close();
  });

  await step("3x options: one request per press; a wrong token is refused with the token field invalid", async () => {
    const p = await optionsFor();
    await p.fill("#token", "tgc_not_a_token_of_this_page");
    await p.evaluate(() => {
      const b = document.getElementById("test");
      b.click();
      b.click();
    });
    await testDone(p);
    const asked = p.paths.filter((x) => x === "/api/summary").length;
    expect(asked === 1, `${asked} summary requests for one press`);
    expect((await p.textContent("#status")).startsWith("Tidegap did not accept this token."), "no refusal text");
    expect((await p.getAttribute("#token", "aria-invalid")) === "true", "the token field is not invalid");
    expect((await p.getAttribute("#token", "aria-describedby")) === "status token-hint", "the token field is not described by the refusal");
    await p.close();
  });

  await step("3y options: the server not running and a refused save, in words beside the field", async () => {
    const p = await optionsFor();
    await p.fill("#port", String(await freePort()));
    await p.click("#test");
    await testDone(p);
    expect((await p.textContent("#status")).startsWith("Tidegap's page is not running."), "no offline text");
    await p.fill("#port", "70000");
    await p.click("#save");
    await p.waitForSelector("#port-err", { state: "visible", timeout: 5_000 });
    expect((await p.getAttribute("#port", "aria-invalid")) === "true", "the port is not invalid");
    expect((await p.getAttribute("#port", "aria-describedby")) === "port-err port-hint", "the port is not described by its error");
    const stored = await p.evaluate(() => chrome.storage.local.get(["port"]));
    expect(stored.port === port, `a refused save stored port ${stored.port}`);
    await p.close();
  });

  await step("3z options: both themes follow the browser's colour scheme", async () => {
    const bg = async (scheme) => {
      const p = await optionsFor(scheme);
      const c = await p.evaluate(() => getComputedStyle(document.body).backgroundColor);
      await p.close();
      return c;
    };
    const [light, dark] = [await bg("light"), await bg("dark")];
    expect(light !== dark, `same background ${light} in both schemes`);
  });

  // Updates plan U9 (KTD13): the popup reads its manifest from disk when it opens, so newer
  // unpacked files show Reload before the browser loads them.
  await step("3ac the popup shows its version; a newer manifest on disk shows Reload", async () => {
    const built = JSON.parse(manifestText);
    let p = await popupFor();
    await p.waitForFunction(() => document.getElementById("version").textContent.length > 0, null, { timeout: 5_000 });
    const shown = await p.textContent("#version");
    expect(shown === `Extension ${built.version_name ?? built.version}`, `version line "${shown}"`);
    expect(await p.isHidden("#reload"), "Reload shows with the same files on disk");
    await p.close();
    const parts = built.version.split(".").map(Number);
    parts[parts.length - 1] += 1;
    const newer = parts.join(".");
    try {
      writeFileSync(MANIFEST, `${JSON.stringify({ ...built, version: newer }, null, 2)}\n`);
      p = await popupFor();
      await p.waitForSelector("#reload:not([hidden])", { timeout: 5_000 });
      const line = await p.textContent("#reload-line");
      expect(line.includes(newer), `reload line "${line}"`);
      await p.screenshot({ path: join(OUT, "reload.png") });
      await p.close();
    } finally {
      writeFileSync(MANIFEST, manifestText);
    }
  });

  await step("3i a finished task sends one notification", async () => {
    const pick = activeList.find((t) => !used.has(t.task_id) && t.status === "scheduled") ?? activeList.find((t) => !used.has(t.task_id));
    const store = new TaskStore({ dbPath: db });
    try {
      const rec = store.get(pick.task_id);
      store.upsert({ ...rec, status: "completed", completedAt: new Date().toISOString(), result: { text: "smoke result" } });
    } finally {
      store.close();
    }
    const res = await poll();
    expect(res?.state === "ok", `poll state ${res?.state}`);
    const all = await page.evaluate(() => chrome.notifications.getAll());
    const ids = Object.keys(all);
    // getAll returns ids only; the title text is covered by test/notify.test.js.
    expect(ids.length === 1 && ids[0] === `tidegap-task-${pick.task_id}`, `notifications ${JSON.stringify(ids)}`);
  });

  await step("3j a revoked client shows ? and not paired", async () => {
    cli("clients", "revoke", clientId);
    const res = await poll();
    expect(res?.state === "unpaired", `poll state ${res?.state}`);
    const text = await badge();
    expect(text === "?", `badge "${text}"`);
    const p = await openPopup();
    await p.waitForSelector("#status:not([hidden])", { timeout: 10_000 });
    const msg = await p.textContent("#status");
    expect(msg.includes("did not accept this token"), `popup says "${msg}"`);
    expect(!(await p.content()).includes(token), "the token is in the popup's DOM");
    await p.close();
  });

  await step("3k a stopped server shows off and not running", async () => {
    const exited = new Promise((ok) => server.once("exit", ok));
    server.kill("SIGINT");
    await exited;
    server = null;
    const res = await poll();
    expect(res?.state === "offline", `poll state ${res?.state}`);
    const text = await badge();
    expect(text === "off", `badge "${text}"`);
    const p = await openPopup();
    await p.waitForSelector("#status:not([hidden])", { timeout: 15_000 });
    const msg = await p.textContent("#status");
    expect(/not running/i.test(msg), `popup says "${msg}"`);
    await p.screenshot({ path: join(OUT, "offline.png") });
    await p.close();
  });

  // Jobs run against the fake tidegap ui of the unit tests: the seeded server has no jobs.
  const { startFakeServer, job, task } = await import(pathToFileURL(join(here, "../test/fake-server.js")).href);
  const fake = await startFakeServer({ tasks: [], jobs: [job("job-a", { title: "Mail triage" }), job("job-b", { title: "Weekly digest" })] });
  try {
    await step("3u 200 tasks: the list scrolls inside the popup, 20 rows and the rest as a link", async () => {
      const many = await startFakeServer({ tasks: Array.from({ length: 200 }, (_, i) => task(`t${i}`, { display_title: `Task number ${i} with a long title that would wrap over two lines in the popup` })) });
      try {
        await page.evaluate((cfg) => chrome.storage.local.set(cfg), { port: many.settings.port, token: many.settings.token });
        const p = await openPopup();
        await p.waitForSelector("#rows li", { timeout: 10_000 });
        const m = await p.evaluate(() => {
          const main = document.getElementById("main");
          return { rows: document.querySelectorAll("#rows > li").length, more: document.getElementById("more").textContent, scrolls: main.scrollHeight > main.clientHeight, body: document.body.getBoundingClientRect(), page: document.body.scrollWidth };
        });
        expect(m.rows === 20, `${m.rows} rows`);
        expect(m.more === "180 more in Tidegap", `more link "${m.more}"`);
        expect(m.scrolls, "the list does not scroll inside the popup");
        expect(m.body.width === 360 && m.body.height <= 600 && m.page <= 360, `popup ${m.body.width}x${m.body.height}, content width ${m.page}`);
        await p.locator("#more").scrollIntoViewIfNeeded();
        expect(await p.locator("#more").isVisible(), "the more link cannot be reached");
        // A time is never cut; a long title is one line with an ellipsis, its full text in `title`, its time on its line.
        const cut = await p.$$eval(".row-meta", (els) => els.filter((e) => e.scrollWidth > e.clientWidth + 1).length);
        expect(cut === 0, `${cut} times are cut`);
        const titles = await p.$$eval("#rows .row-title", (els) =>
          els.map((e) => ({ full: e.getAttribute("title") === e.textContent, oneLine: e.getBoundingClientRect().height < 24, ellipsis: getComputedStyle(e).textOverflow === "ellipsis" })),
        );
        expect(titles.every((t) => t.full && t.oneLine && t.ellipsis), "a title is not one line with its full text in title");
        const sameLine = await p.$eval("#rows > li", (li) => Math.abs(li.querySelector(".row-title").getBoundingClientRect().top - li.querySelector(".row-meta").getBoundingClientRect().top) < 6);
        expect(sameLine, "the time is not on the title's line");
        await p.screenshot({ path: join(OUT, "many.png") });
        await p.close();
      } finally {
        await many.close();
      }
    });

    await step("3ab a long failed reason: Open in Tidegap whole on its own line, the reason wraps between words", async () => {
      const reason = `Upstream answered: ${Array.from({ length: 12 }, (_, i) => `retry ${1000 + i}`).join(" ")}…`;
      const failedTask = task("f1", { status: "failed", display_title: "Summarize the review", when_short: "07:36", failure_line: reason });
      const sick = await startFakeServer({ tasks: [task("w1")], next: { needs_you: { count: 1, failed: 1, late: 0, new_results: 0 }, failed: [failedTask] } });
      try {
        await page.evaluate((cfg) => chrome.storage.local.set(cfg), { port: sick.settings.port, token: sick.settings.token });
        const p = await openPopup();
        await p.waitForSelector("#needs-rows li .fail-line", { timeout: 10_000 });
        const m = await p.$eval("#needs-rows li", (li) => {
          const link = li.querySelector(".lnk").getBoundingClientRect();
          const line = li.querySelector(".fail-line");
          const lh = parseFloat(getComputedStyle(li.querySelector(".lnk")).lineHeight) || 16;
          return { linkOneLine: link.height < lh * 1.6, linkInside: link.right <= li.getBoundingClientRect().right + 0.5, text: line.textContent, cut: line.scrollWidth > line.clientWidth + 1 };
        });
        expect(m.linkOneLine && m.linkInside, "Open in Tidegap splits or overflows");
        expect(m.text === reason && !m.cut, "the reason is cut");
        await p.close();
      } finally {
        await sick.close();
      }
    });

    await step("3l jobs: pair the options page with the fake server", async () => {
      await page.goto(extUrl("options/options.html"));
      await page.fill("#port", String(fake.settings.port));
      await page.fill("#token", fake.settings.token);
      await page.click("#save");
      await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("Saved"), null, { timeout: 5_000 });
    });
    const jobSel = (id) => `#job-rows > li[data-job="${id}"]`;
    const jobsMsg = (p, text) => p.waitForFunction((want) => document.getElementById("jobs-msg").textContent === want, text, { timeout: 10_000 });
    const posts = () => fake.state.requests.filter((r) => r.method === "POST");
    const jobsPopup = async () => {
      const p = await openPopup();
      await p.waitForSelector(jobSel("job-a"), { timeout: 10_000 });
      return p;
    };

    await step("3m jobs: Run now asks, then posts run-now with no body", async () => {
      const p = await jobsPopup();
      await p.click(`${jobSel("job-b")} [data-action="runJobNow"]`);
      await p.waitForSelector(`${jobSel("job-b")} [data-confirm="runJobNow"]`, { timeout: 5_000 });
      expect(posts().length === 0, "Run now posted before the confirm");
      await p.click(`${jobSel("job-b")} [data-confirm="runJobNow"] .yes`);
      await jobsMsg(p, "Runs within 5 minutes.");
      const post = posts().at(-1);
      expect(post?.path === "/api/jobs/job-b/run-now" && post.body === "", `post ${post?.path} body "${post?.body}"`);
      await p.screenshot({ path: join(OUT, "jobs.png") });
      await p.close();
    });

    await step("3n jobs: Pause and Resume act without a confirm and flip the row", async () => {
      const p = await jobsPopup();
      await p.click(`${jobSel("job-a")} [data-action="pause"]`);
      await jobsMsg(p, "Paused.");
      expect((await p.$$(`${jobSel("job-a")} [data-confirm]`)).length === 0, "Pause opened a confirm");
      await p.waitForSelector(`${jobSel("job-a")} [data-action="resume"]`, { timeout: 5_000 });
      await p.click(`${jobSel("job-a")} [data-action="resume"]`);
      await jobsMsg(p, "Resumed.");
      await p.waitForSelector(`${jobSel("job-a")} [data-action="pause"]`, { timeout: 5_000 });
      await p.close();
    });

    await step("3o jobs: a 409 shows the server's sentence and refreshes the row", async () => {
      const p = await jobsPopup();
      // Another client pauses job-a while the popup still offers Pause.
      Object.assign(fake.state.jobs.get("job-a"), { status: "paused", actions: { edit: false, pause: false, resume: true, run_now: false, remove: false } });
      await p.click(`${jobSel("job-a")} [data-action="pause"]`);
      await jobsMsg(p, "job is already paused");
      await p.waitForSelector(`${jobSel("job-a")} [data-action="resume"]`, { timeout: 5_000 });
      await p.close();
    });

    await step("3p Open Tidegap opens a tab on the page", async () => {
      const p = await jobsPopup();
      const [tab] = await Promise.all([context.waitForEvent("page", { timeout: 5_000 }), p.click("#open")]);
      // The url holds the token: compared, never printed.
      expect(tab.url().startsWith(`http://127.0.0.1:${fake.settings.port}/#token=`), "the tab is not the page");
      await tab.close();
      await p.close();
    });
  } finally {
    await fake.close();
  }
} catch (err) {
  failed.push(`setup: ${String(err?.message ?? err).split("\n")[0]}`);
} finally {
  await context?.close().catch(() => {});
  server?.kill("SIGINT");
  writeFileSync(MANIFEST, manifestText);
  rmSync(work, { recursive: true, force: true });
}

if (failed.length) {
  console.log(`FAIL ${failed.join("; ")}`);
  process.exit(1);
}
for (const shot of ["options.png", "popup.png", "readiness.png", "later.png", "offline.png", "jobs.png", "many.png", "reload.png"]) {
  if (!existsSync(join(OUT, shot))) {
    console.log(`FAIL missing screenshot ${shot}`);
    process.exit(1);
  }
}
console.log(`PASS (screenshots in ${OUT})`);
