/**
 * `GET /api/view/task/<id>` (redesign U18): the task pane, ready to draw,
 * per runner (a model, Claude Code, a command) and status (waiting,
 * running, in a provider batch, completed, failed, cancelled). The result
 * or the failure comes first, then the sections in the design's order;
 * every label, time and sentence is written here, and the page draws.
 *
 * Task text is untrusted: results, prompts, errors and output are text,
 * never markup, with control characters removed. A long text is cut at
 * {@link TEXT.lines} lines with the exact count of the rest; `?full=<id>`
 * answers that section in full, up to {@link TEXT.fullLines} lines.
 * Attachments come by name and size, each with the API path of its index
 * in the task's own folder, never a file path.
 *
 * `?open=1` marks an unread finished task read in the same request (once:
 * the second open finds it read). `?group=<id>`, the Agenda group the pane
 * was opened from, gives where it sits there (`2 of 14 today`) and the
 * previous and next task ids, in the Agenda's order; `group=journal` with
 * the Journal's filters gives the place in the Journal's order instead.
 */

import {
  ATTACHMENT_TYPES,
  forkCommand,
  formatBytes,
  isRepeating,
  loadRunLimitSettings,
  parseBody,
  redactPrompt,
  REGION_CATALOG,
  resumeCommand,
  retryPolicyText,
  runLimitsText,
  taskAttachments,
  taskAttachmentsSkipped,
  taskHistory,
  newestDispatch,
  runWaits,
  taskOrigin,
  taskPrompt,
  taskProvider,
  taskResultText,
  taskRunLimitsView,
  taskSummaryError,
  taskSummaryText,
  verifyReceipt,
  type JobRecord,
  type Readiness,
  type TaskEvent,
  type TaskRecord,
} from "@tidegap/core";

import { taskSummary, taskProviderModel } from "../../commands/queue.js";
import { ATTACH_KEEP_DAYS, attachmentExists, attachmentsRoot } from "../../jobs/attachments.js";
import { cachedForecast, type ApiContext, type ApiResponse } from "../api.js";
import { attachmentOpenState, attachmentSaveState, commandOf, NOTES, REASONS, taskActionStates, type ActionState, type ActionStates } from "./actions.js";
import { jobRunNowState } from "./job-rules.js";
import { listPlace } from "./agenda.js";
import { journalPlace } from "./journal.js";
import { attemptsOf, classifyFailure, plainText } from "./failures.js";
import { dueAt, holdingTask, lateCauses, readinessOrNone, RUNNER_NAMES, serviceOff, type LateCause } from "./needs-you.js";
import { cancelLabel, clipEnd, lateLine, runnerName, taskMenu, type Band } from "./rows.js";
import { bandOf, countText, durationText, formatterFor, gramsText, WORDS, type Formatter } from "./words.js";

/** How much of a long text the pane shows before "Show all N lines". */
const TEXT = {
  /** Lines shown before the rest is folded. */
  lines: 40,
  /** Characters shown before the rest is folded. */
  chars: 8_000,
  /** Most lines of one `?full=` answer. */
  fullLines: 5_000,
  /** Most characters of one `?full=` answer. */
  fullChars: 400_000,
  /** Progress lines a running command shows. */
  progress: 20,
  /** History lines shown, the newest. */
  history: 30,
} as const;

/** The forecast points of a region's next 72 hours, or none when the feed fails. */
export async function forecastPoints(ctx: ApiContext, region: string): Promise<{ t: string; g: number }[]> {
  try {
    return (await cachedForecast(ctx, region, 72)).points;
  } catch {
    return [];
  }
}

/** One button of the pane. */
export interface PaneAct {
  /** An `action_states` key; `copy` (with `section`), `open_job`, `run_job_now`, `open_task`. */
  key: string;
  label: string;
  state: ActionState;
  /** `copy`: the section whose text it copies (`result`, `error`, `output`, `prompt`, `command`, `title`). */
  section?: string;
  /** `copy`: the whole text when the section shows only its start; fetch `?full=<section>` first. */
  full?: boolean;
  task_id?: string;
  job_id?: string;
}

/** A text section: the text shown, and the rest when it is long. */
export interface TextBlock {
  text: string;
  /** `Show all 38 lines`, with the count of lines not shown; null when all is shown. */
  more: { label: string; hidden: number; full: string } | null;
}

export interface Row {
  label: string;
  value: string;
  /** The value is a copy chip. */
  copy?: true;
}

export type Section =
  | {
      id: "failure";
      title: null;
      sentence: string;
      help: string | null;
      copy: { lead: string; value: string } | null;
      tried: string | null;
      /** What Tidegap did, then what helps, as the callout's second line. */
      body: string | null;
    }
  | { id: "attempts"; title: string; lines: string[] }
  | ({ id: "error"; title: string; folded: true } & TextBlock)
  | ({ id: "result" | "output" | "summary"; title: string } & TextBlock)
  | ({ id: "prompt"; title: string; copy: PaneAct | null } & TextBlock)
  | { id: "summary_missing"; title: string; text: string }
  | { id: "why"; title: null; text: string }
  | { id: "batch"; title: null; text: string }
  | { id: "hidden"; title: string; text: string }
  | { id: "progress"; title: string; lines: string[]; new_lines: string | null; seq: number | null }
  | { id: "schedule"; title: string; rows: Row[] }
  | { id: "from"; title: string; line: string; hint: string | null; copy: { text: string; value: string } | null; acts: PaneAct[] }
  | ({ id: "command"; title: string; command: string; folder: string } & Pick<TextBlock, "more">)
  | { id: "conversation"; title: string; turns: ({ who: string; role: "user" | "assistant" } & TextBlock)[]; more: string | null; reply: Reply | null; note: string | null; earlier: PaneAct | null }
  | { id: "attachments"; title: string; items: Attachment[] }
  | { id: "receipt"; title: string; text: string; mark: ReceiptMark; numbers_label: string; numbers: Row[] }
  /** A section whose builder failed: its title and one ready sentence; the rest of the pane still answers. */
  | { id: "unreadable"; title: string | null; text: string }
  | { id: "history"; title: string; lines: string[] }
  | { id: "details"; title: string; folded: true; rows: Row[] };

export interface Reply {
  placeholder: string;
  note: string;
  send: string;
  key: string;
  state: ActionState;
  /** The toast once the reply is taken (design "Reply queued · starts within 5 minutes."). */
  sent: string;
}

