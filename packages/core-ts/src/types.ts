/**
 * Public + internal types for @tidegap/core.
 */

import type { RouteWeights, RoutingDecision, RoutingPreview } from "./routing.js";
import type { RunSession } from "./run-session.js";
import type { HandoffSpec } from "./handoff.js";

export type TaskStatus =
  | "queued"
  | "scheduled"
  | "running"
  /**
   * v0.12: the task was routed through a provider Batch API and is
   * awaiting results. `tick()` polls submitted batches and transitions
   * to `completed` only when results actually arrive.
   */
  | "submitted"
  | "completed"
  | "failed"
  | "cancelled";

export interface DeferOptions {
  /** ISO-8601 deadline; defaults to 24h from now if omitted. Must be in the future. */
  deadline?: string | Date;
  /**
   * Earliest start (provider calls only), for example a usage-limit reset.
   * The window picker chooses an hour at or after it; the deadline rises to
   * at least `notBefore + 2 h`. A past instant is ignored.
   */
  notBefore?: string | Date;
  /**
   * Maximum carbon budget for this task in grams CO2-equivalent. If set, the
   * scheduler will reject windows whose estimated grams exceed this value and
   * will fail the task with a CarbonBudgetExceededError if no window inside
   * the deadline meets the budget.
   */
  carbonBudgetG?: number;
  /** Electricity Maps region code (e.g. "US-CAL-CISO"). */
  region?: string;
  /** Caller-supplied identifier for tracing. Must be a non-empty string and unique within the scheduler. */
  taskId?: string;
  /** Who the `created` event is recorded as (`task_events`); default the scheduler's actor. */
  actor?: string;
  /**
   * Cross-provider routing candidates (ROADMAP item 1): `"provider:model"`
   * strings the caller explicitly allows. >= 2 activates routing (the
   * scheduler scores them at the chosen window and dispatches the winner);
   * absent or a single candidate leaves existing behavior unchanged. No
   * silent model swaps — routing only ever picks from this list.
   */
  candidates?: string[];
  /**
   * Optional routing weights `{carbon, cost, latency}` (non-negative,
   * normalized internally). Default `{carbon:0.6, cost:0.3, latency:0.1}`.
   * Ignored unless `candidates` has >= 2 entries.
   */
  routeWeights?: Partial<RouteWeights>;
  /** Short task title. Defaults to the first line of the redacted prompt (80 chars). */
  title?: string;
  /** Host that enqueued the task (`cli`, `mcp`, `openclaw`); absent for library callers. */
  originHost?: TaskOriginHost;
  /** Working directory the task was enqueued from, when known. */
  originCwd?: string;
  /** Task this one continues (reply chains); stored and shown, not set by v0.17 hosts. */
  parentTaskId?: string;
  /** How `deadline` was chosen. Default `absolute`. */
  deadlineKind?: DeadlineKind;
  /** Quota label (e.g. `claude`) for a `quota_reset` deadline; required with that kind only. */
  quotaProvider?: string;
  /**
   * Repeat rule (ui v2). Default `none` for every task, including
   * `quota_reset` ones; a repeating task needs a provider-call body. The
   * first occurrence's id becomes the series id.
   */
  repeat?: RepeatRule;
  /** Claude Code session that enqueued the task, for `claude --resume` (ui v2). Insert-only. */
  originSessionId?: string;
}

/**
 * How a task repeats (ui v2). `daily` / `weekly`: the next deadline is the
 * previous one plus 24 h / 7 days. `quota_reset`: the next quota reset of
 * the series label, minus the configured margin. `none`: a one-off.
 */
export type RepeatRule = "none" | "daily" | "weekly" | "quota_reset";

/** Host that enqueued a task. */
export type TaskOriginHost = "cli" | "mcp" | "openclaw";

/**
 * Who wrote a task's title: `typed` when the caller passed a non-blank
 * title, `derived` when Tidegap cut it from the prompt or the command.
 */
export type TitleSource = "typed" | "derived";

/**
 * How a task's deadline was chosen. `absolute`: the caller gave a time.
 * `quota_reset`: the host resolved "before the weekly quota reset" for a
 * configured provider label; tickers re-resolve it once that reset passes.
 */
export type DeadlineKind = "absolute" | "quota_reset";

/** One turn of a task's message history. */
export interface TaskMessage {
  role: "user" | "assistant";
  content: string;
}

