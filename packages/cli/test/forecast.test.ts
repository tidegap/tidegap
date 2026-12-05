/**
 * `tidegap plan` and `tidegap grid`: the window preview and the forecast,
 * with the text the MCP tools print, the region and its source, the
 * refusals and their exit codes, and `--json`.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { CarbonBudgetExceededError, mockGridFeed, recommendWindow } from "@tidegap/core";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { runGrid, runPlan } from "../src/commands/forecast.js";
import { formatRecommendation } from "../src/forecast-format.js";
import { UsageError } from "../src/handoff/session.js";
import { buildProgram } from "../src/program.js";

/** An instant whose mock curve has no 0 g hour in the next 6 h, which would meet any budget. */
const NOW = new Date("2026-06-10T09:30:00.000Z");
const H = 3_600_000;
const feed = mockGridFeed(() => NOW);
const fixed = { feed, now: () => NOW, rng: () => 0 };

async function usageError(p: Promise<unknown>): Promise<UsageError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(UsageError);
    return err as UsageError;
  }
  throw new Error("expected a usage error");
}

/** Run `tidegap <args>` and return its exit code and output. */
async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const before = process.exitCode;
  try {
    await buildProgram().parseAsync(["node", "tidegap", ...args]);
    return { code: Number(process.exitCode ?? 0), out: log.mock.calls.flat().join("\n"), err: error.mock.calls.flat().join("\n") };
  } finally {
    process.exitCode = before;
    log.mockRestore();
    error.mockRestore();
  }
}

afterEach(() => {
  rmSync(join(homedir(), ".tidegap"), { recursive: true, force: true });
});

describe("tidegap plan", () => {
  it("--by 6h --region GB names the region and its source, then prints the recommend_window text for the same inputs and clock", async () => {
    const text = await runPlan({ ...fixed, by: "6h", region: "GB" });
    const lines = text.split("\n");
    expect(lines.slice(0, 2)).toEqual(["region: GB", "region_source: flag"]);
    const block = lines.slice(2).join("\n");
    expect(block).toBe(formatRecommendation(await recommendWindow({ deadline: new Date(NOW.getTime() + 6 * H), region: "GB" }, fixed)));
    const plan = JSON.parse(block) as { scheduled_for: string; grid_source: string };
    expect(Date.parse(plan.scheduled_for)).toBeLessThanOrEqual(NOW.getTime() + 6 * H);
    expect(plan.grid_source).toBe("mock");
  });

  it("without --region it plans in the stored region and names that source", async () => {
    mkdirSync(join(homedir(), ".tidegap"), { recursive: true });
    writeFileSync(join(homedir(), ".tidegap", "config"), "TIDEGAP_DEFAULT_REGION=FR\n");
    const lines = (await runPlan({ ...fixed, by: "6h" })).split("\n");
    expect(lines.slice(0, 2)).toEqual(["region: FR", "region_source: setting"]);
    expect((await runPlan({ ...fixed, by: "6h", region: "  " })).split("\n").slice(0, 2)).toEqual(["region: FR", "region_source: setting"]);
  });

  it("a carbon budget no window meets fails with the cheapest window's cost (exit 1)", async () => {
    const err = await runPlan({ ...fixed, by: "6h", region: "GB", carbonBudget: "0.0001" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CarbonBudgetExceededError);
    expect((err as Error).message).toMatch(/^No window inside the deadline keeps the task under 0\.0 gCO2e\. Cheapest reachable window costs \d+\.\d gCO2e\.$/);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const run = await cli(["plan", "--by", "6h", "--region", "GB", "--carbon-budget", "0.0001"]);
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/Cheapest reachable window costs/);
  });

  it("a deadline in the past, no --by, a bad budget or an unknown zone exits 2", async () => {
    expect((await usageError(runPlan({ ...fixed, by: "2020-01-01T00:00:00Z" }))).message).toBe('plan: --by "2020-01-01T00:00:00Z" is not in the future');
    expect((await usageError(runPlan({ ...fixed }))).exitCode).toBe(2);
    expect((await usageError(runPlan({ ...fixed, by: "6h", carbonBudget: "0" }))).message).toMatch(/^plan: --carbon-budget must be a positive number of grams/);
    expect((await usageError(runPlan({ ...fixed, by: "6h", region: "Atlantis" }))).message).toMatch(/^plan: --region: .*Atlantis/);
    expect((await cli(["plan", "--by", "2020-01-01T00:00:00Z"])).code).toBe(2);
  });

  it("--json prints one object with the region, its source and the plan", async () => {
    const json = JSON.parse(await runPlan({ ...fixed, by: "6h", region: "gb", json: true })) as Record<string, unknown>;
    expect(json).toMatchObject({ region: "GB", region_source: "flag", grid_source: "mock" });
    expect(typeof json.scheduled_for).toBe("string");
  });
});

describe("tidegap grid", () => {
  it("GB --hours 12 prints the get_grid_forecast table with 12 hourly points", async () => {
    const text = await runGrid({ feed, region: "GB", hours: "12" });
    const lines = text.split("\n");
    expect(lines.slice(0, 2)).toEqual(["Region: GB", "Source: mock"]);
    expect(lines.filter((l) => /^\d\d:\d\d \| +\d+ \| \w+$/.test(l))).toHaveLength(12);
    expect(text).toMatch(/\nCleanest hour: \S+ \(\d+ gCO2\/kWh, \w+\)\nDirtiest hour: /);
  });

  it("--hours 0, 73 or a non-number and an unknown zone exit 2; no --hours shows 24 points", async () => {
    for (const hours of ["0", "73", "1.5", "abc"]) {
      expect((await usageError(runGrid({ feed, region: "GB", hours }))).message).toMatch(/^grid: --hours must be a whole number from 1 to 72/);
    }
    expect((await usageError(runGrid({ feed, region: "Atlantis" }))).message).toMatch(/^grid: zone: .*Atlantis/);
    expect((await cli(["grid", "Atlantis"])).code).toBe(2);
    expect((await cli(["grid", "GB", "--hours", "73"])).code).toBe(2);
    const json = JSON.parse(await runGrid({ feed, region: "DE", json: true })) as { region: string; region_source: string; entries: unknown[] };
    expect(json).toMatchObject({ region: "DE", region_source: "flag" });
    expect(json.entries).toHaveLength(24);
  });

  it("without a zone it shows the stored region, and the CLI prints the table", async () => {
    mkdirSync(join(homedir(), ".tidegap"), { recursive: true });
    writeFileSync(join(homedir(), ".tidegap", "config"), "TIDEGAP_DEFAULT_REGION=FR\n");
    const run = await cli(["grid", "--hours", "3"]);
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/^Region: FR\nSource: \w+/);
    expect(run.out.split("\n").filter((l) => /^\d\d:\d\d \| /.test(l))).toHaveLength(3);
  });
});
