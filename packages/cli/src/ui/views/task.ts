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
 * the second open finds it read). `?group=<id>&pos=<n>&of=<m>` words where
 * the pane sits in the list it was opened from (`2 of 14 today`).
 */

import {
  forkCommand,
  isRepeating,
  loadRunLimitSettings,
  REGION_CATALOG,
  resumeCommand,
  retryPolicyText,
  runLimitsText,
  stripControlChars,
  taskAttachments,
  taskAttachmentsSkipped,
  taskHistory,
  taskOrigin,
  taskPrompt,
  taskProvider,
  taskResultText,
  taskRunLimitsView,
  taskSummaryError,
  taskSummaryText,
  type JobRecord,
  type TaskEvent,
  type TaskRecord,
} from "@tidegap/core";

import { taskSummary, taskProviderModel } from "../../commands/queue.js";
import { attachmentExists, attachmentsRoot } from "../../jobs/attachments.js";
import { cachedForecast, type ApiContext, type ApiResponse } from "../api.js";
import { attachmentSaveState, commandOf, jobActionStates, taskActionStates, type ActionState, type ActionStates } from "./actions.js";
import { attemptsOf, classifyFailure } from "./failures.js";
import { dueAt, readinessOrNone, RUNNER_NAMES, serviceOff } from "./needs-you.js";
import { clipEnd, runnerName, type Band } from "./rows.js";
import { bandOf, countText, durationText, formatterFor, gramsText, WORDS, type Formatter } from "./words.js";

