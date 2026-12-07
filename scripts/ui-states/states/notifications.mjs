// Mockup ids of the notifications group for `pnpm ui:shot` (fields: scripts/ui-states/shot.mjs).
// An entry turns `ready` when its screen is built.

/** Scripts the scenario's fake receiver: `status` for the webhook's path, or every path back to 200. */
async function sinkAnswers(sink, status) {
  await fetch(`${sink}/_script`, { method: "POST", body: JSON.stringify({ path: "/hook", steps: [{ status: status ?? 200 }] }) });
}

/**
 * Each Notifications picture: the scenario's webhook (connected) and ntfy
 * (off), then the state its variant names, reached the way a person reaches
 * it. The receiver is scripted at the start of every picture, so no picture
 * depends on the one before it.
 */
async function channelsSteps({ page, built, variant }) {
  const sink = built.sink;
  await page.waitForSelector("#content .sbody .nt-list", { timeout: 15_000 });
  const row = (kind) => `#content [data-row=${kind}]`;
  const failing = async () => {
    await sinkAnswers(sink, 404);
    await page.click(`${row("webhook")} [data-k=webhook-open]`);
    await page.click(`${row("webhook")} [data-k=webhook-test]`);
    await page.waitForSelector(`${row("webhook")} .sdot.f`, { timeout: 15_000 });
    // Closed again, as the list shows a failing channel.
    await page.click(`${row("webhook")} [data-k=webhook-open]`);
  };
  const openEmail = async () => {
    await page.click(`${row("email")} [data-k=email-set-up]`);
    await page.waitForSelector("#content .nt-card [data-k=f-user]");
  };
  await sinkAnswers(sink);
  if (variant === undefined) {
    // The mockup's state: the webhook failing, the email card open.
    await failing();
    await openEmail();
  } else if (variant === "none") {
    for (const id of ["webhook", "ntfy"]) {
      await page.click(`${row(id)} [data-k=${id}-open]`);
      await page.click(`${row(id)} [data-k=${id}-remove]`);
      // Go is the box's last button.
      await page.click(".dlg button >> nth=-1");
      await page.waitForSelector(`${row(id)} [data-k=${id}-set-up]`, { timeout: 10_000 });
    }
  } else if (variant === "several") {
    await page.click(`${row("webhook")} [data-k=webhook-open]`);
    await page.waitForSelector(`${row("webhook")} .evc`);
  } else if (variant === "quiet-on") {
    await page.click(`${row("webhook")} [data-k=webhook-open]`);
    await page.click(`${row("webhook")} [data-k=webhook-quiet]`);
    await page.waitForSelector(`${row("webhook")} [data-k=webhook-quiet]:checked`, { timeout: 10_000 });
  } else if (variant === "problem") {
    await failing();
  } else if (variant === "digest-set") {
    await page.fill("#content [data-k=digest]", "07:30");
    await page.dispatchEvent("#content [data-k=digest]", "change");
    // The server's toast says it was saved.
    await page.waitForSelector(".toasts .toast", { timeout: 10_000 });
  } else if (variant === "refused") {
    await openEmail();
    await page.fill("#content .nt-card [data-k=f-user]", "me");
    await page.click("#content .nt-card [data-k=card-connect]");
    await page.waitForSelector("#content .nt-card [aria-invalid=true]", { timeout: 10_000 });
  } else if (variant === "connecting") {
    await openEmail();
    await page.fill("#content .nt-card [data-k=f-user]", "lena@mail.example");
    await page.fill("#content .nt-card [data-k=f-password]", "app-password-shots");
    await page.click("#content .nt-card [data-k=card-connect]");
    await page.waitForSelector("#content .nt-card form[aria-busy=true]", { timeout: 10_000 });
  }
}

export default [
  {
    id: "settings-channels",
    surface: "page",
    scenario: "channels",
    route: "#/settings/notifications",
    viewport: ["window", "mac", "narrow"],
    window: 0,
    chrome: "browser bar",
    note: "Notifications: the webhook failing and the email card open (the mockup); no channel; several, one open; quiet hours on; a problem; the daily summary set; a refused value; connecting. Seed data: the scenario has no Telegram or Slack channel.",
    steps: channelsSteps,
    variants: [
      {},
      { name: "none" },
      { name: "several" },
      { name: "quiet-on" },
      { name: "problem" },
      { name: "digest-set" },
      { name: "refused" },
      { name: "connecting", stubs: [{ path: "/api/integrations/channels/connect", kind: "hold" }] },
    ],
    ready: true,
  },
  {
    id: "telegram",
    surface: "page",
    scenario: "telegram",
    route: "#/settings/notifications",
    viewport: "wide",
    note: "Telegram, each of the four steps",
    ready: false,
  },
  {
    id: "apps",
    surface: "page",
    scenario: "day",
    route: "#/settings/extension",
    viewport: "wide",
    note: "Browser extension: page token; Mac window token",
    ready: false,
  },
];
