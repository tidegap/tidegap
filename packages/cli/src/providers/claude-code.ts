/**
 * Claude Code provider adapter.
 *
 * Runs the local `claude` CLI headless (`claude -p`) under the user's Claude
 * Code subscription login, so a task needs no API key. It lives in the CLI
 * host, not in `@tidegap/core`: core stays free of process spawning (see
 * `notify.ts`), and `tidegap tick` is the only host that runs it.
 *
 * Isolation: the prompt goes on stdin (never argv), the built-in tools are
 * cut to a read-only set (`--tools` and `--allowedTools` name the same
 * allowlisted tools, default WebSearch and WebFetch; `--permission-mode
 * dontAsk` denies the rest), the user's CLAUDE.md, skills, plugins, hooks and
 * MCP servers are off (`--safe-mode`, `--strict-mcp-config`), and the run
 * happens in a fresh temp directory that is removed afterwards. The child
 * leads its own process group, so the timeout stops anything it started,
 * and this process's exit sends that group SIGKILL (a forced daemon stop).
 * A cancel of the task while it runs (the dispatch `signal`) stops the
 * group as the timeout does.
 *
 * Origin session (KTD6-KTD11): a task queued from a Claude Code session
 * runs in a copy of it (`--resume <id> --fork-session`) in the session's
 * project directory, with read-only file tools pre-approved there only. A
 * task with web tools, a session that is gone or too large, or
 * `TIDEGAP_RESUME=off` runs fresh, with a short header built from the task.
 * A task that names another folder than its session's runs fresh in that
 * folder, with the header, file tools scoped to it (reason `other-cwd`).
 * The fork persists, so `claude --resume <fork id>` opens it; the origin
 * session's transcript is never written.
 *
 * The prompt is the go signal: a run the tick registers sends it only when
 * the child is in the register. Refused, the child is stopped without one; a
 * `claude` whose input ends without a prompt does nothing.
 *
 * Batch: UNSUPPORTED. There is no batch path, so `dispatchBatch` is omitted
 * and the scheduler keeps these tasks on the sync path. `maxTokens` and
 * `temperature` are ignored: the CLI has no flags for them.
 *
 * Failures throw an error with no `status` / `code`, so the scheduler never
 * sends the call again at once: Claude Code retries API errors itself. The
 * task's retry policy may run it again later: a run that exits with an
 * error is marked `exit`, and a refusal or missing setup (no binary, a tool
 * or folder that is not allowed, not logged in, the budget spent) is marked
 * permanent and never retries. A subscription usage-limit result is the
 * exception (KTD13): it throws `ProviderDeferError`, and the scheduler puts
 * the task back in the queue until the limit resets. A timeout throws a
 * `NonRetryableError` whose details name the cap (`stopped_by:
 * "llm_timeout"`).
 */

import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeCodeToolsError,
  DEFAULT_CLAUDE_CODE_TOOLS,
  freshReasonText,
  handoffCwdError,
  includesFileTool,
  includesWebTool,
  MAX_TIMER_MS,
  NonRetryableError,
  permanentError,
  ProviderDeferError,
  ProviderRefusalError,
  RUN_LIMITS,
  tokensLabel,
  type DispatchOptions,
  type DispatchResult,
  type FreshReason,
  type ModelUsage,
  type ProviderAdapter,
  type RunChild,
  type RunSession,
} from "@tidegap/core";
import { signalGroup } from "../process-group.js";
import { membersOf, processTable, provenGroup, registerChild, type ProcessTable } from "../run/child-identity.js";
import { nodeSessionFs, type SessionFs } from "../session/estimate.js";
import { MACOS_PRIVACY_HINT, privacyNextStep } from "./macos-privacy.js";
import { effectiveTools, originDirCheck, planRun, resumeSettings, type ResumeSettings, type RunOrigin } from "../session/plan.js";

export interface ClaudeCodeAdapterOptions {
  /** Absolute path of the `claude` binary. Unset means not ready. */
  binaryPath?: string;
  /** Environment for the child process. Unset inherits this process's. */
  env?: Record<string, string | undefined>;
  /** `--max-budget-usd` cap (Claude Code's list-price estimate). Default 1. */
  maxBudgetUsd?: number;
  /**
   * Time limit of a call that names none (direct use; the scheduler always
   * names the one it resolved). `"none"`: no limit. Default: the built-in
   * `claude-code` LLM time limit of the run-limits registry.
   */
  timeoutMs?: number | "none";
  /** Parent of the per-run scratch directory. Default: the OS temp dir. */
  scratchRoot?: string;
  /** Tools for a task that names none (`[]` = none). Default: WebSearch, WebFetch. */
  defaultTools?: readonly string[];
  /**
   * The host's limit reset for a task model (KTD5/KTD13), read when a run
   * hits the usage limit. Undefined, or a resolver that returns undefined,
   * leaves the time to the result text.
   */
  resetTarget?: (model: string) => Promise<LimitReset | undefined>;
  /** `TIDEGAP_RESUME` and the context cap. Default: on, 150k tokens. */
  resume?: ResumeSettings;
  /** `--max-budget-usd` of a run that resumes a session (KTD10). Default 3. */
  resumeMaxBudgetUsd?: number;
  /** File access of the fork-or-fresh check (tests). */
  sessionFs?: SessionFs;
  /** The process table that proves a group before its SIGKILL (tests). */
  processTable?: () => ProcessTable | null;
}

