/**
 * Failure sentences (redesign U19): what a stored error means, in plain
 * words, with what helps. The raw message stays for the folded "The
 * provider's message"; a failure of a kind this file does not know says
 * only the error's own first line, never more of it.
 *
 * The classes follow the errors the runners write today: a provider's HTTP
 * status (`429 …`, `Gemini API 503: …`), Claude Code's login refusal, a
 * command's exit (`command exited with code 2; stderr: …`), a time limit
 * (`stopped: command time limit 30m`, `<provider>: timed out after 600s`),
 * a missing key (`no API key`), a lost provider batch and a stopped run.
 */

import { firstErrorLine, isBatchLostError, JOB_INTERRUPTED_ERROR, type TaskEvent } from "@tidegap/core";

import { RUNNER_NAMES } from "./needs-you.js";
import { durationText, machine, plainText, type Formatter } from "./words.js";

export type FailureKind =
  | "rate_limit"
  | "not_signed_in"
  | "exit_code"
  | "time_limit"
  | "provider_down"
  | "batch_lost"
  | "key_missing"
  | "stopped"
  | "unknown";

export interface Failure {
  kind: FailureKind;
  /** What happened, one sentence. */
  sentence: string;
  /** What helps, or null. */
  help: string | null;
  /** A command that helps, as a copy chip with its lead line; null for none. */
  copy: { lead: string; value: string } | null;
  /** The few words an attempt line says (`too many requests`). */
  short: string;
}

/** The longest sentence or quoted line, in characters. */
const FAILURE_LINE_MAX = 200;
/**
 * Every test reads a place the runner writes, never the task's own words
 * anywhere in the message: a command's stderr or a model's answer could
 * otherwise steer the cause. A model adapter's missing key (`AnthropicAdapter:
 * no API key. …`).
 */
const NO_KEY = /^\w+Adapter: no API key\b/;
/** Claude Code's logged-out refusal: the runner appends this hint to it, and only to it. */
const LOGIN_HINT = "; run `claude` once as this user and complete /login";
/** The HTTP status a model runner's error starts with (`429 {…}`, `Gemini API 503: …`), or Claude Code's `(API status 529)` at its end. */
const STATUS_HEAD = /^(?:[A-Z][a-z]+ API )?([45]\d\d)(?=[: ]|$)/;
const STATUS_TAIL = /\(API status ([45]\d\d)\)$/;
/** A request that never reached the provider, as Node and the SDKs word it at the start of the message. */
const UNREACHABLE = /^(?:fetch failed|Connection error\.|(?:connect |read |getaddrinfo )?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND)\b|socket hang up)/;
const EXIT = /^command exited with code (\d+)/;
const SIGNAL = /^command stopped by signal (\S+)/;
const COMMAND_LIMIT = /^stopped: command time limit ((?:\d+(?:ms|h|m|s))+)/;
const PROVIDER_LIMIT = /^[\w-]+: timed out after (\d+(?:\.\d+)?)s/;
const STOPPED_RUN = "task was cancelled while running; its run was stopped";
/** The core's suffix on a final failure after several attempts, and its no-time reason. */
const COUNTED = /\s*\(after \d+ attempts\)|\s*\(no time left before the deadline for a retry\)/g;
/** The text helper lives with the formatters, which every view module may import; its readers here import it from this module too. */
export { plainText };

/** A runner's name as a sentence says it: `OpenAI`, `Claude Code`; `The provider` without one. */
function providerName(provider: string | undefined): string {
  if (!provider || provider === "command") return "The provider";
  return RUNNER_NAMES[provider] ?? oneLine(provider, 40);
}

/** One line of untrusted text, control characters removed, cut to `max` with `…`. */
function oneLine(text: string, max = FAILURE_LINE_MAX): string {
  const one = plainText(text).replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

const UNIT_MS: Readonly<Record<string, number>> = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };

/** `30m`, `1h30m` (the core's duration words) as a length of time: `30 min`, `90 min`. */
function limitText(raw: string): string {
  let ms = 0;
  for (const [, n, unit] of raw.matchAll(/(\d+)(ms|h|m|s)/g)) ms += Number(n) * UNIT_MS[unit!]!;
  return durationText(ms);
}

