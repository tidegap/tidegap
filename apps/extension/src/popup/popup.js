import { api, pageUrl } from "../lib/api.js";
import { ext } from "../lib/browser.js";
import { fill, h } from "../lib/dom.js";
import { loadSettings } from "../lib/settings.js";
import { CONFIRM, doneLine, emptyText, headerFrom, jobRunQuestion, jobSection, LABELS, moreText, needsFrom, OWN, queueFrom, statusFor, wordsFrom } from "./model.js";

const $ = (id) => document.getElementById(id);
let settings = null;
let words = LABELS;
let rows = [];
let more = 0;
// The summary's active count; it includes job runs the list hides.
let activeCount = 0;
let jobRows = [];
let needs = null;
/** The words request of this open, read with the first answer. */
let wordsCall = null;
/**
 * Per-row UI state: "later" | "cancel" | "runNow" | "runJobNow", or none.
 * Task rows are keyed by task id, job rows by `job:<id>`.
 */
const pending = new Map();
/** True while an action request is in flight; every action button is disabled then. */
let busy = false;

const jobKey = (row) => `job:${row.id}`;
const SECTIONS = ["needs", "queue", "jobs", "limits", "readiness"];

function openPage(view) {
  if (settings.token) ext.tabs.create({ url: pageUrl({ ...settings, view }) });
  else ext.runtime.openOptionsPage();
}

function showStatus(result) {
  const st = statusFor(result);
  const box = $("status");
  box.hidden = false;
  box.dataset.kind = st.kind;
  const button =
    st.button === "options"
      ? h("button", { type: "button", class: st.primary ? "btn pri" : "btn", onclick: () => ext.runtime.openOptionsPage() }, "Open options")
      : h("button", { type: "button", class: "btn", onclick: () => refresh() }, "Try again");
  fill(
    box,
    h("b", {}, st.title),
    st.hint ? h("p", { class: "hint" }, st.hint) : null,
    st.command ? h("span", { class: "cpy" }, h("span", {}, st.command), h("button", { type: "button", "aria-label": `Copy ${st.command}`, onclick: () => navigator.clipboard?.writeText(st.command).catch(() => {}) }, "Copy")) : null,
    st.command ? h("div", {}, button) : button,
  );
  for (const id of SECTIONS) $(id).hidden = true;
  $("loading").hidden = true;
  $("window").textContent = "";
  document.querySelector("footer").hidden = true;
}

function message(text, bad = false, id = "action-msg") {
  const el = $(id);
  el.hidden = !text;
  el.textContent = text ?? "";
  el.className = bad ? "msg bad" : "msg";
}

function toggle(key, open) {
  if (pending.get(key) === open) pending.delete(key);
  else pending.set(key, open);
  render();
  // The opened menu or question in view (the list scrolls inside the popup), its first control focused.
  // A question focuses its safe answer (Keep, Not now), never the act.
  const id = globalThis.CSS?.escape ? CSS.escape(key) : key;
  const panel = pending.get(key) && document.querySelector?.(`[data-task="${id}"] .pop, [data-task="${id}"] [data-confirm], [data-job="${id}"] [data-confirm]`);
  panel?.scrollIntoView?.({ block: "nearest" });
  panel?.querySelector?.(".mi:not([disabled]), .no")?.focus?.();
}

const CALLS = {
  later: (row, choice) => api.postpone(settings, row.id, choice),
  // A cancel the server offers undo for is a waiting task's: `waiting` refuses it when the task started meanwhile.
  cancel: (row, _choice, a) => api.cancel(settings, row.id, undefined, a?.undo ? { waiting: true } : {}),
  runNow: (row) => api.runNow(settings, row.id),
  pause: (row) => api.pauseJob(settings, row.id),
  resume: (row) => api.resumeJob(settings, row.id),
  runJobNow: (row) => api.runJobNow(settings, row.id),
};