/** The limit reset the host resolved: when, and whether a window is spent. */
export interface LimitReset {
  at: Date;
  exhausted: boolean;
}

/**
 * `claude` waits 3 s for its prompt, then goes on without one. A prompt that
 * is not ready this long after the start is not sent: the run starts again
 * after {@link LATE_START_RETRY_MS} and uses no attempt.
 */
const PROMPT_LIMIT_MS = 2_500;
const LATE_START_RETRY_MS = 60_000;

/** The registration of the child took longer than {@link PROMPT_LIMIT_MS}. */
export class LateStartError extends ProviderDeferError {
  constructor() {
    super("claude-code: not started: the computer was too slow to record the process", new Date(Date.now() + LATE_START_RETRY_MS));
  }
}

/** A limit result with no usable time waits this long. */
const LIMIT_FALLBACK_MS = 60 * 60 * 1000;
/** A deferral never retries sooner than this. */
const LIMIT_FLOOR_MS = 5 * 60 * 1000;
const LIMIT_TEXT = /usage limit|limit reached|hit your limit/i;

/** Default `--max-budget-usd` cap. */
export const DEFAULT_MAX_BUDGET_USD = 1;
/** Default `--max-budget-usd` cap of a resumed run: the whole context is re-read with a cold cache. */
export const DEFAULT_RESUME_MAX_BUDGET_USD = 3;
/** Claude Code's answer when `--resume` names a session it cannot find. */
const NO_CONVERSATION = /No conversation found with session ID/i;
/** Characters with a meaning in a permission-rule path (gitignore syntax). */
const RULE_SPECIAL = /[*?[\]\\!#()\s,]/;
/** Claude Code's stdin cap. */
const MAX_STDIN_BYTES = 10 * 1024 * 1024;
const KILL_GRACE_MS = 5_000;
/** How often a stopped group is asked for a member after `claude` itself has ended. */
const STOP_PROBE_MS = 100;
const STDERR_TAIL = 500;
/** stderr lines a timeout error quotes, and their character cap. */
const TIMEOUT_STDERR_LINES = 20;
const TIMEOUT_STDERR_CHARS = 2000;
/** stderr kept in memory while the child runs; only the tail is reported. */
const STDERR_KEEP = 64 * 1024;
/** The largest answer of one run, in characters; over it the run is stopped and fails, so that it cannot take the memory of the runs beside it. */
const STDOUT_LIMIT = 32 * 1024 * 1024;
const INSTALL_HINT = "install Claude Code or set TIDEGAP_CLAUDE_BIN";
const LOGIN_HINT = "run `claude` once as this user and complete /login";

/** Model ids and aliases Claude Code accepts for `--model`. */
const PASS_THROUGH_MODEL = /^(claude-[a-z0-9.-]+|opus|sonnet|haiku|fable|opusplan)(\[1m\])?$/i;

/** The fields of `claude -p --output-format json` this adapter reads. */
interface ClaudeResult {
  is_error?: boolean;
  subtype?: string;
  result?: string | null;
  stop_reason?: string | null;
  terminal_reason?: string;
  api_error_status?: number | null;
  usage?: {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    output_tokens?: number;
  };
  modelUsage?: Record<
    string,
    { inputTokens?: number; cacheCreationInputTokens?: number; outputTokens?: number } | undefined
  >;
  session_id?: string;
}

interface RunOutcome {
  cwd: string;
  /** `cwd` is the per-run scratch directory, already removed when the outcome is read. */
  scratch: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** It printed more than {@link STDOUT_LIMIT}, and was stopped for that; `stdout` is empty. */
  tooMuch: boolean;
  /** An abort of the dispatch signal stopped the run, or came before it started. */
  cancelled: boolean;
  /** The time limit this run had. */
  timeoutMs: number | "none";
}

/** When a run stops: its time limit (`"none"`: no timer) and the dispatch signal; and where its child is registered. */
interface RunStop extends Pick<DispatchOptions, "signal" | "recordStep"> {
  timeoutMs: number | "none";
}

/** Per-call limits: the time limit the scheduler resolved and the job budget when given, else the adapter's own. */
interface CallLimits extends RunStop {
  budgetUsd: number;
}

/** Prior turns as a labeled transcript before the prompt: `claude -p` takes one user turn. */
function stdinText(prompt: string, options: DispatchOptions): string {
  const prior = options.messages ?? [];
  if (prior.length === 0) return prompt;
  const turns = prior.map((m) => `[${m.role}]\n${m.content}`).join("\n\n");
  return `Earlier turns of this conversation, oldest first:\n\n${turns}\n\nCurrent message:\n\n${prompt}`;
}

/**
 * KTD11: what a fresh run of a task from a session is told first. Built
 * only from the task; nothing from the session itself.
 */
function freshHeader(cwd: string, reason: FreshReason, contextTokens: number | undefined): string {
  const why =
    reason === "too-large" && contextTokens !== undefined
      ? `${freshReasonText(reason)} (${tokensLabel(contextTokens)})`
      : freshReasonText(reason);
  return (
    `This task was queued from a Claude Code session in ${cwd}. ` +
    `It runs in a fresh session without that conversation (reason: ${why}), ` +
    `so work from the task text alone.\n\nTask:\n\n`
  );
}

/**
 * `--allowedTools` entries of a run with an origin (KTD7): web tools by
 * name, file tools as one Read rule for `cwd` only (Claude Code applies Read
 * rules to Grep and Glob too). A directory whose path has rule syntax in it
 * gets no rule; dontAsk still lets reads inside the working directory run.
 */
function scopedAllowedTools(tools: readonly string[], cwd: string): string[] {
  const out = tools.filter((t) => !includesFileTool([t]));
  if (includesFileTool(tools) && !RULE_SPECIAL.test(cwd)) out.push(`Read(/${cwd.replace(/\/+$/, "")}/**)`);
  return out;
}

/**
 * `--allowedTools` entries of a run without a directory to scope to: the web
 * tools by name. File tools are never pre-approved by bare name, which would
 * allow reads anywhere; dontAsk still lets them read the working directory.
 */
function plainAllowedTools(tools: readonly string[]): string[] {
  const web = tools.filter((t) => !includesFileTool([t]));
  return web.length > 0 ? [web.join(",")] : [];
}

interface ReportedRun {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  /** The single-model path's input reported in part (KTD3); see `inputOf`. */
  partialInputTokens?: number;
  /** One entry per `modelUsage` model (KTD9); absent without `modelUsage`. */
  modelUsage?: ModelUsage[];
}

/** Adds `b` to `a`; undefined while no entry has reported a count. */
const addCount = (a: number | undefined, b: number | undefined): number | undefined =>
  b === undefined ? a : (a ?? 0) + b;

/** A count the bill accepts: a finite number, not negative (`billModelUsage`). */
const isCount = (c: unknown): c is number => typeof c === "number" && Number.isFinite(c) && c >= 0;

/** An entry that reports both counts as 0 is not billed (KTD7). */
const billsNothing = (r: { input?: number; output?: number }): boolean => r.input === 0 && r.output === 0;

/**
 * Input tokens the way the receipt counts them: fresh input plus cache
 * writes (cache reads excluded). An absent part adds nothing. When a part
 * is present but not a count, the input is not reported in full (KTD3): it
 * is left out, and `partial` carries the sum of the parts that were counts,
 * which the bill charges at no less than the typical input count.
 */
function inputOf(fresh: unknown, cacheWrites: unknown): { input?: number; partial?: number } {
  const parts = [fresh, cacheWrites].filter((c) => c !== undefined);
  if (parts.length === 0) return {};
  const counted = parts.filter(isCount);
  const sum = counted.reduce((a, b) => a + b, 0);
  if (counted.length === parts.length) return { input: sum };
  return counted.length > 0 ? { partial: sum } : {};
}

/**
 * What the receipt bills, from one source (K4, KTD9): every `modelUsage`
 * model with its own tokens, output tokens descending, then model id. A
 * count that is absent or not a non-negative number is unreported: the
 * entry stays and leaves it out, and the bill uses the typical count
 * (KTD7). An input part (fresh input or cache writes) that is not a count
 * makes the input unreported, and the entry carries the counted parts as
 * `partialInputTokens` (KTD3, `inputOf`). An unreported output counts as 0
 * for the order. Entries that report both counts as 0 sort last, so
 * `model`, the first entry, is a billed model whenever one exists. `usage`
 * sums each count over the billed entries that report it (over every entry
 * when none is billed), so a 0 from an entry that bills nothing never
 * stands in for a count the billed entries did not report; it carries a
 * `partialInputTokens` only when one entry is billed, the run then takes
 * the single-model path. Without `modelUsage`, the top-level `usage` under
 * the same input rule (KTD4) and the requested model.
 */
function reportedRun(parsed: ClaudeResult, requested: string): ReportedRun {
  const reported: Array<{ model: string; input?: number; partial?: number; output?: number }> = [];
  for (const [model, u] of Object.entries(parsed.modelUsage ?? {})) {
    const { input, partial } = inputOf(u?.inputTokens, u?.cacheCreationInputTokens);
    reported.push({ model, input, partial, output: isCount(u?.outputTokens) ? u.outputTokens : undefined });
  }
  reported.sort(
    (a, b) =>
      Number(billsNothing(a)) - Number(billsNothing(b)) ||
      (b.output ?? 0) - (a.output ?? 0) ||
      (a.model < b.model ? -1 : a.model > b.model ? 1 : 0),
  );
  if (reported.length > 0) {
    const billed = reported.filter((r) => !billsNothing(r));
    const summed = billed.length > 0 ? billed : reported;
    const partial = billed.length === 1 ? billed[0]!.partial : undefined;
    return {
      model: reported[0]!.model,
      inputTokens: summed.reduce<number | undefined>((sum, r) => addCount(sum, r.input), undefined),
      outputTokens: summed.reduce<number | undefined>((sum, r) => addCount(sum, r.output), undefined),
      ...(partial !== undefined ? { partialInputTokens: partial } : {}),
      modelUsage: reported.map(({ model, input, partial: part, output }) => ({
        model,
        ...(input !== undefined ? { inputTokens: input } : {}),
        ...(output !== undefined ? { outputTokens: output } : {}),
        ...(part !== undefined ? { partialInputTokens: part } : {}),
      })),
    };
  }
  const u = parsed.usage ?? {};
  const { input, partial } = inputOf(u.input_tokens, u.cache_creation_input_tokens);
  return {
    model: requested && requested !== "default" ? requested : "claude-code",
    inputTokens: input,
    outputTokens: isCount(u.output_tokens) ? u.output_tokens : undefined,
    ...(partial !== undefined ? { partialInputTokens: partial } : {}),
  };
}

/** The UTC offset (ms) of `zone` at instant `t`. Throws on an unknown zone. */
function zoneOffset(t: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(t));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - t;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_RE = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const TIME_RE = "(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)\\b(?:\\s*\\(([^)\\s]+)\\))?";
const DATED_RESET_RE = new RegExp(`resets?\\s+(${MONTH_RE})\\s+(\\d{1,2}),?\\s+(?:at\\s+)?${TIME_RE}`, "i");
const TIME_RESET_RE = new RegExp(`resets?\\s+(?:at\\s+)?${TIME_RE}`, "i");
/** A weekly limit resets within 7 days, so a dated reset further ahead than this is misread. */
const DATED_RESET_MAX_MS = 8 * 24 * 3600_000;

/** The instant of a wall-clock time in `zone`; throws on an unknown zone. */
function wallInstant(year: number, month: number, day: number, hour: number, minute: number, zone: string): number {
  const wall = Date.UTC(year, month, day, hour, minute);
  return wall - zoneOffset(wall - zoneOffset(wall, zone), zone);
}

/**
 * The reset time a limit result's text names (KTD13 step 2): an epoch after
 * `|` (older Claude Code); `reset(s) (at) 7pm (Europe/Kyiv)` as the next
 * such wall-clock instant in that zone; or `resets Oct 20, 9am (Europe/Kyiv)`
 * (an English month, short or long) in the current year of that zone, or the
 * next year when that instant has passed. A time with no zone is read in this
 * machine's zone, as in `5-hour limit reached ∙ resets 7pm`. Undefined when
 * the text names no time, a day that does not exist, or a date more than 8
 * days ahead.
 */
export function resetFromText(text: string, now: Date = new Date()): Date | undefined {
  const epoch = /\|(\d{9,11})\b/.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000);
  const dated = DATED_RESET_RE.exec(text);
  const m = dated?.slice(2) ?? TIME_RESET_RE.exec(text);
  if (!m) return undefined;
  const hour12 = Number(m[1]);
  const minute = Number(m[2] ?? 0);
  if (hour12 < 1 || hour12 > 12 || minute > 59) return undefined;
  const hour = (hour12 % 12) + (m[3]!.toLowerCase() === "pm" ? 12 : 0);
  const zone = m[4] ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    const local = new Date(now.getTime() + zoneOffset(now.getTime(), zone));
    if (dated) {
      const month = MONTHS.indexOf(dated[1]!.slice(0, 3).toLowerCase());
      const day = Number(dated[2]);
      for (const year of [local.getUTCFullYear(), local.getUTCFullYear() + 1]) {
        if (new Date(Date.UTC(year, month, day)).getUTCDate() !== day) return undefined;
        const t = wallInstant(year, month, day, hour, minute, zone);
        if (t > now.getTime()) return t - now.getTime() > DATED_RESET_MAX_MS ? undefined : new Date(t);
      }
      return undefined;
    }
    for (let day = 0; day <= 1; day++) {
      const t = wallInstant(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + day, hour, minute, zone);
      if (t > now.getTime()) return new Date(t);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isLimitResult(parsed: ClaudeResult): boolean {
  return parsed.api_error_status === 429 || LIMIT_TEXT.test(parsed.result ?? "");
}

/** A run that ended with an error result or a non-zero exit: the retry policy reads it as `exit`. */
function exitError(message: string): Error {
  return Object.assign(new Error(message), { exit: true });
}

/** A result that says Claude Code is not logged in: setup a retry cannot fix. */
const LOGGED_OUT = /not logged in|\/login/i;

function failureMessage(parsed: ClaudeResult): string {
  const text =
    parsed.result ||
    [parsed.subtype, parsed.terminal_reason].filter(Boolean).join(", ") ||
    "unknown error";
  if (/not logged in|\/login/i.test(text)) return `claude-code: ${text}; ${LOGIN_HINT}`;
  const status = parsed.api_error_status ? ` (API status ${parsed.api_error_status})` : "";
  return `claude-code: ${text}${status}`;
}

/** Fresh-run reasons that get the KTD11 header. */
const HEADER_REASONS: ReadonlySet<FreshReason> = new Set([
  "web-tools",
  "cwd-missing",
  "cwd-unsafe",
  "session-missing",
  "too-large",
]);

/**
 * True when a fork failed because Claude Code has no session with that id.
 * Only a failed run counts: an answer that quotes the message is a result.
 */
function forkSessionMissing(run: RunOutcome): boolean {
  if (run.timedOut || run.tooMuch) return false;
  if (NO_CONVERSATION.test(run.stderr)) return true;
  let value: { is_error?: unknown; result?: unknown } | undefined;
  try {
    value = JSON.parse(run.stdout) as { is_error?: unknown; result?: unknown };
  } catch {
    return false;
  }
  const failed = run.code !== 0 || value?.is_error === true;
  return failed && typeof value?.result === "string" && NO_CONVERSATION.test(value.result);
}

/** `~` or `~/...` with the home folder in front; other paths as given. */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/** True when `path` is an existing directory. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export class ClaudeCodeAdapter implements ProviderAdapter {
  readonly provider = "claude-code";
  private readonly binaryPath: string | undefined;
  private readonly env: Record<string, string | undefined> | undefined;
  private readonly maxBudgetUsd: number;
  private readonly timeoutMs: number | "none";
  private readonly scratchRoot: string;
  private readonly defaultTools: readonly string[];
  private readonly resetTarget: ClaudeCodeAdapterOptions["resetTarget"];
  private readonly resume: ResumeSettings;
  private readonly resumeMaxBudgetUsd: number;
  private readonly sessionFs: SessionFs;
  private readonly processTable: () => ProcessTable | null;

  constructor(opts: ClaudeCodeAdapterOptions = {}) {
    this.resetTarget = opts.resetTarget;
    this.binaryPath = opts.binaryPath;
    this.env = opts.env;
    this.maxBudgetUsd = opts.maxBudgetUsd ?? DEFAULT_MAX_BUDGET_USD;
    this.timeoutMs = opts.timeoutMs ?? RUN_LIMITS.find((d) => d.name === "llm_timeout")!.defaults["claude-code"]!;
    this.scratchRoot = opts.scratchRoot ?? tmpdir();
    this.defaultTools = opts.defaultTools ?? DEFAULT_CLAUDE_CODE_TOOLS;
    this.resume = opts.resume ?? resumeSettings({});
    this.resumeMaxBudgetUsd = opts.resumeMaxBudgetUsd ?? DEFAULT_RESUME_MAX_BUDGET_USD;
    this.sessionFs = opts.sessionFs ?? nodeSessionFs;
    this.processTable = opts.processTable ?? (() => processTable());
  }

  get ready(): boolean {
    return this.binaryPath !== undefined;
  }

  async dispatch(
    model: string,
    prompt: string,
    options: DispatchOptions = {},
  ): Promise<DispatchResult> {
    const binary = this.binaryPath;
    if (!binary) throw permanentError(`claude-code: no claude binary found; ${INSTALL_HINT}`);
    const origin: RunOrigin | undefined = options.origin;
    // Checked again here, not only at enqueue: a hand-edited ledger row
    // must never hand `claude` a tool that runs commands or writes files.
    // Validated before the copy: a string or other non-array must be refused
    // as is, not spread into characters first.
    const requested: unknown = options.tools ?? effectiveTools(undefined, origin, this.defaultTools);
    const toolsError = claudeCodeToolsError(requested);
    if (toolsError) throw permanentError(`claude-code: ${toolsError}`);
    const tools = [...(requested as readonly string[])];
    const input = stdinText(prompt, options);
    if (Buffer.byteLength(input) > MAX_STDIN_BYTES) {
      throw permanentError("claude-code: prompt is larger than Claude Code's 10 MB stdin limit");
    }
    const limits: CallLimits = {
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      budgetUsd: options.maxBudgetUsd ?? this.maxBudgetUsd,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.recordStep ? { recordStep: options.recordStep } : {}),
    };
    if (!origin && options.cwd !== undefined) {
      // A job occurrence (KTD8), or a handed-off folder of a task with no
      // session: a fresh run in that directory, never a fork. A handed-off
      // folder passes the folder rules again first.
      if (!options.jobId) this.checkHandoffDir(options.cwd);
      const run = await this.runInDir(binary, model, tools, input, options.system, options.cwd, limits);
      return { ...(await this.toResult(run, model)), tools };
    }
    if (!origin) {
      const run = await this.runFresh(binary, model, tools, input, options.system, limits);
      return { ...(await this.toResult(run, model)), tools };
    }
    if (options.cwd !== undefined && options.cwd !== origin.cwd) {
      // The task names another folder than its session's: a fresh run there,
      // told where it came from. Its result still goes back to the session.
      return this.freshInOtherDir(binary, model, tools, input, options.system, origin, options.cwd, limits);
    }

    const plan = planRun({ provider: "claude-code", origin, tools, settings: this.resume, fs: this.sessionFs });
    if (plan.mode === "fork" && origin.sessionId && origin.cwd) {
      const run = await this.runFork(binary, model, tools, input, options.system, origin.sessionId, origin.cwd, limits);
      if (!forkSessionMissing(run)) {
        const result = await this.toResult(run, model);
        const forkId = (result.raw as ClaudeResult).session_id;
        if (forkId === origin.sessionId) {
          throw new Error(
            `claude-code: the fork of session ${origin.sessionId} reported the same session id ${forkId}; ` +
              `the origin session may have been written, so the result is not used`,
          );
        }
        const session: RunSession = {
          mode: "fork",
          ...(forkId ? { sessionId: forkId } : {}),
          originSessionId: origin.sessionId,
          ...(plan.contextTokens !== undefined ? { contextTokens: plan.contextTokens } : {}),
        };
        return { ...result, tools, session };
      }
      return this.freshFromOrigin(binary, model, tools, input, options.system, origin, "session-missing", plan.contextTokens, limits);
    }
    return this.freshFromOrigin(binary, model, tools, input, options.system, origin, plan.reason ?? "no-origin", plan.contextTokens, limits);
  }

  /** The argv every run shares; `persist` drops `--no-session-persistence`. */
  private baseArgs(model: string, tools: string[], allowed: string[], budget: number, persist: boolean): string[] {
    const args = [
      "-p",
      "--output-format", "json",
      // `--tools` limits the built-in set; `--allowedTools` pre-approves
      // them so dontAsk runs them. "" means no tools.
      "--tools", tools.join(","),
      ...(allowed.length > 0 ? ["--allowedTools", ...allowed] : []),
      "--permission-mode", "dontAsk",
      "--max-budget-usd", String(budget),
      "--safe-mode",
      "--strict-mcp-config",
      ...(persist ? [] : ["--no-session-persistence"]),
    ];
    if (PASS_THROUGH_MODEL.test(model)) args.push("--model", model);
    return args;
  }

  /**
   * Run in `cwd`, or in a fresh scratch directory when `cwd` is undefined.
   * The scratch directory also holds the system prompt file; it is removed
   * after the run.
   */
  private async runIn(
    binary: string,
    args: string[],
    cwd: string | undefined,
    input: string,
    system: string | undefined,
    stop: RunStop,
  ): Promise<RunOutcome> {
    const needsScratch = cwd === undefined || system !== undefined;
    const dir = needsScratch ? await mkdtemp(join(this.scratchRoot, "tidegap-claude-")) : undefined;
    try {
      if (system) {
        const file = join(dir!, "system-prompt.txt");
        await writeFile(file, system, "utf8");
        args.push("--system-prompt-file", file);
      }
      return { ...(await this.run(binary, args, cwd ?? dir!, input, stop)), scratch: cwd === undefined };
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  }

  /** A task without an origin: today's isolated run in a scratch directory. */
  private runFresh(binary: string, model: string, tools: string[], input: string, system: string | undefined, limits: CallLimits) {
    const args = this.baseArgs(model, tools, plainAllowedTools(tools), limits.budgetUsd, false);
    return this.runIn(binary, args, undefined, input, system, limits);
  }

  /**
   * A job occurrence's run (KTD8): fresh, in `cwd` (`~` is the home folder),
   * file tools scoped to it. A missing directory fails with its path.
   */
  private async runInDir(
    binary: string,
    model: string,
    tools: string[],
    input: string,
    system: string | undefined,
    cwd: string,
    limits: CallLimits,
  ) {
    const dir = expandHome(cwd);
    if (!isDirectory(dir)) throw permanentError(`claude-code: working directory ${dir} does not exist`);
    const args = this.baseArgs(model, tools, scopedAllowedTools(tools, dir), limits.budgetUsd, false);
    return this.runIn(binary, args, dir, input, system, limits);
  }

  /** KTD6: a persisted fork of the origin session, in its project directory. */
  private runFork(
    binary: string,
    model: string,
    tools: string[],
    input: string,
    system: string | undefined,
    sessionId: string,
    cwd: string,
    stop: RunStop,
  ) {
    const args = [
      ...this.baseArgs(model, tools, scopedAllowedTools(tools, cwd), this.resumeMaxBudgetUsd, true),
      "--resume", sessionId,
      "--fork-session",
    ];
    return this.runIn(binary, args, cwd, input, system, stop);
  }

  /**
   * KTD11: a fresh run of a task from a session. The header comes first for
   * the reasons that leave the task without its session; file tools keep
   * the session's directory when it still exists.
   */
  private async freshFromOrigin(
    binary: string,
    model: string,
    tools: string[],
    input: string,
    system: string | undefined,
    origin: RunOrigin,
    reason: FreshReason,
    contextTokens: number | undefined,
    limits: CallLimits,
  ): Promise<DispatchResult> {
    const inOrigin =
      includesFileTool(tools) &&
      !includesWebTool(tools) &&
      originDirCheck(origin.cwd, this.sessionFs, this.resume.home) === "ok";
    const cwd = inOrigin ? origin.cwd : undefined;
    const allowed = cwd ? scopedAllowedTools(tools, cwd) : plainAllowedTools(tools);
    const headed = HEADER_REASONS.has(reason) && origin.cwd ? freshHeader(origin.cwd, reason, contextTokens) + input : input;
    const args = this.baseArgs(model, tools, allowed, limits.budgetUsd, false);
    const run = await this.runIn(binary, args, cwd, headed, system, limits);
    const result = await this.toResult(run, model);
    const ranId = (result.raw as ClaudeResult).session_id;
    const session: RunSession = {
      mode: "fresh",
      reason,
      ...(ranId ? { sessionId: ranId } : {}),
      ...(origin.sessionId ? { originSessionId: origin.sessionId } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
    };
    return { ...result, tools, session };
  }

  /** The folder rules of a handed-off `cwd`, checked again before the run; throws with the path. */
  private checkHandoffDir(cwd: string): void {
    const refused = handoffCwdError(cwd, "claude-code", this.resume.home ? { home: this.resume.home } : {});
    if (refused) throw permanentError(`claude-code: ${refused}`);
  }

  /**
   * A task from a session that names another folder: a fresh run in `cwd`
   * with file tools scoped to it, the origin header first, and a `fresh`
   * run session with reason `other-cwd`.
   */
  private async freshInOtherDir(
    binary: string,
    model: string,
    tools: string[],
    input: string,
    system: string | undefined,
    origin: RunOrigin,
    cwd: string,
    limits: CallLimits,
  ): Promise<DispatchResult> {
    this.checkHandoffDir(cwd);
    const headed = freshHeader(origin.cwd ?? cwd, "other-cwd", undefined) + input;
    const args = this.baseArgs(model, tools, scopedAllowedTools(tools, cwd), limits.budgetUsd, false);
    const run = await this.runIn(binary, args, cwd, headed, system, limits);
    const result = await this.toResult(run, model);
    const ranId = (result.raw as ClaudeResult).session_id;
    const session: RunSession = {
      mode: "fresh",
      reason: "other-cwd",
      ...(ranId ? { sessionId: ranId } : {}),
      ...(origin.sessionId ? { originSessionId: origin.sessionId } : {}),
    };
    return { ...result, tools, session };
  }

  private run(binary: string, args: string[], cwd: string, input: string, stop: RunStop): Promise<Omit<RunOutcome, "scratch">> {
    const { timeoutMs, signal, recordStep } = stop;
    if (signal?.aborted) return Promise.resolve({ cwd, code: null, stdout: "", stderr: "", timedOut: false, tooMuch: false, cancelled: true, timeoutMs });
    return new Promise((resolve, reject) => {
      const child = spawn(binary, args, {
        cwd,
        ...(this.env ? { env: this.env } : {}),
        stdio: ["pipe", "pipe", "pipe"],
        // Own process group: the timeout signals the group, not just `claude`.
        detached: true,
      });
      const spawnedAt = performance.now();
      const late = () => performance.now() - spawnedAt > PROMPT_LIMIT_MS;
      /** Node has not reaped the child: its pid and its group id are still its own. */
      const unreaped = () => child.exitCode === null && child.signalCode === null;
      /** The processes of the group right before its SIGTERM: what proves later that the group is still this run's. */
      let members: RunChild[] = [];
      const killGroup = (signal: NodeJS.Signals) => {
        if (signalGroup(child.pid, signal) !== "sent") child.kill(signal);
      };
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let tooMuch = false;
      let cancelled = false;
      /** The child waits for its registration, and then for its prompt. */
      let waiting = recordStep !== undefined;
      /** Why the child got no prompt. */
      let refusal: { error: unknown } | undefined;
      /** A stop is under way, or over. */
      let stopping = false;
      let killTimer: NodeJS.Timeout | undefined;
      let graceOver = false;
      /**
       * SIGKILL to the group; false when it is not sent. Once `claude` has
       * been reaped, its group id may name another group: the signal then
       * needs the proof of {@link provenGroup}.
       */
      const endGroup = (): boolean => {
        if (unreaped()) {
          killGroup("SIGKILL");
          return true;
        }
        // No stop was under way: there is nothing to prove it with, and no need to read.
        if (members.length === 0) return false;
        return provenGroup(child.pid!, members, this.processTable()) && signalGroup(child.pid, "SIGKILL") === "sent";
      };
      /** The run ends without what is left and may hold the pipes; the register keeps its entry. */
      const closePipes = () => {
        child.stdout.destroy();
        child.stderr.destroy();
      };
      /** SIGTERM to the group, SIGKILL after the grace; false when a stop is already under way. */
      const stopGroup = (): boolean => {
        if (stopping) return false;
        stopping = true;
        if (!unreaped()) {
          // `claude` ended before the stop and something holds its pipes. Nothing proves the group, so it gets no signal.
          graceOver = true;
          closePipes();
          return true;
        }
        if (child.pid !== undefined) members = membersOf(this.processTable(), child.pid);
        killGroup("SIGTERM");
        killTimer = setTimeout(() => {
          graceOver = true;
          if (!endGroup()) closePipes();
        }, KILL_GRACE_MS);
        return true;
      };
      const timer =
        timeoutMs === "none"
          ? undefined
          : setTimeout(() => {
              if (stopGroup()) timedOut = true;
            }, Math.min(timeoutMs, MAX_TIMER_MS));
      const onAbort = () => {
        if (stopGroup()) cancelled = true;
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      // The time limit lives in this process: when it exits (a forced daemon
      // stop), the group gets SIGKILL at once, or it would run with no limit.
      const onExit = () => void endGroup();
      process.on("exit", onExit);
      const settle = () => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        process.removeListener("exit", onExit);
        signal?.removeEventListener("abort", onAbort);
      };
      child.stdout.setEncoding("utf8").on("data", (d: string) => {
        if (tooMuch) return;
        stdout += d;
        if (stdout.length <= STDOUT_LIMIT) return;
        stdout = "";
        tooMuch = true;
        stopGroup();
      });
      child.stderr.setEncoding("utf8").on("data", (d: string) => {
        stderr = (stderr + d).slice(-STDERR_KEEP);
      });
      child.on("error", (err: NodeJS.ErrnoException) => {
        settle();
        reject(permanentError(`claude-code: cannot run ${binary} (${err.code ?? err.message}); ${INSTALL_HINT}`));
      });
      child.on("close", (code) => {
        const finish = () => {
          // A process that `claude` started may ignore the stop: the run has ended when its group is empty or its grace is over.
          if (stopping && !graceOver && signalGroup(child.pid, 0) === "sent") return void setTimeout(finish, STOP_PROBE_MS);
          settle();
          // `claude` gave up waiting before this process saw the registration end.
          if (waiting && !stopping && late()) refusal = { error: new LateStartError() };
          if (refusal) return reject(refusal.error);
          resolve({ cwd, code, stdout, stderr, timedOut, tooMuch, cancelled, timeoutMs });
        };
        finish();
      });
      // A binary that exits before reading stdin closes the pipe (EPIPE);
      // the exit status reports what went wrong.
      child.stdin.on("error", () => {});
      if (!recordStep || child.pid === undefined) {
        child.stdin.end(input);
        return;
      }
      registerChild(recordStep, child.pid, unreaped)
        .then(() => {
          waiting = false;
          // A stop that came meanwhile wins: no prompt.
          if (stopping) return;
          if (late()) throw new LateStartError();
          child.stdin.end(input);
        })
        .catch((error: unknown) => {
          waiting = false;
          refusal = { error };
          // Once the child has exited, its group id may name another group.
          if (unreaped()) killGroup("SIGKILL");
        });
    });
  }

  /**
   * KTD13: when to retry a run that hit the usage limit. First hit wins: the
   * host's reset when a window is spent, the time the result text names, the
   * host's reset when nothing is spent, now + 60 min. Never sooner than
   * now + 5 min.
   */
  private async limitRetryAt(text: string, model: string): Promise<Date> {
    const now = Date.now();
    let reset: LimitReset | undefined;
    try {
      reset = await this.resetTarget?.(model);
    } catch {
      reset = undefined;
    }
    // A reset that has already passed says nothing about this limit result.
    if (reset && reset.at.getTime() <= Date.now()) reset = undefined;
    const at =
      (reset?.exhausted ? reset.at : undefined) ??
      resetFromText(text, new Date(now)) ??
      reset?.at ??
      new Date(now + LIMIT_FALLBACK_MS);
    return new Date(Math.max(at.getTime(), now + LIMIT_FLOOR_MS));
  }

  /**
   * The timeout error. The first line is what notifications show (cut to
   * 140 characters), so the macOS hint, for a run that printed nothing,
   * comes before the cwd, and its full next step is the second line; the
   * stderr tail follows on its own lines. A launchd job that opens a path
   * under ~/Documents (claude follows ~/.claude/skills symlinks there) waits
   * on the privacy check until it is answered, and `claude -p` writes stdout
   * only at its end, so no stderr is the trigger here (batch 34 KTD7).
   */
  private timeoutMessage(run: RunOutcome): string {
    const tail = run.stderr.trimEnd().split("\n").slice(-TIMEOUT_STDERR_LINES).join("\n").slice(-TIMEOUT_STDERR_CHARS);
    const silent = !tail.trim();
    const hinted = silent && process.platform === "darwin";
    const cwd = run.scratch ? `${run.cwd} (scratch, removed)` : run.cwd;
    return (
      `claude-code: timed out after ${(run.timeoutMs as number) / 1000}s${hinted ? ` (${MACOS_PRIVACY_HINT})` : ""}; cwd ${cwd}; ` +
      (silent ? "no stderr" : `stderr tail:\n${tail}`) +
      (hinted ? `\n${privacyNextStep(process.execPath, this.resume.home ?? homedir())}` : "")
    );
  }

  private async toResult(run: RunOutcome, requested: string): Promise<DispatchResult> {
    if (run.cancelled) throw new NonRetryableError("claude-code: stopped: the task was cancelled");
    if (run.timedOut) throw new NonRetryableError(this.timeoutMessage(run), { stopped_by: "llm_timeout" });
    if (run.tooMuch) {
      throw permanentError(`claude-code: stopped: it printed more than ${STDOUT_LIMIT / 1024 / 1024} MiB, and Tidegap keeps no larger answer; ask for a shorter answer, or let the task write a file`, { stopped_by: "output_limit" });
    }
    let parsed: ClaudeResult | undefined;
    try {
      const value: unknown = JSON.parse(run.stdout);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as ClaudeResult;
    } catch {
      // handled below
    }
    if (!parsed) {
      const tail = run.stderr.trim().slice(-STDERR_TAIL);
      throw exitError(`claude-code: exit ${run.code ?? "unknown"} without a JSON result` + (tail ? `: ${tail}` : ""));
    }
    if (parsed.is_error === true || parsed.subtype?.startsWith("error")) {
      const message = failureMessage(parsed);
      if (isLimitResult(parsed)) {
        const retryAt = await this.limitRetryAt(parsed.result ?? "", requested);
        throw new ProviderDeferError(`${message}; deferred until ${retryAt.toISOString()}`, retryAt);
      }
      // The run's budget is spent: a later attempt would stop the same way.
      if (parsed.subtype === "error_max_budget_usd") throw permanentError(message, { stopped_by: "budget" });
      if (LOGGED_OUT.test(message)) throw permanentError(message);
      throw exitError(message);
    }
    const { model, inputTokens, outputTokens, partialInputTokens, modelUsage } = reportedRun(parsed, requested);
    if (parsed.stop_reason === "refusal") {
      throw new ProviderRefusalError(this.provider, model, null);
    }
    return {
      text: parsed.result ?? "",
      usage: {
        inputTokens,
        outputTokens,
        totalTokens:
          inputTokens !== undefined && outputTokens !== undefined
            ? inputTokens + outputTokens
            : undefined,
        ...(partialInputTokens !== undefined ? { partialInputTokens } : {}),
      },
      model,
      ...(modelUsage ? { modelUsage } : {}),
      provider: this.provider,
      raw: parsed,
      ...(parsed.stop_reason ? { stopReason: parsed.stop_reason } : {}),
    };
  }

  // No dispatchBatch / retrieveBatch: Claude Code has no batch path.
}
