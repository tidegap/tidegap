/**
 * The one place a task's or a job's title is chosen for an answer
 * (title-source KTD4-KTD6). The browser extension never gets a title
 * Tidegap cut from a prompt or a command: for a request of an extension
 * caller, a title whose stored source is not exactly `typed` (NULL from an
 * older writer, `derived`, any other text) is the server's words, `Claude
 * Code task` or `Claude Code job`, else `Task` or `Job`. A typed title is
 * as before. Outside that scope (the page, the Mac app, the CLI, MCP, the
 * channels) every title is as before.
 *
 * `handleApi` enters the scope once per extension request; no route checks
 * the caller for a title. The mark lives only in that request's async
 * context. Rule: nothing built inside the scope (a cache, a shared read, a
 * timer) may hold a title that another request then answers with.
 *
 * The same scope fails a task or a job refusal closed: an extension reads
 * only the sentences {@link shownTaskRefusal} and {@link shownJobRefusal}
 * know name no stored text. Run now on a job that paused itself quotes the
 * failed run's error line, which can quote a command or a prompt; the
 * extension reads the state alone. It also keeps local paths out of the
 * summary's readiness notes ({@link shownReadiness}).
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { displayTitle, JOB_AUTO_PAUSE_FAILURES, type JobRecord, type Readiness, type TaskRecord } from "@tidegap/core";

/** A runner's name in plain words, by the provider a task or a job names. */
export const RUNNER_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
  ollama: "Ollama",
  "claude-code": "Claude Code",
  command: "command",
};

const extensionRequest = new AsyncLocalStorage<true>();

/** Run `fn` as an extension caller's request: every title it reads through this module is fail-closed. */
export function asExtension<T>(fn: () => T): T {
  return extensionRequest.run(true, fn);
}

/** `Claude Code task`, `Command job`; `Task` or `Job` for a runner this server does not name. */
function runnerWords(provider: string | undefined, noun: "task" | "job"): string {
  const name = provider !== undefined && Object.hasOwn(RUNNER_NAMES, provider) ? RUNNER_NAMES[provider]! : undefined;
  if (!name) return noun === "task" ? "Task" : "Job";
  return `${name[0]!.toUpperCase()}${name.slice(1)} ${noun}`;
}

/**
 * A task's `title` and `display_title`. `provider` is the one the task item
 * names. For an extension caller a title that is not typed becomes `null`
 * and `display_title` the words; a row with no title and no prompt (a
 * closure) shows its id, as before.
 */
export function shownTaskTitle(r: TaskRecord<unknown>, provider: string | undefined): { title: string | null; display_title: string } {
  const title = r.title ?? null;
  const derived = displayTitle(r);
  if (extensionRequest.getStore() !== true || (title && r.titleSource === "typed")) return { title, display_title: derived ?? r.taskId };
  return { title: null, display_title: derived === undefined ? r.taskId : runnerWords(provider, "task") };
}

/** A job's title; for an extension caller the words unless the stored source is `typed`. */
export function shownJobTitle(job: Pick<JobRecord, "title" | "titleSource" | "template">): string {
  if (extensionRequest.getStore() !== true || job.titleSource === "typed") return job.title;
  return runnerWords(job.template.runner === "command" ? "command" : job.template.provider, "job");
}

/** The refusal of Run now on a job that paused itself, which names the failed run's error line after this. */
const PAUSED_BY_FAILURES = `job is paused after ${JOB_AUTO_PAUSE_FAILURES} failures`;

/** What an extension caller reads for a task or job refusal that no rule here lets through. */
export const REFUSED = "Tidegap refused this action.";

