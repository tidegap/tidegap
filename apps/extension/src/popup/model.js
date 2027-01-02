// The popup's view model. Pure: no DOM and no extension API, so it is tested
// directly (test/popup.test.js, test/popup-new-look.test.js).
//
// The popup draws what the server sends: the page's words (/api/view/words),
// each action's state and reason (`states=1`), the job status line and the
// summary's lines. A server older than those fields gets the drawing of
// 0.32: the labels below and the client's own lines.

import {
  clock,
  limitsLine,
  readinessLine,
  windowText,
} from "../lib/summary.js";
import { FORBIDDEN_MESSAGE, NO_TOKEN_MESSAGE } from "../lib/api.js";

export { limitsLine, readinessLine };

/**
 * The popup's own texts as 0.32 drew them; a newer server sends them in the
 * words' `extension` group (wordsFrom), which replaces them.
 */
export const OWN = Object.freeze({
  preview: "Preview",
  openInTidegap: "Open in Tidegap",
  more: "{n} more in Tidegap",
  laterHint: "Exact times: open the task in Tidegap.",
  pageOnly: "Reply and job editing are on the Tidegap page.",
  openTidegap: "Open Tidegap",
  options: "Options",
  runJobNow: "Run now",
  working: "Working…",
  empty: "Nothing waiting. Ask your agent to queue a task.",
  otherEmpty: "Nothing else waiting.",
});

/** The labels before the words answer, and for a server without /api/view/words. */
export const LABELS = Object.freeze({
  needsYou: "Needs you",
  waiting: "Waiting",
  jobs: "Jobs",
  running: "Running",
  batch: "In a provider batch",
  later: "Later",
  cancel: "Cancel",
  runNow: "Run now",
  pause: "Pause",
  resume: "Resume",
  keep: "Keep",
  tasksRun: "Tasks run",
  own: OWN,
});

/** "21 more in Tidegap", in the server's words when it sent them. */
export const moreText = (n, own = OWN) => own.more.replace("{n}", String(n));

/** The words view's labels over LABELS; a missing or failed answer keeps LABELS. */
export function wordsFrom(result) {
  const w = result?.state === "ok" ? result.body?.words : null;
  if (!w || typeof w !== "object") return LABELS;
  const pick = (value, key) =>
    typeof value === "string" && value ? value : LABELS[key];
  const x = w.extension && typeof w.extension === "object" ? w.extension : {};
  const own = Object.fromEntries(
    Object.keys(OWN).map((k) => [
      k,
      typeof x[k] === "string" && x[k] ? x[k] : OWN[k],
    ]),
  );
  return Object.freeze({
    own: Object.freeze(own),
    needsYou: pick(w.agenda?.needsYou, "needsYou"),
    waiting: pick(w.states?.waiting, "waiting"),
    jobs: pick(w.jobs?.title, "jobs"),
    batch: pick(x.inBatch ?? w.states?.batch, "batch"),
    running: pick(x.running ?? w.states?.running, "running"),
    later: pick(w.agenda?.later, "later"),
    cancel: pick(w.acts?.cancel, "cancel"),
    runNow: pick(w.acts?.runNow, "runNow"),
    pause: pick(w.acts?.pause, "pause"),
    resume: pick(w.acts?.resume, "resume"),
    keep: pick(w.acts?.keep, "keep"),
    tasksRun: pick(w.status?.tasksRun, "tasksRun"),
  });
}

/**
 * The text under an empty task list. The summary's `active` counts job runs
 * too, but the list hides them: when the count is larger than the listed
 * rows, only this list is empty.
 */