/** `key` is the row's pending key; `msgId` the status line it reports in. */
async function act(row, action, { choice, key = row.id, msgId = "action-msg" } = {}) {
  if (busy) return;
  busy = true;
  message(OWN.working, false, msgId);
  render();
  try {
    const a = row.actions.find((x) => x.action === action);
    const result = await CALLS[action](row, choice, a);
    if (result.state !== "ok") {
      // The question is answered either way; the row redraws with the server's new state.
      pending.delete(key);
      message(result.message, true, msgId);
      // Another client changed the item (409) or removed it (404): replace the stale row.
      if (result.status === 409 || result.status === 404) await refresh({ keepMessage: true });
      return;
    }
    pending.delete(key);
    message(doneLine(action, result.body), false, msgId);
    await refresh({ keepMessage: true });
    ext.runtime.sendMessage({ type: "poll" }).catch(() => {});
  } finally {
    busy = false;
    render();
  }
}

function laterMenu(row) {
  return h(
    "div",
    { class: "pop", id: `later-${row.id}` },
    h(
      "ul",
      { "aria-label": `${words.later}: ${row.title}` },
      row.later.map((o) => {
        const whyId = o.available || !o.reason ? undefined : `later-${row.id}-${o.preset}-why`;
        return h(
          "li",
          {},
          h(
            "button",
            {
              type: "button",
              class: "mi",
              "data-preset": o.preset,
              disabled: !o.available || busy,
              "aria-describedby": whyId,
              onclick: () => act(row, "later", { choice: { preset: o.preset } }),
            },
            h("span", {}, o.label),
            o.when ? h("span", { class: "k" }, o.when) : null,
          ),
          whyId ? h("span", { class: "mi-why", id: whyId }, o.reason) : null,
        );
      }),
    ),
    h("p", { class: "hint" }, OWN.laterHint),
  );
}

/** The question: the server's words when it sends them, else the kept ones. */
function confirmBox(row, action, opts = {}) {
  const a = row.actions.find((x) => x.action === action);
  const q = a?.question ?? (action === "runJobNow" ? jobRunQuestion(row.title) : CONFIRM[action]);
  const key = opts.key ?? row.id;
  return h(
    "div",
    { class: "confirm", "data-confirm": action, role: "group", "aria-label": q.title },
    h("b", {}, q.title),
    q.body ? h("p", { class: "hint" }, q.body) : null,
    h("button", { type: "button", class: action === "cancel" ? "btn sm dngf yes" : "btn sm pri yes", disabled: busy, onclick: () => act(row, action, opts) }, q.go),
    h("button", { type: "button", class: "btn sm no", onclick: () => toggle(key, action) }, q.keep),
  );
}

/** One row: title, time or state, the buttons, the reasons of the disabled ones, then any open panel. */
function rowItem(attr, row, meta, onButton, open, ...panels) {
  const reasonId = `why-${attr}-${row.id}`;
  return h(
    "li",
    { [attr]: row.id, class: open ? "xrow open" : "xrow" },
    h("span", { class: "tt" }, h("span", { class: "x row-title", title: row.title }, row.title)),
    h("span", { class: "hint row-meta" }, meta),
    h(
      "div",
      { class: "ac row-actions" },
      row.actions.map((b) =>
        h(
          "button",
          {
            type: "button",
            class: "btn sm",
            "data-action": b.action,
            disabled: b.disabled || busy,
            "aria-label": `${b.label}: ${row.title}`,
            "aria-describedby": b.disabled && b.reason ? reasonId : undefined,
            "aria-expanded": b.action === "later" ? String(open === "later") : undefined,
            "aria-controls": b.action === "later" && open === "later" ? `later-${row.id}` : undefined,
            onclick: () => onButton(b.action),
          },
          b.label,
        ),
      ),
      row.reasons.length ? h("span", { class: "why", id: reasonId }, row.reasons.join(" ")) : null,
      ...panels,
    ),
    row.note ? h("span", { class: "hint note" }, row.note) : null,
  );
}

