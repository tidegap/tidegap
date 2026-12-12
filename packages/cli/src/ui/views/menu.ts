/**
 * The Mac menu (redesign U37): `GET /api/view/menu` answers the lines of the
 * menu bar item's menu, built here so the app only draws them: the readiness
 * line, "2 need you ▸" with the failed and late tasks and their acts, "12 new
 * results…", "Next run 15:00", and the Jobs submenu with problem jobs first.
 * Each entry is an item (title, grey second line, enabled, red dot, the act
 * of a click, a submenu), a header or a separator. An act opens a page view
 * or sends one request, after the question it carries. The menu asks before
 * Cancel and Run now and offers no Undo, as the extension's popup does.
 *
 * Reads: what "Needs you" reads (once), the next planned run, the jobs the
 * menu lists (the Jobs list's reads) and the Move presets of the late rows.
 */

import { getMany, postponeOptions, resolveLimitReset, taskProvider, type LimitReset, type TaskRecord } from "@tidegap/core";

import { taskProviderModel, taskSummary } from "../../commands/queue.js";
import type { ApiContext, ApiResponse } from "../api.js";
import { askedJobStates, askedTaskStates, type ActionState, type ActionStates, type Confirm } from "./actions.js";
import { jobRunNowState } from "./job-rules.js";
import { menuJobs, type MenuJob } from "./jobs.js";
import { dueAt, notReadyLine, plural, readNeedsYou, serviceOff, type NeedsYouRead } from "./needs-you.js";
import { clipEnd, clipWords, LINE_MAX, presentRow, shortWhen, type RowContext } from "./rows.js";
import { failureSentence } from "./failures.js";
import { countText, formatterFor, WORDS, type Formatter } from "./words.js";

export const MENU = {
  /** Most task rows under "2 need you ▸"; a line counts the rest. */
  tasks: 10,
  /** Most jobs in the Jobs submenu; "All 12 Jobs…" opens the rest. */
  jobs: 10,
  /** Longest title, in characters; the app cuts it shorter with an ellipsis. */
  title: 300,
} as const;

/** A request the app sends as it is; no `body` means a request without one. */
export interface MenuSend {
  method: "POST";
  path: string;
  body?: Record<string, unknown>;
}

/** What a click does: open a page view (`agenda`, `journal`, `jobs`, `jobs/new`, `jobs/<id>` (the job), `jobs/edit/<id>` (its form), `agenda/task/<id>` (the task)), or send one request after `confirm`. */
export interface MenuAct {
  open?: string;
  send?: MenuSend;
  confirm?: Confirm;
}

export type MenuEntry =
  | { kind: "item"; id: string; title: string; line: string | null; enabled: boolean; dot: "danger" | null; act: MenuAct | null; items: MenuEntry[] | null }
  | { kind: "header"; title: string }
  | { kind: "separator" };

const SEPARATOR: MenuEntry = { kind: "separator" };

function item(id: string, title: string, rest: Partial<Omit<Extract<MenuEntry, { kind: "item" }>, "kind" | "id" | "title">> = {}): MenuEntry {
  return { kind: "item", id, title, line: null, enabled: true, dot: null, act: null, items: null, ...rest };
}

const header = (title: string): MenuEntry => ({ kind: "header", title });

/** `{n}`-style words filled in. */
function fill(text: string, values: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");
}

/** An act's item: allowed with its click, or grey with the reason as its second line. */
function actItem(id: string, title: string, state: ActionState | undefined, act: MenuAct): MenuEntry | null {
  if (!state) return null;
  if (!state.allowed) return item(id, title, { enabled: false, line: state.reason });
  return item(id, title, { act: { ...act, ...(state.confirm ? { confirm: state.confirm } : {}), ...(act.send && state.send ? { send: state.send } : {}) } });
}

const post = (path: string, body?: Record<string, unknown>): MenuSend => ({ method: "POST", path, ...(body ? { body } : {}) });

const taskPath = (r: TaskRecord<unknown>, action: string) => `/api/tasks/${encodeURIComponent(r.taskId)}/${action}`;
const jobPath = (jobId: string, action: string) => `/api/jobs/${encodeURIComponent(jobId)}/${action}`;