export interface Attachment {
  name: string;
  /** The file name a download is saved under: the base name only, its type's own extension. */
  save_name: string;
  /** `PNG · 84 KB`: the file's kind and size. */
  size: string;
  image: boolean;
  /** The API path of the file, or null when it cannot be opened. */
  path: string | null;
  /** `Expired: files are kept 7 days`, `Not attached: …`, or null. */
  line: string | null;
  acts: PaneAct[];
}

const ALLOWED: ActionState = { allowed: true };
/** The longest title the pane's head shows: the pane is where a long title is read in full. */
const PANE_TITLE_MAX = 300;

/** Untrusted text as text: control characters and bidirectional overrides out (newlines and tabs kept). */
function clean(text: string): string {
  return plainText(text, { multiline: true });
}

/** An untrusted name or line on one line, cut to `max`. */
function line1(text: string, max: number): string {
  return clipEnd(plainText(text), max);
}

/** `1 line`, `38 lines`. */
function linesText(n: number): string {
  return `${countText(n)} ${n === 1 ? "line" : "lines"}`;
}

/**
 * A long text cut at `lines` lines or `chars` characters, whichever comes
 * first, with the exact count of lines not shown and `?full=<section>`.
 */
export function bounded(raw: string, section: string, full = false): TextBlock {
  const text = clean(raw);
  // A final newline ends the last line; it starts no line of its own.
  const all = text.replace(/\r?\n$/, "").split(/\r?\n/);
  const maxLines = full ? TEXT.fullLines : TEXT.lines;
  const maxChars = full ? TEXT.fullChars : TEXT.chars;
  let shown = Math.min(all.length, maxLines);
  let chars = 0;
  for (let i = 0; i < shown; i++) {
    chars += all[i]!.length + 1;
    if (chars > maxChars) {
      shown = Math.max(1, i);
      break;
    }
  }
  const hidden = all.length - shown;
  const body = all.slice(0, shown).join("\n");
  const cut = shown === 1 && body.length > maxChars ? `${Array.from(body.slice(0, maxChars + 1)).slice(0, maxChars).join("")}…` : body;
  if (hidden === 0 && cut === body) return { text: body, more: null };
  if (full) {
    const label = hidden > 0 ? `${linesText(hidden)} more are not shown here.` : "The line is cut here.";
    return { text: cut, more: { label, hidden, full: section } };
  }
  return { text: cut, more: { label: `Show all ${linesText(all.length)}`, hidden, full: section } };
}

/** `France (FR)`, or the code alone for a region the catalogue does not know. */
function regionName(code: string): string {
  const entry = REGION_CATALOG[code];
  return entry ? `${entry.name} (${code})` : line1(code, 40);
}

/** The last part of a folder path: a project name a line may show. */
function folderName(cwd: string | undefined): string | null {
  const name = cwd?.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  return name ? line1(name, 80) : null;
}

/**
 * The pane's title in full (rows show the cut one): the task's own title, or
 * the first line of its prompt, with what the task asks to redact removed;
 * one line, cleaned, bounded at {@link PANE_TITLE_MAX} characters.
 */
export function paneTitle(r: TaskRecord<unknown>): string {
  if (r.title) return line1(r.title, PANE_TITLE_MAX);
  const spec = orElse(() => parseBody(r.bodyJson), undefined);
  if (typeof spec?.prompt === "string") {
    const first = redactPrompt(spec.prompt, spec.redactInReceipt)
      .split(/\r?\n/)
      .map((l) => plainText(l).replace(/\s+/g, " ").trim())
      .find((l) => l.length > 0);
    if (first) return clipEnd(first, PANE_TITLE_MAX);
  }
  return line1(String(taskSummary(r).display_title), PANE_TITLE_MAX);
}

/** The runner kind the pane draws by. */
export type Runner = "model" | "claude_code" | "command";

function runnerOf(r: TaskRecord<unknown>): Runner {
  const p = taskProvider(r);
  return p === "command" ? "command" : p === "claude-code" ? "claude_code" : "model";
}

/** Who made a change, as the History and the header say it. */
function byText(actor: string | undefined): string {
  if (!actor) return "";
  if (actor === "page") return "by you on this page";
  if (actor === "cli") return "from a terminal";
  if (actor === "telegram") return "from Telegram";
  if (actor === "openclaw") return "from OpenClaw";
  if (actor.startsWith("client:")) return `from ${line1(actor.slice(7), 40)}`;
  if (actor.startsWith("agent:")) return "by an agent";
  return "";
}

const EVENT_WORDS: Readonly<Record<string, string>> = {
  created: "Queued",
  rescheduled: "Moved",
  postponed: "Moved later",
  expedited: "Set to run now",
  cancelled: "Cancelled",
  dispatched: "Started",
  completed: "Finished",
  failed: "Failed",
  attempt_failed: "An attempt failed",
  deferred: "Waited for the Claude limit",
  replied: "Replied to",
  notified: "The session that queued it was told",
  result_file: "Wrote its result file",
};

/** The History: one line per change that a person can act on, newest last. */
function historyLines(events: readonly TaskEvent[], fmt: Formatter): string[] {
  const lines: string[] = [];
  for (const e of events) {
    let what = EVENT_WORDS[e.kind];
    if (!what) continue;
    if (e.kind === "rescheduled" && e.details?.reason === "retry") what = "Retried";
    const by = e.kind === "dispatched" || e.kind === "completed" || e.kind === "failed" || e.kind === "attempt_failed" ? "" : byText(e.actor);
    lines.push(`${fmt.dayTime(e.at)} · ${what}${by ? ` ${by}` : ""}`);
  }
  return lines.slice(-TEXT.history);
}

/** The newest event of `kind`, or undefined. */
function newest(events: readonly TaskEvent[], kind: string): TaskEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) if (events[i]!.kind === kind) return events[i];
  return undefined;
}

/** When a retry waits for its next attempt: the attempt's earliest start, or null. */
function retryWait(r: TaskRecord<unknown>, events: readonly TaskEvent[]): string | null {
  if (r.status !== "queued" && r.status !== "scheduled") return null;
  let at: string | null = null;
  for (const e of events) {
    if (e.kind === "created" || (e.kind === "rescheduled" && e.details?.reason === "retry")) at = null;
    if (e.kind === "attempt_failed") at = typeof e.details?.retry_at === "string" ? e.details.retry_at : null;
    else if (e.kind === "dispatched" || e.kind === "expedited") at = null;
  }
  if (!at) return null;
  // A later move replaces the policy's start.
  const due = dueAt(r);
  return Number.isFinite(due) && due > Date.parse(at) ? new Date(due).toISOString() : at;
}

