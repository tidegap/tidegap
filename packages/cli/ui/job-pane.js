// The job pane (design.md "Jobs"; mockups `job-history`, `job-run-now`,
// `confirmations` › Remove job): one job beside the Jobs list, drawn from
// `GET /api/view/job/<id>` as it comes. Its state, problem line, schedule
// sentence, acts with their states, runs and every word are the server's.
//
// - The frame is the task pane's (task-pane.js `paneFrame`): the heading
//   takes the focus, Escape and Close close it, the back bar under 720 px,
//   "Open full width". The answer gives no place in a list, so Previous and
//   Next are not drawn.
// - Acts are the Jobs list's (jobs.js `jobAct`): Run now, Pause or Resume
//   and Edit as buttons, every act in the ⋯ menu, Remove… asking first in
//   the server's words. Edit routes to the form in the main column.
// - Runs: the planned or running run, then the newest 20; "Show 20 older"
//   reads the next page with the server's cursor. A run opens the task pane
//   of that run; its Back returns here.
// - A feed event of a job change, or of a run drawn here, reads the job
//   again once; the page's own writes are not news; a refetch waits while a
//   menu or a question is open. A job removed meanwhile closes the pane with
//   the server's sentence; a load that failed shows Retry.
// - Job names, prompts, commands and folders are untrusted: text nodes only.

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS } from "./boot-words.js";
import { JOB_ICONS, STATE_MARKS, jobAct, jobActLabel, jobMenuItems, problemLine } from "./jobs.js";
import { actionButton, button, h, icon, keyValues, loadingBlock, openMenu, spinner, tag } from "./kit.js";
import { taskView } from "./move.js";
import { bandChip, moreButton } from "./row.js";
import { routeHash } from "./shell.js";
import { openRunFrom, paneFrame } from "./task-pane.js";

/** The word of each job group in the word list (the pane's state tag). */
const GROUP_WORDS = { needs_you: "needsYou", running: "running", planned: "planned", paused: "paused", ended: "ended" };
/** The kit tag tone of each tone of the answer. */
const TONES = { danger: "failed", warn: "warn", ok: "ok" };
/** The pane's buttons, in this order; every act is also in the ⋯ menu. */
const BUTTONS = ["run_now", "pause", "resume", "edit"];
/** The page's own write sent one event: an event this soon after it is not news. */
const OWN_WRITE_MS = 5000;
/** What takes the focus in the pane's body, for putting it back after a redraw. */
const FOCUSABLE = ["button", "summary", "[tabindex]"].join();
/** The Details fold, as the person left it this session. */
let detailsOpen = false;