/** The Move presets of a waiting task, each grey with its reason when it cannot move there; "Pick a Time on Page…" last. */
function moveItems(r: TaskRecord<unknown>, reset: LimitReset | null, now: Date): MenuEntry[] {
  const presets = postponeOptions(r, now, reset).map((o) =>
    o.available ? item(`${r.taskId}:move:${o.preset}`, o.label, { act: { send: post(taskPath(r, "postpone"), { preset: o.preset }) } }) : item(`${r.taskId}:move:${o.preset}`, o.label, { enabled: false, line: o.reason ?? null }),
  );
  return [...presets, SEPARATOR, item(`${r.taskId}:move:pick`, WORDS.mac.pickTime, { act: { open: `agenda/task/${r.taskId}` } })];
}

/** The acts of one failed or late task, in the row menu's order, for a caller that asks first. */
function taskItems(r: TaskRecord<unknown>, states: ActionStates, extra: { runJobNow?: ActionState; moves: MenuEntry[] | null }): MenuEntry[] {
  const id = r.taskId;
  const command = taskProvider(r) === "command";
  const move = states.later;
  const out: (MenuEntry | null)[] = [
    actItem(`${id}:run-now`, WORDS.mac.runNow, states.runNow, { send: post(taskPath(r, "run-now")) }),
    move ? (move.allowed && extra.moves ? item(`${id}:move`, WORDS.mac.move, { items: extra.moves }) : actItem(`${id}:move`, WORDS.mac.move, move, { open: `agenda/task/${id}` })) : null,
    actItem(`${id}:retry`, command ? WORDS.mac.runAgain : WORDS.mac.retry, states.retry, { send: post(taskPath(r, "retry")) }),
    r.jobId ? actItem(`${id}:run-job-now`, WORDS.mac.runJobNow, extra.runJobNow, { send: post(jobPath(r.jobId, "run-now")) }) : null,
    actItem(`${id}:reply`, WORDS.mac.reply, states.reply, { open: `agenda/task/${id}` }),
    r.status === "failed" && !r.readAt ? actItem(`${id}:dismiss`, WORDS.mac.dismiss, states.markRead, { send: post(taskPath(r, "read")) }) : null,
    actItem(`${id}:cancel`, r.jobId ? WORDS.mac.cancelRun : WORDS.mac.cancel, states.cancel, { send: post(taskPath(r, "cancel"), { waiting: true }) }),
    SEPARATOR,
    item(`${id}:open`, WORDS.mac.openOnPage, { act: { open: `agenda/task/${id}` } }),
    r.jobId ? item(`${id}:open-job`, WORDS.mac.openJob, { act: { open: `jobs/${r.jobId}` } }) : null,
  ];
  return out.filter((e): e is MenuEntry => e !== null);
}

/** "failed 08:02 · The provider refused the key.", "due 09:00 · Late because …": the row's time word and its short reason. */
function rowLine(when: string | null, reason: string | null): string | null {
  const parts = [when, reason].filter((p): p is string => !!p);
  return parts.length > 0 ? clipWords(parts.join(" · "), LINE_MAX) : null;
}

async function limitReset(ctx: ApiContext, r: TaskRecord<unknown>, now: Date, cache: Map<string, Promise<LimitReset | null>>): Promise<LimitReset | null> {
  const { provider, model } = taskProviderModel(r);
  const key = `${provider ?? ""}\u0000${model ?? ""}`;
  if (!cache.has(key)) cache.set(key, resolveLimitReset(r, now, ctx.limitReset, ctx.store).catch(() => null));
  return cache.get(key)!;
}

