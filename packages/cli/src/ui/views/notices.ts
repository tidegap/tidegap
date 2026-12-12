/**
 * The Mac app's notifications (redesign U38): `notices` of `GET /api/summary`
 * words each finished task of the answer and the next clean window as a
 * macOS notification, so the app only posts them. A completed task says the
 * start of its result, a failed one its cause (the Journal's line); a failed
 * one-off task offers Retry when it needs no confirm, and every task notice
 * offers Open (its task pane). A job's run never offers Retry: its cause
 * line says when the job tries again. `read` tells the app that the outcome
 * was already opened on the page or in the extension, so it stays silent.
 */

import { getMany, type TaskRecord, type TaskStore } from "@tidegap/core";

import { retryWithoutConfirm, type CleanWindow } from "../summary.js";
import type { MenuSend } from "./menu.js";
import { presentFinished, shortWhen } from "./rows.js";
import { WORDS, type Formatter } from "./words.js";

/** A button of a notification: open a page view, or send one request. */
export interface NoticeAction {
  id: "retry" | "open";
  title: string;
  open?: string;
  send?: MenuSend;
}

/** One finished task as a notification. `open` is the page view a click on the notification shows. */
export interface TaskNotice {
  task_id: string;
  kind: "task_completed" | "task_failed" | "job_run_failed";
  title: string;
  subtitle: string;
  body: string | null;
  open: string;
  actions: NoticeAction[];
  read: boolean;
}

/** The clean-window notification, posted at the window's start. */
export interface CleanNotice {
  title: string;
  body: string;
}

export interface Notices {
  tasks: TaskNotice[];
  clean_window: CleanNotice | null;
}

/** `{n}`-style words filled in. */
function fill(text: string, values: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");
}

/** "The job tries again at 05:42." when the job of a failed run has a planned run, else null. */
function triesAgain(store: TaskStore, r: TaskRecord<unknown>, plannedRuns: ReadonlyMap<string, TaskRecord<unknown>>, fmt: Formatter): string | null {
  const job = r.jobId ? store.getJob(r.jobId) : undefined;
  if (!job || job.status !== "active" || !job.pendingTaskId) return null;
  const next = plannedRuns.get(job.pendingTaskId);
  const at = Date.parse(next && (next.status === "queued" || next.status === "scheduled") ? (next.scheduledFor ?? "") : "");
  return Number.isFinite(at) ? fill(WORDS.notice.triesAgain, { when: shortWhen(fmt, at) }) : null;
}

/** The notice of each completed or failed task in `finished`, in its order. */
export function taskNotices(store: TaskStore, finished: readonly TaskRecord<unknown>[], fmt: Formatter): TaskNotice[] {
  const jobIds = [...new Set(finished.filter((r) => r.status === "failed" && r.jobId).map((r) => r.jobId!))];
  const pendingIds = jobIds.map((id) => store.getJob(id)?.pendingTaskId).filter((id): id is string => typeof id === "string");
  const plannedRuns = new Map(getMany(store, pendingIds).map((r) => [r.taskId, r]));
  return finished.map((r) => {
    const row = presentFinished(r, fmt);
    const open = `agenda/task/${r.taskId}`;
    const actions: NoticeAction[] = [];
    if (retryWithoutConfirm(r)) actions.push({ id: "retry", title: WORDS.notice.retry, send: { method: "POST", path: `/api/tasks/${encodeURIComponent(r.taskId)}/retry` } });
    let kind: TaskNotice["kind"] = "task_completed";
    let body = row.line;
    if (r.status === "failed") {
      actions.push({ id: "open", title: WORDS.notice.open, open });
      kind = r.jobId ? "job_run_failed" : "task_failed";
      const again = r.jobId ? triesAgain(store, r, plannedRuns, fmt) : null;
      if (again) body = body ? `${body} ${again}` : again;
    }
    const title = kind === "task_completed" ? WORDS.notice.completed : kind === "task_failed" ? WORDS.notice.failed : WORDS.notice.jobRunFailed;
    return { task_id: r.taskId, kind, title, subtitle: row.title, body, open, actions, read: !row.unread };
  });
}

/** The clean-window notice of a window that has not begun, or null (none, a fallback hour, or begun). */
export function cleanNotice(window: CleanWindow | null, region: string, fmt: Formatter): CleanNotice | null {
  if (!window || window.fallback || window.now) return null;
  return { title: WORDS.notice.cleanWindow, body: fill(WORDS.notice.cleanBody, { start: fmt.time(window.start), end: fmt.time(window.end), region }) };
}