/**
 * Whether an intensity figure is an AVERAGE-emissions signal (the grid's
 * blended intensity across all generation) or a MARGINAL-emissions signal
 * (the emissions rate of the generator that would respond to a change in
 * load — what a marginal-consumption/deferral decision actually moves).
 * Absent means "average", so every pre-WattTime feed is unchanged. Bands
 * are intensity-based and signal-agnostic, so this field never affects
 * classification — it is a pure honesty/disclosure marker.
 */
export type GridSignalType = "average" | "marginal";

export interface GridForecastEntry {
  /** ISO-8601 start of this hour. */
  datetime: string;
  /** Grams CO2-equivalent per kWh — marginal or average, see signalType. */
  carbonIntensityGCo2PerKwh: number;
  /** Convenience: same value classified into a band. */
  band: "very_clean" | "clean" | "average" | "dirty" | "very_dirty";
  /**
   * Optional per-entry signal type (v0.14+). Absent ⇒ "average". Only the
   * WattTime marginal feed sets "marginal"; all other feeds omit it.
   */
  signalType?: GridSignalType;
}

export interface GridForecast {
  region: string;
  source:
    | "electricityMaps"
    | "ukCarbonIntensity"
    | "eia"
    | "entsoe"
    | "wattTime"
    | "mock";
  /** ISO-8601 timestamp when this forecast was generated. */
  generatedAt: string;
  /**
   * How the series was produced (v0.12+): a genuine forward forecast
   * ("forecast"), or recent realised observations tiled onto future
   * hours — a persistence naive-forecast ("persistence"). Feeds that
   * relabel historical data must say so, so downstream surfaces can
   * disclose it.
   */
  kind?: "forecast" | "persistence";
  /**
   * Optional forecast-level signal type (v0.14+): "marginal" when the
   * whole series is a marginal-emissions signal (WattTime co2_moer),
   * absent ⇒ "average" (every other feed). Set redundantly with the
   * per-entry `signalType` so a consumer can read it off either level.
   */
  signalType?: GridSignalType;
  entries: GridForecastEntry[];
}

/**
 * Whether a receipt's grams rest on a token count the run did not report in
 * full (v0.20): "partial" when at least one count or input part was
 * reported, "typical" when none was. `CarbonReceipt.tokenCounts`.
 */
export type TokenCounts = "partial" | "typical";

/**
 * One billed model of a run that used several models (v0.20). An element of
 * `CarbonReceipt.models`, inside the signed payload.
 */
export interface ReceiptModelEntry {
  model: string;
  /**
   * Input tokens the receipt counts: fresh input plus cache writes. Absent
   * when the model did not report it; the grams then use the typical count.
   */
  inputTokens?: number;
  /** Absent when the model did not report it, as `inputTokens`. */
  outputTokens?: number;
  /**
   * This model's grams CO2-equivalent at the dispatch intensity, rounded
   * half up to 0.01 g. Absent when the receipt-side intensity fetch failed.
   */
  carbonGCo2?: number;
  /** Confidence tier of this model's energy coefficients. */
  energySource: "measured" | "estimated" | "fallback";
  /** How this model's energy coefficients were resolved. */
  energyResolution: "exact" | "normalized" | "family-fallback" | "default";
}

