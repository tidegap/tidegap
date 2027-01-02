/**
 * `GET /api/view/status`: "Will tasks run?" in one status, one banner and
 * one dialog, worded on the server. One name for the fault ("the background
 * service"); each problem carries its fixes in the order to try them: a
 * button where the page can repair it, else a plain line and a copy chip.
 * The machine details (last check, how often, the log and data files) sit
 * under Details only. The agent-facing `readiness.line` stays as it is.
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { resolveTidegapHome, TICKER_CODES, type Readiness, type ReadinessProblem } from "@tidegap/core";

import { envFilePath } from "../../commands/env-file.js";
import type { ApiContext, ApiResponse } from "../api.js";
import { checkingLine, type ServerReadiness } from "../../readiness.js";
import type { DispatcherState } from "../dispatcher.js";
import { INSTALL_COMMAND } from "../service-install.js";
import { agendaForecast, timelineHint } from "./agenda.js";
import { heldFor, holdingTask, plural, problemText, readinessOrNone, RUNNER_NAMES, type HoldingTask } from "./needs-you.js";
import { durationText, formatterFor, machine, type Formatter } from "./words.js";
import { cancelConfirm, type ActionState, type Confirm } from "./actions.js";

/** `checking`: no problem, and the background service's line waits for a check that has not answered. */
export type StatusState = "run" | "may_not_run" | "will_not_run" | "checking" | "unknown";

/** One way to fix a problem. A button carries its state; a copy chip its value. */
export interface Fix {
  kind: "start" | "install" | "copy" | "open_task" | "cancel_task";
  label: string;
  /** Buttons: allowed, or not now with the reason. */
  state?: ActionState;
  /** Copy chips: the plain line above the chip. */
  lead?: string;
  /** Copy chips: the text copied. */
  value?: string;
  /** `open_task`, `cancel_task`. */
  task_id?: string;
  /** `cancel_task`: the question asked before it cancels. */
  confirm?: Confirm;
}

/** `danger`: nothing starts until it is fixed; `warn`: it stops some tasks, or may. */
export type ProblemTone = "danger" | "warn";

export interface StatusProblem {
  code: string;
  tone: ProblemTone;
  text: string;
  hint: string | null;
  fixes: Fix[];
}

const TITLES: Readonly<Record<StatusState, string>> = {
  run: "Tasks run",
  may_not_run: "Tasks may not run",
  will_not_run: "Tasks will not run",
  checking: "Will tasks run?",
  unknown: "Will tasks run?",
};

/** Problems that mean the background service does not run (as opposed to one that ran late). */
const SERVICE_DOWN: ReadonlySet<string> = new Set(TICKER_CODES.filter((c) => c !== "daemon_stale"));

/** `danger` when nothing starts until the problem is fixed (the background service is off); `warn` when it stops some tasks, or may. */
function problemTone(code: string): ProblemTone {
  return SERVICE_DOWN.has(code) ? "danger" : "warn";
}
const PENDING = ["queued", "scheduled", "submitted"] as const;
const TICK_ONCE = "tidegap tick --once";

