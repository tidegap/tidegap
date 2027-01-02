/**
 * Provider adapter interface.
 *
 * Adapters wrap a vendor SDK (Anthropic, OpenAI, etc.) and expose two
 * uniform entry points:
 *
 *   - dispatch(): single synchronous-ish LLM call, returns when complete.
 *     The scheduler waits until the chosen carbon window, then calls this.
 *
 *   - dispatchBatch(): submit N prompts via the vendor's Batch API
 *     (Anthropic Message Batches, OpenAI Batch Files). Returns a handle.
 *     50% cheaper, up-to-24h SLA. The scheduler routes deadline > 24h
 *     tasks here automatically (status "submitted"), then polls
 *     retrieveBatch() from tick() until results land (status "completed").
 *
 *   - retrieveBatch(): poll a submitted batch by id; returns status and,
 *     when completed, the parsed per-request results (text + usage).
 *
 * Adapter modules import the vendor SDK lazily so the package can be
 * installed without forcing both SDK dependencies on every consumer.
 */

import type { SkippedAttachment, StoredAttachment } from "../history.js";
import { isPermanentStatus } from "../run-limits.js";
import type { RunStep } from "../run-register.js";
import type { RunSession } from "../run-session.js";
import type { JobCaps, ProviderCallSpec, TaskMessage } from "../types.js";

/** The agent session a task came from (KTD13). Only `claude-code` runs receive it. */
export interface DispatchOrigin {
  sessionId: string;
  /** The session's project directory. */
  cwd: string;
  agent: "claude-code" | "codex";
  transcriptPath?: string;
}

export interface DispatchOptions {
  /** Sampling temperature; vendor-specific defaults if omitted. */
  temperature?: number;
  /** Max tokens to generate. */
  maxTokens?: number;
  /** Optional system prompt. */
  system?: string;
  /** Free-form metadata forwarded to the provider request (e.g. the
   *  Anthropic `metadata` field). Not recorded on the carbon receipt. */
  metadata?: Record<string, string>;
  /**
   * Prior conversation turns, oldest first (ui v2 reply). Sent before the
   * current prompt; Gemini maps `assistant` to its `model` role. Absent or
   * empty means a single-turn request, exactly as before.
   */
  messages?: TaskMessage[];
  /**
   * Claude Code tool names for a `claude-code` run (`[]` = none). Absent
   * means the adapter's default. Other adapters ignore it.
   */
  tools?: string[];
  /**
   * The session that queued the task, for a run that resumes a copy of it.
   * The scheduler passes it to `claude-code` tasks only.
   */
  origin?: DispatchOrigin;
  /**
   * The LLM time limit of this call in ms, or `"none"` for no limit (the
   * scheduler resolves it when the run starts). Absent, the adapter applies
   * its own default. For the `command` adapter it is the summarize step's
   * limit.
   */
  timeoutMs?: number | "none";
  /** The command time limit of the shell step in ms, or `"none"` (`command` adapter only). */
  commandTimeoutMs?: number | "none";
  /**
   * Aborted when the task is cancelled while it runs (the scheduler checks
   * the row's status while it holds the run). The `command` and
   * `claude-code` adapters stop the process group as at their time limit;
   * the API adapters abort the request. The dispatch then rejects.
   */
  signal?: AbortSignal;
  /**
   * Per-call budget in USD (a job's `maxBudgetUsd`). `claude-code` passes it
   * as `--max-budget-usd`; API adapters cap `maxTokens` with it and refuse a
   * call whose input alone costs more (KTD8).
   */
  maxBudgetUsd?: number;
  /**
   * Working directory of a job occurrence (KTD8). `claude-code` runs fresh
   * there, never as a fork of a session; `~` is the home folder.
   */
  cwd?: string;
  /** The job the occurrence belongs to; the `command` adapter refuses a call without one. */
  jobId?: string;
  /** The task of a `command` row, so the adapter can store the run's attachments under it (the scheduler sets it). */
  taskId?: string;
  /** The shell step of a command job occurrence (`command` adapter only). */
  command?: ProviderCallSpec["command"];
  /** The tool-less summarize step after the shell step (`command` adapter only). */
  summarize?: ProviderCallSpec["summarize"];
  /** The job's output and budget caps (`command` adapter only; other adapters get `timeoutMs` and `maxBudgetUsd`). */
  caps?: Partial<JobCaps>;
  /**
   * A line the run printed while it runs, already scrubbed of secrets (the
   * `command` adapter calls it). The scheduler records it as a `progress`
   * event within the core caps; an adapter that has no output to report
   * never calls it.
   */
  onProgress?: (line: string) => void;
  /**
   * The run's output ended (the `command` adapter calls it when its shell
   * step ends, before a summarize step): nothing more is recorded, and a
   * line still waiting for its slot is dropped.
   */
  onProgressEnd?: () => void;
  /**
   * Writes a step of the run to the ledger's run register. An adapter that
   * starts a child calls it with the child before that child may act, and
   * waits: only `true` lets the child go on. `false` means the task left
   * this run (a cancel), a rejection that the step was not written; the
   * child then ends without having done anything. The `command` adapter
   * also calls it between its command and its summarize step. Absent when
   * no locked tick holds the run.
   */
  recordStep?: (step: RunStep) => Promise<boolean>;
}

