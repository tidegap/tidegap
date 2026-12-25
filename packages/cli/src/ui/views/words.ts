/**
 * The page's word list and the server's formatters (redesign KTD2). Every
 * fixed label a surface shows lives here, keyed, and `GET /api/view/words`
 * serves it with a version for caching. Every time, date, duration, count
 * and gram figure a view answer carries is formatted here, in the caller's
 * time zone, with 24-hour times. The words follow `design.md` "Words"; none
 * names an internal part (R29: no tick, dispatcher, daemon, ledger, mcp).
 */

import { createHash } from "node:crypto";

import { classifyBand, stripControlChars } from "@tidegap/core";

/** Bidirectional overrides and line or paragraph separators: they reorder or break a line that is drawn as text. */
const BIDI_AND_SEPARATORS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029]/g;

/** Untrusted text as text: control characters, bidirectional overrides and line separators out (newlines and tabs kept with `multiline`). */
export function plainText(text: string, opts: { multiline?: boolean } = {}): string {
  return stripControlChars(text.replace(BIDI_AND_SEPARATORS, (c) => (c === "\u2028" || c === "\u2029" ? "\n" : "")), opts);
}

/** One piece of a shortcut line: a key drawn as a key cap, or the words between keys. */
export type ShortcutPart = { key: string } | { text: string };

/** `"{j} {k} next row"` as parts: each `{…}` is a key cap, the rest its words. */
function keyLine(line: string): ShortcutPart[] {
  return line
    .split(/(\{[^}]+\})/)
    .filter(Boolean)
    .map((piece) => (piece.startsWith("{") && piece.endsWith("}") ? { key: piece.slice(1, -1) } : { text: piece }));
}