/** "by today 23:59", "before the Claude limit resets", or null without one. */
function deadlineWords(r: TaskRecord<unknown>, fmt: Formatter): string | null {
  if (r.deadlineKind === "quota_reset") return /^(claude|anthropic|claude-code)$/i.test(r.quotaProvider ?? "") ? "before the Claude limit resets" : "before the limit resets";
  return r.deadline && Number.isFinite(Date.parse(r.deadline)) ? fmt.dayTime(r.deadline) : null;
}

/** "after 2 tries", or empty for one. */
function triesText(n: number): string {
  return n >= 2 ? ` after ${n === 2 ? "2 tries" : `${countText(n)} tries`}` : "";
}

/** One part of the head's line: words, the grid band of the hour, or the receipt's mark. */
export type HeadPart = { text: string } | { band: Band } | { mark: ReceiptMark };

/** The receipt's mark, as the verifier and the grid source say it. */
export interface ReceiptMark {
  text: string;
  tone: "ok" | "muted" | "warn";
}

/** "OpenAI · gpt-5-mini", "Claude Code", "Command": who runs the task, for the head. */
function runnerPart(r: TaskRecord<unknown>, runner: Runner): string | null {
  const name = runnerName(r);
  if (!name) return null;
  if (runner !== "model") return line1(name, 40);
  return line1([name, taskProviderModel(r).model].filter(Boolean).join(" · "), 120);
}

/**
 * The line under the title, in parts, as the mockups draw it: when, then the
 * band of the hour, then what else the person needs (the deadline, the
 * grams, who runs it, the receipt's mark). Grams show only with a measured
 * value or the forecast's estimate; the mark is the verifier's.
 */
function headParts(
  r: TaskRecord<unknown>,
  events: readonly TaskEvent[],
  tries: number,
  fmt: Formatter,
  nowMs: number,
  extra: { runner: Runner; band: Band | null; mark: ReceiptMark | null; late: boolean; wait?: string; stopping: boolean },
): HeadPart[] {
  const parts: (HeadPart | null)[] = [];
  const text = (t: string | null | undefined) => (t ? { text: t } : null);
  const band = extra.band ? { band: extra.band } : null;
  const by = deadlineWords(r, fmt);
  const finish = by ? (r.deadlineKind === "quota_reset" ? `must finish ${by}` : `must finish by ${by}`) : null;
  switch (r.status) {
    case "queued":
    case "scheduled": {
      const due = dueAt(r);
      if (!r.scheduledFor || !Number.isFinite(due)) parts.push(text("not planned yet"), text(finish));
      // A due task (Run now, Retry, a reply) starts at the next check: who runs it, not a clean hour (mockup `task-reply`).
      // A late task says so, as its row does: "starts within 5 minutes" would contradict the list.
      else if (due <= nowMs) parts.push(text(extra.late ? `late ${durationText(nowMs - due)}` : (extra.wait ?? "starts within 5 minutes")), text(runnerPart(r, extra.runner)));
      else parts.push(text(`runs ${fmt.dayTime(due)}`), band, text(finish));
      break;
    }
    case "running": {
      const since = newestDispatch(events)?.at;
      parts.push(text(since ? `since ${fmt.time(since)} · ${durationText(nowMs - Date.parse(since))}` : null), text(finish));
      break;
    }
    case "submitted": {
      const sent = newestDispatch(events)?.at;
      parts.push(text(sent ? `sent ${fmt.time(sent)}` : null), band, text(r.deadline ? `answer by ${fmt.dayTime(r.deadline)}` : null));
      break;
    }
    case "completed": {
      const ran = r.receipt?.ranAt ?? newestDispatch(events)?.at ?? r.completedAt;
      const took = typeof r.receipt?.durationMs === "number" ? ` · ${durationText(r.receipt.durationMs)}` : "";
      const when = tries >= 2 && r.completedAt ? `${fmt.dayTime(r.completedAt)}${triesText(tries)}` : ran ? `ran ${fmt.dayTime(ran)}${took}` : null;
      // No number without a measured value or the forecast's estimate.
      const grams = r.receipt?.actualCarbonGCo2 ?? r.receipt?.estimatedCarbonGCo2;
      parts.push(text(when), text(typeof grams === "number" ? `${gramsText(grams)} CO₂e` : null), band, extra.mark ? { mark: extra.mark } : null);
      break;
    }
    case "failed":
      parts.push(text(r.completedAt ? `${fmt.dayTime(r.completedAt)}${triesText(tries)}` : null), text(runnerPart(r, extra.runner)));
      break;
    case "cancelled": {
      const e = newest(events, "cancelled");
      const who = byText(e?.actor);
      const at = e?.at ?? r.completedAt;
      const when = `${who ? `${who}, ` : ""}${at ? fmt.dayTime(at) : ""}`.replace(/^, /, "");
      // Its run has not ended yet: "nothing ran" would be false.
      parts.push(text(when), text(extra.stopping ? "stopping: its run has not ended yet" : r.receipt ? null : "nothing ran, no carbon"));
      break;
    }
  }
  return parts.filter((p): p is HeadPart => p !== null);
}

/** The words of the head's parts, one line: the head's `line`, for clients that draw it as text. */
function partsLine(parts: readonly HeadPart[], state: string): string {
  return parts.flatMap((p) => ("text" in p ? [p.text] : "mark" in p ? [p.mark.text] : [])).join(" · ") || state;
}

/** The intensity of the forecast hour that holds `ms`, or undefined. */
function intensityAt(points: readonly { t: string; g: number }[], ms: number): number | undefined {
  for (const p of points) {
    const t = Date.parse(p.t);
    if (ms >= t && ms < t + 3_600_000) return p.g;
  }
  return undefined;
}