/**
 * Extra keys for the occurrence's `completed` or `failed` event (KTD7):
 * the steps that ran, which cap stopped the run, whether output was cut.
 * Never in the signed receipt.
 */
export interface RunDetails {
  /** Steps of the run, in order: `command`, `prompt`. */
  steps?: string[];
  /** The cap that stopped the run: `command_timeout`, `llm_timeout`, `budget`, `output_limit`. */
  stopped_by?: "command_timeout" | "llm_timeout" | "budget" | "output_limit";
  /** True when the command output went over `outputCapBytes` and the rest was dropped. */
  truncated?: boolean;
}

/** Prior turns followed by the current prompt as the last user turn. */
export function conversation(
  prompt: string,
  options: Pick<DispatchOptions, "messages"> = {},
): TaskMessage[] {
  return [...(options.messages ?? []), { role: "user", content: prompt }];
}

/**
 * The tokens one model used in a run (KTD9). `inputTokens` counts fresh
 * input plus cache writes; cache reads are not counted. A count the model
 * did not report is absent: the bill then uses the typical count, as on the
 * single-model path (`billModelUsage`).
 */
export interface ModelUsage {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Set only when `inputTokens` is absent because one input part was not a
   * count: the sum of the parts that were counts. The bill charges the input
   * at the larger of this and the typical input count, and the receipt
   * leaves the input out. Adapter-to-core input only, never on a receipt.
   */
  partialInputTokens?: number;
}

export interface DispatchResult {
  /** The model's text reply, concatenated across content blocks. */
  text: string;
  /** Token usage as reported by the provider. Fields may be missing. */
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    /** As `ModelUsage.partialInputTokens`, for the single-model path. */
    partialInputTokens?: number;
  };
  /** Vendor identifier we used (e.g. "claude-sonnet-5", "gpt-6-sol"). */
  model: string;
  /**
   * The tokens of each model the run used (KTD9). With two or more billed
   * entries the scheduler bills each model with its own coefficients and
   * writes the breakdown to the receipt; otherwise it bills `usage` under
   * `model`, as before.
   */
  modelUsage?: ModelUsage[];
  /** Vendor name: "anthropic" | "openai" | "..." */
  provider: string;
  /** Raw vendor response object. Inspect at your own risk. */
  raw: unknown;
  /**
   * Why the model stopped, as the provider reported it (Anthropic
   * `stop_reason`: "end_turn", "max_tokens", ...). A "max_tokens" value
   * means `text` is truncated. Absent when the provider does not report one.
   */
  stopReason?: string;
  /** Tools the run could use (claude-code only). Recorded on the receipt. */
  tools?: string[];
  /** Where the run happened: a fork of the origin session or a fresh one (claude-code only). Recorded on the receipt. */
  session?: RunSession;
  /** Extra keys for the `completed` event; not on the receipt. */
  details?: RunDetails;
  /**
   * A command job's summary: the trimmed reply of its summarize step, for
   * the person who reads the notice. `text` stays the command's output.
   */
  summary?: string;
  /** Why a command job's summarize step gave no summary; the run still completed with its output. */
  summaryError?: string;
  /** The files a command run wrote into `TIDEGAP_ATTACH_DIR` that were kept, in order; absent when it wrote none. */
  attachments?: StoredAttachment[];
  /** The files it wrote that were not kept, each with the reason. */
  attachmentsSkipped?: SkippedAttachment[];
}

/**
 * An error the call must not resend at once (`retryWithBackoff`): the call
 * may have done work (a shell step that ran), or resending cannot help (a
 * budget the input alone exceeds). `details` go on the `failed` event.
 * `permanent` is for the retry policy of the task: a retry cannot fix it (a
 * refusal, missing setup, a request the provider rejects), so the task
 * fails at once instead of trying again later.
 */
export class NonRetryableError extends Error {
  readonly nonRetryable = true;
  readonly details?: RunDetails;
  readonly permanent: boolean;
  /** Set when a tick's stop ended the run (`run`) or its Batch submit (`batch_submit`); `classifyFailure` reads it. */
  readonly interrupted?: "run" | "batch_submit";

  constructor(message: string, details?: RunDetails, opts: { permanent?: boolean; interrupted?: "run" | "batch_submit" } = {}) {
    super(message);
    this.name = "NonRetryableError";
    if (details) this.details = details;
    this.permanent = opts.permanent === true;
    if (opts.interrupted) this.interrupted = opts.interrupted;
  }
}