/** Fixed labels: nothing here depends on data. Data-dependent sentences come with each view. */
export const WORDS = {
  nav: {
    app: "Tidegap",
    search: "Search tasks",
    agenda: "Agenda",
    journal: "Journal",
    jobs: "Jobs",
    timeline: "Timeline",
    settings: "Settings",
    shortcuts: "Shortcuts",
    skipToTasks: "Skip to tasks",
  },
  status: {
    tasksRun: "Tasks run",
    tasksMayNotRun: "Tasks may not run",
    tasksWillNotRun: "Tasks will not run",
    serviceOff: "Background service is off",
    startIt: "Start it",
    startWithMac: "Start it with the Mac",
    why: "Why?",
    disconnected: "Disconnected",
    retryNow: "Retry now",
  },
  states: {
    waiting: "Waiting",
    running: "Running",
    batch: "In a provider batch",
    completed: "Completed",
    failed: "Failed",
    cancelled: "Cancelled",
  },
  agenda: {
    needsYou: "Needs you",
    failed: "Failed",
    newResults: "New results",
    late: "Late",
    running: "Running",
    today: "Today",
    tomorrow: "Tomorrow",
    later: "Later",
    nothingWaiting: "Nothing waiting",
    filter: "Filter",
    filterHint: "Filter by title, job or runner",
    forecastMissing: "forecast not available yet",
  },
  tags: {
    failed: "Failed",
    newResult: "New result",
    late: "Late",
    jobRun: "Job run",
    batch: "Batch",
    nextInSeries: "Next in series · not queued yet",
  },
  acts: {
    open: "Open",
    retry: "Retry",
    dismiss: "Dismiss",
    reply: "Reply",
    markRead: "Mark read",
    markUnread: "Mark unread",
    openRunningTask: "Open running task",
    openJob: "Open job",
    runNow: "Run now",
    move: "Move…",
    cancel: "Cancel",
    cancelTask: "Cancel task",
    cancelRun: "Cancel this run",
    stopSeries: "Stop series…",
    runAgain: "Run again…",
    runJobNow: "Run the job now",
    copyResult: "Copy result",
    copyError: "Copy error",
    copyOutput: "Copy output",
    copyPrompt: "Copy prompt",
    copyTitle: "Copy title",
    copyCommand: "Copy command",
    copy: "Copy",
    pause: "Pause",
    resume: "Resume",
    remove: "Remove…",
    edit: "Edit",
    newJob: "New job",
    close: "Close",
    keep: "Keep",
    undo: "Undo",
    showMore: "Show more",
    clearFilters: "Clear filters",
  },
  pane: {
    previous: "Previous",
    next: "Next",
    /** The narrow back bar's name: where it goes back to. */
    backTo: "Back to {view}",
    openFullWidth: "Open full width",
    prompt: "Prompt",
    schedule: "Schedule",
    runs: "Runs",
    mustFinishBy: "Must finish by",
    notBefore: "Not before",
    grid: "Grid",
    runsOn: "Runs on",
    from: "From",
    history: "History",
    details: "Details",
    result: "Result",
    attachments: "Attachments",
    receipt: "Carbon receipt",
    conversation: "Conversation",
    attempts: "Attempts",
    providerMessage: "The provider's message",
    command: "Command",
    output: "Output",
    summary: "Summary",
    progress: "Progress",
    showNumbers: "Show numbers",
    you: "You",
    model: "Model",
    replyPlaceholder: "Reply to continue…",
    send: "Send",
    save: "Save",
    openInBrowser: "Open in browser",
  },
  move: {
    oneHourLater: "One hour later",
    tonight: "Tonight",
    tomorrowMorning: "Tomorrow morning",
    afterLimitReset: "After the Claude limit resets",
    pickTime: "Pick a time…",
    /** The picker's own head: the face the person is on, not an item that opens it. */
    pickTimeHead: "Pick a time",
    /** Beside "Pick a time…" in the presets. */
    pickTimeHint: "exact or cleanest",
    /** Said of the presets only: a picked exact time can be earlier. */
    note: "These choices never move a task earlier. You can undo a move for 5 seconds.",
    /** Under a preview read from the sample curve, which carries no measured number. */
    sample: "Sample curve: synthetic, not a measurement.",
    exact: "Exact",
    cleanestThatDay: "Cleanest that day",
    cleanestBefore: "Cleanest before",
    exactHint: "Runs at this exact time. No carbon choice.",
    cleanestThatDayHint: "Tidegap picks the cleanest forecast hour of that day.",
    cleanestBeforeHint: "Tidegap picks the cleanest hour between now and this time; it becomes the new deadline.",
    day: "Day",
    time: "Time",
    finishBy: "Finish by",
    go: "Move",
  },
  shortcuts: {
    title: "Keyboard shortcuts",
    moveAround: "Move around",
    selectedTask: "The selected task",
    rows: "next, previous row; the pane follows",
    open: "open in the pane · Esc close",
    views: "Agenda, Journal, Jobs, Timeline",
    search: "search · f filter this list",
    menu: "open the row's menu",
    list: "this list",
    runNow: "Run now",
    move: "Move… (Later or a time)",
    cancel: "Cancel · ⇧C Stop series…",
    read: "mark read or unread",
    reply: "reply · ⌘↵ send the reply",
    undo: "undo the last Cancel or Move",
    dismiss: "dismiss a failure",
    footer: "Every action here is also a button, in the row's menu (right-click or ⋯) and in the task's pane.",
    /** The same lines as key caps and words, in order, per column. */
    lines: {
      moveAround: [
        keyLine("{j} {k} next, previous row; the pane follows"),
        keyLine("{↵} open in the pane · {Esc} close"),
        keyLine("{1}–{4} Agenda, Journal, Jobs, Timeline"),
        keyLine("{/} search · {f} filter this list"),
        keyLine("{.} open the row's menu"),
        keyLine("{?} this list"),
      ],
      selectedTask: [
        keyLine("{n} Run now"),
        keyLine("{m} Move… (Later or a time)"),
        keyLine("{c} Cancel · {⇧C} Stop series…"),
        keyLine("{u} mark read or unread"),
        keyLine("{⌫} dismiss a failure"),
        keyLine("{R} reply · {⌘↵} send the reply"),
        keyLine("{⌘Z} undo the last Cancel or Move"),
      ],
    },
  },
  /**
   * A Cancel or Move held for its 5 seconds (mockup `toasts`): the row's tag
   * and its count, and the count beside the toast's Undo. The page puts the
   * whole seconds left in for `{n}`.
   */
  held: {
    cancelling: "Cancelling…",
    moving: "Moving…",
    undoIn: "Undo in {n} s",
    left: "{n} s",
  },
  /**
   * The "3 new events · Show" pill: `one` for 1 event, `many` with the number
   * put in for `{n}` up to `max`, `more` past it. The page picks by `max` and
   * puts in the number; it writes no word of its own.
   */
  events: {
    show: "Show",
    one: "1 new event",
    many: "{n} new events",
    max: 99,
    more: "99+ new events",
  },
  jobs: {
    title: "Jobs",
    filter: "Filter jobs",
    job: "Job",
    repeats: "Repeats",
    nextRun: "Next run",
    lastRun: "Last run",
    needsYou: "Needs you",
    running: "Running",
    planned: "Planned",
    pausedAndEnded: "Paused and ended",
    paused: "Paused",
    ended: "Ended",
    all: "All",
    sortedByNextRun: "Sorted by next run",
    /** The line of a state button's list with no job in it. */
    noneIn: {
      needs_you: "No job needs you.",
      running: "No job is running.",
      planned: "No job is planned.",
      paused: "No job is paused.",
      ended: "No job has ended.",
    },
  },
  form: {
    newJob: "New job",
    back: "Jobs",
    whatItDoes: "What it does",
    when: "When",
    until: "Until",
    tellMe: "Tell me",
    title: "Title",
    runs: "Runs",
    aPrompt: "A prompt",
    aCommand: "A command, then a summary",
    prompt: "Prompt",
    runsOn: "Runs on",
    /** The name of the summary step's model select, which sits under the summary's prompt (design "job-new-command"). */
    summaryModel: "Summary model",
    tools: "Tools",
    toolsNone: "None",
    toolsFiles: "Read files only",
    toolsWeb: "Web",
    folder: "Folder",
    command: "Command",
    secrets: "Secrets",
    addSecret: "Add a secret name",
    add: "Add",
    summarize: "Then summarize the output with a model",
    everyDay: "Every day",
    weekdays: "Weekdays",
    someDays: "Some days",
    everyFewHours: "Every few hours",
    /** The name of the "Some days" buttons' group. */
    days: "Days",
    /** A read-only job's rows: "Repeated" (an ended job), "Ran" (its finished runs). */
    repeated: "Repeated",
    ran: "Ran",
    /** "Only between 00:00 and 08:00": the window's check box and the word between its two times. */
    onlyBetween: "Only between",
    and: "and",
    /** "Every 6 hours" around the hours input. */
    every: "Every",
    hours: "hours",
    timeZone: "Time zone",
    /** The labels of Until's two inputs. */
    endDate: "End date",
    numberOfRuns: "Number of runs",
    /** A secret's state beside its name, and the act that takes the name off the job. */
    secretSet: "set",
    secretNotSet: "not set",
    secretUnknown: "not checked",
    removeSecret: "Remove",
    copy: "Copy",
    limits: "Limits",
    /** The footer's states beside Save (design "Footer"). */
    checking: "Checking the first run…",
    checkingNote: "Save waits for this.",
    checkFailed: "Could not check the first run.",
    checkFailedNote: "Tidegap did not answer.",
    tryAgain: "Try again",
    needsCheck: "Needs the check",
    saved: "Job saved.",
    /** Discard (design "Confirmations"); its body comes from the check. */
    discardTitle: "Discard your changes?",
    keepEditing: "Keep editing",
    discard: "Discard",
    close: "Close",
    removeJob: "Remove job…",
    accessFailed: "Could not check your access. Close and open the job again.",
    noEnd: "No end",
    aDate: "A date",
    aNumberOfRuns: "A number of runs",
    everyRun: "Every run",
    onlyFailures: "Only failures",
    onlySummary: "Only the summary",
    cancel: "Cancel",
    saveJob: "Save job",
    saveChanges: "Save changes",
    saving: "Saving…",
    reload: "Reload",
  },
  settings: {
    general: "General",
    region: "Grid region",
    limits: "Run limits",
    notifications: "Notifications",
    extension: "Browser extension",
    appearance: "Appearance",
    system: "System",
    light: "Light",
    dark: "Dark",
    version: "Version",
    help: "Help",
    docs: "Docs",
  },
  /** The Mac menu (`GET /api/view/menu`), in macOS title case (design "Mac app"). */
  mac: {
    startService: "Tasks will not run: start the background service",
    failed: "Failed",
    late: "Late",
    needYou: "Need you",
    next: "Next",
    paused: "Paused",
    runNow: "Run Now",
    move: "Move",
    pickTime: "Pick a Time on Page…",
    retry: "Retry",
    runAgain: "Run Again",
    runJobNow: "Run the Job Now",
    dismiss: "Dismiss",
    reply: "Reply on Page…",
    cancel: "Cancel Task…",
    cancelRun: "Cancel Run…",
    openOnPage: "Open on Page…",
    openJob: "Open Job on Page…",
    pause: "Pause",
    resume: "Resume",
    editOnPage: "Edit on Page…",
    newJob: "New Job on Page…",
    noJobs: "No jobs",
    /** "Last run: ok today 08:02". */
    lastRun: "Last run: {last}",
    /** "Next run 15:00". */
    nextRun: "Next run {when}",
    /** "All 12 Jobs…". */
    allJobs: "All {n} Jobs…",
    oneJob: "All Jobs…",
    /** "3 more on Page…". */
    more: "{n} more on Page…",
  },
  /** The Mac app's notifications (`notices` of `GET /api/summary`, design "Mac app"). */
  notice: {
    completed: "Task completed",
    failed: "Task failed",
    jobRunFailed: "Job run failed",
    cleanWindow: "Clean window now",
    /** "Clean grid 14:00–17:00 · FR. Waiting tasks can run." */
    cleanBody: "Clean grid {start}–{end} · {region}. Waiting tasks can run.",
    /** After a failed job run's cause: "The job tries again at 05:42." */
    triesAgain: "The job tries again at {when}.",
    retry: "Retry",
    open: "Open",
  },
  /** The browser extension's popup (design.md "Extension"); a row's time word is `when_short` of `/api/tasks?states=1`. */
  extension: {
    preview: "Preview",
    openInTidegap: "Open in Tidegap",
    /** "21 more in Tidegap". */
    more: "{n} more in Tidegap",
    laterHint: "Exact times: open the task in Tidegap.",
    pageOnly: "Reply and job editing are on the Tidegap page.",
    openTidegap: "Open Tidegap",
    options: "Options",
    runJobNow: "Run now…",
    empty: "Nothing waiting. Ask your agent to queue a task.",
    otherEmpty: "Nothing else waiting.",
    running: "running",
    inBatch: "in a batch",
  },
  loading: {
    loading: "Loading…",
    saving: "Saving…",
    retry: "Retry",
    backToAgenda: "Back to the Agenda",
    /** The heading when a view's answer fails, per view. */
    failed: {
      agenda: "Could not load the Agenda.",
      journal: "Could not load finished tasks.",
      jobs: "Could not load the jobs.",
      timeline: "Could not load the Timeline.",
      settings: "Could not load Settings.",
      task: "Could not load this task.",
      job: "Could not load this job.",
    },
    /** The line under it: the server answered with an error, or did not answer. */
    answeredError: "Tidegap answered with an error. Nothing changed.",
    noAnswer: "Tidegap did not answer. Nothing changed.",
  },
} as const;