/** Draws the pane of job `ctx.id` in `root`; returns the handle the app drives. */
export function render(root, words, ctx) {
  const doc = root.ownerDocument ?? globalThis.document;
  const id = ctx.id;
  let answer = null;
  /** The 404 sentence of a job that is not here. */
  let missing = null;
  let failure = null;
  let left = false;
  let seq = 0;
  let needFocus = true;
  /** Menus and questions open now: a refetch draws when the last one closes. */
  let open = 0;
  let drawWaits = false;
  let ownUntil = 0;
  /** Older runs read with "Show 20 older": { items, more }, or null. */
  let older = null;

  const frame = paneFrame(root, words, ctx, { close, step: () => {} });
  const { body } = frame;

  // ── loading ────────────────────────────────────────────────────────────
  async function load() {
    const mine = ++seq;
    let next;
    let more = null;
    try {
      next = await taskView(ctx.api, "job", id);
      // The older pages the person opened, read again so the list stays as long.
      if (older && next.runs?.more?.cursor) {
        more = { items: [], more: next.runs.more };
        while (more.items.length < older.items.length && more.more?.cursor) {
          const page = await taskView(ctx.api, "job", id, { cursor: more.more.cursor });
          more.items.push(...page.runs.items);
          more.more = page.runs.more;
        }
      }
    } catch (err) {
      if (mine !== seq || left) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      if (err instanceof ApiError && err.status === 404) {
        const text = err.body?.text ?? err.message;
        if (answer) return gone(text);
        missing = text;
      } else if (answer) return void ctx.toasts?.show({ text: BOOT_WORDS.refresh_failed, tone: "error" });
      else failure = err instanceof ApiError ? "error" : "unreachable";
      return draw();
    }
    if (mine !== seq || left) return;
    // Removed while it was open: the pane closes with the server's sentence.
    if (next.state === "removed" && answer && answer.state !== "removed") return gone(next.line?.text ?? "");
    answer = next;
    older = more;
    missing = null;
    failure = null;
    draw();
  }

  function gone(text) {
    if (text) ctx.toasts?.show({ text });
    close();
  }

  // ── drawing ────────────────────────────────────────────────────────────
  function draw() {
    if (left) return;
    if (open > 0 && answer) {
      drawWaits = true;
      return;
    }
    drawWaits = false;
    const top = body.scrollTop ?? 0;
    const active = doc.activeElement;
    const kept = active && body.contains(active) ? { text: active.textContent, index: focusList().indexOf(active) } : null;
    if (missing) body.replaceChildren(h("div", { class: "pmis" }, h("h2", { tabindex: "-1", id: "pane-title" }, missing), h("div", { class: "acts" }, button({ label: words.acts.close, kind: "quiet", onClick: close }))));
    else if (failure) body.replaceChildren(failedEl());
    else if (!answer) body.replaceChildren(loadingBlock({ label: words.loading.loading, lines: [80, 50, 65, 40] }));
    else body.replaceChildren(...paneEls(answer).flat().filter(Boolean));
    body.scrollTop = top;
    if (needFocus && (answer || missing || failure)) {
      needFocus = false;
      const now = doc.activeElement;
      // The heading takes the focus, unless the list kept it (j and k move the pane with the selection).
      if (!now || now === doc.body || root.contains(now) || !doc.body.contains(now)) body.querySelector("h2")?.focus({ preventScroll: true });
    } else if (kept) {
      const all = focusList();
      (all.find((x) => x.textContent === kept.text) ?? all[kept.index] ?? body.querySelector("h2"))?.focus({ preventScroll: true });
    }
  }

  function focusList() {
    return [...body.querySelectorAll(FOCUSABLE)];
  }

  function failedEl() {
    return h(
      "div",
      { class: "pmis" },
      h("h2", { tabindex: "-1", id: "pane-title" }, words.loading.failed.job),
      h("p", { class: "hint" }, failure === "error" ? words.loading.answeredError : words.loading.noAnswer),
      h(
        "div",
        { class: "acts" },
        button({
          label: words.loading.retry,
          icon: "retry",
          onClick: () => {
            failure = null;
            needFocus = true;
            draw();
            void load();
          },
        }),
        button({ label: words.acts.close, kind: "quiet", onClick: close }),
      ),
    );
  }

  function paneEls(a) {
    const mark = STATE_MARKS[a.state];
    const state = GROUP_WORDS[a.group] && a.state !== "removed" ? tag(words.jobs[GROUP_WORDS[a.group]], mark?.tone === "f" ? "failed" : mark?.tone === "w" ? "warn" : undefined) : null;
    if (state && mark?.spin) state.prepend(spinner());
    else if (state && mark?.icon) state.prepend(icon(mark.icon, "s"));
    return [
      h("h2", { tabindex: "-1", id: "pane-title" }, a.title),
      // The schedule and what runs (mockup `job-history`); the guarantee sentence when the server gives no line.
      h("div", { class: "meta" }, state, a.summary || a.guarantee ? h("span", { class: "hp" }, a.summary ?? a.guarantee) : null),
      problemLine(a.line, words),
      actsEl(a),
      runsEl(a.runs),
      detailsEl(a),
    ];
  }

  /** The buttons (Run now, Pause or Resume, Edit) and ⋯ with every act; a grey act keeps its reason. */
  function actsEl(a) {
    const states = a.action_states ?? {};
    const off = ctx.offline?.() ? BOOT_WORDS.offline_reason : null;
    if (!Object.keys(states).length) return null;
    const buttons = BUTTONS.filter((k) => states[k]).map((k) => {
      const label = jobActLabel(words, k);
      if (off) return button({ label, icon: JOB_ICONS[k], attrs: { "aria-disabled": "true" } });
      return actionButton(states[k], { label, icon: k === "edit" ? undefined : JOB_ICONS[k], onClick: () => void act(k, states[k]) });
    });
    const more = moreButton(words.shortcuts.menu, openActs);
    return [h("div", { class: ["acts", "jpa"] }, buttons, more), off ? h("p", { class: "why" }, off) : null];
  }

  function openActs(anchor) {
    if (!answer) return;
    open++;
    openMenu(anchor, { label: answer.title, items: jobMenuItems(answer, words, { onAct: (k, s) => void act(k, s) }), onClose: closed });
  }

  function closed() {
    open = Math.max(0, open - 1);
    if (open === 0 && drawWaits) draw();
  }

  async function act(key, state) {
    const done = await jobAct(ctx, answer, key, state, { asking: (on) => (on ? open++ : closed()) });
    if (!done || left) return;
    // A refused write is read again too: the job may have changed meanwhile.
    if (done === true) {
      ownUntil = Date.now() + OWN_WRITE_MS;
      ctx.wrote?.();
    }
    await load();
  }

  /** The runs: the planned or running one, the newest 20, "Show 20 older" with what is left. */
  function runsEl(runs) {
    if (!runs) return null;
    const list = h("div", { class: "jrl", role: "list" });
    if (runs.live) list.append(runRow(runs.live.task_id, [runs.live.text, tag(runs.live.label), runs.live.sub ? h("span", {}, runs.live.sub) : null, bandChip(runs.live.band)]));
    const items = [...runs.items, ...(older?.items ?? [])];
    for (const r of items) list.append(itemRow(r));
    const more = older ? older.more : runs.more;
    return h(
      "section",
      { class: ["sec", "jrn"], "data-section": "runs" },
      h("h3", {}, runs.title, runs.total ? h("span", { class: "jrt" }, runs.total) : null),
      list,
      runs.empty && !items.length ? h("p", { class: "hint" }, runs.empty) : null,
      more?.cursor ? h("div", { class: "jmo" }, button({ label: more.label, size: "sm", onClick: (e) => void showOlder(more, e.currentTarget) }), more.line ? h("span", { class: "hint" }, more.line) : null) : null,
    );
  }

  function itemRow(r) {
    const said = [r.said ? h("span", { "data-tone": r.tone === "danger" ? "danger" : undefined }, r.said) : null, r.note ? h("small", {}, r.note) : null];
    return runRow(r.task_id, [r.when, tag(r.outcome, TONES[r.tone]), said, r.grams ? h("span", { class: "jrg" }, r.grams) : null]);
  }

  /** A run's row: a button that opens the run in the task pane; Back there returns to this job. */
  function runRow(taskId, [when, outcome, said, end]) {
    return h(
      "button",
      { type: "button", class: "jrr", role: "listitem", "data-id": taskId, onclick: () => openRun(taskId) },
      h("span", { class: "jrw" }, when),
      h("span", { class: "jro" }, outcome),
      h("span", { class: "jrs" }, said),
      h("span", { class: "jre" }, end),
    );
  }

  function openRun(taskId) {
    const at = { view: ctx.route?.view ?? "jobs", query: ctx.route?.query ?? "" };
    openRunFrom(taskId, { hash: routeHash({ ...at, pane: { kind: "job", id } }), label: answer?.title ?? words.nav.jobs });
    ctx.go(routeHash({ ...at, pane: { kind: "task", id: taskId } }));
  }

  async function showOlder(more, at) {
    if (at.getAttribute("aria-disabled") === "true") return;
    at.setAttribute("aria-disabled", "true");
    let page;
    try {
      page = await taskView(ctx.api, "job", id, { cursor: more.cursor });
    } catch (err) {
      at.removeAttribute("aria-disabled");
      return ctx.refused(more.label, err);
    }
    if (left) return;
    const first = (answer?.runs.items.length ?? 0) + (older?.items.length ?? 0);
    older = { items: [...(older?.items ?? []), ...page.runs.items], more: page.runs.more };
    draw();
    // The focus goes to the first run read now.
    body.querySelectorAll(".jrr")[first + (answer?.runs.live ? 1 : 0)]?.focus({ preventScroll: true });
  }

  /** The job's prompt, command and facts, folded (a folder is a local path: it lives only here). */
  function detailsEl(a) {
    const content = [
      a.prompt ? h("div", { class: "jdt" }, h("h4", {}, words.pane.prompt), h("div", { class: "res" }, a.prompt)) : null,
      a.command ? h("div", { class: "jdt" }, h("h4", {}, words.pane.command), h("div", { class: "code" }, a.command.text), a.command.note ? h("p", { class: "hint" }, a.command.note) : null) : null,
      a.facts?.length ? keyValues(a.facts) : null,
    ].filter(Boolean);
    if (!content.length) return null;
    const d = h("details", { class: ["sec", "fold", "disc"], "data-section": "details", open: detailsOpen }, h("summary", {}, icon("right", "s"), h("h3", {}, words.pane.details)), h("div", { class: "dc" }, content));
    d.addEventListener("toggle", () => {
      detailsOpen = d.open === true;
    });
    return d;
  }

  function close() {
    ctx.go(routeHash({ ...(ctx.route ?? { view: "jobs", query: "" }), pane: null }));
  }

  draw();
  void load();

  return {
    /** A feed event: a job change, or a change of a run drawn here, reads the job again once; the page's own write is not news. */
    changed(ids, event) {
      if (left) return;
      const shown = new Set([...(answer?.runs?.items ?? []), ...(older?.items ?? [])].map((r) => r.task_id).concat(answer?.runs?.live?.task_id ?? []));
      if (ids && !event?.jobs && !ids.some((x) => shown.has(x))) return;
      if (ids && Date.now() < ownUntil) {
        ownUntil = 0;
        return;
      }
      void load();
    },
    offline() {
      if (answer) draw();
    },
    leave() {
      left = true;
      frame.leave();
    },
  };
}