export interface CarbonReceipt {
  taskId: string;
  ranAt: string;
  region: string;
  /** Carbon the scheduler projected for the chosen window at schedule
   *  time, in grams CO2-equivalent. */
  estimatedCarbonGCo2: number;
  /** Carbon billed against the grid intensity actually observed at
   *  dispatch time. Equals `estimatedCarbonGCo2` when there was no
   *  separate projection step (immediate / expedited dispatch). */
  actualCarbonGCo2?: number;
  /** Signed percentage drift of actual vs estimated, rounded to 0.1.
   *  Negative means the task ran cleaner than projected. */
  deltaPct?: number;
  provider?: string;
  model?: string;
  /** Wall-clock duration of the dispatched call, in milliseconds. */
  durationMs?: number;
  /** The prompt as stored on the receipt — redacted per ProviderCallSpec.redactInReceipt. */
  prompt?: string;
  /** Total tokens (input + output) reported by the provider, if any. */
  totalTokens?: number;
  /**
   * Grid intensity (gCO2eq/kWh) used to compute the actual side of this
   * receipt (v0.12+). Recorded directly so consumers and `tidegap stats`
   * never back-derive it from grams (which skews per-model receipts).
   */
  intensityGCo2PerKwh?: number;
  /**
   * Which grid feed produced the intensity (v0.12+). "mock" means the
   * number is SYNTHETIC — the feed had no key or errored and fell back
   * to the deterministic curve. Covered by the signature, so a signed
   * receipt can no longer silently attest mock-derived carbon.
   */
  gridSource?: GridForecast["source"];
  /**
   * Signal type of the grid intensity on this receipt (v0.14+):
   * "marginal" when the intensity came from a marginal-emissions feed
   * (WattTime co2_moer), absent ⇒ "average". Covered by the signature so
   * a signed receipt discloses honestly whether its carbon is a marginal
   * or average figure — the two are not interchangeable.
   */
  signalType?: GridSignalType;
  /**
   * Confidence tier of the per-model energy coefficients used (v0.12+):
   * "measured" (open-weight, published measurements), "estimated"
   * (closed models, size-class estimates), "fallback" (unknown model,
   * flat legacy constant).
   */
  energySource?: "measured" | "estimated" | "fallback";
  /**
   * How the per-model energy coefficients were resolved (v0.13+),
   * orthogonal to `energySource`'s confidence tier: "exact" (id matched a
   * table key verbatim), "normalized" (matched after stripping dated /
   * provider / word-order variance), "family-fallback" (unknown id, but a
   * known family's representative coefficients were used), or "default"
   * (fully unrecognized — flat legacy constant). Lets a receipt disclose a
   * family-fallback estimate instead of silently passing it off as exact.
   */
  energyResolution?: "exact" | "normalized" | "family-fallback" | "default";
  /**
   * Ed25519 signature over the canonical JSON encoding of every other
   * field on this receipt. Base64-encoded raw 64-byte signature. v0.11+.
   * Pre-v0.11 receipts (and unsigned-by-config dispatches) leave this
   * undefined; the verifier flags those as "LEGACY-UNSIGNED".
   */
  signature?: string;
  /**
   * Base64-encoded Ed25519 public key (32 bytes) that produced
   * `signature`. Bundled on every signed receipt so any consumer can
   * verify without out-of-band key distribution; the absolute trust
   * anchor is whoever owns `~/.tidegap/signing.key.pub`.
   */
  signerPublicKey?: string;
  /** ISO-8601 timestamp the signature was produced. Helps with replay
   *  defence when a receipt is re-presented out of context. */
  signedAt?: string;
  /**
   * Cross-provider routing provenance (ROADMAP item 1). Present only when
   * the task was scheduled with >= 2 candidates. Records the normalized
   * weights, the full scored candidate list, the chosen `provider:model`,
   * an optional `fallbackFrom` when dispatch fell back off the first pick,
   * and a one-line honest reasoning string. Inside the signed payload —
   * a signed receipt attests exactly which candidates were compared and why
   * the winner was picked. Omitted (undefined) when routing was not used.
   */
  routing?: RoutingDecision;
  /**
   * Claude Code tools the run could use (`[]` = none), as the adapter
   * reported them. Inside the signed payload. Absent for other providers.
   */
  tools?: string[];
  /**
   * Where a claude-code run happened: a fork of the session that queued the
   * task, or a fresh session and why. Inside the signed payload. Absent for
   * other providers and for runs before this field existed.
   */
  session?: RunSession;
  /**
   * Per-model breakdown of a run that used two or more models (v0.20): one
   * entry per billed model, output tokens descending, then model id. The
   * total fields above are then sums over the entries, `model` is the first
   * entry's model, and the energy tiers are the weakest across the entries.
   * Inside the signed payload, like `routing`. Absent for a single-model run,
   * so its receipt and canonical bytes are the same as before.
   */
  models?: ReceiptModelEntry[];
  /**
   * Set when the grams rest on a token count the run did not report in full
   * (v0.20): "partial" when at least one count or input part was reported,
   * "typical" when none was. A count is unreported when it is absent, not a
   * number, negative or not finite, and an input is reported only in part
   * when one of its parts is not a count; the bill then uses the typical
   * count, or the larger of the reported parts and the typical count. Covers
   * every billed count, `models` entries included. Inside the signed
   * payload. Absent when every count was reported, so such a receipt keeps
   * its canonical bytes. A closure (`defer`) receipt has no counts and no
   * field.
   */
  tokenCounts?: TokenCounts;
}

