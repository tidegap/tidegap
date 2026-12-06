/**
 * `POST /api/view/bulk` (redesign U17): the Agenda's group acts, one request
 * each: "Mark N results read", "Dismiss N failures", "Retry N". The body
 * names the rows the person saw (the ids the Agenda's act carried). Each row
 * is checked against its current state as it is written: read and dismiss
 * in one write transaction, retry row by row through the scheduler's own
 * guarded call. A row already in the state asked for counts as already
 * done; a row that changed otherwise, or is gone, is skipped and named.
 *
 * `version` is the change count the list was read at: a value ahead of the
 * ledger is refused. It does not pin the rows: the ids do, each checked
 * against its state now. `group` says which act the ids came from; it does
 * not narrow them.
 */

import { getMany, TaskActionError, taskActions, taskProvider, type TaskRecord, type TaskStore, TITLE_MAX_CHARS } from "@tidegap/core";

import { taskSummary } from "../../commands/queue.js";
import type { ApiContext, ApiResponse } from "../api.js";
import { rateLimited, SlidingWindowLimiter } from "../rate-limit.js";
import { plural } from "./needs-you.js";
import { countText } from "./words.js";

/** Most ids one act carries (the Agenda's `bulkMax`). */
export const BULK_MAX = 200;
/** Group acts one caller may send in a minute. */
export const BULK_PER_MINUTE = 20;

type BulkKind = "read" | "dismiss" | "retry";

const GROUPS: Readonly<Record<BulkKind, RegExp>> = {
  read: /^results$/,
  dismiss: /^failed$/,
  retry: /^failed(?::[0-9a-f]{8})?$/,
};

const KEYS = new Set(["act", "group", "version", "ids"]);

/** One limiter per page server (its store), counted per caller. */
const limiters = new WeakMap<TaskStore, SlidingWindowLimiter>();

function limiterOf(store: TaskStore): SlidingWindowLimiter {
  let l = limiters.get(store);
  if (!l) limiters.set(store, (l = new SlidingWindowLimiter(BULK_PER_MINUTE, 60_000)));
  return l;
}

function bad(error: string): ApiResponse {
  return { status: 400, body: { error } };
}

/** The body checked, or the 400 sentence. */
function parse(body: Record<string, unknown>): { act: BulkKind; group: string; version: number; ids: string[] } | string {
  const extra = Object.keys(body).find((k) => !KEYS.has(k));
  if (extra) return `unknown key ${JSON.stringify(extra.slice(0, 40))}`;
  const { act, group, version, ids } = body;
  if (act !== "read" && act !== "dismiss" && act !== "retry") return "act must be read, dismiss or retry";
  if (typeof group !== "string" || !GROUPS[act].test(group)) return `group does not take ${act}`;
  if (!Number.isSafeInteger(version) || (version as number) < 0) return "version must be the change count the list was read at";
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > BULK_MAX) return `ids must list 1 to ${BULK_MAX} tasks`;
  if (!ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 200)) return "ids must be task ids";
  return { act, group, version: version as number, ids: [...new Set(ids as string[])] };
}

/** The status a row must have for the act. */
const FROM: Readonly<Record<BulkKind, "completed" | "failed">> = { read: "completed", dismiss: "failed", retry: "failed" };

/** Whether `r` is already where the act would put it: read, or (retry) waiting or running again. */
function alreadyDone(act: BulkKind, r: TaskRecord<unknown>): boolean {
  if (act === "retry") return r.status === "queued" || r.status === "scheduled" || r.status === "running" || r.status === "submitted";
  return r.status === FROM[act] && !!r.readAt;
}

/** Whether a retry applies to `r` now. A command task asks before it runs again: never in a group act. */
function retryable(r: TaskRecord<unknown>): boolean {
  return r.status === "failed" && !r.readAt && taskActions(r).retry && taskProvider(r) !== "command";
}

const DONE: Readonly<Record<BulkKind, (n: number) => string>> = {
  read: (n) => `Marked ${plural(n, "result", "results")} read.`,
  dismiss: (n) => `Dismissed ${plural(n, "failure", "failures")}.`,
  retry: (n) => `${plural(n, "task runs", "tasks run")} within 5 minutes.`,
};

const ALREADY: Readonly<Record<BulkKind, (n: number) => string>> = {
  read: (n) => `${plural(n, "result was", "results were")} already read.`,
  dismiss: (n) => `${plural(n, "failure was", "failures were")} already dismissed.`,
  retry: (n) => `${plural(n, "task already waits or runs", "tasks already wait or run")}.`,
};