/** A {@link NonRetryableError} that a retry of the task cannot fix: missing setup, a refusal, a rejected request. */
export function permanentError(message: string, details?: RunDetails): NonRetryableError {
  return new NonRetryableError(message, details, { permanent: true });
}

/**
 * The error of an HTTP answer that is not OK, for an adapter that calls
 * `fetch` itself: a request the provider rejects ({@link isPermanentStatus})
 * is permanent; anything else is a plain error, which the retry policy reads
 * as transient. No status rides on it, so the call is not resent at once.
 */
export function httpError(message: string, status: number): Error {
  return isPermanentStatus(status) ? permanentError(message) : new Error(message);
}

/**
 * Thrown when the provider declined the request (Anthropic
 * `stop_reason: "refusal"`). The call returned HTTP 200, but its content
 * is not an answer, so it must not be recorded as a completed task.
 * Carries no HTTP status, so the scheduler does not resend it, and it is
 * permanent: a later attempt would be declined too.
 */
export class ProviderRefusalError extends Error {
  readonly permanent = true;
  readonly provider: string;
  readonly model: string;
  /** Refusal category from `stop_details.category` ("cyber", "bio", ...), or null. */
  readonly category: string | null;

  constructor(provider: string, model: string, category: string | null) {
    super(
      `${provider} refused the request for ${model}` +
        (category ? ` (category: ${category})` : ""),
    );
    this.name = "ProviderRefusalError";
    this.provider = provider;
    this.model = model;
    this.category = category;
  }
}

export interface BatchHandle {
  /** Vendor batch identifier. Use the vendor SDK to poll for completion. */
  batchId: string;
  /** Vendor name, mirrors DispatchResult.provider. */
  provider: string;
  /** Number of prompts in this batch. */
  size: number;
}

/** How the scheduler bounds a {@link ProviderAdapter.retrieveBatch} call. */
export interface BatchRetrieveOptions {
  /** Aborted when the scheduler stops waiting. */
  signal?: AbortSignal;
  /** Call it when the batch has ended and the download of its results starts: that step has its own, longer limit. */
  onDownload?: () => void;
}

/**
 * Result of polling a submitted batch via {@link ProviderAdapter.retrieveBatch}.
 *
 * The scheduler only ever submits single-prompt batches, so `results`
 * carries at most one entry; the scheduler takes `results[0]`.
 */
export interface BatchRetrieveResult {
  /**
   * Batch lifecycle:
   *   - "in_progress": still running; poll again later.
   *   - "completed":   results are available in `results`.
   *   - "failed":      the batch itself errored (not per-request).
   *   - "expired":     the batch exceeded its SLA without completing.
   */
  status: "in_progress" | "completed" | "failed" | "expired";
  /** Per-request results, present when status === "completed". */
  results?: Array<{
    text: string;
    model?: string;
    /** Provider stop reason for this request; "max_tokens" means truncated. */
    stopReason?: string;
    usage?: {
      inputTokens?: number;
      outputTokens?: number;
      totalTokens?: number;
    };
  }>;
  /** Human-readable error when status is "failed" / "expired". */
  error?: string;
}

export interface ProviderAdapter {
  /** Vendor name, lowercase, no spaces. */
  readonly provider: string;
  /** True if a usable client could be constructed (API key present etc.). */
  readonly ready: boolean;

  /** Run one prompt; resolve when the model finishes. */
  dispatch(
    model: string,
    prompt: string,
    options?: DispatchOptions,
  ): Promise<DispatchResult>;

  /**
   * Submit a batch of prompts; resolves once the batch is registered.
   *
   * Optional: a provider whose Batch API does not map cleanly onto this
   * submit → poll → results contract (e.g. Gemini, whose Developer-API
   * batch mode is a long-running operation keyed by an operation name and
   * whose Vertex batch path requires GCS/BigQuery I/O), or a local provider
   * with no batch API at all (Ollama), simply omits this method. The
   * scheduler submits a batch only through an adapter that also has
   * {@link retrieveBatch}, and keeps the others on the sync path.
   */
  dispatchBatch?(
    model: string,
    prompts: string[],
    options?: DispatchOptions,
  ): Promise<BatchHandle>;

  /**
   * Poll a submitted batch by id. Returns the batch's current status and,
   * when completed, the parsed per-request results (text + usage). The
   * scheduler calls this from `tick()` on every "submitted" task until it
   * observes a terminal status. Optional: without it the scheduler submits
   * no batch through this adapter (a batch it cannot poll never completes).
   */
  retrieveBatch?(batchId: string, options?: BatchRetrieveOptions): Promise<BatchRetrieveResult>;
}