export interface TaskRecord<T = unknown> {
  taskId: string;
  status: TaskStatus;
  enqueuedAt: string;
  scheduledFor?: string;
  completedAt?: string;
  region: string;
  carbonBudgetG?: number;
  result?: T;
  error?: string;
  receipt?: CarbonReceipt;
  /** "scored" if the receipt was computed from the forecast entry the
   *  scheduler used to choose the window; "current" if the task was
   *  dispatched immediately and the receipt used a freshly-fetched
   *  intensity; "expedited" if the caller explicitly asked the
   *  scheduler to skip its chosen window (via `expediteTask`).
   */
  intensitySource?: "scored" | "current" | "expedited";
  /**
   * JSON-serializable task body. v0.4 introduces persistent provider-call
   * task bodies so the cron-tick CLI can dispatch a queued task even after
   * the enqueuing process has exited. Set on the record when the task was
   * enqueued via `Scheduler.enqueueProviderCall`. Closure-based tasks
   * (`Scheduler.defer` / `enqueue`) do not populate this field.
   */
  bodyJson?: string;
  /**
   * Carbon the scheduler projected for the chosen window when the task
   * was scheduled, in grams CO2-equivalent. Recorded by
   * `scheduleProviderCall` so the dispatcher can compute the actual-vs-
   * estimated delta on the receipt. Absent for immediately-dispatched
   * tasks, which have no projection step.
   */
  estimatedCarbonGCo2?: number;
  /**
   * Normalized ISO deadline captured at enqueue (v0.12+). Persisted so
   * dispatch-time decisions (Batch API eligibility) can be made against
   * the real deadline instead of the scheduled_for proxy.
   */
  deadline?: string;
  /**
   * Provider batch id when the task was routed through a Batch API
   * (v0.12+). Set when status transitions to "submitted"; `tick()`
   * polls this batch until results arrive.
   */
  batchId?: string;
  /**
   * Cross-provider routing decision (ROADMAP item 1), computed and
   * persisted at schedule time when the task was enqueued with >= 2
   * candidates. Carries the scored candidate list, normalized weights and
   * chosen `provider:model`; folded into the signed receipt at completion.
   * Absent when routing was not used.
   */
  routingDecision?: RoutingDecision;
  /** Short title, stored redacted at enqueue (v0.17). Insert-only. */
  title?: string;
  /**
   * Who wrote `title`, stored at insert. Insert-only. A read returns the
   * stored value as it is: undefined for a row an older version wrote,
   * and any value it does not know as that string. A reader that must not
   * show prompt text treats everything but `typed` as `derived`.
   */
  titleSource?: TitleSource;
  /** Host that enqueued the task (v0.17). Insert-only. */
  originHost?: TaskOriginHost;
  /** Working directory at enqueue, when known (v0.17). Insert-only. */
  originCwd?: string;
  /**
   * When a surface first showed the finished task (v0.17). Written only by
   * `TaskStore.markRead` / `markUnread`; never by `upsert`.
   */
  readAt?: string;
  /** Parent task in a reply chain (v0.17). Insert-only. */
  parentTaskId?: string;
  /** Deadline kind (v0.17); a legacy row with no kind reads as `absolute`. */
  deadlineKind?: DeadlineKind;
  /** Quota label for a `quota_reset` deadline (v0.17). */
  quotaProvider?: string;
  /** Series this occurrence belongs to: the first occurrence's id (ui v2). Insert-only. */
  seriesId?: string;
  /** Repeat rule (ui v2); absent reads as `none`. Changed only by `TaskStore.transitionIf`. */
  repeat?: RepeatRule;
  /** Claude Code session id of the enqueuing conversation (ui v2). Insert-only. */
  originSessionId?: string;
  /**
   * Earliest dispatch time (ui v2): set by a pinned reschedule (exact time or
   * a day) and by a series successor. The window picker ignores forecast
   * hours before it, and the batch sweep leaves the row alone until it passes.
   */
  notBefore?: string;
  /**
   * The job this row is an occurrence of (floating recurring jobs). Written
   * once at insert by the job sweep; never by `upsert` or `transitionIf`.
   */
  jobId?: string;
}

/**
 * The providers a task can be dispatched through. `anthropic` and `openai`
 * are batch-capable (Batch APIs); `gemini` and `ollama` are sync-only (see
 * their adapters for why). `claude-code` is sync-only too: the `tidegap`
 * CLI host runs it through the local Claude Code login, and core ships no
 * adapter for it. `command` is the shell step of a command job: only the
 * job sweep writes such rows, `enqueueProviderCall` rejects it, and only the
 * CLI tick builds its adapter. Adding a value here is backward-compatible —
 * existing callers keep working.
 */
export type ProviderName = "anthropic" | "openai" | "gemini" | "ollama" | "claude-code" | "command";

/**
 * JSON-serializable provider-call body. Persisted in the SQLite ledger as
 * `body_json`. The cron-tick CLI rehydrates this struct and dispatches it
 * against the matching provider adapter, so a task survives the
 * enqueuing process going away.
 */