export type Words = typeof WORDS;

/** The question before typed text in a Settings form is dropped (design "Confirmations", as the job form). */
export const TYPED_DISCARD = { title: "Discard what you typed?", body: "Nothing in this form is saved yet.", keep: "Keep editing", discard: "Discard" } as const;

/** The `update` field as a client reads it (docs/spec/ui-client-api.md "The update field"): an absent key reads as null. */
export interface UpdateFacts {
  state?: string;
  running?: string;
  installed?: string;
  latest?: string | null;
  restart_needed?: boolean;
  command?: string | null;
}

/** The release check's sentences: Settings › General, the page's callout, `lines.update` and `tidegap status` say the same words. */
export const UPDATE_WORDS = {
  label: "Update",
  newer: "Tidegap {latest} is out. You have {installed}. Run {command}.",
  newerNoCommand: "Tidegap {latest} is out. You have {installed}. Update it the way you installed it.",
  current: "This is the newest release.",
  off: "The release check is off: TIDEGAP_UPDATE_CHECK or DO_NOT_TRACK is set. To turn it on, remove that key from the environment and from ~/.config/tidegap/env.",
  unknown: "Tidegap could not reach the npm registry yet, so it cannot tell whether a newer release is out. It asks once a day.",
  restart: "Tidegap {installed} is installed, but this page server still runs {running}. Restart it: quit and reopen tidegap ui or the Mac app.",
} as const;