/** "2 need you ▸": the newest failures, then the oldest late tasks, at most {@link MENU.tasks}, and a line for the rest. */
async function needsYouItem(ctx: ApiContext, read: NeedsYouRead, fmt: Formatter, now: Date): Promise<MenuEntry | null> {
  const { counts } = read;
  if (counts.count === 0) return null;
  const off = serviceOff(read.readiness);
  const jobIds = [...new Set([...read.failures, ...read.due].flatMap((r) => (r.jobId ? [r.jobId] : [])))];
  const jobs = new Map(jobIds.flatMap((id) => {
    const job = ctx.store.getJob(id);
    return job ? [[id, job] as const] : [];
  }));
  const rowCtx: RowContext = { fmt, now, canReply: ctx.canReply !== false, serviceOff: off, jobs, bandAt: () => null, holding: read.holding, runningSince: new Map() };
  const finish = (r: TaskRecord<unknown>) => Date.parse(r.completedAt ?? r.enqueuedAt) || 0;
  // The failure list is slim (no body when a title is set); the shown rows are read whole, for their acts.
  const slim = [...read.failures].sort((a, b) => finish(b) - finish(a)).slice(0, MENU.tasks);
  const whole = new Map(getMany(ctx.store, slim.map((r) => r.taskId)).map((r) => [r.taskId, r]));
  const failed = slim.map((r) => whole.get(r.taskId) ?? r);
  const late = read.due.filter((r) => read.causes.has(r.taskId)).sort((a, b) => dueAt(a) - dueAt(b)).slice(0, MENU.tasks - failed.length);
  const resets = new Map<string, Promise<LimitReset | null>>();
  const rowItem = async (r: TaskRecord<unknown>, place: "failed" | "late"): Promise<MenuEntry> => {
    const row = presentRow(r, place, rowCtx, read.causes.get(r.taskId));
    const states = askedTaskStates(r, row.action_states);
    const title = clipEnd(String(taskSummary(r).display_title), MENU.title);
    if (place === "failed") {
      const job = r.jobId ? jobs.get(r.jobId) : undefined;
      const jobRun = job ? jobRunNowState(ctx, job, now, fmt) : undefined;
      const runJobNow = job && jobRun ? askedJobStates(job.title, { run_now: jobRun }).run_now : undefined;
      const at = Date.parse(r.completedAt ?? "");
      const line = rowLine(Number.isFinite(at) ? `failed ${shortWhen(fmt, at)}` : null, failureSentence(r.error, taskProvider(r)));
      return item(`task:${r.taskId}`, title, { line, dot: "danger", items: taskItems(r, states, { ...(runJobNow ? { runJobNow } : {}), moves: null }) });
    }
    const due = dueAt(r);
    const moves = states.later?.allowed ? moveItems(r, await limitReset(ctx, r, now, resets), now) : null;
    return item(`task:${r.taskId}`, title, { line: rowLine(Number.isFinite(due) ? `due ${shortWhen(fmt, due)}` : null, row.line), items: taskItems(r, states, { moves }) });
  };
  const entries: MenuEntry[] = [];
  if (failed.length > 0) entries.push(header(WORDS.mac.failed), ...(await Promise.all(failed.map((r) => rowItem(r, "failed")))));
  if (late.length > 0) entries.push(header(WORDS.mac.late), ...(await Promise.all(late.map((r) => rowItem(r, "late")))));
  const more = counts.count - failed.length - late.length;
  if (more > 0) entries.push(SEPARATOR, item("needs-you:more", fill(WORDS.mac.more, { n: countText(more) }), { act: { open: "agenda" } }));
  const title = `${countText(counts.count)} ${counts.count === 1 ? "needs" : "need"} you`;
  return item("needs-you", title, { dot: "danger", items: entries });
}

/** "Next run 15:00" with the task's title under it, grey as the design draws it; null when nothing is planned ahead. */
function nextRunItem(ctx: ApiContext, fmt: Formatter, now: Date): MenuEntry | null {
  const nowMs = now.getTime();
  const next = [...ctx.store.list({ status: "scheduled" }), ...ctx.store.list({ status: "queued" })]
    .map((r) => ({ r, at: Date.parse(r.scheduledFor ?? "") }))
    .filter((x) => Number.isFinite(x.at) && x.at >= nowMs)
    .sort((a, b) => a.at - b.at)[0];
  if (!next) return null;
  return item("next-run", fill(WORDS.mac.nextRun, { when: fmt.when(next.at) }), { enabled: false, line: clipEnd(String(taskSummary(next.r).display_title), MENU.title) });
}