export interface ProviderCallSpec {
  type: "provider_call";
  provider: ProviderName;
  model: string;
  prompt: string;
  systemPrompt?: string;
  maxTokens?: number;
  temperature?: number;
  /** If true, route through Batch API when deadline > 24h out. Default true. */
  preferBatch?: boolean;
  /** Written with `preferBatch: false` by a tick whose batch submit failed: its next run is direct; a retry, its series and its replies still may batch. */
  batchFailed?: true;
  /**
   * Optional file path. When set, the dispatcher writes
   * `{ taskId, result, receipt }` as JSON to this path after a
   * successful dispatch. Useful when the caller wants to drop the
   * result into an inbox or trigger a file-watcher rather than poll
   * `check_queue_status`.
   */
  outputPath?: string;
  /**
   * Optional list of regex patterns that the dispatcher redacts from
   * the prompt before storing it on the receipt. Default behavior
   * (when this field is omitted) redacts strings that look like API
   * keys (`sk-...`, `ak_...`, OAuth bearer tokens). Pass `[]` to
   * disable redaction entirely. The receipt's `prompt` field is
   * always the redacted version; the dispatched call uses the
   * original. A pattern is JavaScript regex syntax with no flags; one
   * that does not compile, or that opens a `(?` group other than `(?:`,
   * `(?=`, `(?!`, a lookbehind or a named group (so no `(?i)`), is skipped.
   * The Python core skips a pattern that `re` cannot compile, such as a
   * lookbehind of variable width, where this core applies it.
   */
  redactInReceipt?: string[];
  /**
   * Cross-provider routing candidates (ROADMAP item 1). When >= 2 entries
   * are present the scheduler scores them at the chosen dispatch window and
   * overwrites `provider`/`model` with the winner before persisting; the
   * decision is recorded on the task's `routingDecision` and folded into the
   * signed receipt. Absent / single-entry ⇒ the spec's own provider/model is
   * used unchanged.
   */
  candidates?: string[];
  /** Optional routing weights; see {@link DeferOptions.routeWeights}. */
  routeWeights?: Partial<RouteWeights>;
  /**
   * Prior conversation turns, oldest first (v0.17). The current user turn
   * stays in `prompt`; the assistant reply is the task's result text.
   * Redacted with `prompt` at terminal transitions.
   */
  messages?: TaskMessage[];
  /**
   * Claude Code tools for a `claude-code` run: names from
   * `CLAUDE_CODE_TOOL_ALLOWLIST`, `[]` = none. Absent means the host's
   * default (`TIDEGAP_CLAUDE_TOOLS`, else WebSearch and WebFetch).
   * Rejected at enqueue when a name is not on the allowlist.
   */
  tools?: string[];
  /**
   * The agent session that queued the task, beyond the ledger's
   * `origin_session_id` and `origin_cwd` columns (no migration, KTD4).
   * Absent when no agent session was found.
   */
  origin?: ProviderCallOrigin;
  /**
   * The shell step of a `provider: "command"` row: a command job occurrence,
   * or a one-off task queued by `tidegap queue add --runner command`
   * (`origin: "cli"`, no job id). The command adapter runs nothing else.
   */
  command?: { run: string; cwd?: string; secrets: string[]; origin?: "cli" };
  /**
   * The work shape a session handed off (no migration: unknown body keys
   * survive both cores): the folder a `claude-code` run works in, its tool
   * profile, and the new file Tidegap writes the result text to. Checked at
   * enqueue and again before the run and the write (`handoff.ts`).
   */
  handoff?: HandoffSpec;
  /** The tool-less summarize call after a command step, when the job has one. */
  summarize?: { provider: ProviderName; model?: string };
  /**
   * On a run of a job bound to a session: its wake rule and the session.
   * Never `origin`, the adapter's fork input: a job run never forks a session.
   */
  jobWake?: { on: "failures" | "match"; session: string };
  /**
   * Per-run caps: a job occurrence's, or the time limits a one-off task
   * was queued with (only the keys the caller set, with `capsVersion`).
   */
  caps?: Partial<JobCaps>;
}

/** The Python package's names for body keys this core writes in camelCase (its `ProviderCallSpec.to_dict`). */
const PYTHON_BODY_KEYS = {
  system_prompt: "systemPrompt",
  max_tokens: "maxTokens",
  prefer_batch: "preferBatch",
  output_path: "outputPath",
  redact_in_receipt: "redactInReceipt",
  route_weights: "routeWeights",
} as const;

/**
 * A stored task body in this core's key names, whichever core wrote it. A
 * `null` value is an absent key. When a key has both names, the Python name
 * wins (Python `normalize_body` too), but either name's Batch opt-out holds
 * and both redaction lists apply. Undefined when the body is not a JSON
 * object; throws when it is not JSON. Every read of a body's keys goes
 * through here.
 */