function renderNeeds() {
  $("needs").hidden = !needs;
  if (!needs) return;
  $("needs-h").textContent = `${words.needsYou} · ${needs.count}`;
  fill(
    $("needs-rows"),
    needs.rows.map((r) =>
      h(
        "li",
        { class: "xrow", "data-needs": r.id },
        h("span", { class: "tt failed" }, h("span", { class: "x row-title", title: r.title }, r.title)),
        h("span", { class: "hint" }, r.when),
        h("div", { class: "ac" }, h("button", { type: "button", class: "lnk", "aria-label": `${OWN.openInTidegap}: ${r.title}`, onclick: () => openPage() }, OWN.openInTidegap)),
      ),
    ),
  );
}

function renderRows() {
  $("queue-h").textContent = `${words.waiting} · ${rows.length + more}`;
  fill(
    $("rows"),
    rows.map((r) => {
      const open = pending.get(r.id);
      return rowItem(
        "data-task",
        r,
        r.when,
        (action) => toggle(r.id, action),
        open,
        open === "later" && r.later ? laterMenu(r) : null,
        open === "cancel" || open === "runNow" ? confirmBox(r, open) : null,
      );
    }),
  );
  $("empty").hidden = rows.length > 0;
  $("empty").textContent = emptyText(activeCount, rows.length);
  $("more-line").hidden = more <= 0;
  $("more").textContent = more > 0 ? moreText(more) : "";
}

/** Job rows: Run now asks first; Pause and Resume act at once. */
function renderJobs() {
  $("jobs-h").textContent = `${words.jobs} · ${jobRows.length}`;
  fill(
    $("job-rows"),
    jobRows.map((r) => {
      const key = jobKey(r);
      const open = pending.get(key);
      return rowItem(
        "data-job",
        r,
        r.line,
        (action) => (action === "runJobNow" ? toggle(key, action) : act(r, action, { key, msgId: "jobs-msg" })),
        open,
        open === "runJobNow" ? confirmBox(r, open, { key, msgId: "jobs-msg" }) : null,
      );
    }),
  );
}

function render() {
  renderNeeds();
  renderRows();
  renderJobs();
}

async function refresh({ keepMessage = false } = {}) {
  // A server older than the job routes answers 404 on /api/jobs; jobSection hides the section then.
  const [summary, list, jobs, said] = await Promise.all([api.summary(settings), api.activeTasks(settings), api.jobs(settings), wordsCall]);
  if (said) {
    words = wordsFrom(said);
    wordsCall = null;
  }
  const failed = [summary, list].find((r) => r.state !== "ok");
  if (failed) return showStatus(failed);
  // Only a server with `needs_you` (newer than 0.32) has the Needs you rows to read.
  const failedList = summary.body.needs_you ? await api.failedUnread(settings) : null;
  $("status").hidden = true;
  $("loading").hidden = true;
  $("queue").hidden = false;
  document.querySelector("footer").hidden = false;
  if (!keepMessage) {
    message("");
    message("", false, "jobs-msg");
  }
  const top = headerFrom(summary.body, words);
  $("window").textContent = top.window;
  $("readiness").hidden = !top.readiness;
  $("readiness").textContent = top.readiness ?? "";
  $("limits").hidden = !top.limits;
  $("limits").textContent = top.limits ?? "";
  ({ rows, more } = queueFrom(list.body, words));
  activeCount = summary.body.active;
  needs = needsFrom(summary.body, failedList);
  const section = jobSection(summary.body, jobs, words);
  jobRows = section?.rows ?? [];
  $("jobs").hidden = !section;
  if (section?.message) message(section.message, true, "jobs-msg");
  const keys = new Set([...rows.map((r) => r.id), ...jobRows.map(jobKey)]);
  for (const key of pending.keys()) if (!keys.has(key)) pending.delete(key);
  render();
}

async function init() {
  settings = await loadSettings();
  $("options").addEventListener("click", () => ext.runtime.openOptionsPage());
  $("open").addEventListener("click", () => openPage());
  $("more").addEventListener("click", () => openPage());
  // Refresh the badge too; the popup does not wait for it.
  ext.runtime.sendMessage({ type: "poll" }).catch(() => {});
  // The page's words: once per open; a server without the view keeps the labels of 0.32.
  wordsCall = api.words(settings);
  await refresh();
}

init();