/** "Why 15:00: …" of a waiting task with a planned time ahead, or null. */
async function whyLine(points: Promise<{ t: string; g: number }[]>, r: TaskRecord<unknown>, fmt: Formatter, nowMs: number): Promise<{ text: string; band: Band | null } | null> {
  if (r.status !== "queued" && r.status !== "scheduled") return null;
  // A reply waits for no clean hour, due or not (design `task-reply`).
  if (r.parentTaskId) return { text: "A reply runs at the next check, not at a clean hour: you are waiting for it.", band: null };
  const due = dueAt(r);
  if (!r.scheduledFor || !Number.isFinite(due) || due <= nowMs) return null;
  const head = `Why ${fmt.time(due)}:`;
  if (r.notBefore && r.notBefore === r.scheduledFor) return { text: `${head} you picked this exact time.`, band: null };
  const by = r.deadlineKind === "quota_reset" ? "before the Claude limit resets" : "before the deadline";
  const from = r.notBefore && Date.parse(r.notBefore) > nowMs ? `from ${fmt.when(r.notBefore)}` : "from now";
  const est = typeof r.estimatedCarbonGCo2 === "number" ? ` Estimated ${gramsText(r.estimatedCarbonGCo2)} CO₂e.` : "";
  const curve = await points;
  const g = intensityAt(curve, due);
  if (g === undefined) return { text: `${head} the cleanest hour Tidegap found ${from} ${by}.${est}`, band: null };
  const g0 = intensityAt(curve, nowMs);
  const less = g0 !== undefined && g0 > g ? `, ${Math.round(((g0 - g) / g0) * 100)}% less than now` : "";
  return { text: `${head} it is the cleanest hour ${from} ${by}, ${Math.round(g)} g/kWh${less}.${est}`, band: bandOf(g) };
}

/** The copy act of a text section, or null when the pane does not show that section. */
function copyAct(copies: ReadonlyMap<string, boolean>, section: string, label: string): PaneAct | null {
  const cut = copies.get(section);
  return cut === undefined ? null : { key: "copy", label, state: ALLOWED, section, ...(cut ? { full: true } : {}) };
}

/**
 * The pane's acts, in the mockups' order, from the task's action states.
 * One Copy, of the text the pane leads with: the result or output of a
 * finished task, the error of a failed one, the prompt or command of a
 * cancelled one (a waiting task copies its prompt at its Prompt section).
 * Acts that cannot apply while a task runs are not sent as grey twins:
 * Cancel carries the one line that says why (mockup `task-running`). A task
 * in a provider batch leads with Cancel, then Run now and Move grey with
 * their reason (mockup `task-batch`). A job's run has no Retry: the pane's
 * note says when the job tries again (mockup `task-job-run`).
 */
function actsOf(r: TaskRecord<unknown>, runner: Runner, states: ActionStates, job: JobRecord | undefined, jobRunNow: ActionState | undefined, copies: ReadonlyMap<string, boolean>): PaneAct[] {
  const acts: PaneAct[] = [];
  const add = (key: string, label: string, state: ActionState | undefined = states[key]) => {
    if (state) acts.push({ key, label, state });
  };
  const cancel = () => {
    const state = states.cancel;
    add("cancel", cancelLabel(r, WORDS.acts.cancelTask), r.status === "running" && state?.allowed ? { ...state, note: REASONS.whileRunning } : state);
  };
  if (r.status === "submitted") cancel();
  if (r.status !== "running") {
    add("runNow", WORDS.acts.runNow);
    add("later", WORDS.acts.move);
  }
  const jobRun = !!r.jobId && r.status === "failed" && states.retry?.allowed !== true;
  if (jobRun) {
    acts.push({ key: "open_job", label: WORDS.acts.openJob, state: ALLOWED, job_id: r.jobId! });
    if (job && jobRunNow) acts.push({ key: "run_job_now", label: WORDS.acts.runJobNow, state: jobRunNow, job_id: r.jobId! });
  } else add("retry", runner === "command" ? WORDS.acts.runAgain : WORDS.acts.retry);
  add("reply", WORDS.acts.reply);
  // Cancel's undo toast or question is its action state's, as on the row.
  if (r.status !== "submitted") cancel();
  add("stopSeries", WORDS.acts.stopSeries);
  const lead =
    r.status === "completed"
      ? (copyAct(copies, "result", WORDS.acts.copyResult) ?? copyAct(copies, "output", WORDS.acts.copyOutput))
      : r.status === "failed"
        ? copyAct(copies, "error", WORDS.acts.copyError)
        : r.status === "cancelled"
          ? (copyAct(copies, "prompt", WORDS.acts.copyPrompt) ?? copyAct(copies, "command", WORDS.acts.copyCommand))
          : null;
  if (lead) acts.push(lead);
  if (states.markRead) acts.push({ key: r.readAt ? "markUnread" : "markRead", label: r.readAt ? WORDS.acts.markUnread : WORDS.acts.markRead, state: states.markRead });
  return acts;
}

/** The "From" section: who queued the task and the way back to its session. */
function fromSection(r: TaskRecord<unknown>, job: JobRecord | undefined, fmt: Formatter): Section | null {
  const at = fmt.dayTime(r.enqueuedAt);
  const acts: PaneAct[] = [];
  let line: string;
  if (r.jobId) {
    line = job ? `A run of the job “${line1(job.title, 80)}”, ${at}` : `A run of a job, ${at}`;
    acts.push({ key: "open_job", label: WORDS.acts.openJob, state: ALLOWED, job_id: r.jobId });
  } else if (r.parentTaskId) {
    line = `A reply to an earlier task, ${at}`;
    acts.push({ key: "open_task", label: "Open the earlier task", state: ALLOWED, task_id: r.parentTaskId });
  } else {
    const agent = taskOrigin(r)?.agent;
    const folder = folderName(r.originCwd);
    const who = agent === "claude-code" ? "A Claude Code session" : agent === "codex" ? "A Codex session" : r.originHost?.startsWith("agent") ? "An agent" : null;
    line = who ? `${who}${folder ? ` in ${folder}` : ""}, ${at}` : `Queued ${at}${folder ? ` in ${folder}` : ""}`;
  }
  const resume = resumeCommand(r);
  const copy = resume ? { text: `claude --resume ${r.originSessionId!}`, value: resume } : null;
  const hint = resume ? "Back to the session that queued this task: run this in a terminal." : null;
  const fork = forkCommand(r);
  const session = r.receipt?.session;
  const ran =
    session?.mode === "fork"
      ? `Ran in a copy of the session that queued it${folderName(r.originCwd) ? ` in ${folderName(r.originCwd)}` : ""}.`
      : session?.mode === "fresh"
        ? "Ran in a new session."
        : null;
  return {
    id: "from",
    title: WORDS.pane.from,
    line: ran ? `${line}. ${ran}` : line,
    hint: fork && !resume ? "Open the copy it ran in: run this in a terminal." : hint,
    copy: copy ?? (fork ? { text: "claude --resume …", value: fork } : null),
    acts,
  };
}

