/**
 * `GET /api/view/<name>` (redesign KTD2): page-only answers that carry what
 * a surface draws, ready to draw. One module per view registers here; a
 * view of one task takes its id: `GET /api/view/task/<id>`, `/move/<id>`.
 * The writes: `POST /api/view/bulk`, a group act of the Agenda (U17);
 * `POST /api/view/limits`, the Run limits editor's save, and
 * `POST /api/view/telegram-events`, Telegram's events and quiet hours (U39, U40).
 * `POST /api/view/job-form/check` reads only: the job form's check (U26).
 *
 * Scope: every view answers the page token and a `macos` client token; a
 * view marked `extension` also answers an extension token. A known view the
 * caller may not use is 403, an unknown view 404, a method the view does not
 * take 405. The server sets the caller kind (`ctx.caller`) per request.
 *
 * Every answer ends with `as_of`, the time it was made (`14:31`, the
 * caller's zone), for the page's "As of 14:31" and "lost its link at 14:31".
 */

import type { ApiContext, ApiResponse } from "../api.js";
import { agendaView } from "./agenda.js";
import { bulkAct } from "./bulk.js";
import { channelsView, telegramEvents } from "./channels.js";
import { jobPaneView } from "./job.js";
import { jobFormCheck, jobFormView } from "./job-form.js";
import { jobsView } from "./jobs.js";
import { journalView } from "./journal.js";
import { menuView } from "./menu.js";
import { moveView } from "./move.js";
import { needsYouView } from "./needs-you.js";
import { saveLimit, SETTINGS_FORBIDDEN, settingsView } from "./settings.js";
import { statusView } from "./status.js";
import { taskView } from "./task.js";
import { timelineView } from "./timeline.js";
import { tokensView } from "./tokens.js";
import { usageView } from "./usage.js";
import { asOfLabel, formatterFor, WORDS, WORDS_VERSION } from "./words.js";

interface View {
  /** Also for an extension token. */
  extension?: true;
  /** The one method the view takes (default GET). */
  method?: "GET" | "POST";
  /** The view is of one task: its path ends with the task's id. */
  byId?: true;
  /** The sentence an extension token gets with its 403, where the view has one. */
  forbidden?: string;
  answer: (ctx: ApiContext, params: URLSearchParams, body: Record<string, unknown>, id: string) => ApiResponse | Promise<ApiResponse>;
}

const VIEWS: Readonly<Record<string, View>> = {
  words: { extension: true, answer: () => ({ status: 200, body: { version: WORDS_VERSION, words: WORDS } }) },
  "needs-you": { answer: needsYouView },
  menu: { answer: menuView },
  status: { answer: statusView },
  usage: { answer: usageView },
  agenda: { answer: agendaView },
  journal: { answer: journalView },
  timeline: { answer: timelineView },
  bulk: { method: "POST", answer: (ctx, _params, body) => bulkAct(ctx, body) },
  task: { byId: true, answer: (ctx, params, _body, id) => taskView(ctx, params, id) },
  move: { byId: true, answer: (ctx, params, _body, id) => moveView(ctx, params, id) },
  jobs: { answer: jobsView },
  job: { byId: true, answer: (ctx, params, _body, id) => jobPaneView(ctx, id, params) },
  "job-form": { answer: jobFormView },
  // Two fixed segments: the job form's check reads only.
  "job-form/check": { method: "POST", answer: jobFormCheck },
  settings: { forbidden: SETTINGS_FORBIDDEN, answer: settingsView },
  limits: { method: "POST", answer: (ctx, _params, body) => saveLimit(ctx, body) },
  channels: { answer: channelsView },
  "telegram-events": { method: "POST", answer: telegramEvents },
  tokens: { answer: tokensView },
};

/** The names of the registered views that answer a GET without an id (the writes answer POST only). */
export const VIEW_NAMES: readonly string[] = Object.keys(VIEWS).filter((name) => (VIEWS[name]!.method ?? "GET") === "GET" && !VIEWS[name]!.byId);

/** Route one `/api/view/<name>` request; `route` is the path after `/api/view`. */
export async function handleView(ctx: ApiContext, method: string, route: readonly string[], params: URLSearchParams, body: Record<string, unknown> = {}): Promise<ApiResponse> {
  const pair = route.length === 2 ? `${route[0]}/${route[1]}` : "";
  const name = Object.hasOwn(VIEWS, pair) ? pair : (route[0] ?? "");
  const view = Object.hasOwn(VIEWS, name) ? VIEWS[name] : undefined;
  if (!view || route.length !== (view.byId || name === pair ? 2 : 1)) return { status: 404, body: { error: "not found" } };
  if (ctx.caller === "extension" && !view.extension) return { status: 403, body: view.forbidden ? { error: "forbidden", code: "forbidden", line: view.forbidden } : { error: "forbidden" } };
  if (method !== (view.method ?? "GET")) return { status: 405, body: { error: "method not allowed" } };
  let id = "";
  if (view.byId) {
    try {
      id = decodeURIComponent(route[1]!);
    } catch {
      return { status: 400, body: { error: "bad task id" } };
    }
  }
  const out = await view.answer(ctx, params, body, id);
  if (out.status !== 200 || !out.body || typeof out.body !== "object") return out;
  const now = ctx.now?.() ?? new Date();
  return { ...out, body: { ...out.body, as_of: asOfLabel(formatterFor(params, now), now) } };
}
