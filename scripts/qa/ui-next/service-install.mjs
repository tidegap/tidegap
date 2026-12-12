// "Start it with the Mac" in a real browser, against the fake service manager
// (TIDEGAP_QA_SERVICE_MANAGER, set by env.mjs; packages/cli/src/ui/qa-service-manager.ts):
// the readiness banner, Install, the run in progress, done. A second click
// while it runs is refused as busy. The step starts its own page server in
// its own HOME (no service on disk), so the other flows' page is untouched.

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { CLI, PORT_OFFSETS } from "../env.mjs";

export default async function serviceInstall({ step, newPage, expect, waitFor, spawnChild, seedLedger, home, env, args }) {
  expect(Boolean(env.TIDEGAP_QA_SERVICE_MANAGER), "the QA env has no fake service manager; the install step does not run");

  await step("N11.1", "readiness banner → Start it with the Mac → in progress (a second click is refused) → done", async () => {
    // A HOME of its own: no unit on disk, so the page says the background service is off.
    const own = join(home, "service-install-home");
    mkdirSync(own, { recursive: true });
    const db = join(own, "seed.db");
    seedLedger(db);
    const port = args.portBase + PORT_OFFSETS.serviceFlow;
    const ownEnv = {
      TIDEGAP_UI_NEXT: "1",
      HOME: own,
      USERPROFILE: own,
      XDG_CONFIG_HOME: join(own, ".config"),
      XDG_DATA_HOME: join(own, ".local", "share"),
      XDG_STATE_HOME: join(own, ".local", "state"),
      XDG_CACHE_HOME: join(own, ".cache"),
    };
    const child = spawnChild(process.execPath, [CLI, "ui", "--no-open", "--db", db, "--port", String(port)], { env: ownEnv });
    const link = await waitFor(() => /(http:\/\/127\.0\.0\.1:\d+\/\S*#token=\S+)/.exec(child.output)?.[1], 20_000);
    expect(Boolean(link), `the install step's page server did not start: ${child.output.trim().split("\n")[0] ?? ""}`);
    const token = /#token=([\w-]+)/.exec(link)[1];
    const base = `http://127.0.0.1:${port}`;
    const api = (path, init = {}) => fetch(`${base}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
    const status = async () => (await api("/api/view/status")).json();

    const before = await status();
    expect(before.banner?.title?.startsWith("Tasks will not run"), `banner ${before.banner?.title}`);
    // The fake manager is loud: the CLI's start says test mode, and so do the status answer and the page.
    expect(typeof before.test_mode === "string" && before.test_mode.startsWith("Test mode:"), `test_mode ${before.test_mode}`);
    expect(child.output.includes(before.test_mode), "the CLI's start did not say test mode");
    const p = await newPage(link);
    await p.getByText(before.test_mode, { exact: true }).first().waitFor({ timeout: 10_000 });
    // The banner's own Why? opens the readiness dialog, where the install button is.
    await p.getByRole("button", { name: before.banner.why, exact: true }).first().click({ timeout: 10_000 });
    const install = p.locator(".dlg").getByRole("button", { name: /^Start it with the / });
    await install.waitFor({ timeout: 10_000 });
    await install.click();

    const running = await waitFor(async () => ((await status()).install?.state === "running" ? true : undefined), 5_000, 50);
    expect(running, "the install never showed as in progress");
    const second = await api("/api/service/install", { method: "POST" });
    expect(second.status === 409 && (await second.json()).code === "busy", `a second click while it runs answered ${second.status}`);
    // While it runs the unit is on disk: the service line may say checking, or the loaded check may have answered and
    // no install is offered; where the install button shows, it is grey. Nothing offers a second install.
    const drawn = await status();
    const fix = drawn.dialog.problems.flatMap((x) => x.fixes).find((f) => f.kind === "install");
    expect(drawn.install?.state === "running", `the status answer's install is ${JSON.stringify(drawn.install)}`);
    expect(fix?.state?.allowed !== true, `the install is offered while it runs: ${JSON.stringify({ state: drawn.state, fix })}`);

    const done = await waitFor(async () => ((await status()).install?.state === "done" ? true : undefined), 30_000, 100);
    expect(done, `the install did not finish: ${JSON.stringify((await status()).install)}`);
    // Once the fake manager's loaded check answers, the service-off problem is gone.
    const cleared = await waitFor(async () => {
      const s = await status();
      return s.dialog.problems.every((x) => x.code !== "no_daemon" && x.code !== "daemon_not_loaded") ? s : undefined;
    }, 40_000, 250);
    expect(Boolean(cleared), "the service-off problem stays after the install");
    await p.close();
  });
}