const ID = String.raw`[\w.~:-]{1,80}`;
const STATUS = "(?:queued|scheduled|running|submitted|completed|failed|cancelled)";
/** An instant as `Date.toISOString()` writes it; the only form an echo of the caller's input may take. */
const ISO = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z`;

/**
 * The job refusals of core an extension caller may read as they are. Each
 * names only a job's or a run's id, a state, a time or a number, never a
 * title, a prompt, a command or a run's output. A sentence core rewords or
 * adds reaches an extension as {@link REFUSED} until a rule here names it.
 */
const SAFE_JOB_REFUSALS: readonly RegExp[] = [
  new RegExp(`^job "${ID}" not found$`),
  /^job was removed$/,
  /^job ended \(its (?:end date(?: \([\dT:.+Z-]{10,30}\))? passed|runs are done)\); add a new job$/,
  new RegExp(`^job ${ID} has a corrupt template; remove it and create it again$`),
  new RegExp(`^job ${ID} changed meanwhile; try again$`),
  /^job changed meanwhile \(revision \d+\); reload it and try again$/,
  /^job is (?:already paused|not paused|paused)$/,
  /^an occurrence is already running$/,
  new RegExp(`^a run is already starting at (?:[A-Z][a-z]{2} )?\\d{2}:\\d{2} \\(${ID}\\)$`),
];

/**
 * The task refusals an extension caller may read as they are: core's
 * `TaskActionError` and `InvalidDeadlineError` sentences for the actions an
 * extension can take (cancel, run now, reschedule, later, retry), and the
 * page server's own cancel refusals. Each names only a task's or a job's id,
 * a status, a time, a number or fixed words. The caller's own input comes
 * back only as an ISO instant the server parsed (a deadline, an `at`); a
 * sentence that echoes free text fails closed.
 */
const SAFE_TASK_REFUSALS: readonly RegExp[] = [
  new RegExp(`^(?:cancelTask|runNow|reschedule|later|retryLater|retryTask): task "${ID}" not found$`),
  new RegExp(`^(?:runNow|reschedule): task ${ID} is ${STATUS}(?: \\(closure-based\\))?; only queued or scheduled provider-call tasks can (?:run now|be rescheduled)$`),
  new RegExp(String.raw`^reschedule: task ${ID} failed: (?:No window inside the deadline keeps the task under \d+\.\d gCO2e\. Cheapest reachable window costs \d+\.\d gCO2e\.|no window)$`),
  /^reschedule: a day must span 1 to 25 hours, got -?\d+\.\d h$/,
  /^reschedule: (?:\{notBefore\} takes only an optional deadline|pass exactly one of \{deadline\}, \{at\}, \{dayStart, dayEnd\} or \{notBefore\}|a day target needs both dayStart and dayEnd)$/,
  new RegExp(`^reschedule: (?:at|dayEnd) is in the past: ${ISO}$`),
  new RegExp(
    `^later: task ${ID}: (?:task is ${STATUS}; only queued or scheduled provider-call tasks can move|a delay must be a positive duration|needs the reset time|less than one hour of tonight is left|the reset time ${ISO} is in the past|already planned for (?:\\d{4}-\\d{2}-\\d{2} )?\\d{2}:\\d{2})$`,
  ),
  new RegExp(`^retry(?:Later|Task): task ${ID} has status ${STATUS}; retry is only valid on failed tasks$`),
  new RegExp(
    `^retry(?:Later|Task): task ${ID} stopped during its Batch submit, and the provider may have accepted the batch; a retry could run and bill it twice, so check the provider's batch list and enqueue the task again only if no batch exists$`,
  ),
  new RegExp(`^retry(?:Later|Task): task ${ID} is closure-based; only provider-call tasks can be retried$`),
  new RegExp(
    `^retry(?:Later|Task): task ${ID} lost its batch: its poll still failed a day after the deadline, and the batch may have run and been billed; a retry could run and bill it twice, so check the provider's batch list and enqueue the task again only if the batch has no result$`,
  ),
  new RegExp(`^retry(?:Later|Task): task ${ID} is a run of job ${ID}, which retries failed runs itself; use run now on the job$`),
  new RegExp(`^retry(?:Later|Task): task ${ID} was just claimed by another process \\(racing tick\\?\\)$`),
  new RegExp(`^cancel: task ${ID} is ${STATUS}; only pending tasks can be cancelled$`),
  // `ASKED.cancelStarted` of views/actions.ts (which imports this module).
  /^It started before you confirmed, so it was not cancelled\. Cancel it again to stop its run\.$/,
  new RegExp(`^Invalid deadline: expected an ISO-8601 timestamp in the future, received "${ISO}"$`),
];

/** `message` for an extension caller when a rule names it whole, else {@link REFUSED}; as it is outside the scope. */
function failClosed(message: string, rules: readonly RegExp[]): string {
  if (extensionRequest.getStore() !== true) return message;
  return rules.some((rule) => rule.test(message)) ? message : REFUSED;
}

/**
 * A job refusal's sentence. For an extension caller it fails closed: a
 * sentence of {@link SAFE_JOB_REFUSALS} as it is, a job that paused itself
 * without the failed run's error line, anything else {@link REFUSED}.
 */
export function shownJobRefusal(message: string): string {
  if (extensionRequest.getStore() === true && message.startsWith(`${PAUSED_BY_FAILURES}: `)) return PAUSED_BY_FAILURES;
  return failClosed(message, SAFE_JOB_REFUSALS);
}

/** A task refusal's sentence; for an extension caller a sentence of {@link SAFE_TASK_REFUSALS}, else {@link REFUSED}. */
export function shownTaskRefusal(message: string): string {
  return failClosed(message, SAFE_TASK_REFUSALS);
}

/** The CLI probe's note on a `TIDEGAP_CLAUDE_BIN` that cannot run, after its `=<configured path>`. */
const CLAUDE_BIN = "TIDEGAP_CLAUDE_BIN";
const NOT_EXECUTABLE = " is not an executable file; claude-code tasks cannot run until it points at the claude binary";

/** Readiness notes that name no local path, user, host or setting value. */
const SAFE_NOTES: readonly RegExp[] = [
  /^first tick within 5 minutes$/,
  /^the tick daemon paused while (?:the Mac|the computer) slept \((?:\d{2}:\d{2}\u2013\d{2}:\d{2}|about \d+ minutes)\)$/,
];

/**
 * A readiness answer. For an extension caller its notes fail closed: the
 * `TIDEGAP_CLAUDE_BIN` note names the setting without its value (a local
 * path), a note of {@link SAFE_NOTES} is as it is, any other note is left
 * out. Every other field names no local data.
 */
export function shownReadiness<R extends Pick<Readiness, "notes">>(readiness: R): R {
  if (extensionRequest.getStore() !== true) return readiness;
  const notes = readiness.notes.flatMap((note) => {
    if (note.startsWith(`${CLAUDE_BIN}=`) && note.endsWith(NOT_EXECUTABLE)) return [`${CLAUDE_BIN}${NOT_EXECUTABLE}`];
    return SAFE_NOTES.some((rule) => rule.test(note)) ? [note] : [];
  });
  return { ...readiness, notes };
}