/** How much of a long text the pane shows before "Show all N lines". */
export const TEXT = {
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

/** Seconds a Cancel or a Move waits for Undo before the page sends it. */
export const UNDO_SECONDS = 5;

/** The request the page sends once the undo time has passed: the server's own route and body. */
export interface Send {
  method: "POST";
  path: string;
  body: Record<string, unknown>;
}

/** What an act that waits for Undo says and sends; the page keeps nothing else. */
export interface Undo {
  seconds: number;
  /** The toast while Undo is open: `Cancelled “Nightly report”.` */
  toast: string;
  /** The toast after Undo: `Kept “Nightly report”.` */
  kept: string;
  label: string;
  send: Send;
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
  /** Cancel: what it says and sends after the undo time. */
  undo?: Undo;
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
  | { id: "failure"; title: null; sentence: string; help: string | null; copy: { lead: string; value: string } | null; tried: string | null }
  | { id: "attempts"; title: string; lines: string[] }
  | ({ id: "error"; title: string; folded: true } & TextBlock)
  | ({ id: "result" | "output" | "prompt" | "summary"; title: string } & TextBlock)
  | { id: "summary_missing"; title: string; text: string }
  | { id: "why"; title: null; text: string }
  | { id: "batch"; title: null; text: string }
  | { id: "hidden"; title: string; text: string }
  | { id: "progress"; title: string; lines: string[]; new_lines: string | null; seq: number | null }
  | { id: "schedule"; title: string; rows: Row[] }
  | { id: "from"; title: string; line: string; hint: string | null; copy: { text: string; value: string } | null; acts: PaneAct[] }
  | { id: "command"; title: string; command: string; folder: string }
  | { id: "conversation"; title: string; turns: { who: string; role: "user" | "assistant"; text: string }[]; more: string | null; reply: Reply | null; note: string | null; earlier: PaneAct | null }
  | { id: "attachments"; title: string; items: Attachment[] }
  | { id: "receipt"; title: string; text: string; mark: { text: string; tone: "ok" | "muted" | "warn" }; numbers_label: string; numbers: Row[] }
  | { id: "history"; title: string; lines: string[] }
  | { id: "details"; title: string; folded: true; rows: Row[] };

export interface Reply {
  placeholder: string;
  note: string;
  send: string;
  key: string;
  state: ActionState;
}

export interface Attachment {
  name: string;
  size: string;
  image: boolean;
  /** The API path of the file, or null when it cannot be opened. */
  path: string | null;
  /** `Expired: files are kept 7 days`, `Not attached: …`, or null. */
  line: string | null;
  acts: PaneAct[];
}

const ALLOWED: ActionState = { allowed: true };
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** `512 B`, `48 KB`, `1.5 MB` (the CLI's rule). */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (Math.round(bytes / 1024) < 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/** Untrusted text as text: control characters out (newlines and tabs kept). */
function clean(text: string): string {
  return stripControlChars(text, { multiline: true });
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
  const all = text.split(/\r?\n/);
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
  const cut = shown === 1 && body.length > maxChars ? `${body.slice(0, maxChars)}…` : body;
  if (hidden === 0 && cut === body) return { text: body, more: null };
  if (full) return { text: cut, more: hidden > 0 ? { label: `${linesText(hidden)} more are not shown here. Copy copies all of them.`, hidden, full: section } : null };
  return { text: cut, more: { label: `Show all ${linesText(all.length)}`, hidden, full: section } };
}

/** `France (FR)`, or the code alone for a region the catalogue does not know. */
function regionName(code: string): string {
  const entry = REGION_CATALOG[code];
  return entry ? `${entry.name} (${code})` : code;
}

/** The last part of a folder path: a project name a line may show. */
function folderName(cwd: string | undefined): string | null {
  const name = cwd?.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
  return name ? stripControlChars(name) : null;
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
  if (actor.startsWith("client:")) return `from ${clipEnd(stripControlChars(actor.slice(7)), 40)}`;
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

/** The status line under the title. */
function headLine(r: TaskRecord<unknown>, events: readonly TaskEvent[], tries: number, fmt: Formatter, nowMs: number): string {
  const by = deadlineWords(r, fmt);
  switch (r.status) {
    case "queued":
    case "scheduled": {
      const due = dueAt(r);
      const finish = by ? (r.deadlineKind === "quota_reset" ? ` · must finish ${by}` : ` · must finish by ${by}`) : "";
      if (!r.scheduledFor || !Number.isFinite(due)) return `not planned yet${finish}`;
      if (due <= nowMs) return r.parentTaskId ? "a reply starts within 5 minutes, not at a clean hour" : "starts within 5 minutes";
      return `runs ${fmt.dayTime(due)}${finish}`;
    }
    case "running": {
      const since = newest(events, "dispatched")?.at;
      return since ? `since ${fmt.time(since)} · ${durationText(nowMs - Date.parse(since))}` : WORDS.states.running;
    }
    case "submitted": {
      const sent = newest(events, "dispatched")?.at;
      const answer = r.deadline ? `answer by ${fmt.dayTime(r.deadline)}` : null;
      return [sent ? `sent ${fmt.time(sent)}` : null, answer].filter(Boolean).join(" · ") || WORDS.states.batch;
    }
    case "completed": {
      const ran = r.receipt?.ranAt ?? newest(events, "dispatched")?.at ?? r.completedAt;
      const took = typeof r.receipt?.durationMs === "number" ? ` · ${durationText(r.receipt.durationMs)}` : "";
      if (tries >= 2 && r.completedAt) return `${fmt.dayTime(r.completedAt)}${triesText(tries)}`;
      return ran ? `ran ${fmt.dayTime(ran)}${took}` : WORDS.states.completed;
    }
    case "failed":
      return r.completedAt ? `failed ${fmt.dayTime(r.completedAt)}${triesText(tries)}` : WORDS.states.failed;
    case "cancelled": {
      const e = newest(events, "cancelled");
      const who = byText(e?.actor);
      const at = e?.at ?? r.completedAt;
      const ran = r.receipt ? "" : " · nothing ran, no carbon";
      return `${who ? `${who}, ` : ""}${at ? fmt.dayTime(at) : ""}${ran}`.replace(/^, /, "") || WORDS.states.cancelled;
    }
  }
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
async function whyLine(ctx: ApiContext, r: TaskRecord<unknown>, fmt: Formatter, nowMs: number): Promise<{ text: string; band: Band | null } | null> {
  if (r.status !== "queued" && r.status !== "scheduled") return null;
  const due = dueAt(r);
  if (!r.scheduledFor || !Number.isFinite(due) || due <= nowMs) return null;
  const head = `Why ${fmt.time(due)}:`;
  if (r.parentTaskId) return { text: "A reply runs at the next check, not at a clean hour: you are waiting for it.", band: null };
  if (r.notBefore && r.notBefore === r.scheduledFor) return { text: `${head} you picked this exact time.`, band: null };
  const by = r.deadlineKind === "quota_reset" ? "before the Claude limit resets" : "before the deadline";
  const from = r.notBefore && Date.parse(r.notBefore) > nowMs ? `from ${fmt.when(r.notBefore)}` : "from now";
  const est = typeof r.estimatedCarbonGCo2 === "number" ? ` Estimated ${gramsText(r.estimatedCarbonGCo2)} CO₂e.` : "";
  let points: { t: string; g: number }[] = [];
  try {
    points = (await cachedForecast(ctx, r.region, 72)).points;
  } catch {
    points = [];
  }
  const g = intensityAt(points, due);
  if (g === undefined) return { text: `${head} the cleanest hour Tidegap found ${from} ${by}.${est}`, band: null };
  const g0 = intensityAt(points, nowMs);
  const less = g0 !== undefined && g0 > g ? `, ${Math.round(((g0 - g) / g0) * 100)}% less than now` : "";
  return { text: `${head} it is the cleanest hour ${from} ${by}, ${Math.round(g)} g/kWh${less}.${est}`, band: bandOf(g) };
}

/** The pane's acts, in the design's order, from the task's action states. */
function actsOf(r: TaskRecord<unknown>, runner: Runner, states: ActionStates, title: string, job: JobRecord | undefined, jobRunNow: ActionState | undefined, copies: Set<string>): PaneAct[] {
  const acts: PaneAct[] = [];
  const add = (key: string, label: string) => {
    const state = states[key];
    if (state) acts.push({ key, label, state });
  };
  add("runNow", WORDS.acts.runNow);
  add("later", WORDS.acts.move);
  add("retry", runner === "command" ? WORDS.acts.runAgain : WORDS.acts.retry);
  add("reply", WORDS.acts.reply);
  if (r.jobId && r.status === "failed" && !states.retry) {
    acts.push({ key: "open_job", label: WORDS.acts.openJob, state: ALLOWED, job_id: r.jobId });
    if (job && jobRunNow) acts.push({ key: "run_job_now", label: WORDS.acts.runJobNow, state: jobRunNow, job_id: r.jobId });
  }
  if (states.cancel) {
    acts.push({
      key: "cancel",
      label: WORDS.acts.cancelTask,
      state: states.cancel,
      undo: {
        seconds: UNDO_SECONDS,
        toast: `Cancelled “${title}”.`,
        kept: `Kept “${title}”.`,
        label: WORDS.acts.undo,
        send: { method: "POST", path: `/api/tasks/${encodeURIComponent(r.taskId)}/cancel`, body: {} },
      },
    });
  }
  add("stopSeries", WORDS.acts.stopSeries);
  const copy = (section: string, label: string) => {
    if (copies.has(section)) acts.push({ key: "copy", label, state: ALLOWED, section });
  };
  copy("result", WORDS.acts.copyResult);
  copy("output", WORDS.acts.copyOutput);
  copy("error", WORDS.acts.copyError);
  copy("prompt", WORDS.acts.copyPrompt);
  copy("command", WORDS.acts.copyCommand);
  if (states.markRead) acts.push({ key: r.readAt ? "markUnread" : "markRead", label: r.readAt ? WORDS.acts.markUnread : WORDS.acts.markRead, state: states.markRead });
  return acts;
}

/** The "From" section: who queued the task and the way back to its session. */
function fromSection(r: TaskRecord<unknown>, job: JobRecord | undefined, fmt: Formatter): Section | null {
  const at = fmt.dayTime(r.enqueuedAt);
  const acts: PaneAct[] = [];
  let line: string;
  if (r.jobId) {
    line = job ? `A run of the job “${clipEnd(stripControlChars(job.title), 80)}”, ${at}` : `A run of a job, ${at}`;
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

/** The receipt in one sentence, its mark, and its numbers behind Show numbers. */
function receiptSection(r: TaskRecord<unknown>, fmt: Formatter): Section | null {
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
  const mark = mock
    ? { text: "mock (synthetic, not a measurement)", tone: "warn" as const }
    : rc.signature
      ? { text: "signed ✓", tone: "ok" as const }
      : { text: "unsigned", tone: "muted" as const };
  const tokens = typeof rc.totalTokens === "number" ? countText(rc.totalTokens) : null;
  const numbers: Row[] = [
    { label: "Region", value: regionName(rc.region) },
    ...(typeof g === "number" ? [{ label: "Intensity", value: `${Math.round(g)} g/kWh · ${bandOf(g).word}` }] : []),
    ...(typeof rc.estimatedCarbonGCo2 === "number" ? [{ label: "Estimated", value: `${gramsText(rc.estimatedCarbonGCo2)} CO₂e` }] : []),
    ...(typeof rc.actualCarbonGCo2 === "number" ? [{ label: "Actual", value: `${gramsText(rc.actualCarbonGCo2)} CO₂e` }] : []),
    ...(tokens ? [{ label: "Tokens", value: tokens }] : []),
    ...(rc.gridSource ? [{ label: "Grid data", value: mock ? "mock (synthetic, not a measurement)" : String(rc.gridSource) }] : []),
    ...(rc.signature ? [{ label: "Check it", value: `tidegap verify ${r.taskId}`, copy: true as const }] : []),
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
    ...(provider && provider !== "command" ? [{ label: WORDS.pane.model, value: [RUNNER_NAMES[provider] ?? provider, model].filter(Boolean).join(" · ") }] : []),
    { label: WORDS.pane.grid, value: regionName(r.region) },
    ...(r.originCwd ? [{ label: "Folder", value: stripControlChars(r.originCwd), copy: true as const }] : []),
    ...(limits ? [{ label: "Time limits", value: `${limits}${ifNow}` }] : []),
    ...(retries ? [{ label: "Retries", value: `${retries}${ifNow}` }] : []),
  ];
  const routing = r.receipt?.routing ?? r.routingDecision;
  if (routing && typeof routing === "object" && typeof (routing as { chosen?: unknown }).chosen === "string") {
    rows.push({ label: "Routing", value: clipEnd(stripControlChars(String((routing as { chosen: string }).chosen)), 120) });
  }
  return rows;
}

/** "2 of 14 today": where the pane sits in the list it was opened from; null when the request does not say. */
function positionText(params: URLSearchParams, fmt: Formatter): string | null {
  const pos = Number(params.get("pos"));
  const of = Number(params.get("of"));
  if (!Number.isSafeInteger(pos) || !Number.isSafeInteger(of) || pos < 1 || of < pos) return null;
  const group = params.get("group") ?? "";
  const day = /^day:(\d{4})-(\d{2})-(\d{2})$/.exec(group);
  let where = "";
  if (day) {
    const noon = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 12);
    const word = fmt.day(noon);
    where = word === "today" || word === "tomorrow" ? ` ${word}` : ` on ${fmt.date(noon)}`;
  } else {
    const words: Readonly<Record<string, string>> = {
      needs_you: " in Needs you",
      failed: " failed",
      results: " new results",
      late: " late",
      running: " running",
      later: " later",
    };
    where = words[group] ?? (group.startsWith("failed:") ? " with this cause" : group.startsWith("late:") ? " late" : "");
  }
  return `${countText(pos)} of ${countText(of)}${where}`;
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
    lines: lines.slice(-TEXT.progress).map((e) => clipEnd(stripControlChars(String(e.details.line)), 200)),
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
    ? { placeholder: WORDS.pane.replyPlaceholder, note: "Same model, with this conversation. Starts within 5 minutes.", send: WORDS.pane.send, key: "⌘↵", state: states.reply }
    : null;
  const note =
    r.status === "failed" || r.status === "cancelled"
      ? `A ${r.status} task cannot be replied to.`
      : r.status === "completed" && !states.reply
        ? "Reply works on the page and in the Mac app."
        : null;
  const keep = shown.slice(-20);
  return {
    id: "conversation",
    title: `${WORDS.pane.conversation} · ${countText(userTurns)} ${userTurns === 1 ? "turn" : "turns"}`,
    turns: keep.map((t) => ({ who: t.role === "user" ? WORDS.pane.you : WORDS.pane.model, role: t.role, text: bounded(t.content, "conversation").text })),
    more: shown.length > keep.length ? `${countText(shown.length - keep.length)} earlier messages are not shown.` : null,
    reply,
    note,
    earlier: r.parentTaskId ? { key: "open_task", label: "Open the earlier task", state: ALLOWED, task_id: r.parentTaskId } : null,
  };
}

/** The attachments of a completed run: by name and size, with Open and Save by host. */
function attachmentsSection(ctx: ApiContext, r: TaskRecord<unknown>): Section | null {
  const files = taskAttachments(r, attachmentExists(attachmentsRoot(ctx.dbPath), r.taskId));
  const skipped = taskAttachmentsSkipped(r);
  if (files.length === 0 && skipped.length === 0) return null;
  const save = attachmentSaveState(ctx.caller, ctx.userAgent);
  const items: Attachment[] = [
    ...files.map((a) => {
      const path = a.expired ? null : `/api/tasks/${encodeURIComponent(r.taskId)}/attachments/${a.index}`;
      const acts: PaneAct[] = path
        ? [
            { key: "open_file", label: WORDS.acts.open, state: ALLOWED },
            { key: "save_file", label: WORDS.pane.save, state: save },
            ...(save.allowed ? [] : [{ key: "open_in_browser", label: WORDS.pane.openInBrowser, state: ALLOWED }]),
          ]
        : [];
      return {
        name: stripControlChars(a.name),
        size: sizeText(a.bytes),
        image: IMAGE_TYPES.has(a.type),
        path,
        line: a.expired ? "Expired: files are kept 7 days" : null,
        acts,
      };
    }),
    ...skipped.map((s) => ({ name: stripControlChars(s.name), size: "", image: false, path: null, line: `Not attached: ${stripControlChars(s.reason)}`, acts: [] })),
  ];
  return { id: "attachments", title: WORDS.pane.attachments, items };
}

/** Each section's text a `?full=` asks for. */
function fullTexts(r: TaskRecord<unknown>): Record<string, string | undefined> {
  const command = commandOf(r);
  return {
    result: command ? undefined : taskResultText(r),
    output: command ? taskResultText(r) : undefined,
    summary: taskSummaryText(r),
    prompt: command ? undefined : taskPrompt(r),
    error: r.error,
  };
}

const NOT_HERE = {
  error: "not found",
  title: "This task is not here.",
  line: "It may have been removed, or the link comes from another Tidegap setup.",
  acts: [{ key: "back", label: WORDS.loading.backToAgenda, state: ALLOWED }],
} as const;

/**
 * `GET /api/view/task/<id>[?tz=&open=1&group=&pos=&of=&since=&full=]`: the
 * task pane. `full=<section>` answers that one section in full.
 */
export async function taskView(ctx: ApiContext, params: URLSearchParams, id: string): Promise<ApiResponse> {
  const found = ctx.store.get(id);
  if (!found) return { status: 404, body: NOT_HERE };
  const now = ctx.now?.() ?? new Date();
  const nowMs = now.getTime();
  const fmt = formatterFor(params, now);

  const full = params.get("full");
  if (full !== null) {
    const text = Object.hasOwn(fullTexts(found), full) ? fullTexts(found)[full] : undefined;
    if (text === undefined) return { status: 404, body: { error: "no such section" } };
    return { status: 200, body: { version: ctx.store.ledgerChangeCount(), tz: fmt.zone, task_id: id, section: full, ...bounded(text, full, true) } };
  }

  // Opening an unread result or failure reads it, once.
  let marked = false;
  if (params.get("open") === "1" && (found.status === "completed" || found.status === "failed") && !found.readAt) marked = ctx.store.markRead(id, now);
  const r = marked ? (ctx.store.get(id) ?? found) : found;
  const version = ctx.store.ledgerChangeCount();
  const events = ctx.store.listTaskEvents(id);
  const runner = runnerOf(r);
  const job = r.jobId ? ctx.store.getJob(r.jobId) : undefined;
  const off = serviceOff(await readinessOrNone(ctx));
  const nextRun = job && r.status === "failed" ? jobNextRun(ctx, job) : undefined;
  const { states, note } = taskActionStates(r, { canReply: ctx.canReply !== false, serviceOff: off, fmt, ...(job ? { job } : {}), ...(nextRun ? { nextRun } : {}) });
  const title = clipEnd(String(taskSummary(r).display_title), 300);
  const command = commandOf(r);
  const provider = taskProvider(r);
  const wait = retryWait(r, events);
  const attempts = attemptsOf(events, provider, fmt, { nextTry: wait, ...(r.error ? { finalError: r.error } : {}) });

  const sections: Section[] = [];
  const copies = new Set<string>(["title"]);
  // The result or the failure first.
  if (r.status === "failed") {
    const f = classifyFailure(r.error, provider, !!states.retry);
    sections.push({ id: "failure", title: null, sentence: f.sentence, help: f.help, copy: f.copy, tried: attempts.tried });
    if (attempts.lines.length > 1) sections.push({ id: "attempts", title: WORDS.pane.attempts, lines: attempts.lines });
    if (r.error) {
      sections.push({ id: "error", title: WORDS.pane.providerMessage, folded: true, ...bounded(r.error, "error") });
      copies.add("error");
    }
  }
  if (wait) sections.push({ id: "attempts", title: WORDS.pane.attempts, lines: attempts.lines });
  let resultShown = false;
  if (r.status === "completed") {
    const summary = taskSummaryText(r);
    const summaryError = taskSummaryError(r);
    if (summary !== undefined) sections.push({ id: "summary", title: WORDS.pane.summary, ...bounded(summary, "summary") });
    else if (summaryError) sections.push({ id: "summary_missing", title: WORDS.pane.summary, text: `No summary: ${clipEnd(stripControlChars(summaryError.split("\n")[0] ?? ""), 120)}` });
    const text = taskResultText(r);
    if (text !== undefined) {
      const id = command ? "output" : "result";
      sections.push({ id, title: command ? WORDS.pane.output : WORDS.pane.result, ...bounded(text, id) });
      copies.add(id);
      resultShown = !command;
    }
  }
  const why = await whyLine(ctx, r, fmt, nowMs);
  if (why) sections.push({ id: "why", title: null, text: why.text });
  if (r.status === "submitted") {
    const name = provider ? (RUNNER_NAMES[provider] ?? provider) : "The provider";
    sections.push({ id: "batch", title: null, text: `${name} runs this in its Batch service: about half the price, an answer within 24 hours. Tidegap checks for the answer every 5 minutes; nothing waits on you.` });
  }
  if (r.status === "running") {
    if (command) {
      const progress = progressSection(events, params);
      if (progress) sections.push(progress);
    } else sections.push({ id: "hidden", title: WORDS.pane.prompt, text: "The prompt is hidden while the task runs. It shows here when the run ends." });
  }
  if (command) {
    sections.push({ id: "command", title: WORDS.pane.command, command: stripControlChars(command.run, { multiline: true }), folder: command.cwd ? stripControlChars(command.cwd) : "~" });
    copies.add("command");
  }
  // Schedule while it waits, runs or sits in a batch.
  if (r.status === "queued" || r.status === "scheduled" || r.status === "running" || r.status === "submitted") {
    const due = dueAt(r);
    const by = deadlineWords(r, fmt);
    const rows: Row[] = [
      { label: WORDS.pane.runs, value: r.scheduledFor && Number.isFinite(due) ? (due <= nowMs && r.status !== "running" && r.status !== "submitted" ? "starts within 5 minutes" : fmt.dayTime(due)) : "not planned yet" },
      ...(by ? [{ label: WORDS.pane.mustFinishBy, value: by }] : []),
      ...(r.notBefore && Date.parse(r.notBefore) > nowMs && r.notBefore !== r.scheduledFor ? [{ label: WORDS.pane.notBefore, value: fmt.dayTime(r.notBefore) }] : []),
      { label: WORDS.pane.grid, value: regionName(r.region) },
      { label: WORDS.pane.runsOn, value: [runnerName(r), runner === "command" ? null : taskProviderModel(r).model].filter(Boolean).join(" · ") || "—" },
    ];
    sections.push({ id: "schedule", title: WORDS.pane.schedule, rows });
  }
  // A waiting or cancelled model task shows its prompt; a finished one shows the conversation.
  if (!command && r.status !== "running") {
    if (r.status === "completed") {
      const conv = conversationSection(r, states, resultShown);
      if (conv) sections.push(conv);
    } else {
      const prompt = taskPrompt(r);
      if (prompt !== undefined) {
        sections.push({ id: "prompt", title: WORDS.pane.prompt, ...bounded(prompt, "prompt") });
        copies.add("prompt");
      }
    }
  }
  const from = fromSection(r, job, fmt);
  if (from) sections.push(from);
  const files = r.status === "completed" ? attachmentsSection(ctx, r) : null;
  if (files) sections.push(files);
  const receipt = receiptSection(r, fmt);
  if (receipt) sections.push(receipt);
  const history = historyLines(events, fmt);
  if (history.length > 0) sections.push({ id: "history", title: WORDS.pane.history, lines: history });
  sections.push({ id: "details", title: WORDS.pane.details, folded: true, rows: detailsRows(ctx, r, events, fmt) });

  const jobRunNow =
    job && r.status === "failed"
      ? jobActionStates(job, { store: ctx.store, canAuthor: ctx.canAuthorJobs !== false, missingSecrets: [], deferredUntil: null, now, fmt }).run_now
      : undefined;
  const band = r.status === "completed" && typeof r.receipt?.intensityGCo2PerKwh === "number" ? bandOf(r.receipt.intensityGCo2PerKwh) : (why?.band ?? null);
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
        state: STATE_WORD[r.status],
        title,
        line: headLine(r, events, attempts.count, fmt, nowMs),
        band,
        position: positionText(params, fmt),
        unread: (r.status === "completed" || r.status === "failed") && !r.readAt,
      },
      acts: actsOf(r, runner, states, title, job, jobRunNow, copies),
      action_states: states,
      action_note: note,
      marked_read: marked,
      sections,
    },
  };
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

/** The next run of a job that waits, for a failed run's "Next try": its planned time and deadline. */
function jobNextRun(ctx: ApiContext, job: JobRecord): { at: string; by?: string } | undefined {
  if (job.status !== "active" || !job.pendingTaskId) return undefined;
  const next = ctx.store.get(job.pendingTaskId);
  if (!next || (next.status !== "queued" && next.status !== "scheduled")) return undefined;
  const at = dueAt(next);
  if (!Number.isFinite(at)) return undefined;
  return { at: new Date(at).toISOString(), ...(next.deadline ? { by: next.deadline } : {}) };
}
