// Mockup ids of the job-form group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.
//
// The form is filled the way a person fills it (typing into the server's
// fields, pressing its choices); every value is what the create route takes.

import { runCli } from "../scenarios.mjs";

/** The form drawn, with the check's first answer. */
async function formDrawn(page) {
  await page.waitForSelector("#content .jfo .fs h4", { timeout: 15_000 });
  await page.waitForSelector("#content .jfo .ftr .prev:not([aria-busy])", { timeout: 15_000 });
}

/** Presses the choice named `label` of the choice group `key`. */
const press = (page, key, label) => page.click(`#content [data-k="${key}"] button >> text="${label}"`);
/** The check is asked after a pause in typing: wait for its answer. */
const checked = (page) => page.waitForTimeout(1200);
/** Waits for the footer state `selector`; a timeout names what the footer showed instead. */
async function footerShows(page, selector) {
  try {
    await page.waitForSelector(selector, { timeout: 15_000 });
  } catch {
    const shown = await page.evaluate(() => document.querySelector("#content .jfo .ftr")?.textContent ?? "no footer");
    throw new Error(`footer is not ${selector}; it shows: ${shown}`);
  }
}
/** The shot server's API, as the person's other window or an agent uses it. */
const api = async ({ base, token }, path, body) => {
  const res = await fetch(`${base}${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return res.json();
};

export default [
  {
    id: "job-new-prompt",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    viewport: ["window", "narrow"],
    chrome: "title bar",
    note: "the job form, prompt: fill",
    steps: async ({ page }) => {
      await formDrawn(page);
      await page.fill('#content [data-k="title"]', "Summarize inbox");
      await page.fill('#content [data-k="prompt"]', "Read my unread mail from the last 24 hours. List what needs a reply today first, then the rest by sender, one line each.");
      await page.selectOption('#content [data-k="tools"]', "files");
      await page.fill('#content [data-k="cwd"]', "~/projects/inbox-tools");
      await press(page, "cadence", "Weekdays");
      await checked(page);
      await page.evaluate(() => document.activeElement?.blur());
      // Pressing a choice scrolls it into view: the mockup draws the form from its top.
      await page.evaluate(() => document.querySelector("#content")?.scrollTo(0, 0));
    },
    ready: true,
  },
  {
    id: "job-new-command",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    // tall: the whole command form at a wide window (Secrets, Folder note, the summary with its model).
    viewport: ["window", "narrow", "tall"],
    chrome: "title bar",
    note: "the job form, Runs: command",
    // One name set, one not, as the mockup draws them; the value is a placeholder in the run's own home.
    prepare: (ctx) => void runCli(ctx, ["jobs", "secrets", "set", "RIVER_API_KEY"], { input: "sample-value\n" }),
    steps: async ({ page }) => {
      await formDrawn(page);
      await page.fill('#content [data-k="title"]', "Nightly report");
      await press(page, "runner", "A command, then a summary");
      await page.fill('#content [data-k="command"]', "./scripts/nightly-report.sh --since yesterday");
      for (const name of ["RIVER_API_KEY", "MAIL_PASSWORD"]) {
        await page.fill('#content [data-k="secret-new"]', name);
        await page.press('#content [data-k="secret-new"]', "Enter");
      }
      await page.fill('#content [data-k="cwd"]', "~/Documents/reports");
      await page.check('#content [data-k="summarize"]');
      await page.fill('#content [data-k="prompt"]', "In three lines: sign-ups, revenue, anything unusual.");
      await checked(page);
      await page.evaluate(() => document.activeElement?.blur());
      // The mockup draws the "What it does" part: the form scrolled to it.
      await page.evaluate(() => document.querySelector("#content .fs")?.scrollIntoView({ block: "start" }));
    },
    ready: true,
  },
  {
    id: "job-cadences",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    viewport: ["block", "narrow"],
    block: "#shot-stage",
    note: "the job form, each Repeats value: the When part after each, side by side",
    steps: async ({ page, size }) => {
      await formDrawn(page);
      if (size.width < 720) {
        await press(page, "cadence", "Every few hours");
        await page.fill('#content [data-k="every"]', "6");
        await checked(page);
        return;
      }
      await page.evaluate(() => {
        const stage = document.createElement("div");
        stage.id = "shot-stage";
        Object.assign(stage.style, { position: "fixed", inset: "0 auto auto 0", width: "1376px", display: "flex", flexWrap: "wrap", gap: "28px", alignItems: "flex-start", padding: "8px 0 24px", zIndex: "99", background: "var(--bg)" });
        document.body.append(stage);
      });
      // A card per state, in the mockup's order (`order`): a clone of the live part, with what its controls hold as attributes.
      const clone = (selector, order, { when = false } = {}) =>
        page.evaluate(
          ([sel, n, isWhen]) => {
            const live = document.querySelector(sel);
            const source = isWhen ? live.closest(".fs") : live;
            const part = source.cloneNode(true);
            const liveInputs = [...source.querySelectorAll("input, select")];
            part.querySelectorAll("input, select").forEach((el, i) => {
              const v = liveInputs[i].value;
              if (el.tagName === "SELECT") el.querySelectorAll("option").forEach((o) => (o.value === v ? o.setAttribute("selected", "") : o.removeAttribute("selected")));
              else el.setAttribute("value", v);
              if (liveInputs[i].checked) el.setAttribute("checked", "");
            });
            part.querySelectorAll("[data-k]").forEach((el) => el.removeAttribute("data-k"));
            part.removeAttribute("data-k");
            if (isWhen) {
              // The mockup's card: the Repeats choice down to the sentence; no heading, no time zone.
              part.querySelector("h4")?.remove();
              [...part.querySelectorAll("select")].find((el) => el.options.length > 48)?.closest(".fld")?.remove();
            }
            const card = document.createElement("div");
            card.className = "card";
            Object.assign(card.style, { order: String(n), width: "380px", padding: isWhen ? "16px" : "0", flex: "none", background: "var(--surface)", border: "1px solid var(--line)", borderRadius: "10px", overflow: "hidden" });
            if (isWhen) Object.assign(part.style, { border: "0", paddingBottom: "0", marginBottom: "0" });
            // The footer's rules hang on the form (`.jfo > .ftr`): it goes in inside a form box of its own.
            if (isWhen) card.append(part);
            else {
              const form = document.createElement("div");
              form.className = "jfo";
              Object.assign(part.style, { border: "0", margin: "0", position: "static" });
              form.append(part);
              card.append(form);
            }
            document.getElementById("shot-stage").append(card);
          },
          [selector, order, when],
        );
      const cadence = '#content [data-k="cadence"]';
      const times = async (start, end) => {
        await page.selectOption('#content [data-k="window-start"]', start);
        await page.selectOption('#content [data-k="window-end"]', end);
      };
      // Weekdays first, while the window is still off: its selects show the answer's default (00:00 and 08:00), grey.
      await press(page, "cadence", "Weekdays");
      await checked(page);
      await clone(cadence, 1, { when: true });
      await press(page, "cadence", "Every day");
      await page.check('#content [data-k="window-on"]');
      await times("01:00", "05:00");
      await checked(page);
      await clone(cadence, 0, { when: true });
      await press(page, "cadence", "Some days");
      for (const day of ["Mon", "Wed", "Fri"]) await press(page, "days", day);
      await times("22:00", "06:00");
      await checked(page);
      await clone(cadence, 2, { when: true });
      await press(page, "cadence", "Every few hours");
      await page.fill('#content [data-k="every"]', "6");
      await checked(page);
      await clone(cadence, 3, { when: true });
      // The footer while the check is out: the check is held, Save waits for it.
      await page.fill('#content [data-k="title"]', "Summarize inbox");
      await page.fill('#content [data-k="prompt"]', "Summarize my inbox.");
      await checked(page);
      // One route for the rest: held (never answered), then failing. It stays on to the shot: lifting it would let the held check answer and Save go on.
      let mode = "hold";
      await page.route("**/api/view/job-form/check**", (route) => (mode === "fail" ? route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"down"}' }) : undefined));
      await page.click('#content [data-k="save"]', { force: true });
      await footerShows(page, '#content .jfo .ftr .prev[aria-busy="true"] b');
      await clone("#content .jfo .ftr", 4);
      // The footer after a failed check: Try again, and Save off with "Needs the check".
      mode = "fail";
      await page.fill('#content [data-k="title"]', "Summarize my inbox");
      await footerShows(page, "#content .jfo .ftr .prev.bad");
      await clone("#content .jfo .ftr", 5);
    },
    ready: true,
  },
  {
    id: "job-invalid",
    surface: "page",
    scenario: "day",
    route: "#/jobs/new",
    viewport: ["window", "wide"],
    chrome: "title bar",
    note: "three wrong fields after Save; a job changed elsewhere; the Discard question on leaving a changed form (mockup: confirmations)",
    // The mockup's second window is too short for the narrow frame's footer: Discard renders in the first window's size.
    variants: [
      { name: "fields", window: 0 },
      { name: "elsewhere", window: 1 },
      { name: "discard", window: 0 },
    ],
    open: async (hook) => {
      const { page, base, token, ids, variant } = hook;
      const route = variant === "fields" ? "jobs/new" : `jobs/edit/${encodeURIComponent(ids["job-weekly"])}`;
      await page.goto(`${base}/#token=${token}&view=${encodeURIComponent(route)}`, { waitUntil: "load" });
    },
    steps: async (hook) => {
      const { page, ids, variant } = hook;
      await formDrawn(page);
      if (variant === "fields") {
        await page.fill('#content [data-k="prompt"]', "Read my unread mail and list what needs a reply today.");
        await press(page, "cadence", "Some days");
        await page.check('#content [data-k="window-on"]');
        // The window's times are selects: a time past 23:59 cannot be picked, so the window's own error is two equal times.
        await page.selectOption('#content [data-k="window-start"]', "22:00");
        await page.selectOption('#content [data-k="window-end"]', "22:00");
        await checked(page);
        // Save answers a click while it is marked off: that is how the errors show.
        await page.click('#content [data-k="save"]', { force: true });
        await checked(page);
        await page.evaluate(() => document.activeElement?.blur());
        // The real form has Runs and Prompt between Title and Repeats, so one 600 x 560 window cannot hold all three errors as the
        // schematic mockup does: it is scrolled to the When part (the days' and the window's errors); the footer names all three.
        await page.evaluate(() => document.querySelector('#content [data-k="days"]')?.scrollIntoView({ block: "start" }));
        return;
      }
      const id = ids["job-weekly"];
      if (variant === "elsewhere") {
        const answer = await api(hook, `/api/view/job-form?job=${encodeURIComponent(id)}`);
        await api(hook, `/api/jobs/${encodeURIComponent(id)}/update`, { prompt: "Write the weekly report from the merged pull requests and the open issues.", revision: answer.revision });
        await page.fill('#content [data-k="title"]', "Weekly report (team)");
        await checked(page);
        await page.evaluate(() => document.activeElement?.blur());
        await page.evaluate(() => document.querySelector("#content")?.scrollTo(0, 0));
        return;
      }
      await press(page, "cadence", "Weekdays");
      await checked(page);
      await page.click('#content [data-k="cancel"]');
      await page.waitForSelector(".scrim", { timeout: 15_000 });
    },
    ready: true,
  },
  {
    id: "job-read-only",
    surface: "page",
    scenario: "day",
    route: "#/jobs/edit/{job-release}",
    viewport: ["window", "wide"],
    chrome: "title bar",
    note: "an ended job: its rows and the server's reason in place of the fields",
    steps: async ({ page }) => {
      await page.waitForSelector("#content .jfo-ro", { timeout: 15_000 });
    },
    ready: true,
  },
];