export function parseBody(bodyJson: string | null | undefined): Partial<ProviderCallSpec> | undefined {
  const raw: unknown = JSON.parse(bodyJson ?? "null");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  // fromEntries: a `__proto__` key stays a plain key, never the prototype.
  const spec: Record<string, unknown> = Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== null));
  for (const [py, ts] of Object.entries(PYTHON_BODY_KEYS)) {
    const both = [spec[py], spec[ts]];
    delete spec[py];
    const value =
      py === "prefer_batch" && both.includes(false) ? false
      : py === "redact_in_receipt" && both.every(Array.isArray) ? both.flat()
      : (both[0] ?? both[1]);
    if (value !== undefined) spec[ts] = value;
  }
  return spec as Partial<ProviderCallSpec>;
}

/** {@link ProviderCallSpec.origin}. */
export interface ProviderCallOrigin {
  /** The agent whose session queued the task. */
  agent: "claude-code" | "codex";
  /** The session transcript, when the agent reported it. */
  transcriptPath?: string;
  /**
   * How the session was found: `arg` (the tool call named it), `hook` (the
   * plugin's capture file), `env` (the MCP server's environment).
   */
  via: "arg" | "hook" | "env";
}

/** Per-task outcome returned by `Scheduler.tick`. */
export interface TickResultEntry {
  taskId: string;
  /**
   * "submitted" (v0.12): the task was routed to a provider Batch API in
   * this tick and is now awaiting results — a later tick will poll it to
   * "completed" or "failed". "completed"/"failed" are terminal.
   * "deferred": the provider asked to wait (a usage limit); the task is
   * `scheduled` again with `notBefore = retryAt`.
   * "retrying": the run failed and the retry policy queued another attempt;
   * the task is `scheduled` again with `notBefore = retryAt`. Not terminal.
   */
  status: "completed" | "failed" | "submitted" | "deferred" | "retrying";
  error?: string;
  /** ISO-8601 earliest start of the next attempt of a `deferred` or `retrying` entry. */
  retryAt?: string;
  /** The row moved on before this outcome could be stored: the task's state is not this run's, and no message goes out for it. */
  dropped?: true;
}

/** Aggregate result of one call to `Scheduler.tick`. */
export interface TickResult {
  inspected: number;
  dispatched: number;
  failed: number;
  results: TickResultEntry[];
  /**
   * v0.12 Batch API counters. `batchSubmitted` = tasks routed to a Batch
   * API this tick (scheduled → submitted). `batchPolled` = "submitted"
   * rows this tick observed as still in progress (stayed submitted).
   * Batch tasks that completed/failed on poll are counted in
   * `dispatched`/`failed` like any other terminal transition.
   */
  batchSubmitted: number;
  batchPolled: number;
  /** Tasks a provider deferred this tick (back to `scheduled` with a `notBefore`). */
  deferred: number;
  /** Tasks whose run failed and that the retry policy queued again this tick (back to `scheduled` with a `notBefore`). */
  retrying: number;
}

/** Function the user hands to `defer`. */
export type DeferrableTask<T> = () => Promise<T> | T;

/** Source of carbon-intensity data for a region. */
export interface GridFeed {
  readonly source: GridForecast["source"];
  fetchForecast(region: string, hours: number): Promise<GridForecast>;
}

/**
 * Input shape for `recommendWindow` — the planning endpoint that returns
 * the optimal execution time for a task without scheduling it.
 *
 * Unlike `DeferOptions`, `region` is **required** on the public surface:
 * `recommend_window` is intended to be called from an agent that is making
 * an explicit, deliberate planning decision and should always be clear about
 * which grid it is reasoning over.
 */
export interface RecommendOptions {
  /** ISO-8601 deadline; must parse and be in the future. */
  deadline: string | Date;
  /** Electricity Maps zone code (e.g. "US-CAL-CISO"). Required. */
  region: string;
  /**
   * Optional hard cap on grams CO2-equivalent for this task. Forecast entries
   * above the budget are dropped *before* the cheapest window is selected.
   * Throws `CarbonBudgetExceededError` if no window inside the deadline meets
   * the budget.
   */
  carbonBudgetG?: number;
  /**
   * Optional vendor model name (e.g. "claude-sonnet-5", "gpt-6-sol"). Used
   * purely for shaping the `reasoning` string when Batch API is applicable
   * (deadline > 24h out). Does not affect the chosen window.
   */
  model?: string;
  /**
   * Cross-provider routing candidates (ROADMAP item 1). With >= 2
   * `"provider:model"` entries `recommend_window` returns a `routingPreview`
   * — the scored candidate list + provisional pick at the previewed window's
   * intensity (non-binding; the real decision is made at schedule time).
   * Absent / single-entry ⇒ no preview.
   */
  candidates?: string[];
  /** Optional routing weights; see {@link DeferOptions.routeWeights}. */
  routeWeights?: Partial<RouteWeights>;
  /**
   * Prior conversation turns, oldest first (v0.17). The current user turn
   * stays in `prompt`; the assistant reply is the task's result text.
   * Redacted with `prompt` at terminal transitions.
   */
  messages?: TaskMessage[];
}