export function emptyText(active, listed, own = OWN) {
  return Number(active) > listed ? own.otherEmpty : own.empty;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "14:00" today, "Sat 14:00" another day, "" without a time. */
function runLabel(iso, now = Date.now()) {
  const d = new Date(iso ?? NaN);
  if (!Number.isFinite(d.getTime())) return "";
  const today = new Date(now);
  const sameDay =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  return sameDay ? clock(iso) : `${DAYS[d.getDay()]} ${clock(iso)}`;
}

/**
 * The Later presets of a list item, or null when the server sends none (a
 * 0.19.0 server: no Later button). `when` is the resolved start in local
 * time; `reason` is shown as text beside a disabled preset.
 */
function laterOptions(task, now) {
  if (!Array.isArray(task.later_options)) return null;
  return task.later_options.map((o) => ({
    preset: String(o.preset),
    label: String(o.label ?? o.preset),
    when: o.available ? runLabel(o.not_before, now) : "",
    available: o.available === true,
    reason: o.available ? "" : String(o.reason ?? ""),
  }));
}

/** The questions kept from 0.32 (design.md "Extension"), for an action the server sends no question for. */
export const CONFIRM = Object.freeze({
  cancel: { title: "Cancel this task?", go: "Yes, cancel", keep: "Keep" },
  runNow: {
    title: "Run this task within 5 minutes?",
    go: "Yes, run now",
    keep: "Not now",
  },
});

/** The question before a job's Run now: "Run “Nightly report” once more now?". */
export function jobRunQuestion(title) {
  return {
    title: `Run “${title}” once more now?`,
    go: "Yes, run now",
    keep: "Not now",
  };
}

/** The server's question, as sent: {title, body?, keep, go}; null without one. */
function serverQuestion(c) {
  if (!c || typeof c !== "object" || typeof c.title !== "string") return null;
  return {
    title: c.title,
    body: typeof c.body === "string" ? c.body : "",
    keep: String(c.keep ?? CONFIRM.cancel.keep),
    go: String(c.go ?? CONFIRM.cancel.go),
  };
}

/** The request the server says to send after the question, when it says one. */
function serverSend(s) {
  return s && typeof s === "object" && s.body && typeof s.body === "object"
    ? { body: s.body }
    : null;
}

/**
 * One drawn action: { action, label, disabled, reason, question, send }.
 * `state` is the item's `action_states[key]` (allowed, reason, confirm,
 * send); `fallback` the 0.32 boolean when the server sends no states. The
 * popup asks before every act and offers no undo: an `undo` is not read.
 */
function actionOf(action, label, state, fallback) {
  if (state) {
    const allowed = state.allowed === true;
    return {
      action,
      label,
      disabled: !allowed,
      reason: allowed ? "" : String(state.reason ?? ""),
      question: serverQuestion(state.confirm),
      send: serverSend(state.send),
    };
  }
  return {
    action,
    label,
    disabled: fallback !== true,
    reason: "",
    question: null,
    send: null,
  };
}

/**
 * A task's buttons in the picture's order: Later, Cancel, Run now. With
 * `action_states` an action the server leaves out is not drawn; a refused
 * one is disabled with the server's reason. Without them (0.32 and older)
 * the booleans of `actions` decide and no reason is drawn.
 */
function taskActions(t, words, later) {
  const st =
    t.action_states && typeof t.action_states === "object"
      ? t.action_states
      : null;
  const out = [];
  const add = (action, fallback) => {
    if (st && !st[action]) return;
    out.push(actionOf(action, words[action], st?.[action], fallback));
  };
  // A server without later_options gets no Later button at all.
  if (later) add("later", t.actions?.later === true);
  add("cancel", t.actions?.cancel === true);
  add("runNow", t.actions?.runNow === true);
  return out;
}

/** The reasons of the disabled actions, each once, in button order. */
function reasonsOf(actions) {
  return [
    ...new Set(
      actions.filter((a) => a.disabled && a.reason).map((a) => a.reason),
    ),
  ];
}

/** Task rows the popup shows; the request asks for more (api.js) because job runs are filtered out first. */
export const TASK_LIMIT = 20;

/**
 * The queue from a /api/tasks answer: { rows, more }. Job runs are left out
 * (the Jobs section shows them), the server's first TASK_LIMIT rows are kept,
 * earliest run first, rows without a time last. `more` is how many listed
 * tasks did not fit.
 */
export function queueFrom(body, words = LABELS, now = Date.now()) {
  const own = Array.isArray(body?.tasks)
    ? body.tasks.filter((t) => !t.job_id)
    : [];
  const at = (t) => {
    const ms = Date.parse(t.scheduled_for ?? "");
    return Number.isFinite(ms) ? ms : Infinity;
  };
  // A server with the row words sends the list in its order; 0.32 sends it unordered.
  const ordered = own.some((t) => typeof t.when_short === "string")
    ? own
    : [...own].sort((a, b) => at(a) - at(b));
  const tasks = ordered.slice(0, TASK_LIMIT);
  const rows = tasks
    .map((t) => {
      const later = laterOptions(t, now);
      const actions = taskActions(t, words, later);
      return {
        id: t.task_id,
        title: String(t.display_title || t.title || t.task_id),
        status: t.status,
        when:
          typeof t.when_short === "string"
            ? t.when_short
            : t.status === "running"
              ? words.running
              : t.status === "submitted"
                ? words.batch
                : runLabel(t.scheduled_for, now),
        actions,
        // The server's one line names the acts as the buttons do; 0.32 has the reasons alone.
        reasons:
          typeof t.action_line === "string" && t.action_line
            ? [t.action_line]
            : reasonsOf(actions),
        note: typeof t.action_note === "string" ? t.action_note : "",
        later,
      };
    });
  return { rows, more: own.length - tasks.length };
}

/** The queue rows alone (queueFrom). */
export function rowsFrom(body, now = Date.now()) {
  return queueFrom(body, LABELS, now).rows;
}

/** "paused", or "paused after 3 failures" when the server paused it. */
function pausedLine(j) {
  const n = Number(j.consecutive_failures);
  return String(j.pause_reason ?? "").startsWith("auto") && n > 0
    ? `paused after ${n} failures`
    : "paused";
}

/** 0.32's job line: "next Fri 02:00 · last ok 03:12"; a running run says its status. */
function jobLine(j, now) {
  if (j.status === "paused") return pausedLine(j);
  const next = j.next_run;
  const nextText = !next
    ? ""
    : next.status === "running" || next.status === "submitted"
      ? next.status
      : `next ${runLabel(next.scheduled_for ?? next.earliest, now)}`.trim();
  const last = j.last_run;
  const lastText = last
    ? `last ${last.outcome} ${runLabel(last.completed_at ?? last.started_at, now)}`.trim()
    : "no run yet";
  return [nextText, lastText].filter(Boolean).join(" · ");
}

/**
 * A job's buttons: Run now, then Pause or Resume. With `action_states` they
 * are drawn as the server sends them; never Edit or Remove (the extension
 * may not author jobs). Without states, 0.32's rule: Run now kept disabled
 * on an active job that cannot run now.
 */
function jobActions(j, words) {
  const st =
    j.action_states && typeof j.action_states === "object"
      ? j.action_states
      : null;
  const label = {
    runJobNow: words.own.runJobNow,
    pause: words.pause,
    resume: words.resume,
  };
  if (st) {
    return [
      ["runJobNow", st.run_now],
      ["pause", st.pause],
      ["resume", st.resume],
    ]
      .filter(([, s]) => s)
      .map(([action, s]) => actionOf(action, label[action], s));
  }
  const a = j.actions ?? {};
  const out = [];
  if (a.run_now === true || j.status === "active")
    out.push(actionOf("runJobNow", label.runJobNow, null, a.run_now === true));
  if (a.pause === true) out.push(actionOf("pause", label.pause, null, true));
  if (a.resume === true) out.push(actionOf("resume", label.resume, null, true));
  return out;
}

/**
 * The Jobs section from the summary and a /api/jobs result: { rows,
 * message? }, or null to hide it (a server without jobs counts, a 404 from
 * an older server, or no jobs).
 */
export function jobSection(summary, result, words = LABELS, now = Date.now()) {
  if (!summary?.jobs || typeof summary.jobs !== "object") return null;
  if (result.state !== "ok")
    return result.status === 404 ? null : { rows: [], message: result.message };
  const jobs = Array.isArray(result.body?.jobs) ? result.body.jobs : [];
  if (jobs.length === 0) return null;
  return {
    rows: jobs.map((j) => {
      const actions = jobActions(j, words);
      return {
        id: j.job_id,
        title: String(j.title || j.job_id),
        status: j.status,
        line:
          typeof j.status_line === "string" ? j.status_line : jobLine(j, now),
        actions,
        reasons: reasonsOf(actions),
      };
    }),
  };
}

/**
 * The "Needs you" section: { count, rows }, or null to hide it (a server
 * without `needs_you`, or nothing needs you). The rows are the failed tasks
 * not read yet; the count is the server's.
 */
export function needsFrom(summary, result, now = Date.now()) {
  const n = summary?.needs_you;
  if (!n || typeof n !== "object" || !(Number(n.count) > 0)) return null;
  const tasks =
    result?.state === "ok" && Array.isArray(result.body?.tasks)
      ? result.body.tasks
      : [];
  return {
    count: Number(n.count),
    rows: tasks.map((t) => ({
      id: t.task_id,
      title: String(t.display_title || t.title || t.task_id),
      when:
        typeof t.when_short === "string"
          ? t.when_short
          : runLabel(t.completed_at, now),
      // The cause in the Agenda's words; 0.32 sends none and the row keeps its link alone.
      failure: typeof t.failure_line === "string" ? t.failure_line : "",
    })),
  };
}

/** The one line shown after an action succeeded; `item` is the server's list item. */
export function doneLine(action, item, now = Date.now()) {
  if (action === "cancel") return "Cancelled.";
  if (action === "runNow" || action === "runJobNow") {
    // A run of a job waits while another run of the job is running or submitted (the page says the same).
    if (item?.waits_for) return `Waits for another run of its job (${item.waits_for}) and runs after that run ends.`;
    // A due task no run slot is free for, in the server's words; a job's answer has them on its next run.
    const waits = item?.waits ?? item?.next_run?.waits;
    return typeof waits === "string" && waits ? `${waits[0].toUpperCase()}${waits.slice(1)}.` : "Runs within 5 minutes.";
  }
  if (action === "pause") return "Paused.";
  if (action === "resume") return "Resumed.";
  const when = runLabel(item?.scheduled_for ?? item?.not_before, now);
  return when ? `Moved to ${when}.` : "Moved.";
}

/** 0.32's header line: the clean window, or why there is none. */
export function headerLine(summary) {
  if (!summary) return "";
  if (summary.clean_window)
    return windowText(summary.clean_window, summary.region);
  return summary.forecast_ok === false ? "Forecast unavailable" : "";
}

/**
 * The top of the popup: { window, limits, readiness }. A summary with
 * `lines` gives all three as the server wrote them (the readiness sentence
 * is the page banner's). One with only a `tooltip` gives the window line
 * after "Tidegap" and the readiness sentence; 0.32 keeps the client's lines.
 */
export function headerFrom(summary, words = LABELS) {
  const named =
    summary?.lines && typeof summary.lines === "object" ? summary.lines : null;
  if (named && typeof named.window === "string") {
    const text = (v) => (typeof v === "string" && v ? v : null);
    return {
      window: named.window,
      limits: text(named.limits),
      readiness: text(named.readiness),
    };
  }
  const readiness = readinessLine(summary);
  const lines = Array.isArray(summary?.tooltip) ? summary.tooltip : null;
  const window = lines
    ? String(lines[readiness ? 2 : 1] ?? "")
    : headerLine(summary);
  let limits = limitsLine(summary);
  if (limits && lines && !readiness) limits = `${limits} · ${words.tasksRun}`;
  return { window, limits, readiness };
}

/**
 * The block that replaces the lists when a call failed: { kind, title,
 * hint, button, primary, command }. `button` is "options" or "retry";
 * `command` is a command to copy.
 */
export function statusFor(result) {
  if (result.state === "unpaired" && result.message === NO_TOKEN_MESSAGE) {
    return {
      kind: "unpaired",
      title: result.message,
      hint: "Paste an access token in the options. Get one on the Tidegap page: Settings › Browser extension.",
      button: "options",
      primary: true,
    };
  }
  if (result.state === "unpaired") {
    return {
      kind: "refused",
      title: result.message,
      hint: "It was revoked, or Tidegap is older than 0.19. Create a new one on the Tidegap page.",
      button: "options",
    };
  }
  if (result.state === "offline") {
    return {
      kind: "offline",
      title: result.message,
      hint: "Start it in a terminal, or open the Mac app.",
      button: "retry",
      command: "tidegap ui",
    };
  }
  if (result.status === 403)
    return {
      kind: "error",
      title: FORBIDDEN_MESSAGE,
      hint: "",
      button: "options",
    };
  return { kind: "error", title: result.message, hint: "", button: "retry" };
}
