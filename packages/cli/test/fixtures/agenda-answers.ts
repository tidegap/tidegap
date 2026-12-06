/**
 * Agenda answers for the new page's Agenda and row tests, shaped as
 * docs/spec/ui-client-api.md "Views for the page" (`agenda`) says and as the
 * `day` scenario of the shot harness answers. Invented data only.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const OK = { allowed: true };
const OFF = { allowed: false, reason: "Tasks cannot run now" };

export function waiting(id: string, title: string, over: Any = {}): Any {
  return {
    kind: "task",
    task_id: id,
    status: "scheduled",
    state: "Waiting",
    time: "15:00",
    title,
    line: null,
    tags: [],
    band: { band: "very_clean", word: "very clean" },
    meta: "by 23:59 · Anthropic",
    unread: false,
    job_id: null,
    acts: [
      { key: "runNow", label: "Run now", state: over.runNow ?? OK },
      { key: "later", label: "Move…", state: OK },
    ],
    action_states: { cancel: OK, reschedule: OK, runNow: over.runNow ?? OK, later: OK, ...(over.states ?? {}) },
    action_note: null,
    ...over.item,
  };
}

export const FAILED: Any = {
  kind: "task",
  task_id: "t-failed",
  status: "failed",
  state: "Failed",
  time: "07:36",
  title: "Summarize the unread review comments",
  line: "OpenAI refused the request: too many requests this minute. Tried 2 times.",
  tags: [{ kind: "failed", text: "Failed" }],
  band: null,
  meta: null,
  unread: true,
  job_id: null,
  acts: [
    { key: "retry", label: "Retry", state: OK },
    { key: "dismiss", label: "Dismiss", state: OK },
  ],
  action_states: { markRead: OK, retry: OK },
  action_note: null,
};

export const JOB_RUN_FAILED: Any = {
  ...FAILED,
  task_id: "t-job-failed",
  title: "Nightly report",
  tags: [
    { kind: "failed", text: "Failed" },
    { kind: "job_run", text: "Job run" },
  ],
  job_id: "job-1",
  acts: [
    { key: "open_job", label: "Open job", state: OK, job_id: "job-1" },
    { key: "dismiss", label: "Dismiss", state: OK },
  ],
  action_states: { markRead: OK },
  action_note: "No Retry on a job's run: the job retries by itself.",
};

export const RESULT: Any = {
  ...FAILED,
  task_id: "t-result",
  status: "completed",
  state: "Completed",
  time: "10:12",
  title: "Release notes draft",
  line: "…Should the breaking change go first?",
  tags: [{ kind: "new_result", text: "New result" }],
  acts: [
    { key: "reply", label: "Reply", state: OK },
    { key: "markRead", label: "Mark read", state: OK },
  ],
  action_states: { reply: OK, markRead: OK },
};

export const RUNNING: Any = {
  ...waiting("t-running", "Refactor the date helpers"),
  status: "running",
  state: "Running",
  time: "",
  band: null,
  meta: "Claude Code · site",
  acts: [{ key: "cancel", label: "Cancel", state: OK }],
  action_states: { cancel: OK, runNow: { allowed: false, reason: "Run now and Move are off while a task runs." } },
};

export const SERIES = waiting("t-series", "Check the weekly limit list", {
  runNow: OFF,
  states: { stopSeries: { allowed: true, confirm: { title: "Stop this series?", body: "It will not repeat.", keep: "Keep", go: "Stop series" } } },
  item: { tags: [{ kind: "repeats", text: "Repeats daily" }] },
});

export const COMMAND = {
  ...waiting("t-command", "Rebuild the search index"),
  acts: [],
  action_states: { cancel: OK },
  action_note: "A command task runs at the time it was given. It cannot be moved, run early or replied to.",
};

export const BUCKET: Any = {
  kind: "bucket",
  group: "hour:2026-12-05T21",
  time: "21:00",
  title: "10 tasks at 21:00",
  line: "Tag new issues, Weekly digest, and 8 more",
  tags: [],
  band: { band: "very_clean", word: "very clean" },
  count: 10,
  acts: [{ key: "show", label: "Show 10", group: "hour:2026-12-05T21", cursor: null }],
};

/** The healthy Agenda: needs you, running, today open, tomorrow folded. */
export function dayAnswer(over: Any = {}): Any {
  return {
    version: 66,
    tz: "Europe/Paris",
    generated_at: "2026-12-05T10:40:00.000Z",
    title: "Agenda",
    sub: "23 waiting · next run 15:00",
    dense: false,
    needs_you: { count: 4, failed: 2, late: 0, new_results: 1 },
    strip: {
      region: "FR",
      lead: "Grid FR",
      text: "clean now until 17:00",
      ribbon: [
        { at: "2026-12-05T10:00:00.000Z", band: "very_clean", now: true, label: "11:00 · 60 g/kWh · very clean" },
        { at: "2026-12-05T11:00:00.000Z", band: "average", now: false, label: "12:00 · 251 g/kWh · average" },
      ],
      ribbon_label: "next 72 h",
      link: "Timeline",
      sample: null,
    },
    filter: { query: "", open: false, placeholder: "Filter by title, job or runner", line: null },
    jumps: [],
    groups: [
      {
        id: "needs_you",
        kind: "needs_you",
        title: "Needs you",
        sub: "4",
        count: 4,
        cleanest: null,
        line: null,
        folded: false,
        expand: null,
        acts: [{ key: "bulk", label: "Mark 1 result read", state: OK, bulk: { act: "read", group: "results", ids: ["t-result"] } }],
        sections: [
          { id: "failed", title: null, items: [FAILED, JOB_RUN_FAILED], more: null, note: null },
          { id: "results", title: null, items: [RESULT], more: { label: "Show 2 more results", group: "results", cursor: "c-results", count: 2, line: null }, note: null },
        ],
      },
      { id: "running", kind: "running", title: "Running", sub: "1", count: 1, cleanest: null, line: null, folded: false, expand: null, acts: [], sections: [{ id: "items", title: null, items: [RUNNING], more: null, note: null }] },
      {
        id: "day:2026-12-05",
        kind: "day",
        title: "Today",
        sub: "Sat 5 Dec · 5",
        count: 5,
        cleanest: { text: "cleanest 15:00", band: { band: "very_clean", word: "very clean" } },
        line: null,
        folded: false,
        expand: null,
        acts: [],
        sections: [{ id: "items", title: null, items: [waiting("t-a", "Translate the onboarding guide"), SERIES, BUCKET], more: { label: "Show 1 more today", group: "day:2026-12-05", cursor: "c-today", count: 1, line: "showing 4 of 5" }, note: null }],
      },
      {
        id: "day:2026-12-06",
        kind: "day",
        title: "Tomorrow",
        sub: "Sun 6 Dec · 8",
        count: 8,
        cleanest: { text: "cleanest 03:00", band: { band: "very_clean", word: "very clean" } },
        line: null,
        folded: true,
        expand: { key: "show", label: "Show 8", group: "day:2026-12-06", cursor: null, state: OK },
        acts: [],
        sections: [],
      },
    ],
    jobs_line: { text: "Jobs: 4 · 1 needs you", link: "Jobs" },
    empty: null,
    ...over,
  };
}

export const EMPTY: Any = {
  version: 0,
  tz: "Europe/Paris",
  title: "Agenda",
  sub: "Nothing waiting",
  dense: false,
  needs_you: { count: 0, failed: 0, late: 0, new_results: 0 },
  strip: null,
  filter: null,
  jumps: [],
  groups: [],
  jobs_line: null,
  empty: {
    title: "Nothing waiting.",
    body: "Your agents hand Tidegap work that can wait.",
    steps: [
      { n: 1, title: "Queue a task from Claude Code", text: "Type this in any Claude Code session.", copy: "/tidegap:defer summarize my notes --by tomorrow 9am", action: null },
      { n: 2, title: "Or make a job that repeats", text: "A prompt or a command every day.", copy: null, action: { key: "new_job", label: "New job" } },
      { n: 3, title: "Check your grid", text: "France (FR).", copy: null, action: { key: "change_region", label: "Change region" } },
    ],
    footer: { lead: "Later, when you want it:", links: [{ key: "notifications", label: "notifications on your phone" }] },
  },
};
