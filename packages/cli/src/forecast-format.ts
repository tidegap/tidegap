/**
 * The grid texts the CLI and the MCP server print alike: the grid source
 * line of a queued task, the forecast table (`tidegap grid`,
 * `get_grid_forecast`) and the window plan (`tidegap plan`,
 * `recommend_window`). Exported as `@tidegap/cli/forecast`; the MCP server
 * imports it, so both hosts print the same bytes.
 */

import type { GridFeed, GridForecast, RecommendResult, RoutingDecision } from "@tidegap/core";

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

export function formatForecast(forecast: GridForecast): string {
  const lines: string[] = [];
  lines.push(`Region: ${forecast.region}`);
  lines.push(`Source: ${forecast.source}`);
  if (forecast.signalType === "marginal") {
    lines.push(
      `Signal: marginal (co2_moer — the marginal generator's rate, not the average-grid figure)`,
    );
  }
  lines.push(`Generated: ${forecast.generatedAt}`);
  lines.push("");
  lines.push("Hour | gCO2/kWh | band");
  lines.push("---  | ---      | ---");
  for (const e of forecast.entries) {
    const hour = e.datetime.slice(11, 16);
    lines.push(
      `${hour} | ${String(e.carbonIntensityGCo2PerKwh).padStart(4)} | ${e.band}`,
    );
  }
  type Entry = (typeof forecast.entries)[number];
  const min = forecast.entries.reduce((a: Entry, b: Entry) =>
    a.carbonIntensityGCo2PerKwh <= b.carbonIntensityGCo2PerKwh ? a : b,
  );
  const max = forecast.entries.reduce((a: Entry, b: Entry) =>
    a.carbonIntensityGCo2PerKwh >= b.carbonIntensityGCo2PerKwh ? a : b,
  );
  lines.push("");
  lines.push(`Cleanest hour: ${min.datetime} (${min.carbonIntensityGCo2PerKwh} gCO2/kWh, ${min.band})`);
  lines.push(`Dirtiest hour: ${max.datetime} (${max.carbonIntensityGCo2PerKwh} gCO2/kWh, ${max.band})`);
  return lines.join("\n");
}

export function formatRecommendation(
  r: RecommendResult,
): string {
  return JSON.stringify(recommendationPayload(r), null, 2);
}

/** The snake_case object of a window plan, as `recommend_window` and `tidegap plan` print it. */
export function recommendationPayload(r: RecommendResult): Record<string, unknown> {
  // Emit canonical snake_case JSON so an LLM caller can parse the result
  // directly. The fields mirror the Python `RecommendResult.to_dict()`
  // 1:1 — keep this in lockstep when either side adds a field.
  return {
    scheduled_for: r.scheduledFor,
    intensity_g_co2_per_kwh: r.intensityGCo2PerKwh,
    band: r.band,
    estimated_carbon_g_co2: r.estimatedCarbonGCo2,
    estimated_savings_vs_now_pct: r.estimatedSavingsVsNowPct,
    batch_eligible: r.batchEligible,
    // Provenance (v0.12+): which grid feed produced the forecast this
    // plan was scored against. "mock" = SYNTHETIC data — surface that.
    grid_source: r.gridSource ?? null,
    // Signal type (v0.14+): "marginal" (WattTime co2_moer) or null ⇒
    // average. The reasoning string discloses it in prose too.
    signal_type: r.signalType ?? null,
    alternatives: r.alternatives.map((a) => ({
      scheduled_for: a.scheduledFor,
      intensity_g_co2_per_kwh: a.intensityGCo2PerKwh,
      band: a.band,
      estimated_carbon_g_co2: a.estimatedCarbonGCo2,
      estimated_savings_vs_now_pct: a.estimatedSavingsVsNowPct,
    })),
    reasoning: r.reasoning,
    // Non-binding cross-provider routing preview (ROADMAP item 1) — present
    // only when >= 2 candidates were supplied. `preview: true` and the
    // reasoning prefix disclose that the binding pick is decided at schedule
    // time and may differ if the forecast shifts.
    ...(r.routingPreview
      ? { routing_preview: routingBlockPayload(r.routingPreview) }
      : {}),
  };
}

/**
 * snake_case JSON rendering of a routing decision/preview for the MCP text
 * payloads. Shared by recommend_window, schedule_task dry_run, and the
 * committed schedule response so the block reads identically everywhere.
 */
export function routingBlockPayload(
  routing: RoutingDecision & { preview?: true },
): Record<string, unknown> {
  return {
    ...(routing.preview ? { preview: true } : {}),
    chosen: routing.chosen,
    ...(routing.fallbackFrom ? { fallback_from: routing.fallbackFrom } : {}),
    weights: routing.weights,
    considered: routing.considered.map((c) => ({
      provider: c.provider,
      model: c.model,
      est_carbon_g: c.estCarbonG,
      est_cost_usd: c.estCostUsd,
      latency_class: c.latencyClass,
      score: c.score,
    })),
    reasoning: routing.reasoning,
  };
}