/** The release check in one sentence, for every state; null without the field or for a state this release does not know. */
export function updateSentence(u: UpdateFacts | null | undefined): string | null {
  if (!u) return null;
  if (u.restart_needed && u.installed && u.running) return fill(UPDATE_WORDS.restart, { installed: u.installed, running: u.running });
  switch (u.state) {
    case "newer":
      // R2: the new version, the installed version and the step.
      if (!u.latest || !u.installed) return null;
      // The command comes from the field: a copy with no update step gets a sentence that names none.
      return u.command
        ? fill(UPDATE_WORDS.newer, { latest: u.latest, installed: u.installed, command: u.command })
        : fill(UPDATE_WORDS.newerNoCommand, { latest: u.latest, installed: u.installed });
    case "current":
      return UPDATE_WORDS.current;
    case "off":
      return UPDATE_WORDS.off;
    case "unknown":
      return UPDATE_WORDS.unknown;
    default:
      return null;
  }
}

/** `lines.update` of the summary and the page's callout (KTD14): the sentence when a newer release is out or a restart is needed (the restart sentence when both), else null. */
export function updateLine(u: UpdateFacts | null | undefined): string | null {
  // A restart without both versions has no restart sentence: it gets no line.
  return u && (u.state === "newer" || (u.restart_needed && u.installed && u.running)) ? updateSentence(u) : null;
}