/** The verifier's outcome on the stored receipt, as `tidegap verify` reads it; `unverifiable` when the verifier cannot read it (a malformed signer key). */
function verifyOutcome(signed: Record<string, unknown> | undefined): string {
  if (!signed) return "legacy-unsigned";
  try {
    return verifyReceipt(signed).outcome;
  } catch {
    return "unverifiable";
  }
}

/** The receipt's mark: mock grid data first, then the verifier's outcome, never a field's presence. */
function receiptMark(r: TaskRecord<unknown>, outcome: string): ReceiptMark {
  if (r.receipt?.gridSource === "mock") return { text: "mock (synthetic, not a measurement)", tone: "warn" };
  if (outcome === "valid") return { text: "signed ✓", tone: "ok" };
  if (outcome === "legacy-unsigned") return { text: "unsigned", tone: "muted" };
  if (outcome === "unverifiable") return { text: "not verified: its signature cannot be read", tone: "warn" };
  return { text: "changed after it was signed", tone: "warn" };
}

/** The receipt in one sentence, its mark, and its numbers behind Show numbers. */
function receiptSection(r: TaskRecord<unknown>, outcome: string, mark: ReceiptMark, fmt: Formatter): Section | null {
  const rc = r.receipt;
  if (!rc || r.status !== "completed") return null;
  const g = rc.intensityGCo2PerKwh;
  const actual = rc.actualCarbonGCo2 ?? rc.estimatedCarbonGCo2;
  const delta =
    typeof rc.deltaPct === "number"
      ? rc.deltaPct < 0
        ? `, ${Math.abs(Math.round(rc.deltaPct))}% under the estimate`
        : rc.deltaPct > 0
          ? `, ${Math.round(rc.deltaPct)}% over the estimate`
          : ", as estimated"
      : "";
  const at = typeof g === "number" ? ` at ${Math.round(g)} g/kWh` : "";
  const text = `Ran ${fmt.when(rc.ranAt)} in ${regionName(rc.region)}${at} · ${typeof actual === "number" ? `${gramsText(actual)} CO₂e` : "no carbon figure"}${delta}`;
  const mock = rc.gridSource === "mock";
  const tokens = typeof rc.totalTokens === "number" ? countText(rc.totalTokens) : null;
  const numbers: Row[] = [
    { label: "Region", value: regionName(rc.region) },
    ...(typeof g === "number" ? [{ label: "Intensity", value: `${Math.round(g)} g/kWh · ${bandOf(g).word}` }] : []),
    ...(typeof rc.estimatedCarbonGCo2 === "number" ? [{ label: "Estimated", value: `${gramsText(rc.estimatedCarbonGCo2)} CO₂e` }] : []),
    ...(typeof rc.actualCarbonGCo2 === "number" ? [{ label: "Actual", value: `${gramsText(rc.actualCarbonGCo2)} CO₂e` }] : []),
    ...(tokens ? [{ label: "Tokens", value: tokens }] : []),
    ...(rc.gridSource ? [{ label: "Grid data", value: mock ? "mock (synthetic, not a measurement)" : line1(String(rc.gridSource), 40) }] : []),
    ...(outcome !== "legacy-unsigned" ? [{ label: "Check it", value: `tidegap verify ${r.taskId}`, copy: true as const }] : []),
  ];
  return { id: "receipt", title: WORDS.pane.receipt, text, mark, numbers_label: WORDS.pane.showNumbers, numbers };
}

/** The Details rows, folded: ids, paths and limits live only here. */
function detailsRows(ctx: ApiContext, r: TaskRecord<unknown>, events: readonly TaskEvent[], fmt: Formatter): Row[] {
  const { provider, model } = taskProviderModel(r);
  const view = ctx.scheduler ? ctx.scheduler.taskRunLimits(r, events) : taskRunLimitsView(r.bodyJson, events, loadRunLimitSettings());
  const ifNow = view.from === "now" ? ", if it ran now" : "";
  const limits = runLimitsText(view.limits);
  const retries = retryPolicyText(view.limits);
  const rows: Row[] = [
    { label: "Task", value: r.taskId, copy: true },
    { label: "Queued", value: fmt.dayTime(r.enqueuedAt) },
    ...(provider && provider !== "command" ? [{ label: WORDS.pane.model, value: line1([RUNNER_NAMES[provider] ?? provider, model].filter(Boolean).join(" · "), 120) }] : []),
    { label: WORDS.pane.grid, value: regionName(r.region) },
    ...(r.originCwd ? [{ label: "Folder", value: line1(r.originCwd, 300), copy: true as const }] : []),
    ...(limits ? [{ label: "Time limits", value: `${limits}${ifNow}` }] : []),
    ...(retries ? [{ label: "Retries", value: `${retries}${ifNow}` }] : []),
  ];
  const routing = r.receipt?.routing ?? r.routingDecision;
  if (routing && typeof routing === "object" && typeof (routing as { chosen?: unknown }).chosen === "string") {
    rows.push({ label: "Routing", value: line1(String((routing as { chosen: string }).chosen), 120) });
  }
  return rows;
}

/** The progress lines of a running command, and how many came after `since`. */
function progressSection(events: readonly TaskEvent[], params: URLSearchParams): Section | null {
  const lines = events.filter((e) => e.kind === "progress" && typeof e.details?.line === "string");
  if (lines.length === 0) return null;
  const since = Number(params.get("since"));
  const seqOf = (e: TaskEvent) => (typeof e.details?.seq === "number" ? (e.details.seq as number) : e.id);
  const fresh = Number.isFinite(since) && params.has("since") ? lines.filter((e) => seqOf(e) > since).length : 0;
  const last = lines[lines.length - 1]!;
  return {
    id: "progress",
    title: WORDS.pane.progress,
    lines: lines.slice(-TEXT.progress).map((e) => line1(String(e.details.line), 200)),
    new_lines: fresh > 0 ? `${countText(fresh)} new ${fresh === 1 ? "line" : "lines"}` : null,
    seq: seqOf(last),
  };
}