/** The last line a command printed to stderr, from its error (`…; stderr: <tail>`), or null. */
function lastStderrLine(error: string): string | null {
  const at = error.indexOf("; stderr: ");
  if (at < 0) return null;
  const lines = error
    .slice(at + "; stderr: ".length)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.length ? oneLine(lines[lines.length - 1]!) : null;
}

/**
 * The plain sentence of a stored error, with what helps. `provider` is the
 * task's runner (`anthropic`, `claude-code`, `command`); `retry` says
 * whether Retry is open, so the help names it only then.
 */
export function classifyFailure(error: string | undefined, provider: string | undefined, retry = false): Failure {
  const raw = (error ?? "").replace(COUNTED, "");
  const first = raw.split(/\r?\n/)[0] ?? "";
  const who = providerName(provider);
  const where = machine();
  const retryHelp = retry ? " Retry runs the task within 5 minutes." : "";
  if (!raw.trim()) {
    return { kind: "unknown", sentence: "It stopped without an error message.", help: null, copy: null, short: "no error message" };
  }
  if (isBatchLostError(raw)) {
    return {
      kind: "batch_lost",
      sentence: `${who}'s batch service did not answer for 24 hours.`,
      help: "The provider may still run this task and bill it. Check the provider's batch list before you ask for it again.",
      copy: null,
      short: "the batch did not answer",
    };
  }
  if (raw.startsWith(STOPPED_RUN)) {
    return { kind: "stopped", sentence: "Its run was stopped because the task was cancelled.", help: null, copy: null, short: "stopped by Cancel" };
  }
  if (raw.startsWith(JOB_INTERRUPTED_ERROR)) {
    return {
      kind: "stopped",
      sentence: `The run was stopped before it finished: Tidegap stopped or the ${where} went to sleep.`,
      help: retry ? "Retry runs the task within 5 minutes." : null,
      copy: null,
      short: "the run was stopped",
    };
  }
  const model = !!provider && provider !== "command";
  if (provider === "claude-code" && raw.trimEnd().endsWith(LOGIN_HINT)) {
    return {
      kind: "not_signed_in",
      sentence: `Claude Code is not signed in on this ${where}.`,
      help: retry ? "Sign in once in a terminal, then Retry." : "Sign in once in a terminal; the next run then works.",
      copy: { lead: "Run this in a terminal, then type /login:", value: "claude" },
      short: "not signed in",
    };
  }
  if (model && NO_KEY.test(first)) {
    return {
      kind: "key_missing",
      sentence: `There is no ${who} key on this ${where}.`,
      help: "Set it in Tidegap's key file; the readiness dialog shows where.",
      copy: null,
      short: "no key",
    };
  }
  const exit = EXIT.exec(first);
  if (exit) {
    const last = lastStderrLine(raw);
    const notFound = exit[1] === "127";
    return {
      kind: "exit_code",
      sentence: notFound ? "The command was not found (exit code 127)." : `The command stopped with exit code ${exit[1]}.`,
      help: last ? `Its last line: “${last}”` : notFound ? "Use the command's full path: the background service has a short PATH." : null,
      copy: null,
      short: `exit code ${exit[1]}`,
    };
  }
  const signal = SIGNAL.exec(first);
  if (signal) {
    const last = lastStderrLine(raw);
    return {
      kind: "exit_code",
      sentence: `The command was stopped by the signal ${oneLine(signal[1]!.replace(/;$/, ""), 20)}.`,
      help: last ? `Its last line: “${last}”` : null,
      copy: null,
      short: "stopped by a signal",
    };
  }
  const commandLimit = COMMAND_LIMIT.exec(first);
  const providerLimit = model ? PROVIDER_LIMIT.exec(first) : null;
  if (commandLimit || providerLimit) {
    const limit = commandLimit ? limitText(commandLimit[1]!) : durationText(Number(providerLimit![1]) * 1000);
    return {
      kind: "time_limit",
      sentence: commandLimit ? `The command ran past its time limit of ${limit}.` : `${who} did not answer within the time limit of ${limit}.`,
      help: "Raise the limit in Settings › Run limits, or ask for less in one task.",
      copy: null,
      short: "time limit",
    };
  }
  const status = model ? (STATUS_HEAD.exec(first)?.[1] ?? STATUS_TAIL.exec(raw.trimEnd())?.[1]) : undefined;
  if (status === "429") {
    return {
      kind: "rate_limit",
      sentence: `${who} refused the request: too many requests this minute.`,
      help: `This limit clears in a minute or two.${retryHelp}`,
      copy: null,
      short: "too many requests",
    };
  }
  if (status?.startsWith("5") || (model && UNREACHABLE.test(first))) {
    return {
      kind: "provider_down",
      sentence: status ? `${who} had a problem on its side (error ${status}).` : `${who} could not be reached.`,
      help: `This is not your task's fault; it often clears within minutes.${retryHelp}`,
      copy: null,
      short: status ? `the provider had a problem (${status})` : "the provider could not be reached",
    };
  }
  const line = firstErrorLine(raw, FAILURE_LINE_MAX) ?? "It stopped without an error message.";
  return { kind: "unknown", sentence: oneLine(line), help: null, copy: null, short: oneLine(line, 80) };
}

