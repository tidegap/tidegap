#!/usr/bin/env node
// QA area "ui": the S2 `pw` cases (S2.33: Connect Claude Code on the sandbox ~/.claude), S3.8, S3.9, S14 (grid region card), S15 (jobs) and S16 (run limits, retry) against `tidegap ui` on a
// seeded ledger, driven by playwright-core (as apps/extension/scripts/smoke-chrome.mjs).
// A browser suite: never run it in parallel with another stream.
// Prints `PASS` or the failed case ids + log path; screenshots go next to the log.
//
//   node scripts/qa/ui-flows.mjs [--stream ui] [--port-base 47901] [--log-dir <dir>] [--keep] [--headed] [--no-webkit] [--only <ids>]
//
// Every case runs in Chromium. The usage popover (S2.32) and the header room (S2.34) run again in
// WebKit, the Mac app's engine, as S2.32w and S2.34w; `--no-webkit`, or no WebKit build installed,
// skips them (SKIP lines in the log and a note on stderr).
// Needs `pnpm build` and the browsers for playwright-core
// (`node node_modules/playwright-core/cli.js install chromium webkit`; WebKit is optional).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afternoonZone, CLI, connectMcp, CORE, expect, FAKE_TG_TOKEN, ROOT, startFakeSink, startFakeTelegram, startStream, waitFor, writeEnvFile } from "./env.mjs";

const s = startStream("ui-flows", { portBase: 47901 });
const { cli, step, home, args } = s;
const webkitSteps = !process.argv.includes("--no-webkit");
/** The engine of the pages `newPage` opens; a WebKit screenshot ends in `-webkit`. */
let engine = "chromium";
const shot = (name) => join(args.logDir, `${args.stream}-${name}${engine === "chromium" ? "" : `-${engine}`}.png`);
const seed = join(home, "seed.db");
const empty = join(home, "empty.db");
const port = args.portBase;
const CHAT = 2002;

cli(["install", "--no-load"]);
writeEnvFile(s.home, []);
s.seedLedger(seed);
s.seedLedger(empty, ["--empty"]);
// The seed has few free scheduled tasks; the cases that move or end one get their own.
const xssTitle = `<img src=x onerror="window.__qaXss=1">qa markup`;
{
  const m = await connectMcp(s, seed);
  const deadline = new Date(Date.now() + 72 * 3_600_000).toISOString();
  for (const title of [xssTitle, ...Array.from({ length: 8 }, (_, i) => `qa ui ${i + 1}`)]) {
    await m.call("schedule_task", { prompt: title, title, region: "FR", provider: "claude-code", deadline });
  }
  await m.close();
}
const tg = await startFakeTelegram(s, s.qa.ports.tg);

const tasks = () => JSON.parse(cli(["queue", "list", "--json", "--db", seed]).stdout).tasks;
const show = (id) => s.show(id, seed);