/** The conversation of a model or Claude Code task: its turns, the reply box, the reply note. */
function conversationSection(r: TaskRecord<unknown>, states: ActionStates, resultShown: boolean): Section | null {
  const turns = taskHistory(r);
  if (turns.length === 0) return null;
  // On a completed task the last answer is the Result above.
  const shown = resultShown && turns[turns.length - 1]?.role === "assistant" ? turns.slice(0, -1) : turns;
  const userTurns = turns.filter((t) => t.role === "user").length;
  const reply = states.reply
    ? {
        placeholder: WORDS.pane.replyPlaceholder,
        note: "Same model, with this conversation. Starts within 5 minutes.",
        send: WORDS.pane.send,
        key: "⌘↵",
        state: states.reply,
        sent: states.reply.allowed && states.reply.note ? "Reply queued · it starts once the background service runs." : "Reply queued · starts within 5 minutes.",
      }
    : null;
  const note =
    r.status === "failed" || r.status === "cancelled"
      ? `A ${r.status} task cannot be replied to.`
      : r.status === "completed" && !states.reply
        ? "Reply works on the page and in the Mac app."
        : null;
  const from = Math.max(0, shown.length - 20);
  const keep = shown.slice(from);
  return {
    id: "conversation",
    title: `${WORDS.pane.conversation} · ${countText(userTurns)} ${userTurns === 1 ? "turn" : "turns"}`,
    turns: keep.map((t, i) => ({ who: t.role === "user" ? WORDS.pane.you : WORDS.pane.model, role: t.role, ...bounded(t.content, `turn:${from + i}`) })),
    more: shown.length > keep.length ? `${countText(shown.length - keep.length)} earlier messages are not shown.` : null,
    reply,
    note,
    earlier: r.parentTaskId ? { key: "open_task", label: "Open the earlier task", state: ALLOWED, task_id: r.parentTaskId } : null,
  };
}

/** The line of a file the retention sweep removed (`sweepAttachments`, {@link ATTACH_KEEP_DAYS} days after its run). */
const EXPIRED = `Expired: files are kept ${ATTACH_KEEP_DAYS} days`;
/** The skip reasons the run writes (`jobs/attachments.ts`), in the design's words where it has them. */
const SKIP_WORDS: Readonly<Record<string, string>> = { "unknown type": "this file type is not kept" };

/**
 * The name a download is saved under: the base name (no folder parts),
 * cleaned, cut so its type's extension stays.
 */
function saveName(name: string, ext: string): string {
  const base = plainText(name).replace(/[\\/:]+/g, "_").replace(/^[.\s]+/, "").trim();
  const stem = base.toLowerCase().endsWith(`.${ext}`) ? base.slice(0, -(ext.length + 1)) : base;
  return `${Array.from(stem).slice(0, 100).join("").trim() || "file"}.${ext}`;
}

/**
 * The attachments of a completed run: by name, kind and size. Open only for
 * a file the browser shows itself (an image the server serves inline); Save
 * by host (KTD13: grey with "Saving works in the browser" in a Mac window
 * that cannot save yet); in a Mac window that saves, Open is grey with its
 * reason (that window opens no new tab). One act per target: the design defines no other
 * place for "Open in browser" than the same tab Open opens, so Open stands
 * for both.
 */
function attachmentsSection(ctx: ApiContext, r: TaskRecord<unknown>): Section | null {
  const files = taskAttachments(r, attachmentExists(attachmentsRoot(ctx.dbPath), r.taskId));
  const skipped = taskAttachmentsSkipped(r);
  if (files.length === 0 && skipped.length === 0) return null;
  const save = attachmentSaveState(ctx.caller, ctx.userAgent);
  const open = attachmentOpenState(ctx.userAgent);
  const items: Attachment[] = [
    ...files.map((a) => {
      const kind = ATTACHMENT_TYPES[a.type];
      const path = a.expired ? null : `/api/tasks/${encodeURIComponent(r.taskId)}/attachments/${a.index}`;
      const acts: PaneAct[] = path
        ? [...(kind.inline ? [{ key: "open_file", label: WORDS.acts.open, state: open }] : []), { key: "save_file", label: WORDS.pane.save, state: save }]
        : [];
      return {
        name: line1(a.name, 120),
        save_name: saveName(a.name, kind.ext),
        size: `${kind.ext.toUpperCase()} · ${formatBytes(a.bytes)}`,
        image: kind.inline,
        path,
        line: a.expired ? EXPIRED : null,
        acts,
      };
    }),
    ...skipped.map((s) => ({
      name: line1(s.name, 120),
      save_name: "",
      size: "",
      image: false,
      path: null,
      line: `Not attached: ${SKIP_WORDS[s.reason] ?? line1(s.reason, 200)}`,
      acts: [],
    })),
  ];
  return { id: "attachments", title: `${WORDS.pane.attachments} · ${countText(items.length)}`, items };
}

/** The text a `?full=` asks for: a section, or `turn:<n>`, a turn of the conversation; undefined when the pane has no such text. */
function fullText(r: TaskRecord<unknown>, section: string): string | undefined {
  const command = commandOf(r);
  const turn = /^turn:(\d{1,4})$/.exec(section);
  if (turn) return command ? undefined : taskHistory(r)[Number(turn[1])]?.content;
  switch (section) {
    case "result":
      return command ? undefined : taskResultText(r);
    case "output":
      return command ? taskResultText(r) : undefined;
    case "summary":
      return taskSummaryText(r);
    case "prompt":
      // Hidden while it runs, as the pane says.
      return command || r.status === "running" ? undefined : taskPrompt(r);
    case "error":
      return r.error;
    case "command":
      return command?.run;
    default:
      return undefined;
  }
}

const STATE_WORD: Readonly<Record<TaskRecord<unknown>["status"], string>> = {
  queued: WORDS.states.waiting,
  scheduled: WORDS.states.waiting,
  running: WORDS.states.running,
  submitted: WORDS.states.batch,
  completed: WORDS.states.completed,
  failed: WORDS.states.failed,
  cancelled: WORDS.states.cancelled,
};

const NOT_HERE = {
  error: "not found",
  title: "This task is not here.",
  line: "It may have been removed, or the link comes from another Tidegap setup.",
  acts: [{ key: "back", label: WORDS.loading.backToAgenda, state: ALLOWED }],
} as const;

/**
 * The task's action states for this caller, its job's Run now on a failed
 * job run (the Jobs view's rule), and the pane's one line about the acts it
 * lacks: on a failed run of a job, the job's own retry and its failure count
 * said together (design "Lines about acts").
 */
