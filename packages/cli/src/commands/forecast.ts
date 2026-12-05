/**
 * `tidegap plan` and `tidegap grid`: preview the window the scheduler would
 * pick, and show the forecast of a region. Nothing is queued. Both print
 * the text the MCP tools `recommend_window` and `get_grid_forecast` print
 * (`forecast-format.ts`), so an agent reads the same lines on either path.
 */

import { buildDefaultGridFeed, checkRequestedRegion, recommendWindow } from "@tidegap/core";
import type { GridFeed, RegionResolution } from "@tidegap/core";

import { readEnvCredentials } from "../env.js";
import { formatForecast, formatRecommendation, recommendationPayload } from "../forecast-format.js";
import { UsageError } from "../handoff/session.js";
import { currentRegion } from "../region.js";
import { loadEnvFileIntoProcess } from "./env-file.js";
import { parseWhen } from "./queue.js";

/** Most hours `grid` shows: the forecast horizon. */
export const GRID_MAX_HOURS = 72;

type Env = ReturnType<typeof readEnvCredentials>;

/** `--carbon-budget` in grams: a positive decimal number. Throws {@link UsageError} naming `command`. */
export function carbonBudgetGrams(command: string, value: string): number {
  const grams = /^(\d+(\.\d*)?|\.\d+)$/.test(value.trim()) ? Number(value) : NaN;
  if (!(grams > 0) || !Number.isFinite(grams)) {
    throw new UsageError(`${command}: --carbon-budget must be a positive number of grams, got ${JSON.stringify(value)}`);
  }
  return grams;
}

/**
 * The region of a command: a requested zone checked against the catalog and
 * the configured feed keys (an unknown one is a {@link UsageError} naming
 * `label`); unset or blank, the resolved region with its source.
 */
export function requestedRegion(command: string, label: string, requested: string | undefined, env: Env): RegionResolution {
  if (!requested?.trim()) return currentRegion({ env: env.defaultRegion });
  const checked = checkRequestedRegion(requested, env.grid);
  if ("error" in checked) throw new UsageError(`${command}: ${label}: ${checked.error}`);
  return checked;
}

export interface ForecastOptions {
  /** `--region` of `plan`; the zone argument of `grid`. Unset: the resolved region. */
  region?: string;
  json?: boolean;
  /** Tests: the grid feed (default: the one the tick builds), the clock and the band tie-break. */
  feed?: GridFeed;
  now?: () => Date;
  rng?: () => number;
}

/** The environment after the secrets file, and the feed the tick would use. */
function hostFeed(opts: ForecastOptions): { env: Env; feed: GridFeed } {
  loadEnvFileIntoProcess();
  const env = readEnvCredentials();
  return { env, feed: opts.feed ?? buildDefaultGridFeed(env.grid, { quiet: !env.verbose }) };
}

/**
 * `tidegap plan --by <when> [--region] [--carbon-budget] [--model] [--json]`:
 * the window the scheduler would pick. The text is the region and its
 * source, then the `recommend_window` object; `--json` prints one object
 * with both. A budget no window meets throws the core's
 * `CarbonBudgetExceededError` (exit 1); bad input is a {@link UsageError}.
 */
export async function runPlan(opts: ForecastOptions & { by?: string; carbonBudget?: string; model?: string }): Promise<string> {
  const now = opts.now?.() ?? new Date();
  if (opts.by === undefined) throw new UsageError("plan: --by is required: a duration (30m, 2h, 3d, 1w) or an ISO-8601 time");
  let deadline: Date;
  try {
    deadline = parseWhen(opts.by, now);
  } catch {
    throw new UsageError(`plan: cannot read --by ${JSON.stringify(opts.by)}; use a duration (30m, 2h, 3d, 1w) or an ISO-8601 time`);
  }
  if (!(deadline.getTime() > now.getTime())) throw new UsageError(`plan: --by ${JSON.stringify(opts.by)} is not in the future`);
  const carbonBudgetG = opts.carbonBudget !== undefined ? carbonBudgetGrams("plan", opts.carbonBudget) : undefined;
  const { env, feed } = hostFeed(opts);
  const region = requestedRegion("plan", "--region", opts.region, env);
  const result = await recommendWindow(
    { deadline, region: region.region, ...(carbonBudgetG !== undefined ? { carbonBudgetG } : {}), ...(opts.model !== undefined ? { model: opts.model } : {}) },
    { feed, now: () => now, ...(opts.rng ? { rng: opts.rng } : {}) },
  );
  if (opts.json) return JSON.stringify({ region: region.region, region_source: region.source, ...recommendationPayload(result) }, null, 2);
  return [`region: ${region.region}`, `region_source: ${region.source}`, formatRecommendation(result)].join("\n");
}

/**
 * `tidegap grid [zone] [--hours <1-72>] [--json]`: the hourly forecast of a
 * region (default: the resolved one), 24 hours unless `--hours` says
 * otherwise. `--json` prints the forecast object with `region_source`.
 */
export async function runGrid(opts: ForecastOptions & { hours?: string }): Promise<string> {
  const text = opts.hours?.trim() ?? "24";
  const hours = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(hours >= 1 && hours <= GRID_MAX_HOURS)) {
    throw new UsageError(`grid: --hours must be a whole number from 1 to ${GRID_MAX_HOURS}, got ${JSON.stringify(opts.hours)}`);
  }
  const { env, feed } = hostFeed(opts);
  const region = requestedRegion("grid", "zone", opts.region, env);
  const forecast = await feed.fetchForecast(region.region, hours);
  if (opts.json) return JSON.stringify({ ...forecast, region_source: region.source }, null, 2);
  return formatForecast(forecast);
}
