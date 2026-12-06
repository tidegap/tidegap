/**
 * `POST /api/view/bulk` (redesign U17): the Agenda's group acts, one request
 * each: "Mark N results read", "Dismiss N failures", "Retry N". The body
 * names the rows the person saw (the ids the Agenda's act carried) and the
 * ledger change count it was read at; each row goes through the same store
 * or scheduler call as its single act, and a row that changed since (read,
 * retried or removed meanwhile) is skipped and named in one sentence.
 */

import { TaskActionError, taskActions, taskProvider, type TaskRecord } from "@tidegap/core";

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

const limiter = new SlidingWindowLimiter(BULK_PER_MINUTE, 60_000);

function bad(error: string): ApiResponse {
  return { status: 400, body: { error } };
}

/** The body checked, or the 400 sentence. */
function parse(body: Record<string, unknown>): { act: BulkKind; group: string; version: number; ids: string[] } | string {
  const extra = Object.keys(body).find((k) => !KEYS.has(k));
  if (extra) return `unknown key ${JSON.stringify(extra)}`;
  const { act, group, version, ids } = body;
  if (act !== "read" && act !== "dismiss" && act !== "retry") return "act must be read, dismiss or retry";
  if (typeof group !== "string" || !GROUPS[act].test(group)) return `group does not take ${act}`;
  if (!Number.isInteger(version) || (version as number) < 0) return "version must be the change count the list was read at";
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > BULK_MAX) return `ids must list 1 to ${BULK_MAX} tasks`;
  if (!ids.every((id) => typeof id === "string" && id.length > 0 && id.length <= 200)) return "ids must be task ids";
  return { act, group, version: version as number, ids: [...new Set(ids as string[])] };
}

/** Whether `r` is still a row the act applies to: what the person saw. */
function stillApplies(act: BulkKind, r: TaskRecord<unknown> | undefined): r is TaskRecord<unknown> {
  if (!r || r.readAt) return false;
  if (act === "read") return r.status === "completed";
  if (act === "dismiss") return r.status === "failed";
  // A command task asks before it runs again: never in a group act.
  return r.status === "failed" && taskActions(r).retry && taskProvider(r) !== "command";
}

const DONE: Readonly<Record<BulkKind, (n: number) => string>> = {
  read: (n) => `Marked ${plural(n, "result", "results")} read.`,
  dismiss: (n) => `Dismissed ${plural(n, "failure", "failures")}.`,
  retry: (n) => `${plural(n, "task runs", "tasks run")} within 5 minutes.`,
};

const VERB: Readonly<Record<BulkKind, string>> = { read: "marked read", dismiss: "dismissed", retry: "retried" };

/** “A”, “B” and 3 more. */
function names(rows: readonly { title: string }[]): string {
  const shown = rows.slice(0, 3).map((r) => `“${r.title}”`);
  const rest = rows.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} and ${countText(rest)} more` : shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0]!;
}

/** The sentence of the outcome: what was done, and which rows were skipped. */
export function outcomeLine(act: BulkKind, done: number, skipped: readonly { title: string }[]): string {
  const total = done + skipped.length;
  if (skipped.length === 0) return DONE[act](done);
  const why = `${skipped.length === 1 ? "it" : "they"} changed meanwhile.`;
  return `${countText(skipped.length)} of ${countText(total)} could not be ${VERB[act]}: ${names(skipped)}; ${why}${done > 0 ? ` ${DONE[act](done)}` : " Nothing changed."}`;
}

export async function bulkAct(ctx: ApiContext, body: Record<string, unknown>): Promise<ApiResponse> {
  const input = parse(body);
  if (typeof input === "string") return bad(input);
  const now = ctx.now?.() ?? new Date();
  const wait = limiter.check(ctx.actor ?? "page", now.getTime());
  if (wait !== undefined) return rateLimited(wait);
  if (input.act === "retry" && !ctx.scheduler) return { status: 405, body: { error: "this server is read-only" } };
  if (input.version > ctx.store.ledgerChangeCount()) return bad("version is ahead of this ledger");
  const rows = new Map(ctx.store.getMany(input.ids).map((r) => [r.taskId, r]));
  const changed: string[] = [];
  const skipped: { task_id: string; title: string }[] = [];
  for (const id of input.ids) {
    const r = rows.get(id);
    const title = r ? String(taskSummary(r).display_title) : "a removed task";
    if (!stillApplies(input.act, r)) {
      skipped.push({ task_id: id, title });
      continue;
    }
    if (input.act === "retry") {
      try {
        await ctx.scheduler!.retryLater(id, { actor: ctx.actor });
      } catch (err) {
        // A refusal means the row changed between the read and the act; anything else is internal.
        if (!(err instanceof TaskActionError)) return { status: 500, body: { error: "action failed" }, ...(changed.length > 0 ? { changedIds: changed } : {}) };
        skipped.push({ task_id: id, title });
        continue;
      }
    } else if (!ctx.store.markRead(id, now)) {
      skipped.push({ task_id: id, title });
      continue;
    }
    changed.push(id);
  }
  return {
    status: 200,
    body: { version: ctx.store.ledgerChangeCount(), done: changed.length, skipped, line: outcomeLine(input.act, changed.length, skipped) },
    ...(changed.length > 0 ? { changedIds: changed } : {}),
  };
}
