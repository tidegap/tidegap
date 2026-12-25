import { api, pageUrl } from "../lib/api.js";
import { ext } from "../lib/browser.js";
import { fill, h } from "../lib/dom.js";
import { loadSettings } from "../lib/settings.js";
import {
  CONFIRM,
  doneLine,
  emptyText,
  headerFrom,
  jobRunQuestion,
  jobSection,
  LABELS,
  moreText,
  needsFrom,
  queueFrom,
  statusFor,
  wordsFrom,
} from "./model.js";
import { reloadOffer, updateLine, versionText } from "./version.js";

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
/** The enabled items of each drawn Later menu and the highlighted one's index, by row key. */
const menuItems = new Map();
const menuAt = new Map();
/** Each row's Later button, so Escape can return to it. */
const laterButtons = new Map();
/** True while an action request is in flight; every action button is disabled then. */
let busy = false;
/** The loaded manifest's version; the disk read of this open (a version or null); the CLI on disk. */
let loaded = null;
let diskRead = null;
let installed = null;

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
      ? h(
          "button",
          {
            type: "button",
            class: st.primary ? "btn pri" : "btn",
            onclick: () => ext.runtime.openOptionsPage(),
          },
          "Open options",
        )
      : h(
          "button",
          { type: "button", class: "btn", onclick: () => refresh() },
          "Try again",
        );
  fill(
    box,
    h("b", {}, st.title),
    st.hint ? h("p", { class: "hint" }, st.hint) : null,
    st.command
      ? h(
          "span",
          { class: "cpy" },
          h("span", {}, st.command),
          h(
            "button",
            {
              type: "button",
              "aria-label": `Copy ${st.command}`,
              onclick: () =>
                navigator.clipboard?.writeText(st.command).catch(() => {}),
            },
            "Copy",
          ),
        )
      : null,
    st.command ? h("div", {}, button) : button,
  );
  for (const id of SECTIONS) $(id).hidden = true;
  $("loading").hidden = true;
  $("window").textContent = "";
  document.querySelector("footer").hidden = true;
}

/** The version line, the update sentence (null hides it) and the Reload offer. */
function renderAbout(line, disk) {
  const show = (id, value) => {
    $(id).hidden = !value;
    $(id).textContent = value ?? "";
  };
  if (line !== undefined) show("update-line", line);
  const offer = reloadOffer({
    loaded,
    disk,
    installed,
    canReload: typeof ext.runtime?.reload === "function",
  });
  show("reload-line", offer?.line);
  show("reload-hint", offer?.hint);
  $("reload").hidden = !offer?.button;
  $("about").hidden = !$("version").textContent && !offer && $("update-line").hidden;
}

