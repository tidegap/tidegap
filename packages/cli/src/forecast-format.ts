/**
 * The grid texts the CLI and the MCP server print alike: the grid source
 * line of a queued task. Exported as `@tidegap/cli/forecast`; the MCP
 * server imports it, so both hosts print the same bytes.
 */

import type { GridFeed, GridForecast } from "@tidegap/core";

/** Which feed serves a region, and its signal type. */
export type GridSourceInfo = { source: GridForecast["source"]; signalType: GridForecast["signalType"] };

/** The line after a `grid_source: mock` line: the carbon numbers are illustrative. */
export const SYNTHETIC_GRID_WARNING =
  "⚠ SYNTHETIC (mock) grid data — no live grid feed was available for this region, " +
  "so the carbon numbers above are illustrative, not measured. " +
  "Set TIDEGAP_ELECTRICITY_MAPS_API_KEY (or another supported feed key) for real intensity.";

/** Which grid feed serves this region, from a one-hour forecast; undefined when the fetch fails. Never throws. */
export async function fetchGridSource(feed: GridFeed, region: string): Promise<GridSourceInfo | undefined> {
  try {
    const forecast = await feed.fetchForecast(region, 1);
    return { source: forecast.source, signalType: forecast.signalType };
  } catch {
    return undefined;
  }
}

/** The `grid_source:` line; a marginal signal and mock data are said in it. */
export function formatGridSourceLine(info: GridSourceInfo | undefined): string {
  const source = info?.source ?? "unknown";
  const mockTail = source === "mock" ? `\n${SYNTHETIC_GRID_WARNING}` : "";
  const marginalTail =
    info?.signalType === "marginal"
      ? " (marginal-emissions signal — not an average-grid figure)"
      : "";
  return `grid_source: ${source}${marginalTail}${mockTail}`;
}