/**
 * One non-chosen-but-still-clean alternative returned by `recommendWindow`.
 * Identical fields to the top-level result minus `alternatives` + `reasoning`.
 */
export interface RecommendAlternative {
  scheduledFor: string;
  intensityGCo2PerKwh: number;
  band: GridForecastEntry["band"];
  estimatedCarbonGCo2: number;
  estimatedSavingsVsNowPct: number;
}

/**
 * Output of `recommendWindow`. Field names are canonical camelCase on the TS
 * surface; the MCP server emits the snake_case variant in its text payload.
 */
export interface RecommendResult {
  /** Recommended window start, ISO-8601. */
  scheduledFor: string;
  /** Grid intensity at the chosen window, from the forecast entry. */
  intensityGCo2PerKwh: number;
  /** Band classification of the chosen window. */
  band: GridForecastEntry["band"];
  /** Estimated grams CO2e for one task at the chosen window, rounded to 0.1. */
  estimatedCarbonGCo2: number;
  /** Integer % savings vs running right now (forecast entry[0]). */
  estimatedSavingsVsNowPct: number;
  /** True if deadline is more than 24h from now (Batch API window). */
  batchEligible: boolean;
  /** Top 3 next-cheapest in-deadline windows after the chosen one. */
  alternatives: RecommendAlternative[];
  /** Human-readable one-line explanation for an LLM caller. */
  reasoning: string;
  /**
   * Which grid feed produced the forecast this plan was scored against
   * (v0.12+). "mock" means the recommendation is based on SYNTHETIC
   * data — surface this to the caller.
   */
  gridSource?: GridForecast["source"];
  /**
   * Signal type of the forecast this plan was scored against (v0.14+):
   * "marginal" (WattTime co2_moer) or absent ⇒ "average". The `reasoning`
   * string discloses it in prose; this field exposes it structurally.
   */
  signalType?: GridSignalType;
  /**
   * Non-binding cross-provider routing preview (ROADMAP item 1). Present only
   * when >= 2 `candidates` were supplied: the scored candidate list +
   * provisional pick at THIS previewed window's intensity. The binding
   * decision is made at schedule time and may differ if the forecast shifts.
   * Absent when routing was not requested.
   */
  routingPreview?: RoutingPreview;
}

/** A weekday of a `weekly` job. */
export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

/**
 * How often a job runs. `daily` and `hours` without a window are anchored on
 * the last run; `weekdays`, `weekly` and any windowed cadence are anchored on
 * the calendar (local days in the job's zone).
 */
export type JobCadence =
  | { kind: "daily" }
  | { kind: "weekdays" }
  /** At least one day. */
  | { kind: "weekly"; days: Weekday[] }
  /** `every` is 2 to 168 hours. */
  | { kind: "hours"; every: number };

/** Local wall-clock window, `HH:MM`. `end <= start` crosses midnight. */
export interface JobWindow {
  start: string;
  end: string;
}

/** Tools of a prompt job: `files` = Read, Grep, Glob; `web` = WebSearch, WebFetch. */
export type JobTools = "none" | "files" | "web";

/** What one occurrence of a job runs. */
export type JobTemplate =
  | { runner: "prompt"; prompt: string; provider: ProviderName; model?: string; cwd?: string; tools: JobTools }
  | {
      runner: "command";
      command: string;
      cwd?: string;
      /** Names of job secrets the command receives in its environment. */
      secrets: string[];
      summarize?: { prompt: string; provider: ProviderName; model?: string };
    };

/**
 * Per-run caps of a job. The two time limits, retries and the retry delay
 * are stored only when the caller set them (ms, or `"none"` for no time
 * limit; retries 0 to 10); unset, the run gets the setting or the built-in
 * default when it starts (`run-limits.ts`).
 */
