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
 * The same scope fails a job refusal closed: an extension reads only the
 * sentences {@link shownJobRefusal} knows name no stored text. Run now on a
 * job that paused itself quotes the failed run's error line, which can quote
 * a command or a prompt; the extension reads the state alone.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { displayTitle, JOB_AUTO_PAUSE_FAILURES, type JobRecord, type TaskRecord } from "@tidegap/core";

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

/** What an extension caller reads for a job refusal that no rule of {@link SAFE_JOB_REFUSALS} lets through. */
export const JOB_REFUSED = "Tidegap refused this action.";

const ID = String.raw`[\w.~:-]{1,80}`;

/**
 * The job refusals of core an extension caller may read as they are. Each
 * names only a job's or a run's id, a state, a time or a number, never a
 * title, a prompt, a command or a run's output. A sentence core rewords or
 * adds reaches an extension as {@link JOB_REFUSED} until a rule here names it.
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
 * A job refusal's sentence. For an extension caller it fails closed: a
 * sentence of {@link SAFE_JOB_REFUSALS} as it is, a job that paused itself
 * without the failed run's error line, anything else {@link JOB_REFUSED}.
 */
export function shownJobRefusal(message: string): string {
  if (extensionRequest.getStore() !== true) return message;
  if (message.startsWith(`${PAUSED_BY_FAILURES}: `)) return PAUSED_BY_FAILURES;
  return SAFE_JOB_REFUSALS.some((rule) => rule.test(message)) ? message : JOB_REFUSED;
}