/** The sentence a failed row shows: the plain sentence of its error. */
export function failureSentence(error: string | undefined, provider: string | undefined): string {
  return classifyFailure(error, provider).sentence;
}

/**
 * The extension's cause of a failure (`failure_line`): the plain sentence of
 * a known kind; an error line no kind matches can quote a command, a folder
 * or output, so it becomes a fixed sentence.
 */
export function extensionFailureSentence(error: string | undefined, provider: string | undefined): string {
  const f = classifyFailure(error, provider);
  return f.kind === "unknown" && (error ?? "").trim() ? "Open Tidegap to read the cause." : f.sentence;
}

/** `temporary` for a failure the retry policy may retry, `permanent` for one it never does. */
function classWord(cls: unknown): string | null {
  if (cls === "transient" || cls === "timeout" || cls === "exit" || cls === "interrupted") return "temporary";
  if (cls === "permanent" || cls === "after_command" || cls === "batch_submit_interrupted") return "permanent";
  return null;
}

export interface Attempts {
  /** `Attempt 1 · too many requests (temporary)`, oldest first. */
  lines: string[];
  /** `Tidegap tried twice, 30 minutes apart.`, or null for one try. */
  tried: string | null;
  /** How many tries ran in this count. */
  count: number;
}

/**
 * The attempts of the task's current count: the `attempt_failed` events
 * since it was created or retried by hand, then its final `failed` event.
 * `nextTry` is the start of the attempt a retry waits for, if one waits;
 * `finalError` the task's stored error, for the final attempt's words.
 */
export function attemptsOf(
  events: readonly TaskEvent[],
  provider: string | undefined,
  fmt: Formatter,
  opts: { nextTry: string | null; finalError?: string },
): Attempts {
  let tries: { at: string; cls: unknown; error: string | undefined }[] = [];
  for (const e of events) {
    if (e.kind === "created" || (e.kind === "rescheduled" && e.details?.reason === "retry")) tries = [];
    if (e.kind === "attempt_failed" || e.kind === "failed") {
      // A final `failed` event carries no error line: the task's stored error is the last attempt's.
      const error = typeof e.details?.error === "string" ? e.details.error : e.kind === "failed" ? opts.finalError : undefined;
      tries.push({ at: e.at, cls: e.details?.failure_class, error });
    }
  }
  const lines = tries.map((t, i) => {
    const word = classWord(t.cls);
    const short = t.error !== undefined ? classifyFailure(t.error, provider).short : null;
    const what = [short, word ? `(${word})` : null].filter(Boolean).join(" ");
    return `Attempt ${i + 1} · ${fmt.when(t.at)}${what ? ` · ${what}` : ""}`;
  });
  if (opts.nextTry) lines.push(`Attempt ${tries.length + 1} · ${fmt.when(opts.nextTry)} · waits to run`);
  let tried: string | null = null;
  if (tries.length >= 2) {
    const span = Date.parse(tries[tries.length - 1]!.at) - Date.parse(tries[0]!.at);
    const apart = durationText(Math.max(0, span), true);
    tried = tries.length === 2 ? `Tidegap tried twice, ${apart} apart.` : `Tidegap tried ${tries.length} times over ${apart}.`;
  }
  return { lines, tried, count: tries.length };
}