/** `~/…` for a path under the home folder. */
function homePath(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

/** The key file, as the person finds it. */
function keyFile(): string {
  return homePath(envFilePath());
}

const KEY_HINTS: Readonly<Record<string, string>> = {
  anthropic: "Install Claude Code, or add ANTHROPIC_API_KEY to Tidegap's key file",
  "claude-code": "Install Claude Code, or set TIDEGAP_CLAUDE_BIN in Tidegap's key file",
  openai: "Add OPENAI_API_KEY to Tidegap's key file",
  gemini: "Add GEMINI_API_KEY to Tidegap's key file",
  ollama: "Set OLLAMA_HOST in Tidegap's key file",
};

/** "every 5 minutes", "every minute". */
function everyText(intervalS: number): string {
  const min = Math.round(intervalS / 60);
  return min <= 1 ? "every minute" : `every ${min} minutes`;
}

interface Facts {
  readiness: Readiness;
  holding: HoldingTask | null;
  /** The task a `slots_full` problem names: its run has the oldest slot in the way. */
  blocker: HoldingTask | null;
  fmt: Formatter;
  nowMs: number;
  start: Fix | null;
  install: Fix | null;
}

const installChip: Fix = { kind: "copy", label: "Copy", lead: `To start it with the ${machine()}, run this once in a terminal:`, value: INSTALL_COMMAND };

/** Open and Cancel of the running task a problem names. */
function runFixes(p: ReadinessProblem, run: HoldingTask | null): Fix[] {
  if (!p.task_id) return [];
  return [
    { kind: "open_task", label: "Open task", task_id: p.task_id },
    { kind: "cancel_task", label: "Cancel it…", task_id: p.task_id, confirm: cancelConfirm(run?.title ?? null, { status: "running", jobId: run?.row.jobId, repeat: run?.row.repeat }) },
  ];
}

/** The oldest run that has a slot an overdue task needs; no waiting time, which nobody knows. */
function blockerLine(f: Facts): string {
  if (!f.blocker) return "They start when a run ends.";
  const ran = heldFor(f.blocker, f.nowMs, true);
  return `The oldest run in the way is “${f.blocker.title}”${ran ? `, which has run for ${ran}` : ""}.`;
}

/** The dialog's sentence, tone, hint and fixes for one problem. */
function problemOf(p: ReadinessProblem, f: Facts): StatusProblem {
  const where = machine();
  const buttons = (...fixes: (Fix | null)[]) => fixes.filter((x): x is Fix => x !== null);
  switch (p.code) {
    case "no_daemon":
    case "daemon_not_loaded":
      return {
        code: p.code,
        tone: problemTone(p.code),
        text:
          p.code === "no_daemon"
            ? `Tidegap's background service is not running on this ${where}.`
            : `Tidegap's background service is set up but not running on this ${where}.`,
        hint: `Nothing starts until it runs. Start it here; it runs until the ${where} restarts.`,
        fixes: buttons(f.start, f.install, installChip),
      };
    case "daemon_stale": {
      const loaded = f.readiness.ticker.daemon === "loaded";
      const exit = f.readiness.ticker.last_exit;
      const hint = loaded
        ? exit !== null && exit !== 0
          ? `It stopped with exit code ${exit}.`
          : "It is set up but has not checked since."
        : `Start it with the ${where} sets it up again.`;
      const chip: Fix = loaded ? { kind: "copy", label: "Copy", lead: "To see why, run this in a terminal:", value: TICK_ONCE } : installChip;
      return { code: p.code, tone: problemTone(p.code), text: problemText(p, f.readiness, f.holding, f.fmt, f.nowMs, true), hint, fixes: buttons(f.start, loaded ? null : f.install, chip) };
    }
    case "long_run":
      return {
        code: p.code,
        tone: problemTone(p.code),
        text: problemText(p, f.readiness, f.holding, f.fmt, f.nowMs, true),
        hint: null,
        fixes: runFixes(p, f.holding),
      };
    case "slots_full":
      return {
        code: p.code,
        tone: problemTone(p.code),
        text: problemText(p, f.readiness, f.holding, f.fmt, f.nowMs, true),
        hint: blockerLine(f),
        fixes: runFixes(p, f.blocker),
      };
    case "no_runner": {
      const provider = p.provider ?? "";
      const keyHint = KEY_HINTS[provider];
      if (provider === "command") {
        return {
          code: p.code,
          tone: problemTone(p.code),
          text: problemText(p, f.readiness, f.holding, f.fmt, f.nowMs, true),
          hint: `Start the background service with the ${where}; command tasks start at their hour after that.`,
          fixes: buttons(f.install, installChip),
        };
      }
      return {
        code: p.code,
        tone: problemTone(p.code),
        text: problemText(p, f.readiness, f.holding, f.fmt, f.nowMs, true),
        hint: `${keyHint ?? "Set it up in Tidegap's key file"}; they start at their hour after that.`,
        fixes: [{ kind: "copy", label: "Copy path", value: keyFile() }],
      };
    }
  }
}

/** Tasks will not run only while a problem stops every task (a `danger` one); a problem that stops some, or may, is "may not run". */
function stateOf(readiness: Readiness | undefined): StatusState {
  if (!readiness) return "unknown";
  if (readiness.problems.length === 0) return checkingLine(readiness) ? "checking" : "run";
  return readiness.problems.some((p) => problemTone(p.code) === "danger") ? "will_not_run" : "may_not_run";
}

/** The sidebar status's second line. */
function statusLine(state: StatusState, f: Facts | null): string {
  if (!f) return "Could not check";
  const last = f.readiness.ticker.last_tick_at;
  const first = f.readiness.problems[0];
  if (state === "run") return last ? `Checked ${f.fmt.ago(last)}` : "First check within 5 minutes";
  if (state === "checking") return "Checking the background service…";
  switch (first?.code) {
    case "no_daemon":
    case "daemon_not_loaded":
      return "Background service is off";
    case "daemon_stale":
      return last ? `Last check ${f.fmt.ago(last)}` : "No check yet";
    case "long_run": {
      if (!f.holding) return "A running task holds the due tasks";
      return `Waits for “${f.holding.title}”`;
    }
    case "slots_full":
      return plural(first.tasks ?? 0, "late task waits for a run slot", "late tasks wait for a run slot");
    default: {
      const name = RUNNER_NAMES[first?.provider ?? ""] ?? first?.provider ?? "Some";
      return plural(first?.tasks ?? 0, `${name} task cannot start`, `${name} tasks cannot start`);
    }
  }
}

/** The banner's one sentence for the first problem. */
function bannerTitle(p: ReadinessProblem, text: string, f: Facts): string {
  switch (p.code) {
    case "no_daemon":
    case "daemon_not_loaded":
      return `Tasks will not run: ${text}`;
    case "long_run": {
      const ran = f.holding ? heldFor(f.holding, f.nowMs, true) : null;
      return f.holding ? `Tasks may not run: “${f.holding.title}” ${ran ? `has run for ${ran}` : "is running"}.` : `Tasks may not run: ${text}`;
    }
    default:
      return text;
  }
}

/** "23 waiting tasks and 4 jobs wait for it." */
function waitersLine(waiting: number, jobs: number): string {
  const parts = [waiting > 0 ? plural(waiting, "waiting task", "waiting tasks") : "", jobs > 0 ? plural(jobs, "job", "jobs") : ""].filter(Boolean);
  if (parts.length === 0) return "Nothing waits for it now.";
  return `${parts.join(" and ")} ${waiting + jobs === 1 ? "waits" : "wait"} for it.`;
}

/** The dialog's heading line: "3 problems stop 23 waiting tasks. Fix them in this order." */
function problemsLine(problems: number, waiting: number): string {
  const what = waiting > 0 ? plural(waiting, "waiting task", "waiting tasks") : "new tasks";
  const head = `${plural(problems, "problem stops", "problems stop")} ${what}.`;
  return problems > 1 ? `${head} Fix them in this order.` : head;
}

/** "Last check 2 minutes ago; the next in 3 minutes. Every runner your waiting tasks need is ready." */
function readyLine(readiness: Readiness, fmt: Formatter, nowMs: number): string {
  const last = readiness.ticker.last_tick_at;
  const runners = readiness.runners.source !== "unknown" ? " Every runner your waiting tasks need is ready." : "";
  if (!last) return `The first check runs within 5 minutes.${runners}`;
  const next = Date.parse(last) + readiness.ticker.interval_s * 1000 - nowMs;
  const when = next > 60_000 ? `the next in ${durationText(next, true)}` : "the next within a minute";
  return `Last check ${fmt.ago(last, true)}; ${when}.${runners}`;
}

/** The lines under the problems that are not problems. */
function notesOf(readiness: ServerReadiness): string[] {
  const out: string[] = [];
  // The page server's loaded check: running with no answer yet, or not answered.
  if (readiness.checking && readiness.problems.length > 0) out.push(readiness.checking);
  if (readiness.service_check?.line && readiness.service_check.line !== readiness.checking) out.push(readiness.service_check.line);
  if (readiness.ticker.recent && readiness.ticker.slept_s >= 60) out.push(`Checks paused while the ${machine()} slept.`);
  const shown = (note: string) => note.startsWith("TIDEGAP_") || /^\d+ due tasks? waits? for /.test(note);
  out.push(...readiness.notes.filter(shown));
  return out;
}

/** Details: plain labels; values that are paths or commands are copy chips. */
function detailsOf(readiness: Readiness | undefined, dispatcher: DispatcherState | null, dbPath: string, fmt: Formatter): { label: string; value: string; copy?: true }[] {
  const last = readiness?.ticker.last_tick_at ?? dispatcher?.last_tick_at ?? null;
  const interval = readiness?.ticker.interval_s ?? dispatcher?.interval_s ?? null;
  const child = dispatcher?.ui_child ?? null;
  return [
    { label: "Last check", value: last ? `${fmt.ago(last)} (${fmt.when(last)})` : "Not yet" },
    ...(interval !== null ? [{ label: "Checks", value: everyText(interval) }] : []),
    ...(dispatcher ? [{ label: "Started from this page", value: child ? (child.alive ? "yes, running now" : "yes, it has ended") : "no" }] : []),
    { label: "Log file", value: homePath(child?.log ?? join(resolveTidegapHome(), "logs", "tick.log")), copy: true },
    { label: "Data file", value: homePath(dbPath), copy: true },
  ];
}

/** `GET /api/view/status`. */
export async function statusView(ctx: ApiContext, params: URLSearchParams): Promise<ApiResponse> {
  const now = ctx.now?.() ?? new Date();
  const nowMs = now.getTime();
  const fmt = formatterFor(params, now);
  const version = ctx.store.ledgerChangeCount();
  // The forecast comes from the server's cache the Agenda and the Timeline share: no second feed call.
  const [readiness, forecast] = await Promise.all([readinessOrNone(ctx), agendaForecast(ctx)]);
  const dispatcher = ctx.dispatcher?.state(readiness?.ticker) ?? null;
  const installer = ctx.serviceInstall?.supported ? ctx.serviceInstall : undefined;
  const start: Fix | null = ctx.dispatcher
    ? {
        kind: "start",
        label: "Start it",
        state: dispatcher?.ui_child?.alive ? { allowed: false, reason: "Started from this page; it runs now." } : { allowed: true },
      }
    : null;
  const install: Fix | null = installer
    ? { kind: "install", label: `Start it with the ${machine()}`, state: installer.running ? { allowed: false, reason: "Tidegap is setting it up now." } : { allowed: true } }
    : null;
  const state = stateOf(readiness);
  const facts: Facts | null = readiness ? { readiness, holding: holdingTask(ctx.store, readiness), blocker: holdingTask(ctx.store, readiness, "slots_full"), fmt, nowMs, start, install } : null;
  const problems = facts ? facts.readiness.problems.map((p) => problemOf(p, facts)) : [];
  let banner: { title: string; body: string | null; fixes: Fix[]; why: string } | null = null;
  let dialogLine: string;
  if (!facts) {
    dialogLine = "Tidegap could not check. Nothing changed; it tries again on the next refresh.";
  } else if (state === "checking") {
    dialogLine = `${checkingLine(facts.readiness)} This updates by itself when it answers.`;
  } else if (problems.length === 0) {
    dialogLine = readyLine(facts.readiness, fmt, nowMs);
  } else {
    const byStatus = ctx.store.countByStatus({ status: [...PENDING] });
    const waiting = PENDING.reduce((n, s) => n + (byStatus[s] ?? 0), 0);
    const first = facts.readiness.problems[0]!;
    const down = SERVICE_DOWN.has(first.code);
    const jobs = down ? ctx.store.listJobs({ status: "active" }).length : 0;
    dialogLine = problemsLine(problems.length, waiting);
    banner = {
      title: bannerTitle(first, problems[0]!.text, facts),
      body: down
        ? `${waitersLine(waiting, jobs)} Start it here; it runs until the ${machine()} restarts.`
        : first.code === "long_run"
          ? "Due tasks start when it ends."
          : problems[0]!.hint,
      fixes: problems[0]!.fixes.filter((x) => x.kind !== "copy" && x.kind !== "install"),
      why: "Why?",
    };
  }
  return {
    status: 200,
    body: {
      version,
      tz: fmt.zone,
      state,
      tone: state === "run" ? "ok" : state === "checking" ? "checking" : state === "may_not_run" ? "attention" : "warn",
      title: TITLES[state],
      line: statusLine(state, facts),
      banner,
      dialog: {
        title: state === "run" ? "Will tasks run? Yes." : state === "unknown" || state === "checking" ? "Will tasks run?" : "Will tasks run? No.",
        line: dialogLine,
        problems,
        notes: facts ? notesOf(facts.readiness) : [],
        details_title: "Details",
        details: detailsOf(readiness, dispatcher, ctx.dbPath, fmt),
      },
      can_open_settings: ctx.caller !== "extension",
      // The Timeline's word in the sidebar (`clean now`, `cleanest 03:00`), refreshed with the status; null without a live forecast.
      timeline_hint: timelineHint(forecast, fmt, now),
      ...(ctx.testMode ? { test_mode: ctx.testMode } : {}),
      install: installer?.last ? { state: installer.last.state, line: installer.last.line, ...(installer.last.state === "failed" ? { command: INSTALL_COMMAND } : {}) } : null,
    },
  };
}