export interface JobCaps {
  commandTimeoutMs?: number | "none";
  llmTimeoutMs?: number | "none";
  /** Automatic retries of a failed run, 0 to 10. */
  retries?: number;
  /** The wait before the first retry, in ms; each later retry waits twice the one before. */
  retryDelayMs?: number;
  maxBudgetUsd: number;
  outputCapBytes: number;
  summarizeInputCapBytes: number;
  /**
   * `2` on caps that hold only the time limits a caller set. On caps without
   * it, a stored time limit equal to the old default counts as unset.
   */
  capsVersion?: number;
}

/** The budget and output caps a job gets when it names none; the time limits come from the run-limits registry. */
export const DEFAULT_JOB_CAPS: Readonly<JobCaps> = Object.freeze({
  maxBudgetUsd: 1,
  outputCapBytes: 10 * 1024 * 1024,
  summarizeInputCapBytes: 200 * 1024,
});

/** Which runs of a job notify: every run, failures only, or the digest only. */
export type JobNotify = "every_run" | "failures" | "summary";

/** `ended`: the job reached its end date or ran its runs; it keeps its history and only `remove` applies. */
export type JobStatus = "active" | "paused" | "removed" | "ended";

/** Why a job ended: its `until` bound passed, or its runs are done. */
export type JobEndReason = "until" | "count";

/**
 * The wake rule of a job bound to a Claude Code session: wake it on a run
 * whose slot failed for good (`failures`), or on a completed run whose
 * result text matches `pattern` (`match`; a JavaScript regular expression
 * with the `m` flag). `boundAt` is when the session bound the job.
 */
export interface JobWake {
  on: "failures" | "match";
  pattern?: string;
  boundAt: string;
}

/** Why a run of a bound job is a session notice. */
export type JobNoticeReason = "failed" | "matched" | "ended";

/**
 * Outcome of a job's last run: `ok` (completed) or `failed`. `skipped` is
 * read from rows written before a cancelled occurrence stopped counting as
 * the last run; the sweep no longer writes it.
 */
export type JobOutcome = "ok" | "failed" | "skipped";

/** One row of the `jobs` table. */
export interface JobRecord {
  /** `job-` + 8 hex characters. */
  jobId: string;
  title: string;
  /**
   * Who wrote `title`: `typed` when the caller passed it or an edit changed
   * it, `derived` when the core cut it from the prompt. Undefined for a job
   * an older version wrote. Each run copies it.
   */
  titleSource?: TitleSource;
  status: JobStatus;
  cadence: JobCadence;
  window?: JobWindow;
  /** IANA zone the cadence and window are read in. */
  timeZone: string;
  template: JobTemplate;
  caps: JobCaps;
  notify: JobNotify;
  /** `page`, `cli`, `mcp` or `openclaw`. */
  originHost?: string;
  originCwd?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
  /** Compare-and-set guard; every write adds one. */
  revision: number;
  /** Sequence number of the next occurrence id (`<job_id>~<seq>`). */
  nextSeq: number;
  /** The one live occurrence the sweep tracks. */
  pendingTaskId?: string;
  /**
   * The extra run that run now added (`<job_id>~<seq>x`, its retries
   * `<job_id>~<seq>xr`, `...xr2`), live or finished and not yet recorded.
   * It runs beside the planned occurrence and does not move it.
   */
  extraTaskId?: string;
  /** The last occurrence that ran (completed or failed), a regular one or an extra run; never a cancelled one. */
  lastTaskId?: string;
  /** When the last regular occurrence started: the anchor of the next one. An extra run does not move it. */
  lastRunStartedAt?: string;
  /** Outcome of {@link lastTaskId}. */
  lastOutcome?: JobOutcome;
  consecutiveFailures: number;
  /** The retries the current slot used, 0 to the job's retries (`retry_used`; a row from before held 0 or 1). */
  retryUsed: number;
  /** `manual`, `auto: <first error line>` or `corrupt template`. */
  pauseReason?: string;
  pausedAt?: string;
  pauseNotifiedAt?: string;
  /**
   * The end date as given: `YYYY-MM-DD` (the last local day in the job's
   * zone on which a slot may start) or an ISO instant (a slot must start
   * before it).
   */
  until?: string;
  /** Runs left before the job ends; a slot that ends for good takes one off. */
  runsLeft?: number;
  endedAt?: string;
  endReason?: JobEndReason;
  /** When the final notice of an ended job was claimed. */
  endNotifiedAt?: string;
  /** The wake rule; the job is bound only when this and {@link originSessionId} are both set. */
  wake?: JobWake;
  /** The Claude Code session the job wakes. */
  originSessionId?: string;
}

/** Next occurrence of a job: run no earlier than `earliest`, finish by `deadline`. */
export interface Occurrence {
  earliest: string;
  deadline: string;
  anchor: "run" | "calendar";
}