async function statesOf(ctx: ApiContext, r: TaskRecord<unknown>, job: JobRecord | undefined, now: Date, fmt: Formatter, readiness: Readiness | undefined) {
  const off = serviceOff(readiness);
  const nextRun = job && r.status === "failed" ? jobNextRun(ctx, job) : undefined;
  const { states, note } = taskActionStates(r, { canReply: ctx.canReply !== false, serviceOff: off, fmt, ...(job ? { job } : {}), ...(nextRun ? { nextRun } : {}) });
  const jobRunNow = job && r.status === "failed" ? jobRunNowState(ctx, job, now, fmt) : undefined;
  let paneNote = note;
  const retry = states.retry;
  if (r.jobId && r.status === "failed" && retry && !retry.allowed) {
    const why = retry.reason.startsWith(NOTES.jobRetry)
      ? `No Retry on a job's run: the job retries by itself.${nextRun ? ` Next try ${fmt.when(nextRun.at)}${nextRun.by ? `, before ${fmt.time(nextRun.by)}` : ""}.` : ""}`
      : `No Retry on a job's run. ${retry.reason}`;
    paneNote = note ? `${why} ${note}` : why;
  }
  return { states, note, paneNote, jobRunNow };
}

/** The one sentence of a section its builder could not make: the rest of the pane still answers. */
export const UNREADABLE = "Tidegap could not read this part of the task. The rest of it is shown.";

/**
 * Builds the sections in order, each on its own: a builder that throws (a
 * stored value the code cannot read) gives its title and {@link UNREADABLE}
 * in its place, never an error for the whole pane.
 */
class Sections {
  readonly list: Section[] = [];
  add(title: string | null, build: () => Section | readonly Section[] | null | undefined): void {
    try {
      const out = build();
      if (Array.isArray(out)) this.list.push(...(out as readonly Section[]));
      else if (out) this.list.push(out as Section);
    } catch {
      this.list.push({ id: "unreadable", title, text: UNREADABLE });
    }
  }
}

/** A value from `read`, or `fallback` when it throws. */
function orElse<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/**
 * `GET /api/view/task/<id>[?tz=&open=1&group=&since=&full=&menu=1]`:
 * the task pane. `full=<section>` answers that one section in full;
 * `menu=1` the row menu alone, read when it opens.
 */