/** The word list's version: changes whenever a word does, so a client caches by it. */
export const WORDS_VERSION = createHash("sha256").update(JSON.stringify(WORDS)).digest("hex").slice(0, 12);

/** The band names a gram figure falls in, and their words (the grid feed's thresholds). */
const BAND_OF = {
  veryClean: { band: "very_clean", word: "very clean" },
  clean: { band: "clean", word: "clean" },
  average: { band: "average", word: "average" },
  dirty: { band: "dirty", word: "dirty" },
  veryDirty: { band: "very_dirty", word: "very dirty" },
} as const;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const NUMBER = new Intl.NumberFormat("en-US");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** What this computer is called in a sentence: `Mac` on macOS, else `computer` (as core's sleep note). */
export function machine(): "Mac" | "computer" {
  return process.platform === "darwin" ? "Mac" : "computer";
}

/** The server's own IANA zone. */
export function serverZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** `raw` when it is an IANA zone `Intl` knows, else the server's zone. */
export function zoneOf(raw: string | null | undefined): string {
  if (!raw || raw.length > 64) return serverZone();
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: raw }).resolvedOptions().timeZone;
  } catch {
    return serverZone();
  }
}

/** `{n}`-style words filled in. */
export function fill(text: string, values: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");
}

/** A count with thousands separators: `20,412`. */
export function countText(n: number): string {
  return NUMBER.format(n);
}

/** Grams of CO₂e: one decimal under 100 (`2.1 g`, `38.4 g`), whole grams above (`1,204 g`). */
export function gramsText(g: number): string {
  return g < 100 ? `${(Math.round(g * 10) / 10).toFixed(1)} g` : `${countText(Math.round(g))} g`;
}

/** `1 minute`, `3 hours`: a count with its unit spelled out. */
function unitWords(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/**
 * A length of time: `under 1 min`, `95 min` up to two hours, `3 h 5 min` up
 * to two days, then `3 days`. `long` spells the units out, as the readiness
 * dialog's sentences do: `under a minute`, `95 minutes`, `3 hours 5 minutes`.
 */
export function durationText(ms: number, long = false): string {
  const min = Math.floor(Math.max(0, ms) / MINUTE_MS);
  if (min < 1) return long ? "under a minute" : "under 1 min";
  if (min <= 120) return long ? unitWords(min, "minute") : `${min} min`;
  if (ms < 2 * DAY_MS) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    if (long) return m === 0 ? unitWords(h, "hour") : `${unitWords(h, "hour")} ${unitWords(m, "minute")}`;
    return m === 0 ? `${h} h` : `${h} h ${m} min`;
  }
  return `${Math.floor(ms / DAY_MS)} days`;
}

/** The band a gram-per-kWh figure falls in, and its words (`very clean`). */
export function bandOf(gPerKwh: number): { band: string; word: string } {
  return BAND_OF[classifyBand(gPerKwh)];
}

interface Parts {
  year: number;
  month: number;
  day: number;
  weekday: string;
  monthName: string;
  hour: string;
  minute: string;
}

/** One `Intl` formatter per zone: building one costs more than using it, and every summary poll needs one. */
const PARTS_BY_ZONE = new Map<string, Intl.DateTimeFormat>();