/** One job's item: its line, a red dot under Need you, and Run Now, Pause or Resume, the last run and Edit on Page…. */
function jobItem(j: MenuJob): MenuEntry {
  const id = j.job_id;
  const acts: (MenuEntry | null)[] = [
    actItem(`job:${id}:run-now`, WORDS.mac.runNow, j.states.run_now, { send: post(jobPath(id, "run-now")) }),
    actItem(`job:${id}:pause`, WORDS.mac.pause, j.states.pause, { send: post(jobPath(id, "pause")) }),
    actItem(`job:${id}:resume`, WORDS.mac.resume, j.states.resume, { send: post(jobPath(id, "resume")) }),
    item(`job:${id}:last`, fill(WORDS.mac.lastRun, { last: j.last }), { enabled: false }),
    ...(j.states.edit?.allowed ? [SEPARATOR, item(`job:${id}:edit`, WORDS.mac.editOnPage, { act: { open: `jobs/edit/${id}` } })] : []),
  ];
  return item(`job:${id}`, clipEnd(j.title, MENU.title), { line: j.line, dot: j.group === "needs_you" ? "danger" : null, items: acts.filter((e): e is MenuEntry => e !== null) });
}

/** The Jobs submenu: Need you, Next (running and planned), Paused; "All 12 Jobs…"; "New Job on Page…" for a caller that may author jobs. */
async function jobsItems(ctx: ApiContext, params: URLSearchParams): Promise<MenuEntry[]> {
  const { total, canAuthor, jobs } = await menuJobs(ctx, params, MENU.jobs);
  const sections: [string, MenuJob[]][] = [
    [WORDS.mac.needYou, jobs.filter((j) => j.group === "needs_you")],
    [WORDS.mac.next, jobs.filter((j) => j.group === "running" || j.group === "planned")],
    [WORDS.mac.paused, jobs.filter((j) => j.group === "paused")],
  ];
  const out: MenuEntry[] = [];
  for (const [title, list] of sections) {
    if (list.length === 0) continue;
    if (out.length > 0) out.push(SEPARATOR);
    out.push(header(title), ...list.map(jobItem));
  }
  if (out.length > 0) out.push(SEPARATOR);
  out.push(total > 0 ? item("jobs:all", total === 1 ? WORDS.mac.oneJob : fill(WORDS.mac.allJobs, { n: countText(total) }), { act: { open: "jobs" } }) : item("jobs:none", WORDS.mac.noJobs, { enabled: false }));
  if (canAuthor) out.push(item("jobs:new", WORDS.mac.newJob, { act: { open: "jobs/new" } }));
  return out;
}

/** The readiness line on top: "Tasks will not run: start the background service", or the sentence of the first problem; opens the Agenda and its banner. */
function readinessItem(read: NeedsYouRead, fmt: Formatter, now: Date): MenuEntry | null {
  const text = serviceOff(read.readiness) ? WORDS.mac.startService : notReadyLine(read.readiness, read.holding, fmt, now);
  return text ? item("readiness", text, { dot: "danger", act: { open: "agenda" } }) : null;
}

/**
 * `GET /api/view/menu[?tz=]`: `items`, the lines above "Open Tidegap" (none
 * when nothing needs the person and nothing is planned), and `jobs`, the
 * Jobs submenu. The app adds its own items (Open Tidegap, App Settings…,
 * Launch at Login, Quit) around them.
 */
export async function menuView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const now = ctx.now?.() ?? new Date();
  const fmt = formatterFor(params, now);
  const version = ctx.store.ledgerChangeCount();
  const read = await readNeedsYou(ctx, now);
  const newResults = read.counts.new_results;
  const items = [
    readinessItem(read, fmt, now),
    await needsYouItem(ctx, read, fmt, now),
    newResults > 0 ? item("new-results", `${plural(newResults, "new result", "new results")}…`, { act: { open: "journal" } }) : null,
    nextRunItem(ctx, fmt, now),
  ].filter((e): e is MenuEntry => e !== null);
  return { status: 200, body: { version, tz: fmt.zone, items, jobs: await jobsItems(ctx, params) } };
}