const VERB: Readonly<Record<BulkKind, string>> = { read: "marked read", dismiss: "dismissed", retry: "retried" };

/** A title as a sentence quotes it: one line, cut to the title length. */
function quoted(title: string): string {
  const one = title.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(one);
  return `“${chars.length <= TITLE_MAX_CHARS ? one : `${chars.slice(0, TITLE_MAX_CHARS - 1).join("").trimEnd()}…`}”`;
}

/** “A”, “B” and 3 more. */
function names(titles: readonly string[]): string {
  const shown = titles.slice(0, 3).map(quoted);
  const rest = titles.length - shown.length;
  if (rest > 0) return `${shown.join(", ")} and ${countText(rest)} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0]!;
}

export interface Outcome {
  done: number;
  already: number;
  /** Rows that changed otherwise since the list was read: their titles. */
  changed: readonly string[];
  /** Ids that are no task any more. */
  removed: number;
}

/** The sentence of the outcome: what was done, what already was, and which rows were skipped. */
export function outcomeLine(act: BulkKind, o: Outcome): string {
  const skipped = o.changed.length + o.removed;
  const total = o.done + o.already + skipped;
  const parts: string[] = [];
  if (skipped > 0) {
    const why = [
      ...(o.changed.length > 0 ? [`${names(o.changed)} changed meanwhile`] : []),
      ...(o.removed > 0 ? [`${plural(o.removed, "task was", "tasks were")} removed`] : []),
    ];
    parts.push(`${countText(skipped)} of ${countText(total)} could not be ${VERB[act]}: ${why.join("; ")}.`);
  }
  if (o.done > 0) parts.push(DONE[act](o.done));
  if (o.already > 0) parts.push(ALREADY[act](o.already));
  if (o.done === 0 && o.already === 0) parts.push("Nothing changed.");
  return parts.join(" ");
}

export async function bulkAct(ctx: ApiContext, body: Record<string, unknown>): Promise<ApiResponse> {
  const now = ctx.now?.() ?? new Date();
  const wait = limiterOf(ctx.store).check(ctx.actor ?? "page", now.getTime());
  if (wait !== undefined) return rateLimited(wait);
  const input = parse(body);
  if (typeof input === "string") return bad(input);
  if (input.act === "retry" && !ctx.scheduler) return { status: 405, body: { error: "this server is read-only" } };
  if (input.version > ctx.store.ledgerChangeCount()) return bad("version is ahead of this ledger");

  const title = (r: TaskRecord<unknown>) => String(taskSummary(r).display_title);
  let written: string[];
  if (input.act === "retry") {
    written = [];
    for (const r of getMany(ctx.store, input.ids)) {
      if (!retryable(r)) continue;
      try {
        ctx.scheduler!.retryLater(r.taskId, { actor: ctx.actor });
        written.push(r.taskId);
      } catch (err) {
        // A refusal: the row changed between the read and the act. Anything else stops the act.
        if (err instanceof TaskActionError) continue;
        const line = `Stopped after ${plural(written.length, "task", "tasks")} of ${countText(input.ids.length)}: Tidegap could not retry ${quoted(title(r))}. ${written.length > 0 ? DONE.retry(written.length) : "Nothing changed."}`;
        return { status: 500, body: { error: "action failed", done: written.length, line }, ...(written.length > 0 ? { changedIds: written } : {}) };
      }
    }
  } else {
    // The check and the write in one transaction: the count is what was written.
    written = ctx.store.markReadMany(input.ids, FROM[input.act], now);
  }

  // What was not written: already done, changed otherwise, or gone. Read after the write.
  const done = new Set(written);
  const after = new Map(getMany(ctx.store, input.ids.filter((id) => !done.has(id))).map((r) => [r.taskId, r]));
  let already = 0;
  let removed = 0;
  const skipped: { task_id: string; title: string }[] = [];
  for (const id of input.ids) {
    if (done.has(id)) continue;
    const r = after.get(id);
    if (!r) removed++;
    else if (alreadyDone(input.act, r)) already++;
    else skipped.push({ task_id: id, title: title(r) });
  }
  return {
    status: 200,
    body: {
      version: ctx.store.ledgerChangeCount(),
      done: written.length,
      already,
      skipped,
      line: outcomeLine(input.act, { done: written.length, already, changed: skipped.map((s) => s.title), removed }),
    },
    ...(written.length > 0 ? { changedIds: written } : {}),
  };
}