function partsFormat(zone: string): Intl.DateTimeFormat {
  let f = PARTS_BY_ZONE.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    PARTS_BY_ZONE.set(zone, f);
  }
  return f;
}

/** Times and days in one zone, relative to one `now` (one per request). */
export class Formatter {
  readonly zone: string;
  private readonly parts: Intl.DateTimeFormat;
  private readonly nowMs: number;
  private readonly today: Parts;

  constructor(zone: string, now: Date) {
    this.zone = zone;
    this.nowMs = now.getTime();
    this.parts = partsFormat(zone);
    this.today = this.split(this.nowMs);
  }

  private split(ms: number): Parts {
    const out: Record<string, string> = {};
    for (const p of this.parts.formatToParts(ms)) out[p.type] = p.value;
    const month = Number(out.month);
    return {
      year: Number(out.year),
      month,
      day: Number(out.day),
      weekday: out.weekday!,
      monthName: MONTHS[month - 1]!,
      hour: out.hour!,
      minute: out.minute!,
    };
  }

  /** Calendar days from today to the day of `ms`, in this zone (`0` today, `1` tomorrow, `-1` yesterday). */
  dayOffset(ms: number): number {
    const a = this.today;
    const b = this.split(ms);
    return Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / DAY_MS);
  }

  /** `15:00`. */
  time(at: number | string): string {
    const p = this.split(ms(at));
    return `${p.hour}:${p.minute}`;
  }

  /** ` 2027` for a day of another year, else empty. */
  private year(p: Parts): string {
    return p.year === this.today.year ? "" : ` ${p.year}`;
  }

  /** `Sat 5 Dec`; the year follows when it is not this year (`Mon 4 Jan 2027`). */
  date(at: number | string): string {
    const p = this.split(ms(at));
    return `${p.weekday} ${p.day} ${p.monthName}${this.year(p)}`;
  }

  /** `30 Nov`; the year follows when it is not this year. */
  shortDate(at: number | string): string {
    const p = this.split(ms(at));
    return `${p.day} ${p.monthName}${this.year(p)}`;
  }

  /** `today`, `tomorrow`, `yesterday`, the weekday up to six days ahead (`Sun`), else the date (`Mon 14 Dec`). */
  day(at: number | string): string {
    const t = ms(at);
    const offset = this.dayOffset(t);
    if (offset === 0) return "today";
    if (offset === 1) return "tomorrow";
    if (offset === -1) return "yesterday";
    if (offset > 1 && offset < 7) return this.split(t).weekday;
    return this.date(t);
  }

  /** `today 15:00`, `Sun 03:00`, `Mon 14 Dec 03:00`. */
  dayTime(at: number | string): string {
    return `${this.day(at)} ${this.time(at)}`;
  }

  /** `15:00` for a time today, else as {@link dayTime}. */
  when(at: number | string): string {
    return this.dayOffset(ms(at)) === 0 ? this.time(at) : this.dayTime(at);
  }

  /**
   * How long ago: `just now`, `2 min ago`, `3 h ago`, `2 days ago`. A time
   * ahead of now reads `just now`. `long` spells the units out: `2 minutes ago`, `3 hours ago`.
   */
  ago(at: number | string, long = false): string {
    const d = this.nowMs - ms(at);
    if (d < MINUTE_MS) return "just now";
    if (d < HOUR_MS) return long ? `${unitWords(Math.floor(d / MINUTE_MS), "minute")} ago` : `${Math.floor(d / MINUTE_MS)} min ago`;
    if (d < 2 * DAY_MS) return long ? `${unitWords(Math.floor(d / HOUR_MS), "hour")} ago` : `${Math.floor(d / HOUR_MS)} h ago`;
    return `${Math.floor(d / DAY_MS)} days ago`;
  }
}

function ms(at: number | string): number {
  return typeof at === "number" ? at : Date.parse(at);
}

/** The "As of 14:31" time of a view answer: when the server answered, in the caller's zone. */
export function asOfLabel(fmt: Formatter, now: Date): string {
  return fmt.time(now.getTime());
}

/** The formatter of one request: the zone the caller sent (`tz`), else the server's, at `now`. */
export function formatterFor(params: URLSearchParams, now: Date): Formatter {
  return new Formatter(zoneOf(params.get("tz")), now);
}