export async function taskView(ctx: ApiContext, params: URLSearchParams, id: string): Promise<ApiResponse> {
  const found = ctx.store.get(id);
  if (!found) return { status: 404, body: NOT_HERE };
  const now = ctx.now?.() ?? new Date();
  const nowMs = now.getTime();
  const fmt = formatterFor(params, now);

  const full = params.get("full");
  if (full !== null) {
    const text = fullText(found, full);
    if (text === undefined) return { status: 404, body: { error: "no such section" } };
    return { status: 200, body: { version: ctx.store.ledgerChangeCount(), tz: fmt.zone, task_id: id, section: full, ...bounded(text, full, true) } };
  }
  if (params.get("menu") === "1") {
    const job = found.jobId ? ctx.store.getJob(found.jobId) : undefined;
    const { states, jobRunNow } = await statesOf(ctx, found, job, now, fmt, await readinessOrNone(ctx));
    return { status: 200, body: { version: ctx.store.ledgerChangeCount(), tz: fmt.zone, task_id: id, menu: taskMenu(found, states, paneTitle(found), job, jobRunNow) } };
  }

  // The place in the list comes first: opening an unread result marks it read, and a read result leaves "New results".
  const group = params.get("group");
  const position = group === "journal" ? await journalPlace(ctx, params, id).catch(() => null) : group ? await listPlace(ctx, params, group, id).catch(() => null) : null;
  let marked = false;
  if (params.get("open") === "1" && (found.status === "completed" || found.status === "failed") && !found.readAt) marked = ctx.store.markRead(id, now);
  const r = marked ? (ctx.store.get(id) ?? found) : found;
  const version = ctx.store.ledgerChangeCount();
  const events = ctx.store.listTaskEvents(id);
  const runner = runnerOf(r);
  const job = r.jobId ? ctx.store.getJob(r.jobId) : undefined;
  const waiting = r.status === "queued" || r.status === "scheduled";
  const points = waiting ? forecastPoints(ctx, r.region) : Promise.resolve([]);
  const readiness = await readinessOrNone(ctx);
  const slots = waiting || r.status === "cancelled" ? runWaits(ctx.runs ?? ctx.store, { now, rows: [r] }) : undefined;
  const waitText = slots?.waiting.get(id)?.text;
  const late: LateCause | undefined = waiting ? lateCauses([r], now, readiness, slots).get(r.taskId) : undefined;
  const { states, paneNote, jobRunNow } = await statesOf(ctx, r, job, now, fmt, readiness);
  const title = orElse(() => paneTitle(r), r.taskId);
  const command = commandOf(r);
  const provider = taskProvider(r);
  const wait = retryWait(r, events);
  const attempts = orElse(() => attemptsOf(events, provider, fmt, { nextTry: wait, ...(r.error ? { finalError: r.error } : {}) }), { lines: [], tried: null, count: 0 });
  const outcome = r.status === "completed" && r.receipt ? verifyOutcome(orElse(() => ctx.store.storedReceipt(id), undefined)) : "legacy-unsigned";
  const mark = r.status === "completed" && r.receipt ? receiptMark(r, outcome) : null;

  const out = new Sections();
  /** The sections a Copy act copies, each with whether the pane shows only its start. */
  const copies = new Map<string, boolean>();
  const text = (id: "result" | "output" | "summary" | "error", raw: string) => {
    const block = bounded(raw, id);
    if (id !== "summary") copies.set(id, block.more !== null);
    return block;
  };
  if (r.status === "failed") {
    out.add(null, () => {
      const f = classifyFailure(r.error, provider, states.retry?.allowed === true);
      // A job's run takes its time limit from the job, not from Settings.
      const help = f.kind === "time_limit" && r.jobId ? "Raise the time limit in the job's form, or ask for less in one run." : f.help;
      return { id: "failure", title: null, sentence: f.sentence, help, copy: f.copy, tried: attempts.tried, body: [attempts.tried, help].filter(Boolean).join(" ") || null };
    });
    if (attempts.lines.length > 1) out.add(WORDS.pane.attempts, () => ({ id: "attempts", title: WORDS.pane.attempts, lines: attempts.lines }));
    if (r.error) out.add(WORDS.pane.providerMessage, () => ({ id: "error", title: WORDS.pane.providerMessage, folded: true, ...text("error", r.error!) }));
  }
  if (wait) out.add(WORDS.pane.attempts, () => ({ id: "attempts", title: WORDS.pane.attempts, lines: attempts.lines }));
  let resultShown = false;
  if (r.status === "completed") {
    out.add(WORDS.pane.summary, () => {
      const summary = taskSummaryText(r);
      if (summary !== undefined) return { id: "summary", title: WORDS.pane.summary, ...text("summary", summary) };
      const summaryError = taskSummaryError(r);
      return summaryError ? { id: "summary_missing", title: WORDS.pane.summary, text: `No summary: ${line1(summaryError.split("\n")[0] ?? "", 120)}` } : null;
    });
    out.add(command ? WORDS.pane.output : WORDS.pane.result, () => {
      const result = taskResultText(r);
      if (result === undefined) return null;
      resultShown = !command;
      return command ? { id: "output", title: WORDS.pane.output, ...text("output", result) } : { id: "result", title: WORDS.pane.result, ...text("result", result) };
    });
  }
  const why = late ? { text: lateLine(late, id, { holding: holdingTask(ctx.store, readiness), now, ...(slots ? { waits: slots } : {}) }), band: null } : await whyLine(points, r, fmt, nowMs).catch(() => null);
  if (why) out.add(null, () => ({ id: "why", title: null, text: why.text }));
  if (r.status === "submitted") {
    const name = provider ? (RUNNER_NAMES[provider] ?? line1(provider, 40)) : "The provider";
    out.add(null, () => ({ id: "batch", title: null, text: `${name} runs this in its Batch service: about half the price, an answer within 24 hours. Tidegap checks for the answer every 5 minutes; nothing waits on you.` }));
  }
  if (r.status === "running") {
    if (command) out.add(WORDS.pane.progress, () => progressSection(events, params));
    else out.add(WORDS.pane.prompt, () => ({ id: "hidden", title: WORDS.pane.prompt, text: "The prompt is hidden while the task runs. It shows here when the run ends." }));
  }
  if (command) {
    out.add(WORDS.pane.command, () => {
      const block = bounded(command.run, "command");
      copies.set("command", block.more !== null);
      return { id: "command", title: WORDS.pane.command, command: block.text, more: block.more, folder: command.cwd ? line1(command.cwd, 300) : "~" };
    });
  }
  const prompt = () =>
    out.add(WORDS.pane.prompt, () => {
      if (command || r.status === "running" || r.status === "completed") return null;
      const raw = taskPrompt(r);
      if (raw === undefined) return null;
      const block = bounded(raw, "prompt");
      copies.set("prompt", block.more !== null);
      // A waiting task copies its prompt at the section (mockup `task-scheduled`); a cancelled one leads with Copy prompt.
      return { id: "prompt", title: WORDS.pane.prompt, ...block, copy: waiting ? copyAct(copies, "prompt", WORDS.acts.copy) : null };
    });
  // A waiting task reads its prompt first, then when it runs; a batch task the other way round (mockups).
  if (r.status !== "submitted") prompt();
  if (waiting || r.status === "submitted") {
    out.add(WORDS.pane.schedule, () => {
      const due = dueAt(r);
      const by = deadlineWords(r, fmt);
      const rows: Row[] = [
        { label: WORDS.pane.runs, value: r.scheduledFor && Number.isFinite(due) ? (due <= nowMs && waiting ? (waitText ?? "starts within 5 minutes") : fmt.dayTime(due)) : "not planned yet" },
        ...(by ? [{ label: WORDS.pane.mustFinishBy, value: by }] : []),
        ...(r.notBefore && Date.parse(r.notBefore) > nowMs && r.notBefore !== r.scheduledFor ? [{ label: WORDS.pane.notBefore, value: fmt.dayTime(r.notBefore) }] : []),
        { label: WORDS.pane.grid, value: regionName(r.region) },
        { label: WORDS.pane.runsOn, value: line1([runnerName(r), runner === "command" ? null : taskProviderModel(r).model].filter(Boolean).join(" · "), 120) || "—" },
      ];
      return { id: "schedule", title: WORDS.pane.schedule, rows };
    });
  }
  if (r.status === "submitted") prompt();
  // A finished task: Result, its Conversation and reply box, Attachments, the receipt, then From (mockup `task-completed`).
  if (r.status === "completed" && !command) out.add(WORDS.pane.conversation, () => conversationSection(r, states, resultShown));
  if (r.status === "completed") {
    out.add(WORDS.pane.attachments, () => attachmentsSection(ctx, r));
    if (r.receipt && mark) out.add(WORDS.pane.receipt, () => receiptSection(r, outcome, mark, fmt));
  }
  out.add(WORDS.pane.from, () => fromSection(r, job, fmt));
  out.add(WORDS.pane.history, () => {
    const history = historyLines(events, fmt);
    return history.length > 0 ? { id: "history", title: WORDS.pane.history, lines: history } : null;
  });
  out.add(WORDS.pane.details, () => ({ id: "details", title: WORDS.pane.details, folded: true, rows: detailsRows(ctx, r, events, fmt) }));

  const band = r.status === "completed" && typeof r.receipt?.intensityGCo2PerKwh === "number" ? bandOf(r.receipt.intensityGCo2PerKwh) : (why?.band ?? null);
  const state = STATE_WORD[r.status];
  const parts = orElse(() => headParts(r, events, attempts.count, fmt, nowMs, { runner, band, mark, late: late !== undefined, ...(waitText ? { wait: waitText } : {}), stopping: slots?.stopping.has(id) ?? false }), []);
  return {
    status: 200,
    ...(marked ? { changedIds: [id] } : {}),
    body: {
      version,
      tz: fmt.zone,
      task_id: id,
      status: r.status,
      runner,
      job_run: !!r.jobId,
      repeats: isRepeating(r),
      head: {
        state,
        title,
        line: partsLine(parts, state),
        parts,
        band,
        position,
        unread: (r.status === "completed" || r.status === "failed") && !r.readAt,
      },
      acts: actsOf(r, runner, states, job, jobRunNow, copies),
      action_states: states,
      action_note: paneNote,
      marked_read: marked,
      sections: out.list,
    },
  };
}

/** The next run of a job that waits, for a failed run's "Next try": its planned time and deadline. */
function jobNextRun(ctx: ApiContext, job: JobRecord): { at: string; by?: string } | undefined {
  if (job.status !== "active" || !job.pendingTaskId) return undefined;
  const next = ctx.store.get(job.pendingTaskId);
  if (!next || (next.status !== "queued" && next.status !== "scheduled")) return undefined;
  const at = dueAt(next);
  if (!Number.isFinite(at)) return undefined;
  return { at: new Date(at).toISOString(), ...(next.deadline ? { by: next.deadline } : {}) };
}