/** `region: null` starts without --region, so the stored setting or the time zone decides. */
function startUi(db, { region = "FR", env } = {}) {
  const flag = region ? ["--region", region] : [];
  const child = s.spawnChild(process.execPath, [CLI, "ui", "--no-open", "--db", db, "--port", String(port), ...flag], { env });
  return waitFor(() => /(http:\/\/127\.0\.0\.1:\d+\/\S*#token=\S+)/.exec(child.output)?.[1], 20_000).then((link) => {
    if (!link) throw new Error(`tidegap ui did not start: ${child.output.trim().split("\n")[0] ?? ""}`);
    return { child, link: link.trim(), token: /#token=([\w-]+)/.exec(link)[1] };
  });
}
const stopUi = async ({ child }) => {
  const done = new Promise((ok) => child.once("exit", ok));
  child.kill("SIGINT");
  await done;
};
const apiAs = (token) => async (method, path, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

let server = await startUi(seed);
let api = apiAs(server.token);
const mac = JSON.parse(cli(["clients", "add", "--name", "qa mac", "--kind", "macos", "--json"]).stdout);

const { chromium, webkit } = await import("playwright-core");
const browser = await chromium.launch({ channel: "chromium", headless: !args.headed });
let context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const pageErrors = [];
const newPage = async (link) => {
  const p = await context.newPage();
  p.on("pageerror", (e) => pageErrors.push(String(e.message).split("\n")[0]));
  // Console lines for refused requests (a 400 or 403 the case provokes) are not uncaught errors.
  p.on("console", (m) => m.type() === "error" && s.log(`console ${m.text().split("\n")[0]}`));
  if (link) await p.goto(link);
  return p;
};
const toasts = (p) => p.$$eval("#toasts .toast-msg", (els) => els.map((e) => e.textContent));
const waitToast = (p, re) => waitFor(async () => (await toasts(p)).find((t) => re.test(t)), 10_000, 200);
const row = (p, id) => p.locator(`#view .row[data-task-id="${id}"]`);
const rowAction = async (p, id, action) => {
  await row(p, id).hover();
  await row(p, id).locator(`[data-action="${action}"]`).click();
};
const pickTask = (pred, label) => {
  const t = tasks().find(pred);
  expect(t, `no seeded task: ${label}`);
  return t;
};
/** Back to the agenda with no dialog or drawer open. */
const home_ = async (p = page, view = "agenda") => {
  await p.evaluate(() => document.getElementById("dialog")?.open && document.getElementById("dialog").close());
  await p.goto(`http://127.0.0.1:${port}/#/${view}`).catch(() => {});
  await p.waitForSelector("#view .row, #view .empty", { timeout: 15_000 });
};
const used = new Set();
const pickActive = (label) => {
  const now = Date.now();
  const t = tasks().find((x) => x.status === "scheduled" && (x.title ?? "").startsWith("qa ui ") && !used.has(x.task_id) && Date.parse(x.scheduled_for) > now);
  expect(t, `no free scheduled task: ${label}`);
  used.add(t.task_id);
  return t;
};

let page;
try {
  await step("S2.3", "open the link; the token leaves the address bar; reload shows the expired state", async () => {
    page = await newPage(server.link);
    await page.waitForSelector("#view .row, #view .empty", { timeout: 15_000 });
    expect(!page.url().includes("token="), "the token is still in the address bar");
    const fresh = await newPage(server.link);
    await fresh.waitForSelector("#view .row, #view .empty", { timeout: 15_000 });
    await fresh.reload();
    await fresh.waitForSelector("text=This link expired.", { timeout: 10_000 });
    await fresh.close();
  });

  await step("S2.38", "the page in the Mac app without a token: posts expired once to the app, shows Reconnecting, no tidegap ui text", async () => {
    const p = await newPage();
    // WKWebView's script message handler, as the app registers it; the page sees only postMessage.
    await p.addInitScript(() => {
      window.__posted = [];
      window.webkit = { messageHandlers: { tidegap: { postMessage: (body) => window.__posted.push(body) } } };
    });
    try {
      await p.goto(`http://127.0.0.1:${port}/#/journal`);
      await p.waitForSelector("text=Reconnecting to Tidegap…", { timeout: 10_000 });
      await p.waitForTimeout(1_000);
      const posted = await p.evaluate(() => window.__posted);
      expect(JSON.stringify(posted) === JSON.stringify(["expired"]), `posted: ${JSON.stringify(posted)}`);
      const text = await p.evaluate(() => document.body.textContent);
      expect(!/tidegap ui|link expired/.test(text), "the app page shows the browser's expired text");
      expect((await p.locator("#view button", { hasText: "Reload" }).count()) === 1, "no Reload button");
    } finally {
      await p.close();
    }
  });

  await step("S2.39", "an expired tab gets a new #token= link in its address: the Agenda shows and the token leaves the address", async () => {
    const p = await newPage(`http://127.0.0.1:${port}/#/journal`);
    try {
      await p.waitForSelector("text=This link expired.", { timeout: 10_000 });
      await p.evaluate((hash) => (location.hash = hash), new URL(server.link).hash).catch(() => {});
      await p.waitForSelector("#view .row, #view .empty:not(.empty-full)", { timeout: 15_000 });
      const hash = await p.evaluate(() => location.hash);
      expect(hash === "#/agenda", `address: ${hash}`);
      expect(!p.url().includes("token="), "the token is still in the address bar");
    } finally {
      await p.close();
    }
  });

  await step("S2.5", "agenda with no daemon: amber banner with the fix line; overdue and today groups", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/agenda`).catch(() => {});
    await page.waitForSelector("#banner:not([hidden])", { timeout: 10_000 });
    const tone = await page.getAttribute("#banner", "data-tone");
    const text = await page.textContent("#banner");
    expect(tone === "warn", `banner tone ${tone}`);
    expect(/will not run/i.test(text) && /tidegap install/.test(text), `banner: ${text.trim()}`);
    expect((await page.$$("#view .group-attention")).length > 0, "no overdue (attention) group");
    await page.screenshot({ path: shot("agenda") });
  });

  // Before any tick: the button shows only while no recent tick is recorded.
  await step("S2.18", "Start dispatcher: starts a child; a second start gets 409; teardown kills it", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/agenda`).catch(() => {});
    await page.waitForSelector('[data-action="start-dispatcher"]', { timeout: 10_000 });
    await page.locator('[data-action="start-dispatcher"]').first().click();
    expect(await waitToast(page, /Dispatcher started/), `toast: ${(await toasts(page)).join(" | ")}`);
    const again = await api("POST", "/api/dispatcher/start");
    expect(again.status === 409, `second start: ${again.status}`);
    const { TaskStore } = await import(pathToFileURL(CORE).href);
    const store = new TaskStore({ dbPath: seed });
    let pid;
    try {
      pid = JSON.parse(store.getMeta("ui_dispatcher") ?? "{}").pid;
    } finally {
      store.close();
    }
    expect(Number.isInteger(pid) && pid > 1, `no usable ui_dispatcher pid in ledger meta: ${pid}`);
    process.kill(pid, "SIGTERM");
  });

  await step("S2.6", "Later: presets with times, disabled ones say why; pick one, the row moves, toast", async () => {
    await home_();
    const t = pickActive("later");
    await rowAction(page, t.task_id, "later");
    await page.waitForSelector("#dialog .menu-later", { timeout: 5_000 });
    const items = await page.$$eval("#dialog .menu-later .menu-item", (els) => els.map((e) => ({ label: e.querySelector(".menu-label")?.textContent, disabled: e.disabled, hint: e.querySelector(".menu-hint")?.textContent ?? "", reason: e.querySelector(".menu-reason")?.textContent ?? "" })));
    const presets = items.filter((i) => i.label !== "Pick a time…");
    expect(presets.length === 4, `${presets.length} presets, want 4`);
    for (const i of presets) expect(i.disabled ? i.reason : /\d{1,2}:\d{2}/.test(i.hint), `${i.label}: ${i.disabled ? "disabled without a reason" : "no time"}`);
    const first = presets.findIndex((i) => !i.disabled);
    expect(first >= 0, "every preset is disabled");
    await page.screenshot({ path: shot("later") });
    await page.locator("#dialog .menu-later .menu-item").nth(first).click();
    expect(await waitToast(page, /^Moved/), "no Moved toast");
    const before = Date.parse(t.scheduled_for);
    expect(await waitFor(() => Date.parse(show(t.task_id).scheduledFor) > before, 15_000, 500), "the task did not move later");
  });

  await step("S2.7", "Later → Pick a time earlier than planned: the 409 line, not a generic error", async () => {
    await home_();
    const t = pickActive("pick earlier");
    await rowAction(page, t.task_id, "later");
    await page.locator("#dialog .menu-item", { hasText: "Pick a time…" }).click();
    await page.waitForSelector("#rs-date", { timeout: 5_000 });
    const target = new Date(Math.ceil((Date.now() + 30 * 60_000) / 300_000) * 300_000);
    const pad = (n) => String(n).padStart(2, "0");
    await page.fill("#rs-date", `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`);
    await page.fill("#rs-time", `${pad(target.getHours())}:${pad(target.getMinutes())}`);
    await page.click('#dialog button[type="submit"]');
    await page.waitForTimeout(2_000);
    const all = (await toasts(page)).join(" | ");
    const after = show(t.task_id).scheduledFor;
    expect(/already planned for/i.test(all), `no 409 line; the task moved ${t.scheduled_for} → ${after}; toasts: ${all || "none"}`);
  });

  await step("S2.8", "Run now: toast runs on the next tick; event expedited, actor page", async () => {
    await home_();
    const t = pickActive("run now");
    await rowAction(page, t.task_id, "run-now");
    expect(await waitToast(page, /next tick/i), "no 'next tick' toast");
    const ev = await waitFor(() => (show(t.task_id).events ?? []).find((e) => e.kind === "expedited"), 10_000, 500);
    expect(ev?.actor === "page", `expedited actor ${ev?.actor}`);
  });

  await step("S2.9", "cancel and stop series", async () => {
    await home_();
    const t = pickActive("cancel");
    await rowAction(page, t.task_id, "cancel");
    expect(await waitFor(() => show(t.task_id).status === "cancelled", 20_000, 500), "the task is not cancelled");
    const series = pickTask((x) => x.series_id && ["scheduled", "queued"].includes(x.status), "series");
    await page.goto(`http://127.0.0.1:${port}/#/agenda`).catch(() => {});
    await row(page, series.task_id).locator('[data-action="menu"]').click();
    await page.locator("#dialog .menu-item", { hasText: "Stop series" }).click();
    await page.click('#dialog button[type="submit"]');
    expect(await waitFor(() => show(series.task_id).status === "cancelled", 20_000, 500), "the series occurrence is not cancelled");
    const next = tasks().filter((x) => x.series_id === series.series_id && ["scheduled", "queued"].includes(x.status));
    expect(next.length === 0, `${next.length} live occurrence(s) left in the series`);
  });

  await step("S2.10", "Reschedule dialog: new time saved", async () => {
    await home_();
    const t = pickActive("reschedule");
    await row(page, t.task_id).locator('[data-action="menu"]').click();
    await page.locator("#dialog .menu-item", { hasText: "Reschedule…" }).click();
    await page.waitForSelector("#rs-date", { timeout: 5_000 });
    const target = new Date(Date.parse(t.deadline) - 60 * 60_000);
    target.setMinutes(0, 0, 0);
    const pad = (n) => String(n).padStart(2, "0");
    await page.fill("#rs-date", `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}`);
    await page.fill("#rs-time", `${pad(target.getHours())}:00`);
    await page.click('#dialog button[type="submit"]');
    expect(await waitFor(() => Date.parse(show(t.task_id).scheduledFor) === target.getTime(), 15_000, 500), `scheduled_for ${show(t.task_id).scheduledFor}, want ${target.toISOString()}`);
  });

  await step("S2.11", "timeline: curve and task blocks render", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/timeline`).catch(() => {});
    // The curve, not the first `path`: that is the current hour's area, zero high while the forecast is at 0 g.
    await page.waitForSelector("#view svg path.curve", { timeout: 10_000 });
    expect((await page.$$("#view [data-task-id]")).length > 0, "no task blocks");
    await page.screenshot({ path: shot("timeline") });
    s.skip("S2.11", "part: drag to another hour (HTML5 drag between hour slots) needs the manual pass");
  });

  await step("S2.12", "journal filters; opening an unread task drops the count; Mark unread brings it back", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/journal`).catch(() => {});
    await page.waitForSelector("#filter-status", { timeout: 10_000 });
    const all = tasks();
    for (const [value, pred] of [
      ["completed", (t) => t.status === "completed"],
      ["failed", (t) => t.status === "failed"],
      ["unread", (t) => ["completed", "failed"].includes(t.status) && !t.read_at],
    ]) {
      await page.selectOption("#filter-status", value);
      await page.waitForTimeout(400);
      const shown = await page.$$eval("#view .row[data-task-id]", (els) => els.map((e) => e.dataset.taskId));
      const want = all.filter(pred).map((t) => t.task_id);
      expect(shown.length === want.length && shown.every((id) => want.includes(id)), `filter ${value}: ${shown.length} rows, want ${want.length}`);
    }
    const unread = all.find((t) => ["completed", "failed"].includes(t.status) && !t.read_at);
    expect(unread, "no unread task in the seed");
    const count = async () => Number((await page.textContent("#unread-count")) || 0);
    const before = await count();
    await page.goto(`http://127.0.0.1:${port}/#/task/${encodeURIComponent(unread.task_id)}`).catch(() => {});
    expect(await waitFor(async () => (await count()) === before - 1, 10_000, 200), `unread count stayed ${await count()}`);
    await page.keyboard.press("u");
    expect(await waitFor(async () => (await count()) === before, 10_000, 200), `unread count ${await count()}, want ${before}`);
  });

  // A task run through the tick (fake claude) has a result, a receipt and events.
  const done = pickActive("detail");
  cli(["queue", "run-now", done.task_id, "--db", seed]);
  cli(["tick", "--once", "--no-notify", "--db", seed]);
  await step("S2.13", "task detail: prompt, result, receipt, events, resume command for a session task", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/task/${encodeURIComponent(done.task_id)}`).catch(() => {});
    await page.waitForSelector("#drawer:not([hidden]) .drawer-title", { timeout: 10_000 });
    const text = await page.textContent("#drawer");
    expect(/receipt/i.test(text), "no receipt section");
    expect((await page.$$("#drawer .pre.result")).length > 0, "no result");
    expect((await page.$$("#drawer ol.events li")).length > 0, "no events timeline");
    const session = tasks().find((t) => show(t.task_id).originSessionId || show(t.task_id).origin?.session_id);
    if (session) {
      await page.goto(`http://127.0.0.1:${port}/#/task/${encodeURIComponent(session.task_id)}`).catch(() => {});
      await page.waitForSelector("#resume-cmd", { timeout: 10_000 });
    } else s.note("S2.13 no session task found in the seed; resume command not checked");
    await page.screenshot({ path: shot("detail") });
  });

  await step("S2.14", "Conversation → Reply with the page token: child task queued, toast, Reply-to link", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/task/${encodeURIComponent(done.task_id)}`).catch(() => {});
    await page.waitForSelector("#reply-input", { timeout: 10_000 });
    const before = new Set(tasks().map((t) => t.task_id));
    await page.fill("#reply-input", "qa follow-up");
    await page.click('[data-action="reply-send"]');
    expect(await waitToast(page, /Reply queued/), `toast: ${(await toasts(page)).join(" | ")}`);
    const child = await waitFor(() => tasks().find((t) => !before.has(t.task_id)), 10_000, 500);
    expect(child, "no child task");
    expect((show(child.task_id).history ?? []).length >= 2, "the child task carries no history");
    await page.goto(`http://127.0.0.1:${port}/#/task/${encodeURIComponent(child.task_id)}`).catch(() => {});
    expect(await waitFor(() => page.evaluate(() => /Reply to/.test(document.getElementById("drawer").textContent)), 10_000, 200), "no 'Reply to' link on the child");
  });

  await step("S2.16", "keyboard: R focuses the reply only when allowed; Esc closes a dialog", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/task/${encodeURIComponent(done.task_id)}`).catch(() => {});
    await page.waitForSelector("#reply-input", { timeout: 10_000 });
    await page.locator("#drawer .drawer-title").click();
    await page.keyboard.press("Shift+R");
    expect(await waitFor(() => page.evaluate(() => document.activeElement?.id === "reply-input"), 3_000, 100), "R did not focus the reply box");
    await page.goto(`http://127.0.0.1:${port}/#/agenda`).catch(() => {});
    await page.click("#help-btn");
    await page.waitForSelector("#dialog[open]", { timeout: 5_000 });
    await page.keyboard.press("Escape");
    expect(await waitFor(() => page.evaluate(() => !document.getElementById("dialog").open), 3_000, 100), "Esc did not close the dialog");
  });

  await step("S2.17", "a tick in another process updates the open page without a reload", async () => {
    await home_();
    const t = pickActive("tick");
    await page.goto(`http://127.0.0.1:${port}/#/agenda`).catch(() => {});
    await row(page, t.task_id).waitFor({ timeout: 10_000 });
    cli(["queue", "run-now", t.task_id, "--db", seed]);
    cli(["tick", "--once", "--no-notify", "--db", seed]);
    expect(show(t.task_id).status === "completed", `setup: status ${show(t.task_id).status}`);
    expect(await waitFor(async () => (await row(page, t.task_id).count()) === 0, 15_000, 300), "the finished task is still on the agenda");
  });

  await step("S2.19", "usage panel hidden with TIDEGAP_USAGE=off", async () => {
    expect(await page.isHidden("#usage-pill"), "the usage pill is shown");
  });

  await step("S2.20", "Connected apps: connect, token once, list, revoke; copy says apps cannot create tasks (K2)", async () => {
    await home_();
    await page.click("#apps-btn");
    await page.waitForSelector("#dialog[open]", { timeout: 5_000 });
    const copy = await page.textContent("#dialog");
    await page.fill("#app-name", "qa browser");
    await page.locator("#dialog button", { hasText: "Connect an app" }).click();
    const token = await waitFor(() => page.evaluate(() => document.querySelector("#dialog .token-field")?.value || document.querySelector("#dialog .token-box")?.textContent || ""), 5_000, 200);
    expect(/tgc_/.test(token ?? ""), "no tgc_ token shown");
    const client = (await api("GET", "/api/clients")).body.clients?.find((c) => c.name === "qa browser");
    expect(client, "the new app is not listed");
    const tokenValue = /tgc_[\w-]+/.exec(token)[0];
    expect((await apiAs(tokenValue)("GET", "/api/summary")).status === 200, "the new token is refused");
    await api("POST", `/api/clients/${client.id ?? client.client_id}/revoke`);
    expect((await apiAs(tokenValue)("GET", "/api/summary")).status === 401, "the revoked token still works");
    await page.keyboard.press("Escape");
    expect(!/can (see and )?queue tasks|create tasks/i.test(copy) || /cannot (create|queue)/i.test(copy), `copy: "${(/[^.]*queue tasks[^.]*\./i.exec(copy) ?? [copy.slice(0, 80)])[0].trim()}"`);
  });

  await step("S2.21", "Settings → Integrations with fake Telegram: token, Connect, pair, Send test, Disconnect, Remove token", { allowLaunchctl: true }, async () => {
    await page.goto(`http://127.0.0.1:${port}/#/settings`).catch(() => {});
    await page.waitForSelector('[data-action="connect-token"]', { timeout: 10_000 });
    await page.fill(".token-field, input[placeholder^='123456789']", "not-a-token");
    await page.click('[data-action="connect-token"]');
    const formatError = await waitFor(() => page.evaluate(() => document.querySelector(".integration-alert")?.textContent || document.querySelector("#telegram-field-error")?.textContent || ""), 5_000, 200);
    expect(formatError, "a bad token format shows no error sentence (S2.22)");
    await page.fill(".token-field, input[placeholder^='123456789']", FAKE_TG_TOKEN);
    await page.press(".token-field", "Enter");
    // One step: Enter saves the token, tests it and starts pairing; the code shows with no second click.
    await page.waitForSelector(".pairing-code", { timeout: 10_000 });
    const botChip = await page.evaluate(() => document.querySelector('.copy-chip[data-copy="bot username"] .copy-value')?.textContent || "");
    expect(/^@\w+$/.test(botChip), `the card shows a copy chip for the bot username after the token is saved ("${botChip}")`);
    const code = await waitFor(() => page.evaluate(() => document.querySelector(".pairing-code .copy-value")?.textContent || ""), 10_000, 200);
    expect(/^\d{6}$/.test(code ?? ""), `pairing code "${code}"`);
    const chips = await page.evaluate(() => [...document.querySelectorAll(".pairing .copy-chip")].map((c) => c.querySelector(".copy-value")?.textContent));
    expect(chips.includes(`/pair ${code}`) && chips.some((t) => t?.startsWith("https://t.me/") && t.endsWith(`?start=${code}`)), `pairing chips: ${chips.join(" | ")}`);
    await page.screenshot({ path: shot("pairing") });
    await tg.message(CHAT, `/pair ${code}`);
    await page.waitForSelector('[data-action="test"]', { timeout: 20_000 });
    // Change token on a paired bot asks first; Keep leaves the token, the pairing and the card as they were.
    const hintBefore = (await api("GET", "/api/integrations")).body.telegram?.token_hint;
    await page.click('[data-action="change-token"]');
    await page.waitForSelector("#dialog[open]", { timeout: 5_000 });
    const ask = await page.textContent("#dialog");
    expect(ask.includes("Change the bot token?"), `Change token asks nothing first: ${ask}`);
    await page.locator("#dialog button", { hasText: "Keep" }).click();
    await page.waitForSelector("#dialog[open]", { state: "detached", timeout: 5_000 });
    expect((await page.locator("#telegram-token").count()) === 0, "Keep opened the token field");
    const kept = (await api("GET", "/api/integrations")).body.telegram;
    expect(kept?.state === "paired" && kept.token_hint === hintBefore, `after Keep: ${kept?.state}, token ends in ${kept?.token_hint}`);
    const sentBefore = (await tg.sent(CHAT)).length;
    await page.click('[data-action="test"]');
    expect(await waitFor(async () => (await tg.sent(CHAT)).length > sentBefore, 10_000, 300), "Send test sent nothing");
    await page.click('[data-action="disconnect"]');
    await page.check("#forget-token");
    await page.click('#dialog button[type="submit"]');
    await page.waitForSelector('[data-action="connect-token"]', { timeout: 10_000 });
    const state = (await api("GET", "/api/integrations")).body;
    expect(!JSON.stringify(state).includes(FAKE_TG_TOKEN.slice(-12)), "the token is still reported");
  });

  // Channel cards (integrations plan U4). They need the channels API (U3); against an older server the cases are skipped.
  const offered = ((await api("GET", "/api/integrations")).body?.kinds || []).map((k) => k.kind);
  if (offered.includes("webhook")) {
    const sink = await startFakeSink(s, s.qa.ports.sink);
    const card = (kind) => `section.integration-card[data-kind="${kind}"]`;
    const pill = (kind) => page.evaluate((sel) => document.querySelector(`${sel} .integration-state`)?.dataset.state, card(kind));
    const waitPill = (kind, state) => waitFor(async () => (await pill(kind)) === state, 10_000, 200);
    // The server allows 10 connects a minute (channels API contract); S2.28 to S2.30 make more than that.
    const connects = [];
    const paceConnect = async () => {
      for (;;) {
        while (connects.length && Date.now() - connects[0] > 61_000) connects.shift();
        if (connects.length < 9) break;
        await page.waitForTimeout(61_000 - (Date.now() - connects[0]) + 200);
      }
      connects.push(Date.now());
    };
    const openSettings = async () => {
      await page.goto(`http://127.0.0.1:${port}/#/settings`).catch(() => {});
      await page.waitForSelector(card("webhook"), { timeout: 10_000 });
    };

    await step("S2.28", "webhook card against the fake sink: Enter connects in one step; Send test; Disconnect; Connect; Remove", async () => {
      await sink.clear();
      await openSettings();
      await page.click(`${card("webhook")} [data-action="open"]`);
      await page.fill("#ch-webhook-url", `${sink.base}/hook`);
      await paceConnect();
      await page.press("#ch-webhook-url", "Enter");
      expect(await waitPill("webhook", "connected"), `pill after Enter: ${await pill("webhook")}`);
      expect((await sink.requests("/hook")).length === 1, "the sink did not get exactly one test message");
      expect(!(await page.$("#ch-webhook-url")), "the form is still open after Connect");
      await page.screenshot({ path: shot("channel-connected") });
      await page.click(`${card("webhook")} [data-action="test"]`);
      expect(await waitFor(async () => (await sink.requests("/hook")).length === 2, 10_000, 200), "Send test sent nothing");
      // Edit with the secret field left empty keeps the stored URL (R8).
      await page.click(`${card("webhook")} [data-action="edit"]`);
      expect((await page.inputValue("#ch-webhook-url")) === "", "Edit put the stored URL into the page");
      await paceConnect();
      await page.click(`${card("webhook")} [data-action="connect-channel"]`);
      expect(await waitFor(async () => (await sink.requests("/hook")).length === 3, 10_000, 200), "Edit with an empty URL did not reach the stored URL");
      expect(await waitPill("webhook", "connected"), "not connected after Edit");
      await page.click(`${card("webhook")} [data-action="disconnect"]`);
      expect(await waitPill("webhook", "disconnected"), "not grey after Disconnect");
      await paceConnect();
      await page.click(`${card("webhook")} [data-action="connect"]`);
      expect(await waitPill("webhook", "connected"), "not green after Connect with no typing");
      await page.click(`${card("webhook")} [data-action="remove"]`);
      await page.click('#dialog button[type="submit"]');
      expect(await waitPill("webhook", "not_set_up"), "not reset after Remove");
      const state = JSON.stringify((await api("GET", "/api/integrations")).body);
      expect(!state.includes(`${sink.base}/hook`), "the webhook URL is reported by the API");
      expect(!(await api("GET", "/api/integrations")).body.channels?.some((c) => c.kind === "webhook"), "the webhook row is still listed after Remove");
    });

    await step("S2.29", "each ready kind connects through its fixture; a refused value shows the inline error", async () => {
      await sink.clear();
      await sink.script("/gone", [{ status: 404 }]);
      await openSettings();
      await page.click(`${card("webhook")} [data-action="open"]`);
      await page.fill("#ch-webhook-url", `${sink.base}/gone`);
      await paceConnect();
      await page.click(`${card("webhook")} [data-action="connect-channel"]`);
      // A 404 is test_failed with field "url": the sentence goes under the URL field, not under the button.
      const err = await waitFor(() => page.evaluate(() => (document.querySelector('#ch-webhook-url[aria-invalid="true"]') && document.querySelector("#ch-webhook-url-error")?.textContent) || ""), 10_000, 200);
      expect(err, "no error under the URL field for a refused URL");
      expect((await page.inputValue("#ch-webhook-url")).endsWith("/gone"), "the typed value was lost");
      expect((await pill("webhook")) === "not_set_up", "a refused connect changed the card state");
      await page.click(`${card("webhook")} [data-action="cancel"]`);
      // Each channel stream's scripts/qa/channels/<kind>.mjs may export `ui: {fields: (sink, stream) => ({...}) | Promise}`.
      const dir = join(dirname(fileURLToPath(import.meta.url)), "channels");
      for (const f of existsSync(dir) ? readdirSync(dir).filter((x) => x.endsWith(".mjs")) : []) {
        const mod = await import(pathToFileURL(join(dir, f)).href);
        if (!mod.ui?.fields || !offered.includes(mod.kind)) continue;
        await openSettings();
        await page.click(`${card(mod.kind)} [data-action="open"]`);
        for (const [name, value] of Object.entries(await mod.ui.fields(sink, s))) {
          const sel = `#ch-${mod.kind}-${name}`;
          if ((await page.$eval(sel, (e) => e.tagName)) === "SELECT") await page.selectOption(sel, String(value));
          else await page.fill(sel, String(value));
        }
        await paceConnect();
        await page.click(`${card(mod.kind)} [data-action="connect-channel"]`);
        expect(await waitPill(mod.kind, "connected"), `${mod.kind} did not connect from its fixture`);
      }
    });

    await step("S2.30", "uncheck Task finished, turn quiet on, open the link again: both persist", async () => {
      await openSettings();
      await page.click(`${card("webhook")} [data-action="open"]`);
      await page.fill("#ch-webhook-url", `${sink.base}/hook`);
      await paceConnect();
      await page.press("#ch-webhook-url", "Enter");
      expect(await waitPill("webhook", "connected"), "the webhook did not connect");
      await page.uncheck("#webhook-event-task_done");
      expect(await waitFor(() => page.evaluate(() => document.querySelector('.view-settings [role="status"]')?.textContent === "Saved"), 5_000, 100), "no Saved announcement");
      await page.check("#webhook-quiet");
      const stored = () => api("GET", "/api/integrations").then((r) => (r.body.channels || []).find((c) => c.kind === "webhook"));
      expect(await waitFor(async () => (await stored())?.quiet === "night", 5_000, 100), "quiet was not saved");
      const ch = await stored();
      expect(!ch.events.includes("task_done"), `stored events: ${JSON.stringify(ch.events)}`);
      // A reload drops the in-memory token (S2.3), so a fresh page opens the link again.
      const fresh = await newPage(`${server.link}&view=settings`);
      try {
        await fresh.waitForSelector("#webhook-quiet", { timeout: 10_000 });
        expect(!(await fresh.isChecked("#webhook-event-task_done")), "Task finished is checked again in a new page");
        expect(await fresh.isChecked("#webhook-quiet"), "quiet is off again in a new page");
      } finally {
        await fresh.close();
      }
    });

    await step("S13.16", "Daily summary at: type 07:30, Save stores it at once; a bad value from the API is 400 field at", async () => {
      await openSettings();
      await page.waitForSelector("#digest-at", { timeout: 10_000 });
      expect(await page.isDisabled('[data-action="save-digest"]'), "Save is on before a change");
      await page.fill("#digest-at", "07:30");
      await page.click('[data-action="save-digest"]');
      expect(await waitFor(() => page.evaluate(() => document.querySelector('.view-settings [role="status"]')?.textContent === "Daily summary set to 07:30."), 5_000, 100), "no saved announcement");
      expect((await api("GET", "/api/integrations")).body.digest?.at === "07:30", "the time was not stored");
      const bad = await api("POST", "/api/integrations/digest", { at: "7:30" });
      expect(bad.status === 400 && bad.body.code === "invalid" && bad.body.field === "at", `bad value: ${bad.status} ${JSON.stringify(bad.body)}`);
      const viaMac = await apiAs(mac.token)("POST", "/api/integrations/digest", { at: "09:00" });
      expect(viaMac.status === 200 && viaMac.body.digest?.at === "09:00", `macos token: ${viaMac.status}`);
    });
  } else {
    for (const id of ["S2.28", "S2.29", "S2.30", "S13.16"]) s.skip(id, "needs the channels API (integrations plan U3); this server offers no channel kinds");
  }

  await step("S2.31", "Integrations at 390 px and in dark mode: one column, no horizontal scroll", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(`http://127.0.0.1:${port}/#/settings`).catch(() => {});
    await page.waitForSelector(".integration-grid .integration-card", { timeout: 10_000 });
    await page.waitForTimeout(400);
    const { width, cols } = await page.evaluate(() => ({
      width: document.scrollingElement.scrollWidth,
      cols: getComputedStyle(document.querySelector(".integration-grid")).gridTemplateColumns.split(" ").length,
    }));
    await page.screenshot({ path: shot("settings-390-dark"), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    expect(width <= 390, `horizontal scroll: ${width}px`);
    expect(cols === 1, `${cols} columns at 390 px`);
  });

  const usagePopoverCase = async () => {
    // This server runs with usage off and the page reads /api/usage only at load: a fresh page
    // gets both answers from a fixture (the 2026-10-30 report's Total) before it loads the link.
    const H = 3_600_000;
    const now = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const counts = (input, output, cache_write, cache_read, cost_usd) => ({ input, output, cache_write, cache_read, cost_usd });
    const usage = {
      schema: "usage/v1",
      claude: {
        status: "ok", source: "statusline", fetched_at: iso(now - 60_000), stale: false, scoped: [],
        five_hour: { pct: 42, resets_at: iso(now + 2 * H) }, seven_day: { pct: 30, resets_at: iso(now + 72 * H) },
      },
      codex: {
        status: "ok", as_of: iso(now - 162 * 24 * H), plan_type: "plus",
        five_hour: { pct: null, resets_at: iso(now - 162 * 24 * H + 4 * H), state: "reset_since_seen" },
        seven_day: { pct: null, resets_at: iso(now - 156 * 24 * H), state: "reset_since_seen" },
      },
      line: "",
    };
    const session = (project, ago) => ({ session_id: `qa-${ago}`, project, last_activity: iso(now - ago * 60_000), ...counts(4_000, 900_000, 3_100_000, 150_000_000, 98.4) });
    const spend = {
      ...usage,
      claude_spend: {
        window: { start: iso(now - 5 * H), basis: "trailing_5h", label: "trailing 5 h" },
        total: counts(27_000, 5_500_000, 25_200_000, 1_026_200_000, 711.01),
        by_model: [
          { model: "claude-opus-5-5", ...counts(11_000, 4_300_000, 16_600_000, 792_600_000, 486.79) },
          { model: "claude-fable-5-1", ...counts(14_000, 570_000, 2_100_000, 180_000_000, 150.22) },
          { model: "claude-sonnet-5", ...counts(2_000, 630_000, 6_500_000, 53_600_000, 74) },
        ],
        sessions: [
          session("-srv-projects-carbon-aware-scheduler-integration-tests-and-fixtures", 3),
          session("-srv-projects-carbon-aware-scheduler-worktrees-fix-usage-popover-layout", 17),
          session("-srv-projects-grid-forecast-ingest-pipeline-backfill-regions", 42),
          session("-srv-projects-receipt-ledger-verify-and-export-tooling", 95),
          session("-srv-projects-site", 180),
        ],
        unpriced_models: [],
        files_scanned: 12,
        note: "API list-price estimate, not billed",
      },
    };
    const p = await newPage();
    await p.route((url) => url.pathname === "/api/usage", (route) =>
      route.fulfill({ json: new URL(route.request().url()).searchParams.get("spend") === "1" ? spend : usage }));
    try {
      await p.goto(server.link);
      await p.locator("#usage-pill").click({ timeout: 15_000 });
      await p.locator("#dialog button", { hasText: "Show spend" }).click();
      await p.waitForSelector("#dialog .usage-spend [role=row]", { timeout: 10_000 });
      const codex = await p.$$eval("#dialog .usage-section", (els) => {
        const x = els.find((e) => e.querySelector(".usage-title")?.textContent.startsWith("Codex"));
        return x ? { text: x.textContent, rows: x.querySelectorAll(".usage-rows dt").length } : null;
      });
      expect(codex?.text.includes("No reading for 162 days."), `Codex section: ${codex?.text}`);
      expect(codex?.rows === 0, `${codex?.rows} Codex window rows`);
      const bad = [];
      for (const [width, height] of [[1280, 900], [390, 844]]) {
        for (const scheme of ["light", "dark"]) {
          await p.setViewportSize({ width, height });
          await p.emulateMedia({ colorScheme: scheme });
          await p.waitForTimeout(300);
          const m = await p.evaluate(() => {
            const table = document.querySelector("#dialog .usage-spend");
            const lh = (el) => parseFloat(getComputedStyle(el).lineHeight);
            const cells = [...table.querySelectorAll(".usage-spend-num, .usage-spend-label")];
            const rows = [...table.querySelectorAll("[role=row]")].filter((r) => r.querySelector("[role=rowheader]"));
            const top = (el) => el.getBoundingClientRect().top;
            const dialog = document.getElementById("dialog");
            return {
              heads: table.querySelectorAll("[role=row]:has([role=columnheader])").length,
              rows: rows.length,
              wrapped: cells.filter((c) => c.getBoundingClientRect().height > 1.5 * lh(c)).map((c) => c.textContent),
              clipped: [...table.querySelectorAll(".usage-spend-num")].filter((c) => c.scrollWidth > c.clientWidth + 1).map((c) => c.textContent),
              stacked: rows.every((r) => top(r.querySelector("[role=cell]")) > top(r.querySelector("[role=rowheader]")) + 4),
              inline: rows.every((r) => Math.abs(top(r.querySelector("[role=cell]")) - top(r.querySelector("[role=rowheader]"))) < 4),
              pageW: document.scrollingElement.scrollWidth,
              dialogScroll: dialog.scrollWidth > dialog.clientWidth || table.scrollWidth > table.clientWidth,
            };
          });
          const at = `${width} ${scheme}`;
          if (m.heads !== 1) bad.push(`${at}: ${m.heads} header rows`);
          if (m.rows !== 9) bad.push(`${at}: ${m.rows} data rows`);
          if (m.wrapped.length) bad.push(`${at}: wrapped ${m.wrapped.join(", ")}`);
          if (m.clipped.length) bad.push(`${at}: overflowing ${m.clipped.join(", ")}`);
          if (width === 1280 && !m.inline) bad.push(`${at}: a row is not on one line`);
          if (width === 390 && !m.stacked) bad.push(`${at}: a row is not stacked`);
          if (m.dialogScroll) bad.push(`${at}: the dialog scrolls sideways`);
          // The header behind the dialog fits the window too (S2.34 checks it in detail).
          if (m.pageW > width) bad.push(`${at}: the page is ${m.pageW}px wide behind the dialog`);
          await p.locator("#dialog .usage-spend").scrollIntoViewIfNeeded();
          await p.screenshot({ path: shot(`usage-spend-${width}-${scheme}`) });
        }
      }
      expect(bad.length === 0, bad.join("; "));
    } finally {
      await p.close();
    }
  };
  await step("S2.32", "Usage popover: the spend grid keeps one line per row under one header at 1280 and 390 px, light and dark; a 162-day Codex reading is one line", usagePopoverCase);

  await step("S2.33", "Usage with no Claude reading: amber pill, setup sentence, Connect wraps the sandbox statusLine; the stored command prints the marker and records usage.json", async () => {
    // The sandbox ~/.claude only; the server under test reads and writes it. Only /api/usage comes from
    // a fixture (this server runs with usage off); /api/usage/statusline is the real route.
    const settings = join(home, ".claude", "settings.json");
    mkdirSync(join(home, ".claude"), { recursive: true });
    const marker = "qa ui marker: it's $5";
    const userCommand = `printf '%s\\n' "qa ui marker: it's \\$5"`;
    writeFileSync(settings, `${JSON.stringify({ model: "opus", statusLine: { type: "command", command: userCommand } }, null, 2)}\n`);
    const usage = {
      schema: "usage/v1",
      claude: {
        status: "unavailable", stale: false, scoped: [],
        error: { cause: "no_data", message: "no reading from Claude Code yet; run tidegap usage install-hook (it keeps your status line), or set TIDEGAP_USAGE_OAUTH=1 in ~/.tidegap/config" },
      },
      codex: { status: "not_found" },
      line: "",
    };
    const p = await newPage();
    await p.route((url) => url.pathname === "/api/usage", (route) => route.fulfill({ json: usage }));
    try {
      await p.goto(server.link);
      const pill = p.locator("#usage-pill");
      await pill.waitFor({ state: "visible", timeout: 15_000 });
      const pillState = await pill.evaluate((el) => ({ state: el.dataset.state, text: document.getElementById("usage-text").textContent }));
      expect(pillState.state === "setup" && pillState.text === "Claude limits · no reading", `pill: ${JSON.stringify(pillState)}`);
      await pill.click();
      const connect = p.locator("#dialog .usage-setup button", { hasText: "Connect Claude Code" });
      await connect.waitFor({ timeout: 10_000 });
      const block = await p.locator("#dialog .usage-setup").textContent();
      expect(block.includes("Claude Code does not send its limits to Tidegap yet. Your status line keeps working: Tidegap wraps it."), `setup block: ${block}`);
      expect(block.includes("TIDEGAP_USAGE_OAUTH=1") && !block.includes("tidegap usage hook"), `setup block: ${block}`);
      const bad = [];
      for (const [width, height] of [[1280, 900], [390, 844]]) {
        for (const scheme of ["light", "dark"]) {
          await p.setViewportSize({ width, height });
          await p.emulateMedia({ colorScheme: scheme });
          await p.waitForTimeout(300);
          const m = await p.evaluate(() => {
            const dialog = document.getElementById("dialog");
            const btn = dialog.querySelector(".usage-setup button");
            return { scroll: dialog.scrollWidth > dialog.clientWidth, visible: btn.getBoundingClientRect().width > 0 };
          });
          if (m.scroll) bad.push(`${width} ${scheme}: the dialog scrolls sideways`);
          if (!m.visible) bad.push(`${width} ${scheme}: Connect is not visible`);
          await p.screenshot({ path: shot(`usage-connect-${width}-${scheme}`) });
        }
      }
      expect(bad.length === 0, bad.join("; "));
      await p.setViewportSize({ width: 1280, height: 900 });
      await p.emulateMedia({ colorScheme: "light" });
      await connect.click();
      await p.locator("#dialog .usage-setup", { hasText: "Connected. Limits appear after Claude Code's next reply." }).waitFor({ timeout: 10_000 });
      await p.screenshot({ path: shot("usage-connected-1280-light") });
      const stored = JSON.parse(readFileSync(settings, "utf8")).statusLine.command;
      expect(stored.startsWith("sh -c '") && stored.endsWith(` -- 'printf '\\''%s\\n'\\'' "qa ui marker: it'\\''s \\$5"'`), `stored: ${stored.slice(-80)}`);
      // As Claude Code runs it: through sh, its JSON on stdin, with TIDEGAP_USAGE cleared for this child only.
      const env = { ...s.env };
      delete env.TIDEGAP_USAGE;
      const input = readFileSync(join(ROOT, "packages", "cli", "test", "fixtures", "usage", "statusline-input.json"));
      const ran = spawnSync("/bin/sh", ["-c", stored], { input, env, encoding: "utf8", cwd: home, timeout: 20_000 });
      s.log(`$ sh -c <stored statusLine command> → exit ${ran.status}\n  | ${(ran.stdout ?? "").trim()}`);
      expect(ran.status === 0 && ran.stdout === `${marker}\n`, `stored command: exit ${ran.status}, printed ${JSON.stringify(ran.stdout)}`);
      const recorded = JSON.parse(readFileSync(join(home, ".tidegap", "usage.json"), "utf8"));
      expect(recorded.claude?.statusline?.data?.five_hour?.pct === 72, "usage.json holds no five_hour reading");
    } finally {
      await p.close();
    }
  });

  // The narrow header's fixture: usage on with no Claude reading, and a running dispatcher that is
  // blocked (a task has no runner), so both status pills show their longest common texts. Only
  // /api/usage and two fields of the real /api/status come from it; the page token shows Apps and Settings.
  const BLOCKED_LINE = "Tasks will not run: 1 claude-code task has no runner. Fix: install Claude Code.";
  const NO_READING = {
    schema: "usage/v1",
    claude: { status: "unavailable", stale: false, scoped: [], error: { cause: "no_data", message: "no reading from Claude Code yet" } },
    codex: { status: "not_found" },
    line: "",
  };
  const blockedStatus = () => {
    const tick = new Date(Date.now() - 60_000).toISOString();
    return {
      dispatcher: { state: "running", last_tick_at: tick, interval_s: 60, ui_child: null },
      readiness: {
        ready: false,
        problems: [{ code: "no_runner", message: "Tasks will not run: 1 claude-code task has no runner.", fix: "install Claude Code", provider: "claude-code", tasks: 1 }],
        line: BLOCKED_LINE,
        notes: [],
        ticker: { daemon: "not_installed", last_tick_at: tick, interval_s: 60, recent: true, slept_s: 0, last_exit: null },
        runners: { source: "probe", providers: [], unknown: [] },
      },
    };
  };
  /** Each status pill's long text, short text and title with the fixture above. */
  const NARROW_TEXTS = {
    usage: { long: "Claude limits · no reading", short: "No reading", title: "Claude limits · no reading" },
    dispatcher: { long: "Running · nothing can run", short: "Blocked", title: BLOCKED_LINE },
  };
  /**
   * A fresh page whose header shows `usage` (a usage/v1 document) and the fields `status(real)` returns
   * (`dispatcher`, `readiness`) put into the real /api/status answer. It waits until the dispatcher pill has `state`.
   * With `unread`, the Journal tab counts exactly that many unread tasks: earlier steps change the seed's count.
   */
  const narrowHeaderPage = async ({ usage = NO_READING, status = blockedStatus, state = "blocked", unread = null } = {}) => {
    const p = await newPage();
    await p.route((url) => url.pathname === "/api/usage", (route) => route.fulfill({ json: usage }));
    await p.route((url) => url.pathname === "/api/status", async (route) => {
      // The body only: the real headers carry the real body's length.
      const real = await (await route.fetch()).json();
      await route.fulfill({ json: { ...real, ...status(real) } });
    });
    if (unread !== null) {
      // The finished list: every real task read, plus `unread` copies of one that are not.
      await p.route((url) => url.pathname === "/api/tasks" && /\bstatus=completed\b/.test(url.search), async (route) => {
        const real = await (await route.fetch()).json();
        const read = new Date().toISOString();
        const base = real.tasks.find((t) => t.status === "completed");
        const copies = Array.from({ length: unread }, (_, i) => ({ ...base, task_id: `qa-unread-${i + 1}`, read_at: null }));
        await route.fulfill({ json: { ...real, tasks: [...real.tasks.map((t) => ({ ...t, read_at: t.read_at ?? read })), ...copies] } });
      });
    }
    await p.goto(server.link);
    const ready = ["#usage-pill", "#apps-btn", "#nav-settings", `#dispatcher-pill[data-state=${state}]`];
    if (unread) ready.push(`#unread-count:text-is("${unread}")`);
    for (const sel of ready) {
      await p.locator(sel).waitFor({ state: "visible", timeout: 15_000 });
    }
    return p;
  };
  /** The header against the window: its width, controls past the edge, the compact controls, and each status pill's shown text. */
  const measureHeader = (p) =>
    p.evaluate(() => {
      const vw = innerWidth;
      const header = document.querySelector("header.top");
      // A page without the short spans or the brand word's span (before this fix) measures too.
      const shown = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
      const name = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).join(".")}` : ""}`;
      const pill = (key, longId) => {
        const el = document.getElementById(`${key}-pill`);
        const long = document.getElementById(longId);
        const short = document.getElementById(`${key}-short`);
        const span = shown(short) ? short : long;
        const cs = getComputedStyle(span);
        const lh = parseFloat(cs.lineHeight) || 1.2 * parseFloat(cs.fontSize);
        // scrollWidth and clientWidth are whole pixels, but a text a fraction of a pixel too wide already
        // ends in an ellipsis: compare the text's own width with its box.
        const range = document.createRange();
        range.selectNodeContents(span);
        const over = range.getBoundingClientRect().width - span.getBoundingClientRect().width;
        return {
          long: shown(long),
          short: shown(short),
          text: span.textContent,
          title: el.title,
          oneLine: span.getBoundingClientRect().height <= 1.5 * lh,
          inside: el.scrollHeight <= el.clientHeight,
          cut: span.scrollWidth > span.clientWidth || over > 0.01,
          over: Math.max(0, Math.round(over * 10) / 10),
          dot: el.querySelector(".pill-dot").getBoundingClientRect().width,
        };
      };
      return {
        vw,
        headerW: header.scrollWidth,
        pageW: document.scrollingElement.scrollWidth,
        past: [...header.querySelectorAll("*")]
          .filter((el) => shown(el) && el.getBoundingClientRect().right > vw + 1)
          .map((el) => `${name(el)} ${Math.round(el.getBoundingClientRect().right)}`)
          .slice(0, 5),
        brandWord: document.querySelector(".brand-word") ? shown(document.querySelector(".brand-word")) : true,
        brandBox: (({ width, height }) => [width, height])(document.querySelector(".brand").getBoundingClientRect()),
        badge: shown(document.getElementById("unread-count")) ? document.getElementById("unread-count").textContent : "",
        gear: shown(document.querySelector(".settings-glyph")),
        help: shown(document.getElementById("help-btn")),
        usage: pill("usage", "usage-text"),
        dispatcher: pill("dispatcher", "dispatcher-text"),
      };
    });
  /**
   * Failures for the header at `at` against `texts` (NARROW_TEXTS' shape): the short texts, or the long
   * ones with `long`. A cut text is a note of step `id` when `cutIsNote`.
   */
  const headerBad = (m, at, texts, { long = false, cutIsNote = false, id = "S2.34" } = {}) => {
    const bad = [];
    const kind = long ? "long" : "short";
    if (m.headerW > m.vw) bad.push(`${at}: the header is ${m.headerW}px wide`);
    if (m.pageW > m.vw) bad.push(`${at}: the page is ${m.pageW}px wide`);
    if (m.past.length) bad.push(`${at}: past the edge ${m.past.join(", ")}`);
    for (const key of ["usage", "dispatcher"]) {
      const x = m[key];
      const want = texts[key];
      if (x.long !== long || x.short === long) bad.push(`${at}: ${key} shows the ${long ? "short" : "long"} text`);
      if (x.text !== want[kind]) bad.push(`${at}: ${key} reads ${JSON.stringify(x.text)}`);
      if (x.title !== want.title) bad.push(`${at}: ${key} title ${JSON.stringify(x.title)}`);
      if (!x.oneLine) bad.push(`${at}: ${key} text wraps`);
      if (!x.inside) bad.push(`${at}: ${key} text draws outside its pill`);
      if (Math.abs(x.dot - 8) > 0.5) bad.push(`${at}: ${key} dot is ${x.dot}px wide`);
      if (x.cut && cutIsNote) s.note(`${id} ${at}: ${key} ${kind} text ends in an ellipsis (${x.over}px too wide)`);
      else if (x.cut) bad.push(`${at}: ${key} ${kind} text is cut (${x.over}px too wide)`);
    }
    return bad;
  };
  /** Failures when a status pill is not one button named by the text it shows (label in name). */
  const namedBad = async (p, at, names) => {
    const bad = [];
    for (const name of names) {
      if ((await p.getByRole("button", { name, exact: true }).count()) !== 1) bad.push(`${at}: no button named ${JSON.stringify(name)}`);
    }
    return bad;
  };

  const headerRoomCase = async () => {
    const bad = [];
    /** One width: the S2.34 checks, the controls each tier shows, and a screenshot named `header-<width>-<scheme><suffix>`. */
    const check = async (p, width, scheme, { unread, shotIt, suffix = "" }) => {
      await p.setViewportSize({ width, height: width < 720 ? 844 : 900 });
      await p.emulateMedia({ colorScheme: scheme });
      await p.waitForTimeout(300);
      const m = await measureHeader(p);
      const at = `${width} ${scheme}${suffix}`;
      // The Mac app opens its window at 1,100 px: the long texts show from there.
      const long = width >= 1100;
      bad.push(...headerBad(m, at, NARROW_TEXTS, { long }));
      bad.push(...(await namedBad(p, at, Object.values(NARROW_TEXTS).map((t) => (long ? t.long : t.short)))));
      if (m.badge !== String(unread)) bad.push(`${at}: the Journal count reads ${JSON.stringify(m.badge)}`);
      if (m.brandWord !== width >= 480) bad.push(`${at}: the brand word is ${m.brandWord ? "shown" : "hidden"}`);
      // Under 960 px Settings shows its gear and the ? button hides.
      if (m.gear !== width < 960) bad.push(`${at}: the Settings gear is ${m.gear ? "shown" : "hidden"}`);
      if (m.help !== width >= 960) bad.push(`${at}: the ? button is ${m.help ? "shown" : "hidden"}`);
      // The brand link keeps its name, and its target with the word hidden.
      if ((await p.getByRole("link", { name: "Tidegap, Agenda", exact: true }).count()) !== 1) bad.push(`${at}: the brand link lost its name`);
      if (width < 480 && Math.min(...m.brandBox) < 28) bad.push(`${at}: the brand link is ${m.brandBox.map(Math.round).join("x")}px`);
      if (shotIt) await p.screenshot({ path: shot(`header-${width}-${scheme}${suffix}`) });
    };
    const p = await narrowHeaderPage({ unread: 3 });
    try {
      const shots = new Set([360, 720, 900, 1099, 1100, 1280]);
      const widths = [
        [360, "light"], [390, "light"], [480, "light"], [390, "dark"],
        [720, "light"], [800, "light"], [900, "light"], [900, "dark"], [959, "light"], [960, "light"], [1024, "light"], [1099, "light"],
        [1100, "light"], [1200, "light"], [1279, "light"], [1280, "light"], [1440, "light"],
      ];
      for (const [width, scheme] of widths) await check(p, width, scheme, { unread: 3, shotIt: shots.has(width) });
      // The ? key still opens the shortcuts where the ? button is hidden.
      await p.setViewportSize({ width: 900, height: 900 });
      await p.emulateMedia({ colorScheme: "light" });
      await p.keyboard.press("?");
      const help = await p.waitForSelector("#dialog[open]", { timeout: 5_000 }).then(() => p.textContent("#dialog"), () => "");
      if (!help.includes("Keyboard shortcuts")) bad.push("900: the ? key opens no shortcuts dialog");
      await p.keyboard.press("Escape");
    } finally {
      await p.close();
    }
    // A two-digit count is wider: the narrowest window of each tier still fits.
    const p12 = await narrowHeaderPage({ unread: 12 });
    try {
      for (const width of [720, 1100]) await check(p12, width, "light", { unread: 12, shotIt: true, suffix: "-12-unread" });
    } finally {
      await p12.close();
    }
    expect(bad.length === 0, bad.join("; "));
  };
  await step("S2.34", "the header from 360 to 1,440 px with usage on, a blocked dispatcher, Apps, Settings and 3 unread: nothing past the window edge; short pill texts under 1,100 px, long ones from it, each in full on one line inside its pill and named by it; compact controls under 960 px; the brand mark alone under 480 px; with 12 unread at 720 and 1,100 px too", headerRoomCase);

  await step("S2.35", "every view at 390 px in dark mode with the S2.34 header: no horizontal scroll, no element past the window edge", async () => {
    const p = await narrowHeaderPage();
    try {
      await p.setViewportSize({ width: 390, height: 844 });
      await p.emulateMedia({ colorScheme: "dark" });
      const bad = [];
      for (const v of ["agenda", "timeline", "journal", "jobs", "settings"]) {
        await p.goto(`http://127.0.0.1:${port}/#/${v}`).catch(() => {});
        await p.waitForTimeout(600);
        const m = await p.evaluate(() => {
          const vw = innerWidth;
          // An element a scrolling or clipping ancestor holds is not past the window edge.
          const held = (el) => {
            for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
              if (getComputedStyle(a).overflowX !== "visible") return true;
            }
            return false;
          };
          const name = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${typeof el.className === "string" && el.className ? `.${el.className.trim().split(/\s+/).join(".")}` : ""}`;
          const past = [];
          for (const el of document.body.querySelectorAll("*")) {
            if (!el.getClientRects().length || getComputedStyle(el).visibility === "hidden") continue;
            const r = el.getBoundingClientRect();
            if ((r.right > vw + 1 || r.left < -1) && !held(el)) past.push(`${name(el)} ${Math.round(r.left)}..${Math.round(r.right)}`);
          }
          return { vw, pageW: document.scrollingElement.scrollWidth, past };
        });
        if (m.pageW > m.vw) bad.push(`${v}: the page is ${m.pageW}px wide`);
        if (m.past.length) bad.push(`${v}: past the edge ${m.past.slice(0, 5).join(", ")}${m.past.length > 5 ? ` (+${m.past.length - 5})` : ""}`);
        await p.screenshot({ path: shot(`narrow-usage-${v}`) });
      }
      expect(bad.length === 0, bad.join("; "));
    } finally {
      await p.close();
    }
  });

  await step("S2.36", "the widest pair of short texts, \"Limits reset\" and \"No dispatcher\": in full on one line inside their pills at 360, 390 and 800 px, the header and the page within the window (a cut text at 720 px is a note)", async () => {
    // Every Claude window reset since the reading, and a dispatcher that never ran with nothing blocking.
    const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
    const usage = {
      schema: "usage/v1",
      claude: { status: "ok", source: "statusline", fetched_at: ago(180), stale: false, five_hour: { pct: 72, resets_at: ago(30) }, seven_day: { pct: 40, resets_at: ago(10) }, scoped: [] },
      codex: { status: "not_found" },
      line: "",
    };
    const status = (real) => ({
      dispatcher: { state: "never", last_tick_at: null, interval_s: 60, ui_child: null },
      readiness: { ...real.readiness, ready: true, problems: [], line: "" },
    });
    const texts = {
      usage: { long: "Claude limits reset", short: "Limits reset", title: "Claude limits reset" },
      dispatcher: { long: "No dispatcher", short: "No dispatcher", title: "No dispatcher" },
    };
    const p = await narrowHeaderPage({ usage, status, state: "never", unread: 3 });
    try {
      const bad = [];
      for (const width of [360, 390, 720, 800]) {
        await p.setViewportSize({ width, height: 844 });
        await p.waitForTimeout(300);
        const m = await measureHeader(p);
        bad.push(...headerBad(m, `${width}`, texts, { cutIsNote: width === 720, id: "S2.36" }));
        bad.push(...(await namedBad(p, `${width}`, Object.values(texts).map((t) => t.short))));
        if (width === 360) await p.screenshot({ path: shot("header-widest-360") });
      }
      expect(bad.length === 0, bad.join("; "));
    } finally {
      await p.close();
    }
  });

  await step("S2.37", "a stale usage reading says old: \"5h 72% · old\" at 390 px, \"Claude 5h 72% · old · resets <time>\" at 1,100 and 1,280 px, the title the long text; at 1,100 px, where the text can end in an ellipsis, the word old still shows; the same reading not stale has no old", async () => {
    const reading = (stale) => ({
      schema: "usage/v1",
      claude: {
        status: "ok",
        source: "statusline",
        fetched_at: new Date(Date.now() - 20 * 60_000).toISOString(),
        stale,
        five_hour: { pct: 72, resets_at: new Date(Date.now() + 2 * 3_600_000).toISOString() },
        seven_day: { pct: 40, resets_at: new Date(Date.now() + 4 * 86_400_000).toISOString() },
        scoped: [],
      },
      codex: { status: "not_found" },
      line: "",
    });
    /** The right edge of the shown usage text up to "old", plus the ellipsis when the text is cut, within its box. */
    const oldShows = (p) =>
      p.evaluate(() => {
        const span = [...document.querySelectorAll("#usage-pill .pill-text")].find((el) => el.getClientRects().length > 0);
        const node = span.firstChild;
        const end = node.textContent.indexOf("old") + 3;
        if (end < 3) return false;
        const upTo = document.createRange();
        upTo.setStart(node, 0);
        upTo.setEnd(node, end);
        const all = document.createRange();
        all.selectNodeContents(span);
        const box = span.getBoundingClientRect();
        const cut = all.getBoundingClientRect().width - box.width > 0.01;
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.font = getComputedStyle(span).font;
        return upTo.getBoundingClientRect().right + (cut ? ctx.measureText("…").width : 0) <= box.right + 0.01;
      });
    const bad = [];
    for (const stale of [true, false]) {
      const old = stale ? " · old" : "";
      // The reset time is the browser's clock, on another day with its weekday.
      const longText = new RegExp(`^Claude 5h 72%${old} · resets (\\w{3} )?\\d{2}:\\d{2}$`);
      const p = await narrowHeaderPage({ usage: reading(stale), unread: 3 });
      try {
        await p.locator(`#usage-pill[data-state=${stale ? "stale" : "ok"}]`).waitFor({ state: "visible", timeout: 15_000 });
        for (const width of [390, 1100, 1280]) {
          await p.setViewportSize({ width, height: width < 720 ? 844 : 900 });
          await p.waitForTimeout(300);
          const m = await measureHeader(p);
          const x = m.usage;
          const at = `${width}${stale ? " stale" : ""}`;
          const shows = width < 1100 ? x.short && x.text === `5h 72%${old}` : x.long && longText.test(x.text);
          if (!shows) bad.push(`${at}: usage reads ${JSON.stringify(x.text)}`);
          if (!longText.test(x.title)) bad.push(`${at}: usage title ${JSON.stringify(x.title)}`);
          // The Mac app's 1,100 px window with a blocked dispatcher: the long text may end in an ellipsis (D1), but not before "old".
          if (x.cut && width !== 1100) bad.push(`${at}: usage text is cut`);
          else if (x.cut) s.note(`S2.37 ${at}: usage long text ends in an ellipsis (${x.over}px too wide)`);
          if (stale && !(await oldShows(p))) bad.push(`${at}: the word old is cut`);
          if (!x.oneLine) bad.push(`${at}: usage text wraps`);
          if (!x.inside) bad.push(`${at}: usage text draws outside its pill`);
          if (m.headerW > m.vw) bad.push(`${at}: the header is ${m.headerW}px wide`);
          if (m.past.length) bad.push(`${at}: past the edge ${m.past.join(", ")}`);
          bad.push(...(await namedBad(p, at, [x.text])));
          if (stale) await p.screenshot({ path: shot(`stale-usage-${width}`) });
        }
      } finally {
        await p.close();
      }
    }
    expect(bad.length === 0, bad.join("; "));
  });

  await step("S2.40", "Agenda rows at 720 to 960 px with a long job badge, a repeat and a quota badge: every badge stays inside the title column, clear of the provider text", async () => {
    // Every scheduled task gets all three badges and a long job name (fixtures; the ledger stays as it is).
    const p = await newPage();
    await p.route((url) => url.pathname === "/api/tasks", async (route) => {
      const real = await (await route.fetch()).json();
      const tasks = real.tasks.map((t) =>
        t.status === "scheduled" ? { ...t, job_id: "job-qa720", job_title: "Weekly carbon report for the whole board", repeat: "daily", deadline_kind: "quota_reset", quota_provider: "claude" } : t,
      );
      await route.fulfill({ json: { ...real, tasks } });
    });
    try {
      await p.goto(server.link);
      await p.locator("#view .row .badge-job").first().waitFor({ state: "visible", timeout: 15_000 });
      const bad = [];
      for (const width of [720, 721, 800, 959, 960]) {
        await p.setViewportSize({ width, height: 900 });
        await p.waitForTimeout(300);
        const m = await p.evaluate(() =>
          [...document.querySelectorAll("#view .row")].flatMap((row) => {
            const pm = row.querySelector(".row-pm");
            const main = row.querySelector(".row-main")?.getBoundingClientRect();
            if (!pm || !main || !pm.getClientRects().length) return [];
            const pmBox = pm.getBoundingClientRect();
            return [...row.querySelectorAll(".row-line1 .badge")]
              .filter((b) => b.getClientRects().length)
              .map((b) => ({ text: b.textContent, box: b.getBoundingClientRect(), main, pmBox }))
              .filter(({ box, main, pmBox }) => box.right > main.right + 0.5 || (box.right > pmBox.left + 0.5 && box.left < pmBox.right))
              .map(({ text, box, pmBox }) => `${text} ${Math.round(box.left)}..${Math.round(box.right)} (provider from ${Math.round(pmBox.left)})`);
          }),
        );
        if (m.length) bad.push(`${width}: ${m.slice(0, 3).join(", ")}${m.length > 3 ? ` (+${m.length - 3})` : ""}`);
        if (width === 720) await p.screenshot({ path: shot("agenda-badges-720") });
      }
      expect(bad.length === 0, bad.join("; "));
    } finally {
      await p.close();
    }
  });

  // The Mac app draws the page in WebKit: the usage popover and the header room again there.
  // A missing WebKit build skips its steps rather than failing the run: Chromium is the suite's engine.
  const webkitInstalled = () => {
    try {
      return existsSync(webkit.executablePath());
    } catch {
      return false;
    }
  };
  const webkitMissing = webkitSteps && !webkitInstalled();
  if (webkitSteps && !webkitMissing) {
    let wk;
    let wkContext;
    const inWebkit = (fn) => async () => {
      if (!wk) {
        wk = await webkit.launch({ headless: !args.headed });
        wkContext = await wk.newContext({ viewport: { width: 1280, height: 900 } });
      }
      const chromiumContext = context;
      context = wkContext;
      engine = "webkit";
      try {
        await fn();
      } finally {
        context = chromiumContext;
        engine = "chromium";
      }
    };
    try {
      await step("S2.32w", "S2.32 in WebKit: the usage popover's spend grid at 1280 and 390 px, light and dark", inWebkit(usagePopoverCase));
      await step("S2.34w", "S2.34 in WebKit: the header room from 360 to 1,440 px", inWebkit(headerRoomCase));
    } finally {
      await wk?.close().catch(() => {});
    }
  } else {
    const why = webkitMissing
      ? "no WebKit build for this playwright-core (node node_modules/playwright-core/cli.js install webkit)"
      : "--no-webkit";
    s.skip("S2.32w", `${why}: the usage popover ran in Chromium only (S2.32)`);
    s.skip("S2.34w", `${why}: the header room ran in Chromium only (S2.34)`);
    if (webkitMissing) console.error(`ui-flows: S2.32w and S2.34w skipped: ${why}`);
  }

  await step("S2.26", "a title with markup renders as text everywhere", async () => {
    const t = pickTask((x) => x.title === xssTitle, "markup task");
    await page.goto(`http://127.0.0.1:${port}/#/task/${encodeURIComponent(t.task_id)}`).catch(() => {});
    // The drawer shows a skeleton title until the task loads: wait for the real one.
    const shown = await waitFor(async () => ((await page.$("#drawer .drawer-title")) && (await page.textContent("#drawer .drawer-title")).includes("<img")), 10_000, 100);
    expect(shown, "the title is not shown as text");
    await page.goto(`http://127.0.0.1:${port}/#/agenda`).catch(() => {});
    await page.waitForTimeout(500);
    expect(!(await page.evaluate(() => window.__qaXss)), "the markup ran");
    expect((await page.$$("#view img, #drawer img, #toasts img")).length === 0, "an <img> was rendered from data");
  });

  await step("S2.25", "390 px wide and dark mode: no horizontal scroll", async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    const bad = [];
    for (const v of ["agenda", "timeline", "journal", "settings"]) {
      await page.goto(`http://127.0.0.1:${port}/#/${v}`).catch(() => {});
      await page.waitForTimeout(600);
      const w = await page.evaluate(() => document.scrollingElement.scrollWidth);
      if (w > 390) bad.push(`${v} ${w}px`);
      await page.screenshot({ path: shot(`narrow-dark-${v}`) });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: "light" });
    expect(bad.length === 0, `horizontal scroll: ${bad.join(", ")}`);
  });

  await step("S3.8", "the page with the macos token: Apps hidden, Settings visible", async () => {
    const p = await newPage(`http://127.0.0.1:${port}/#token=${mac.token}`);
    await p.waitForSelector("#view .row, #view .empty", { timeout: 15_000 });
    await p.waitForTimeout(800);
    expect(await p.isHidden("#apps-btn"), "the Apps button is shown");
    expect(await p.isVisible("#nav-settings"), "Settings is hidden");
    await p.close();
  });

  await step("S14.1", "Grid region card under --region FR: source Flag, the override named, Save off", async () => {
    await page.goto(`http://127.0.0.1:${port}/#/settings`).catch(() => {});
    await page.waitForSelector(".region-card #region-select", { timeout: 10_000 });
    const text = await page.textContent(".region-card");
    expect(/France/.test(text) && /Flag: tidegap ui --region/.test(text), `card: ${text.slice(0, 160)}`);
    expect(await page.isDisabled('.region-card [data-action="save"]'), "Save is enabled under --region");
    expect(await page.isDisabled("#region-select"), "the select is enabled under --region");
  });

  await step("S14.2", "Grid region card without --region, TZ Europe/Kyiv: PL + UA note; save DE in one step; unknown UA; Auto; 390 px dark", async () => {
    await stopUi(server);
    server = await startUi(empty, { region: null, env: { TZ: "Europe/Kyiv" } });
    api = apiAs(server.token);
    const p = await newPage(server.link);
    try {
      await p.waitForSelector("#view .empty, #view .empty-full, #view .day-clean, #view .row", { timeout: 15_000 });
      await p.goto(`http://127.0.0.1:${port}/#/settings`).catch(() => {});
      await p.waitForSelector(".region-card #region-select:not([disabled])", { timeout: 10_000 });
      const card = () => p.textContent(".region-card");
      let text = await card();
      expect(/Poland/.test(text) && /From time zone Europe\/(Kyiv|Kiev)/.test(text), `card: ${text.slice(0, 160)}`);
      expect(/No Ukrainian grid data yet/.test(await p.textContent('.region-card [role="note"]')), "no UA note");
      expect(await p.isDisabled('.region-card [data-action="save"]'), "Save is enabled with nothing to change");
      // One step: search, Save; the card shows the server's new resolution.
      await p.fill("#region-search", "germ");
      expect((await p.inputValue("#region-select")) === "DE", "the search did not select Germany");
      await p.click('.region-card [data-action="save"]');
      await waitFor(async () => /Set here/.test(await card()), 10_000, 200);
      text = await card();
      expect(/Germany/.test(text) && /Set here/.test(text), `after Save: ${text.slice(0, 160)}`);
      // The one Settings live region announces the save.
      const live = () => p.evaluate(() => [...document.querySelectorAll('.view-settings [role="status"]')].map((e) => e.textContent));
      expect(await waitFor(async () => (await live()).join("|") === "Region set to Germany (DE).", 5_000, 100), `live regions: ${JSON.stringify(await live())}`);
      const sum = await api("GET", "/api/summary");
      expect(sum.body.region === "DE" && sum.body.region_source === "setting", `summary ${sum.body.region}/${sum.body.region_source}`);
      // The page's own region text follows without a reload.
      await p.evaluate(() => (location.hash = "#/timeline"));
      const sub = () => p.evaluate(() => document.querySelector("#view .view-sub")?.textContent ?? "");
      expect(await waitFor(async () => /^DE /.test(await sub()), 8_000, 200), `timeline: ${await sub()}`);
      await p.evaluate(() => (location.hash = "#/settings"));
      await p.waitForSelector(".region-card #region-select:not([disabled])", { timeout: 10_000 });
      // An unknown zone: the server's sentence with its closest zones.
      await p.fill("#region-search", "UA");
      await p.press("#region-search", "Enter");
      const alert = await waitFor(async () => (await p.$(".region-card #region-error")) && p.textContent(".region-card #region-error"), 10_000, 200);
      expect(/Unknown zone UA\. Closest: PL/.test(alert ?? ""), `error: ${alert}`);
      const focused = await p.evaluate(() => document.activeElement?.id ?? "");
      expect(focused === "region-search", `focus after the error: ${focused || "body"}`);
      // Auto: back to the time-zone guess; a new search clears the error.
      await p.fill("#region-search", "");
      expect(!(await p.$(".region-card #region-error")), "the error stays after a new search");
      await p.selectOption("#region-select", "auto");
      await p.click('.region-card [data-action="save"]');
      await waitFor(async () => /From time zone/.test(await card()), 10_000, 200);
      expect(/Poland/.test(await card()), "Auto did not return to PL");
      // 390 px, dark: no horizontal scroll, controls at least 28 px high.
      await p.setViewportSize({ width: 390, height: 844 });
      await p.emulateMedia({ colorScheme: "dark" });
      await p.waitForTimeout(400);
      const { width, small } = await p.evaluate(() => ({
        width: document.scrollingElement.scrollWidth,
        small: [...document.querySelectorAll(".region-card input, .region-card select, .region-card button")].filter((e) => e.getBoundingClientRect().height < 28).length,
      }));
      await p.screenshot({ path: shot("region-390-dark"), fullPage: true });
      expect(width <= 390, `horizontal scroll: ${width}px`);
      expect(small === 0, `${small} control(s) under 28 px`);
    } finally {
      await p.close();
      await stopUi(server);
      server = await startUi(seed);
      api = apiAs(server.token);
    }
  });

  await step("S14.3", "Grid region card: a mouse press on Save that ends an IME composition saves in that one press", async () => {
    await stopUi(server);
    server = await startUi(empty, { region: null, env: { TZ: "Europe/Kyiv" } });
    api = apiAs(server.token);
    const p = await newPage(server.link);
    try {
      await p.waitForSelector("#view .empty, #view .empty-full, #view .day-clean, #view .row", { timeout: 15_000 });
      await p.goto(`http://127.0.0.1:${port}/#/settings`).catch(() => {});
      await p.waitForSelector(".region-card #region-select:not([disabled])", { timeout: 10_000 });
      // Another zone, so Save is on.
      await p.selectOption("#region-select", "FR");
      await p.waitForSelector('.region-card [data-action="save"]:not([disabled])', { timeout: 5_000 });
      // What the form shows when it submits: Save must save that zone.
      await p.evaluate(() => document.addEventListener("submit", () => (window.__qaSubmitted = document.querySelector("#region-select").value), true));
      // An open composition in the search, as an input method makes it (DevTools protocol).
      await p.focus("#region-search");
      const cdp = await context.newCDPSession(p);
      await cdp.send("Input.imeSetComposition", { text: "germ", selectionStart: 4, selectionEnd: 4 });
      expect((await p.inputValue("#region-search")) === "germ", "no composition in the search");
      expect((await p.inputValue("#region-select")) === "FR", "the card redrew during the composition");
      // One mouse press on Save: the search blurs, the composition ends, the card draws, and the click still saves.
      await p.click('.region-card [data-action="save"]');
      const card = () => p.textContent(".region-card");
      expect(await waitFor(async () => /Set here/.test(await card()), 10_000, 200), `no save after one press: ${(await card()).slice(0, 160)}`);
      const submitted = await p.evaluate(() => window.__qaSubmitted ?? "");
      // "germ" matches only Germany: the press ended the composition and the form showed DE before the click submitted it.
      expect(submitted === "DE", `the form showed ${submitted || "nothing"} at submit, not DE: the composed text did not reach the form before the click`);
      const sum = await api("GET", "/api/summary");
      expect(submitted && sum.body.region === submitted && sum.body.region_source === "setting", `saved ${sum.body.region}/${sum.body.region_source}; the form showed ${submitted || "nothing"}`);
    } finally {
      await p.close();
      await stopUi(server);
      server = await startUi(seed);
      api = apiAs(server.token);
    }
  });

  // S14.3 restarted the server, so the first tab's link expired: each S16 step opens its own tab.
  await step("S16.1", "Run limits card: set the command time limit to none (warning line), then back to the default", async () => {
    const p = await newPage(server.link);
    const cell = '.limits-card [data-cell="all:command_timeout"]';
    const stored = async () => (await api("GET", "/api/settings/limits")).body.settings?.find((x) => x.setting === "command_timeout")?.all;
    try {
      await p.waitForSelector("#view .row, #view .empty", { timeout: 15_000 });
      await p.goto(`http://127.0.0.1:${port}/#/settings`).catch(() => {});
      await p.waitForSelector(`${cell} [data-action="edit"]`, { timeout: 10_000 });
      await p.click(`${cell} [data-action="edit"]`);
      await p.check(`${cell} input[type="checkbox"]`);
      await p.click(`${cell} [data-action="save"]`);
      // The warning shows in the edit form too: wait for the saved cell (its Edit button again), then read the setting.
      await p.waitForSelector(`${cell} [data-action="edit"]`, { timeout: 10_000 });
      const text = (await p.textContent(cell)) ?? "";
      expect(/holds every other due task/.test(text) && /none/.test(text), `no none warning: ${text.slice(0, 160)}`);
      const none = await stored();
      expect(none?.value_s === "none", `stored ${JSON.stringify(none)}`);
      await p.click(`${cell} [data-action="edit"]`);
      await p.click(`${cell} [data-action="clear"]`);
      const back = await waitFor(async () => /\(default\)/.test((await p.textContent(cell)) ?? ""), 10_000, 200);
      expect(back, `no default after Use default: ${((await p.textContent(cell)) ?? "").slice(0, 160)}`);
      const cleared = await stored();
      expect(cleared === null, `still stored ${JSON.stringify(cleared)}`);
      await p.screenshot({ path: shot("limits-card") });
    } finally {
      await p.close();
    }
  });

  await step("S16.2", "Retry a failed command task: the detail shows the command, sends only after the confirm, then the task is scheduled", async () => {
    const { TaskStore } = await import(pathToFileURL(CORE).href);
    const store = new TaskStore({ dbPath: seed });
    const id = "qa-cmd-failed";
    try {
      store.upsert({
        taskId: id,
        status: "failed",
        title: "qa failed command",
        enqueuedAt: new Date().toISOString(),
        deadline: new Date(Date.now() + 3 * 3_600_000).toISOString(),
        completedAt: new Date().toISOString(),
        region: "FR",
        error: "command exited with code 1",
        bodyJson: JSON.stringify({ type: "provider_call", provider: "command", model: "none", prompt: "", command: { run: "./qa-check.sh", cwd: "~", secrets: [], origin: "cli" } }),
      });
      // Read already, so the unread counts later cases check stay as they were.
      store.markRead(id);
    } finally {
      store.close();
    }
    const p = await newPage(server.link);
    try {
      await p.waitForSelector("#view .row, #view .empty", { timeout: 15_000 });
      await p.goto(`http://127.0.0.1:${port}/#/task/${id}`).catch(() => {});
      await p.waitForSelector('#drawer [data-action="retry-task"]', { timeout: 10_000 });
      await p.click('#drawer [data-action="retry-task"]');
      await p.waitForSelector("#dialog[open]", { timeout: 5_000 });
      expect(/\.\/qa-check\.sh/.test((await p.textContent("#dialog")) ?? ""), "the confirm does not show the command");
      expect(show(id).status === "failed", "sent before the confirm");
      await p.click('#dialog button[type="submit"]');
      const st = await waitFor(() => show(id).status === "scheduled", 10_000, 300);
      expect(st, `status ${show(id).status}`);
      expect((show(id).events ?? []).some((e) => e.kind === "rescheduled" && e.details?.reason === "retry"), "no retry event");
      await p.screenshot({ path: shot("retry-command") });
    } finally {
      await p.close();
      // The retried task is due now: cancel it, so no later case or tick meets it.
      if (show(id).status === "scheduled") cli(["queue", "cancel", id, "--db", seed]);
    }
  });

  for (const [id, title] of [
    ["S2.15", "Reply with a client token (K1): form hidden, or Send works; never 'Reply failed: forbidden'"],
    ["S3.9", "Mac window: Journal → task → Conversation → Send (K1)"],
  ]) {
    await step(id, title, async () => {
      const p = await newPage(`http://127.0.0.1:${port}/#token=${mac.token}`);
      await p.waitForSelector("#view .row, #view .empty", { timeout: 15_000 });
      await p.goto(`http://127.0.0.1:${port}/#/task/${encodeURIComponent(done.task_id)}`).catch(() => {});
      await p.waitForSelector("#drawer .drawer-title", { timeout: 10_000 });
      await p.waitForTimeout(500);
      if ((await p.$$("#reply-input")).length === 0) return void (await p.close());
      await p.fill("#reply-input", `qa ${id}`);
      await p.click('[data-action="reply-send"]');
      const msg = await waitFor(async () => (await toasts(p)).find((t) => /Reply (queued|failed)/.test(t)), 10_000, 200);
      await p.screenshot({ path: shot(`${id}-reply`) });
      await p.close();
      expect(msg && !/forbidden/i.test(msg) && /queued/.test(msg), `toast: ${msg ?? "none"}`);
    });
  }

  // Jobs (jobs U9): the view, the form, the row actions and the read-only extension caller.
  const jobRow = (p, title) => p.locator("#view li.job", { hasText: title });
  /** The open form takes keys: it focuses the title one frame after it shows, and a fill before that frame types into the title. */
  const jobFormFocused = (p) => p.waitForFunction(() => document.activeElement?.id === "jf-title", null, { timeout: 5_000 });
  const jobsList = async () => (await api("GET", "/api/jobs")).body.jobs ?? [];
  const jobTitle = "qa job mail triage";
  const openJobs = async (p = jp) => {
    await home_(p);
    await p.goto(`http://127.0.0.1:${port}/#/jobs`).catch(() => {});
    await p.waitForSelector("#view .view-jobs li.job, #view .view-jobs .empty", { timeout: 10_000 });
  };

  // The jobs run between 00:00 and 08:00 in the zone of the page (the form) or of the server (the API).
  // Run now is refused while the planned run starts within 5 minutes, and a job made inside its window
  // may plan that run now: both run in a zone where it is afternoon, so the row offers Run now at any hour.
  const jobsZone = afternoonZone();
  await stopUi(server);
  server = await startUi(seed, { env: { TZ: jobsZone } });
  api = apiAs(server.token);
  context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: jobsZone });
  // The restart above expired the first tab's link: the jobs steps get their own tab.
  let jp;
  await step("S15.1", "Jobs tab: the empty state offers New job; the tab is current", async () => {
    jp = await newPage(server.link);
    await jp.waitForSelector("#view .row, #view .empty", { timeout: 15_000 });
    await openJobs();
    expect((await jobsList()).length === 0, "the seed ledger already has jobs");
    expect(/No jobs yet/.test(await jp.textContent("#view")), "no empty message");
    expect(await jp.isVisible('#view a[href="#/jobs/new"]'), "no New job button");
    expect((await jp.getAttribute("#nav-jobs", "aria-current")) === "page", "the Jobs tab is not current");
  });

  await step("S15.2", "create a prompt job in the form: preview line, Save, toast, the row and its guarantee", async () => {
    await jp.click('#view a[href="#/jobs/new"]');
    await jp.waitForSelector("#drawer .job-form #jf-title", { timeout: 10_000 });
    await jp.fill("#jf-title", jobTitle);
    await jp.check('input[name="jf-runner"][value="prompt"]');
    await jp.fill("#jf-prompt", "qa: say hello");
    await jp.check("#jf-window");
    await jp.fill("#jf-start", "00:00");
    await jp.fill("#jf-end", "08:00");
    const first = await waitFor(async () => {
      const t = (await jp.textContent("#jf-first-run")) ?? "";
      return t && !/Checking/.test(t) ? t : null;
    }, 10_000, 200);
    expect(first, "the First run line stayed on Checking");
    expect(/runs every day between 00:00 and 08:00/.test(await jp.textContent("#jf-guarantee")), "no guarantee line");
    await jp.screenshot({ path: shot("job-form") });
    await jp.click("#jf-save");
    expect(await waitToast(jp, /^Job saved/), `toast: ${(await toasts(jp)).join(" | ")}`);
    await jobRow(jp, jobTitle).waitFor({ timeout: 10_000 });
    expect(/between 00:00 and 08:00/.test(await jobRow(jp, jobTitle).textContent()), "the row has no guarantee");
    const jobs = await jobsList();
    expect(jobs.length === 1 && jobs[0].origin_host === "page", `jobs: ${JSON.stringify(jobs.map((j) => j.origin_host))}`);
    expect(jobs[0].time_zone === jobsZone, `the job's zone is ${jobs[0].time_zone}, not the page's ${jobsZone}`);
    await jp.screenshot({ path: shot("jobs-list") });
  });

  await step("S15.3", "the job's run shows in the Agenda with a job badge that opens the job", async () => {
    await home_(jp);
    const badge = jp.locator("#view .badge-job", { hasText: jobTitle }).first();
    await badge.waitFor({ timeout: 10_000 });
    await badge.click();
    await jp.waitForSelector("#drawer .job-form", { timeout: 10_000 });
    expect(/^#\/jobs\/job-/.test(await jp.evaluate(() => location.hash)), "the badge did not route to the job");
    await jp.keyboard.press("Escape");
    await jp.waitForSelector("#drawer", { state: "hidden", timeout: 5_000 });
  });

  await step("S15.4", "edit the window: a dirty Esc asks first; Save sends the new window", async () => {
    await openJobs();
    await jobRow(jp, jobTitle).locator("a", { hasText: "Edit" }).click();
    await jp.waitForSelector("#drawer .job-form #jf-end:not([disabled])", { timeout: 10_000 });
    await jobFormFocused(jp);
    expect(await jp.isDisabled("#jf-save"), "Save is on for an unchanged form");
    await jp.fill("#jf-end", "06:00");
    await jp.keyboard.press("Escape");
    await jp.waitForSelector("dialog#dialog[open]", { timeout: 5_000 });
    expect(/Discard changes/.test(await jp.textContent("dialog#dialog")), "no discard question");
    await jp.click('dialog#dialog button:has-text("Keep")');
    expect((await jp.inputValue("#jf-end")) === "06:00", "the typed value was lost");
    await waitFor(async () => !(await jp.isDisabled("#jf-save")), 10_000, 200);
    await jp.click("#jf-save");
    expect(await waitToast(jp, /^Job saved/), `toast: ${(await toasts(jp)).join(" | ")}`);
    await waitFor(async () => /between 00:00 and 06:00/.test(await jobRow(jp, jobTitle).textContent()), 10_000, 200);
    const [job] = await jobsList();
    expect(job.window?.end === "06:00" && job.revision > 1, `window ${JSON.stringify(job.window)} revision ${job.revision}`);
  });

  await step("S15.13", "Until and Count in the edit form: set both, Save, the row, the API and the reopened form show them; clear both, Save, the job has no end", async () => {
    // A day this far out never passes and never comes before the first run, so the step does not depend on the clock.
    const until = "2099-12-31";
    const edit = async () => {
      await jobRow(jp, jobTitle).locator("a", { hasText: "Edit" }).click();
      await jp.waitForSelector("#drawer .job-form #jf-until:not([disabled])", { timeout: 10_000 });
      await jobFormFocused(jp);
    };
    const save = async () => {
      await waitFor(async () => !(await jp.isDisabled("#jf-save")), 10_000, 200);
      await jp.click("#jf-save");
      await jp.waitForSelector("#drawer", { state: "hidden", timeout: 10_000 });
    };
    await edit();
    await jp.fill("#jf-until", until);
    await jp.fill("#jf-count", "5");
    await save();
    expect(await waitFor(async () => /ends after 31 Dec/.test(await jobRow(jp, jobTitle).textContent()), 10_000, 200), `the row has no end date: ${await jobRow(jp, jobTitle).textContent()}`);
    expect(/5 runs left/.test(await jobRow(jp, jobTitle).textContent()), "the row has no run count");
    let [job] = await jobsList();
    expect(job.ends?.until === until && job.ends?.runs_left === 5, `ends after Save: ${JSON.stringify(job.ends)}`);
    await edit();
    expect((await jp.inputValue("#jf-until")) === until && (await jp.inputValue("#jf-count")) === "5", "the reopened form does not show the end");
    await jp.fill("#jf-until", "");
    await jp.fill("#jf-count", "none");
    await save();
    expect(await waitFor(async () => !/ends |runs? left/.test(await jobRow(jp, jobTitle).textContent()), 10_000, 200), `the row still shows an end: ${await jobRow(jp, jobTitle).textContent()} | api ends ${JSON.stringify((await jobsList())[0]?.ends)}`);
    [job] = await jobsList();
    expect(job.ends === null, `ends after the clear: ${JSON.stringify(job.ends)}`);
  });

  await step("S15.5", "pause, resume and run now from the row: the row and the ledger follow", async () => {
    const r = jobRow(jp, jobTitle);
    await r.locator('[data-action="job-pause"]').click();
    expect(await waitToast(jp, /^Paused/), `toast: ${(await toasts(jp)).join(" | ")}`);
    await waitFor(async () => /paused/.test(await r.locator(".job-status").textContent()), 10_000, 200);
    expect((await jobsList())[0].status === "paused", "the ledger job is not paused");
    await r.locator('[data-action="job-resume"]').click();
    expect(await waitToast(jp, /^Resumed/), `toast: ${(await toasts(jp)).join(" | ")}`);
    await r.locator('[data-action="job-run-now"]').waitFor({ timeout: 10_000 });
    expect((await jobsList())[0].status === "active", "the ledger job is not active");
    await r.locator('[data-action="job-run-now"]').click();
    expect(await waitToast(jp, /runs on the next tick/), `toast: ${(await toasts(jp)).join(" | ")}`);
    // Run now makes the pending run due now on the server, not only in the toast.
    const next = (await jobsList())[0].next_run;
    const due = Date.parse(next?.scheduled_for ?? "");
    expect(next && (next.status === "queued" || next.status === "scheduled") && Math.abs(due - Date.now()) < 120_000, `next run after Run now: ${JSON.stringify(next)}`);
  });

  await step("S15.6", "History opens in the drawer: the planned run and the run the pause cancelled", async () => {
    await jobRow(jp, jobTitle).locator("a", { hasText: "History" }).click();
    await jp.waitForSelector("#drawer .drawer-title", { timeout: 10_000 });
    await jp.waitForSelector("#drawer .runs .run", { timeout: 10_000 });
    const text = await jp.textContent("#drawer");
    expect(/history/.test(text) && /planned/.test(text) && /cancelled/.test(text), `drawer: ${text.slice(0, 160)}`);
    await jp.screenshot({ path: shot("job-history") });
    await jp.click('#drawer [data-action="close"]');
    await jp.waitForSelector("#drawer", { state: "hidden", timeout: 5_000 });
  });

  await step("S15.7", "an extension token reads jobs only: no New job, no Edit, authoring routes 403", async () => {
    const ext = JSON.parse(cli(["clients", "add", "--name", "qa ext", "--kind", "extension", "--json"]).stdout);
    const extApi = apiAs(ext.token);
    const [job] = (await extApi("GET", "/api/jobs")).body.jobs ?? [];
    expect(job && job.actions.edit === false && job.actions.remove === false && job.actions.pause === true, `actions ${JSON.stringify(job?.actions)}`);
    expect((await extApi("POST", "/api/jobs", { title: "x", cadence: { kind: "daily" }, runner: "prompt", prompt: "x" })).status === 403, "create is not 403");
    expect((await extApi("POST", "/api/jobs/preview", { cadence: { kind: "daily" } })).status === 403, "preview is not 403");
    expect((await extApi("GET", "/api/jobs/secrets")).status === 403, "secrets is not 403");
    const p = await newPage(`http://127.0.0.1:${port}/#token=${ext.token}`);
    try {
      await openJobs(p);
      await jobRow(p, jobTitle).waitFor({ timeout: 10_000 });
      await p.waitForTimeout(500);
      expect(!(await p.isVisible('#view a[href="#/jobs/new"]')), "New job is shown to an extension token");
      expect((await jobRow(p, jobTitle).locator("a", { hasText: "Edit" }).count()) === 0, "Edit is shown to an extension token");
      await p.evaluate((id) => (location.hash = `#/jobs/${id}`), job.job_id);
      await waitFor(async () => /\/history$/.test(await p.evaluate(() => location.hash)), 10_000, 200);
      await p.screenshot({ path: shot("jobs-extension") });
    } finally {
      await p.close();
      await api("POST", `/api/clients/${ext.id ?? ext.client_id}/revoke`);
    }
  });

  await step("S15.8", "Remove from the edit form's footer after a confirm; the list is empty again", async () => {
    await openJobs();
    await jobRow(jp, jobTitle).locator("a", { hasText: "Edit" }).click();
    await jp.waitForSelector("#drawer .job-form #jf-title", { timeout: 10_000 });
    await jp.click('#drawer .jf-foot button:has-text("Remove")');
    await jp.waitForSelector("dialog#dialog[open]", { timeout: 5_000 });
    await jp.click("dialog#dialog .btn-danger-solid");
    expect(await waitToast(jp, /^Removed/), `toast: ${(await toasts(jp)).join(" | ")}`);
    await jp.waitForSelector("#view .view-jobs .empty", { timeout: 10_000 });
    expect((await jobsList()).length === 0, "the job is still listed");
    await jp.close();
  });

  // Negative paths (D16): each step makes its own job through the API, uses its own tab and removes the job.
  const { TaskStore } = await import(pathToFileURL(CORE).href);
  const makeJob = async (title) => {
    const res = await api("POST", "/api/jobs", { title, cadence: { kind: "daily" }, window: { start: "00:00", end: "08:00" }, runner: "prompt", prompt: "qa: say hello" });
    expect(res.status === 201, `create ${title}: ${res.status} ${res.body.error ?? ""}`);
    return res.body;
  };
  const dropJob = (id) => api("POST", `/api/jobs/${encodeURIComponent(id)}/remove`).catch(() => {});
  /** Change one ledger row the way a tick would (the server reads the ledger on every request). */
  const ledgerRow = (taskId, fn) => {
    const store = new TaskStore({ dbPath: seed });
    try {
      fn(store, store.get(taskId));
    } finally {
      store.close();
    }
  };
  const openForm = async (p, id) => {
    await p.waitForSelector("#view .row, #view .empty", { timeout: 15_000 });
    await p.goto(`http://127.0.0.1:${port}/#/jobs/${encodeURIComponent(id)}`).catch(() => {});
    await p.waitForSelector("#drawer .job-form #jf-prompt:not([disabled])", { timeout: 10_000 });
    // The form focuses its title one frame after it shows; a fill before that frame types into the title.
    await jobFormFocused(p);
  };

  await step("S15.9", "a 409 with the form open: Reload takes the CLI's change and keeps the typed field; Save then works", async () => {
    const job = await makeJob("qa job stale");
    const p = await newPage(server.link);
    try {
      await openForm(p, job.job_id);
      await p.fill("#jf-prompt", "qa: typed in the page");
      expect((await p.inputValue("#jf-prompt")) === "qa: typed in the page", `the fill missed the prompt; title: ${await p.inputValue("#jf-title")}`);
      const edit = cli(["jobs", "edit", job.job_id, "--title", "qa job stale (cli)", "--db", seed]);
      expect(edit.code === 0, `jobs edit: exit ${edit.code} ${edit.stderr.trim().split("\n")[0] ?? ""}`);
      await waitFor(async () => !(await p.isDisabled("#jf-save")), 10_000, 200);
      await p.click("#jf-save");
      await p.waitForSelector("#drawer .jf-reload", { timeout: 10_000 });
      expect(/changed while you edited it/.test(await p.textContent("#drawer")), "no stale-revision line");
      await p.screenshot({ path: shot("job-stale") });
      await p.click("#drawer .jf-reload");
      await waitFor(async () => (await p.inputValue("#jf-title")) === "qa job stale (cli)", 10_000, 200);
      expect((await p.inputValue("#jf-prompt")) === "qa: typed in the page", "Reload dropped the typed prompt");
      await waitFor(async () => !(await p.isDisabled("#jf-save")), 10_000, 200);
      await p.click("#jf-save");
      expect(await waitToast(p, /^Job saved/), `toast: ${(await toasts(p)).join(" | ")}`);
      const saved = (await api("GET", `/api/jobs/${encodeURIComponent(job.job_id)}`)).body;
      expect(saved.title === "qa job stale (cli)" && saved.prompt === "qa: typed in the page", `saved: ${saved.title} / ${saved.prompt}`);
    } finally {
      await p.close();
      await dropJob(job.job_id);
    }
  });

  await step("S15.10", "Discard on a dirty Esc closes the form at the list and saves nothing", async () => {
    const job = await makeJob("qa job discard");
    const p = await newPage(server.link);
    try {
      await openForm(p, job.job_id);
      await p.fill("#jf-prompt", "qa: thrown away");
      await p.keyboard.press("Escape");
      await p.waitForSelector("dialog#dialog[open]", { timeout: 5_000 });
      await p.click("dialog#dialog .btn-danger-solid");
      await p.waitForSelector("#drawer", { state: "hidden", timeout: 5_000 });
      const hash = await p.evaluate(() => location.hash);
      expect(hash === "#/jobs", `address after Discard: ${hash}`);
      const after = (await api("GET", `/api/jobs/${encodeURIComponent(job.job_id)}`)).body;
      expect(after.prompt === "qa: say hello" && after.revision === job.revision, `job changed: ${after.prompt} revision ${after.revision}`);
    } finally {
      await p.close();
      await dropJob(job.job_id);
    }
  });

  await step("S15.11", "a refused row action: Run now on a run that started meanwhile shows the server's sentence; the row then says running since", async () => {
    const title = "qa job refused";
    const job = await makeJob(title);
    const taskId = job.next_run.task_id;
    const p = await newPage();
    // Hold the change stream: the row keeps its Run now button after the run starts on the ledger.
    await p.route("**/api/events", () => {});
    try {
      await p.goto(server.link);
      await openJobs(p);
      const r = jobRow(p, title);
      await r.locator('[data-action="job-run-now"]').waitFor({ timeout: 10_000 });
      ledgerRow(taskId, (store, row) => {
        store.upsert({ ...row, status: "running" });
        store.recordEvent(taskId, { kind: "dispatched", actor: "tick" });
      });
      await r.locator('[data-action="job-run-now"]').click();
      const msg = await waitToast(p, /^Run now failed/);
      expect(msg === "Run now failed: an occurrence is already running", `toast: ${msg ?? (await toasts(p)).join(" | ")}`);
      await waitFor(async () => /running since \S/.test(await r.locator(".job-status").textContent()), 10_000, 200);
      expect((await r.locator('[data-action="job-run-now"]').count()) === 0, "Run now still shows on a running job");
      await p.screenshot({ path: shot("job-refused") });
    } finally {
      await p.close();
      // Put the run back so remove can cancel it (a running run is left to its tick).
      ledgerRow(taskId, (store, row) => row?.status === "running" && store.upsert({ ...row, status: "scheduled" }));
      await dropJob(job.job_id);
    }
  });

  await step("S15.12", "the Mac app's link #token=<macos>&view=jobs/<id> opens the job's form, editable", async () => {
    const job = await makeJob("qa job deep link");
    const p = await newPage(`http://127.0.0.1:${port}/#token=${mac.token}&view=jobs/${job.job_id}`);
    try {
      await p.waitForSelector("#drawer .job-form #jf-title:not([disabled])", { timeout: 15_000 });
      expect((await p.inputValue("#jf-title")) === "qa job deep link", `title: ${await p.inputValue("#jf-title")}`);
      const hash = await p.evaluate(() => location.hash);
      expect(hash === `#/jobs/${job.job_id}`, `address: ${hash}`);
      expect((await p.locator("#drawer .jf-notice").count()) === 0, "a macos token got a read-only form");
      await p.screenshot({ path: shot("job-deep-link") });
    } finally {
      await p.close();
      await dropJob(job.job_id);
    }
  });

  await step("S2.4", "restart the server; the old tab shows one session-expired state, no toast loop", async () => {
    await stopUi(server);
    server = await startUi(seed);
    api = apiAs(server.token);
    await page.goto(`http://127.0.0.1:${port}/#/journal`).catch(() => {});
    await page.evaluate(() => window.dispatchEvent(new HashChangeEvent("hashchange")));
    const expired = await waitFor(() => page.evaluate(() => /This link expired/.test(document.body.textContent)), 15_000, 300);
    await page.waitForTimeout(3_000);
    const n = (await toasts(page)).length;
    expect(expired, "no expired state in the old tab");
    expect(n <= 1, `${n} toasts in the old tab`);
  });

  await step("S2.24", "empty ledger: every view shows its empty message", async () => {
    await stopUi(server);
    server = await startUi(empty);
    const p = await newPage(server.link);
    const bad = [];
    for (const v of ["agenda", "timeline", "journal"]) {
      await p.goto(`http://127.0.0.1:${port}/#/${v}`).catch(() => {});
      const ok = await waitFor(() => p.evaluate(() => !!document.querySelector("#view .empty, #view .empty-full, #view .day-clean")), 8_000, 200);
      if (!ok) bad.push(v);
    }
    await p.close();
    expect(bad.length === 0, `no empty message: ${bad.join(", ")}`);
  });

  await step("S2.27", "no uncaught errors across the views and dialogs", () => {
    expect(pageErrors.length === 0, `${pageErrors.length} error(s): ${[...new Set(pageErrors)].slice(0, 3).join(" | ")}`);
  });
} catch (err) {
  await step("setup", "the browser run", () => {
    throw err;
  });
} finally {
  await browser.close().catch(() => {});
}

s.skip("S2.22", "part: refused, webhook, network and rate-limit errors are covered by auto:ui-integrations.test.ts; the bad-format error runs in S2.21");
await s.finish();
