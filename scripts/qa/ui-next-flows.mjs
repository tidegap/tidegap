#!/usr/bin/env node
// QA area "ui", second half: the new page's browser flows. Starts `tidegap ui`
// with TIDEGAP_UI_NEXT=1 on the seeded ledger and runs every flow file in
// scripts/qa/ui-next/ in name order; each exports
// `default async function (qa)` and runs its cases with `qa.step`.
// A browser suite: never run it in parallel with another stream.
// Prints `PASS` or the failed case ids + log path.
//
//   node scripts/qa/ui-next-flows.mjs [--stream ui-next] [--port-base 47701] [--log-dir <dir>] [--keep] [--headed] [--only <ids>]
//
// Needs `pnpm build` and Chromium for playwright-core.

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CLI, expect, startStream, waitFor } from "./env.mjs";

const s = startStream("ui-next-flows", { portBase: 47701 });
const { args, home } = s;
const port = args.portBase;
const seed = join(home, "seed.db");
s.seedLedger(seed);

const child = s.spawnChild(process.execPath, [CLI, "ui", "--no-open", "--db", seed, "--port", String(port), "--region", "FR"], { env: { TIDEGAP_UI_NEXT: "1" } });
const link = await waitFor(() => /(http:\/\/127\.0\.0\.1:\d+\/\S*#token=\S+)/.exec(child.output)?.[1], 20_000);
if (!link) throw new Error(`tidegap ui did not start: ${child.output.trim().split("\n")[0] ?? ""}`);
const token = /#token=([\w-]+)/.exec(link)[1];
const base = `http://127.0.0.1:${port}`;

const { chromium } = await import("playwright-core");
const browser = await chromium.launch({ channel: "chromium", headless: !args.headed });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const pageErrors = [];
/** A new page; uncaught page errors are collected in `pageErrors`. */
const newPage = async (url) => {
  const p = await context.newPage();
  p.on("pageerror", (e) => pageErrors.push(String(e.message).split("\n")[0]));
  if (url) await p.goto(url);
  return p;
};

const dir = join(dirname(fileURLToPath(import.meta.url)), "ui-next");
const qa = { ...s, base, token, link: `${base}/#token=${token}`, port, seed, newPage, pageErrors, expect, waitFor, shot: (name) => join(args.logDir, `${args.stream}-${name}.png`) };
for (const f of readdirSync(dir).filter((x) => x.endsWith(".mjs")).sort()) {
  const flow = await import(pathToFileURL(join(dir, f)).href);
  await flow.default(qa);
}

await browser.close();
await s.finish();