/** The manifest on disk (an unpacked extension's new files); null when it cannot be read. */
async function readDiskVersion() {
  try {
    const url = ext.runtime?.getURL?.("manifest.json");
    if (!url) return null;
    const res = await fetch(url, { cache: "no-store" });
    const v = res.ok ? (await res.json())?.version : null;
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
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
  menuAt.delete(key);
  render();
  // The opened menu or question in view (the list scrolls inside the popup), its first control focused.
  // A question focuses its safe answer (Keep, Not now), never the act.
  const id = globalThis.CSS?.escape ? CSS.escape(key) : key;
  const panel =
    pending.get(key) &&
    document.querySelector?.(
      `[data-task="${id}"] .pop, [data-task="${id}"] [data-confirm], [data-job="${id}"] [data-confirm]`,
    );
  panel?.scrollIntoView?.({ block: "nearest" });
  // The Later menu opens on its first enabled item, focused and highlighted.
  if (open === "later") return menuMove(key, 0);
  panel?.querySelector?.(".no")?.focus?.();
}

/** Highlights and focuses the menu item at `index` (wrapping); the menu remembers it. */
function menuMove(key, index) {
  const items = menuItems.get(key) ?? [];
  if (!items.length) return;
  const i = ((index % items.length) + items.length) % items.length;
  for (const [n, b] of items.entries())
    b.setAttribute("class", n === i ? "mi hl" : "mi");
  items[i].focus?.();
  menuAt.set(key, i);
}

/** Arrow keys move, Home and End jump, Enter picks, Escape closes and returns to Later. */
function menuKey(row, event) {
  const at = menuAt.get(row.id) ?? 0;
  const step = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[
    event.key
  ];
  if (step !== undefined) {
    event.preventDefault?.();
    return menuMove(row.id, step);
  }
  if (event.key === "Enter") {
    event.preventDefault?.();
    return menuItems.get(row.id)?.[at]?.click?.();
  }
  if (event.key === "Escape") {
    event.preventDefault?.();
    toggle(row.id, "later");
    laterButtons.get(row.id)?.focus?.();
  }
}

const CALLS = {
  later: (row, choice) => api.postpone(settings, row.id, choice),
  // The body the server says to send after its question (`waiting` refuses a task that started meanwhile); 0.32 sends none.
  cancel: (row, _choice, a) =>
    api.cancel(settings, row.id, undefined, a?.send?.body ?? {}),
  runNow: (row) => api.runNow(settings, row.id),
  pause: (row) => api.pauseJob(settings, row.id),
  resume: (row) => api.resumeJob(settings, row.id),
  runJobNow: (row) => api.runJobNow(settings, row.id),
};

/** `key` is the row's pending key; `msgId` the status line it reports in. */
async function act(
  row,
  action,
  { choice, key = row.id, msgId = "action-msg" } = {},
) {
  if (busy) return;
  busy = true;
  message(words.own.working, false, msgId);
  render();
  try {
    const a = row.actions.find((x) => x.action === action);
    const result = await CALLS[action](row, choice, a);
    if (result.state !== "ok") {
      // The question is answered either way; the row redraws with the server's new state.
      pending.delete(key);
      message(result.message, true, msgId);
      // Another client changed the item (409) or removed it (404): replace the stale row.
      if (result.status === 409 || result.status === 404)
        await refresh({ keepMessage: true });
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

/** The Later menu: a list of presets; the highlighted one is the one the keys move (menuKey). */
function laterMenu(row) {
  const enabled = [];
  const items = row.later.map((o) => {
    const whyId =
      o.available || !o.reason ? undefined : `later-${row.id}-${o.preset}-why`;
    const button = h(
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
    );
    if (o.available && !busy) enabled.push(button);
    return h(
      "li",
      {},
      button,
      whyId ? h("span", { class: "mi-why", id: whyId }, o.reason) : null,
    );
  });
  menuItems.set(row.id, enabled);
  // A redraw keeps the highlight where the keys left it.
  enabled[Math.min(menuAt.get(row.id) ?? 0, enabled.length - 1)]?.setAttribute(
    "class",
    "mi hl",
  );
  return h(
    "div",
    { class: "pop", id: `later-${row.id}` },
    h(
      "ul",
      {
        "aria-label": `${words.later}: ${row.title}`,
        onkeydown: (e) => menuKey(row, e),
      },
      items,
    ),
    h("p", { class: "hint" }, words.own.laterHint),
  );
}

/** The question: the server's words when it sends them, else the kept ones. */
function confirmBox(row, action, opts = {}) {
  const a = row.actions.find((x) => x.action === action);
  const q =
    a?.question ??
    (action === "runJobNow" ? jobRunQuestion(row.title) : CONFIRM[action]);
  const key = opts.key ?? row.id;
  return h(
    "div",
    {
      class: "confirm",
      "data-confirm": action,
      role: "group",
      "aria-label": q.title,
    },
    h("b", {}, q.title),
    q.body ? h("p", { class: "hint" }, q.body) : null,
    h(
      "button",
      {
        type: "button",
        class: action === "cancel" ? "btn sm dngf yes" : "btn sm pri yes",
        disabled: busy,
        onclick: () => act(row, action, opts),
      },
      q.go,
    ),
    h(
      "button",
      {
        type: "button",
        class: "btn sm no",
        onclick: () => toggle(key, action),
      },
      q.keep,
    ),
  );
}

/** Remembers a task row's Later button (Escape in its menu returns to it). */
function keepLater(row, b, el) {
  if (b.action === "later") laterButtons.set(row.id, el);
  return el;
}

/** One row: title, time or state, the buttons, the reasons of the disabled ones, then any open panel. */
function rowItem(attr, row, meta, onButton, open, ...panels) {
  const reasonId = `why-${attr}-${row.id}`;
  return h(
    "li",
    { [attr]: row.id, class: open ? "xrow open" : "xrow" },
    h(
      "span",
      { class: "tt" },
      h("span", { class: "x row-title", title: row.title }, row.title),
    ),
    h("span", { class: "hint row-meta" }, meta),
    h(
      "div",
      { class: "ac row-actions" },
      row.actions.map((b) =>
        keepLater(
          row,
          b,
          h(
            "button",
            {
              type: "button",
              class: "btn sm",
              "data-action": b.action,
              disabled: b.disabled || busy,
              "aria-label": `${b.label}: ${row.title}`,
              "aria-describedby": b.disabled && b.reason ? reasonId : undefined,
              "aria-expanded":
                b.action === "later" ? String(open === "later") : undefined,
              "aria-controls":
                b.action === "later" && open === "later"
                  ? `later-${row.id}`
                  : undefined,
              onclick: () => onButton(b.action),
            },
            b.label,
          ),
        ),
      ),
      row.reasons.length
        ? h("span", { class: "why", id: reasonId }, row.reasons.join(" "))
        : null,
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
        h(
          "span",
          { class: "tt failed" },
          h("span", { class: "x row-title", title: r.title }, r.title),
        ),
        h("span", { class: "hint row-meta" }, r.when),
        h(
          "div",
          { class: "ac" },
          // The server's cause first, then the way to read the rest.
          r.failure ? h("span", { class: "fail-line" }, r.failure) : null,
          h(
            "button",
            {
              type: "button",
              class: "lnk",
              "aria-label": `${words.own.openInTidegap}: ${r.title}`,
              onclick: () => openPage(),
            },
            words.own.openInTidegap,
          ),
        ),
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
  $("empty").textContent = emptyText(activeCount, rows.length, words.own);
  $("more-line").hidden = more <= 0;
  $("more").textContent = more > 0 ? moreText(more, words.own) : "";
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
        (action) =>
          action === "runJobNow"
            ? toggle(key, action)
            : act(r, action, { key, msgId: "jobs-msg" }),
        open,
        open === "runJobNow"
          ? confirmBox(r, open, { key, msgId: "jobs-msg" })
          : null,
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
  const [summary, list, jobs, said] = await Promise.all([
    api.summary(settings),
    api.activeTasks(settings),
    api.jobs(settings),
    wordsCall,
  ]);
  if (said) {
    words = wordsFrom(said);
    wordsCall = null;
    // The page's own lines, in the server's words when it sent them.
    for (const [id, key] of [
      ["preview", "preview"],
      ["page-only", "pageOnly"],
      ["open", "openTidegap"],
      ["options", "options"],
    ])
      $(id).textContent = words.own[key];
  }
  const failed = [summary, list].find((r) => r.state !== "ok");
  if (failed) return showStatus(failed);
  // Only a server with `needs_you` (newer than 0.32) has the Needs you rows to read.
  const failedList = summary.body.needs_you
    ? await api.failedUnread(settings)
    : null;
  $("status").hidden = true;
  $("loading").hidden = true;
  $("queue").hidden = false;
  document.querySelector("footer").hidden = false;
  if (!keepMessage) {
    message("");
    message("", false, "jobs-msg");
  }
  const u = summary.body.update;
  installed = typeof u?.installed === "string" ? u.installed : null;
  renderAbout(updateLine(summary.body), await diskRead);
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
  // Reload loads the files on disk; for an unpacked extension Chrome treats it as an update.
  $("reload").addEventListener("click", () => ext.runtime.reload());
  const manifest = ext.runtime?.getManifest?.();
  loaded = typeof manifest?.version === "string" ? manifest.version : null;
  $("version").textContent = versionText(manifest);
  diskRead = readDiskVersion();
  diskRead.then((disk) => renderAbout(undefined, disk));
  // Refresh the badge too; the popup does not wait for it.
  ext.runtime.sendMessage({ type: "poll" }).catch(() => {});
  // The page's words: once per open; a server without the view keeps the labels of 0.32.
  wordsCall = api.words(settings);
  await refresh();
}

init();
