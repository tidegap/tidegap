// The task pane (design.md "Task pane"; mockups `task-*`, `narrow`): one
// task beside the list, drawn from `GET /api/view/task/<id>` as it comes.
// The head, its place in the list ("2 of 14 today" with Previous and Next),
// the acts, every section and every word are the server's; the page draws.
//
// - Opening asks with `open=1` (an unread result is marked read once) and
//   `group=<list>`, the list the row came from. A new task is a new pane: the
//   app aborts the earlier request, so an answer for another task is never
//   drawn here.
// - The acts are the row's code (row.js), with the server's action states:
//   a grey act keeps its reason; an act that asks asks in the server's words;
//   Cancel and Move are held 5 seconds in the page's one store (undo.js), so
//   an act held here shows held in the row, and the other way round. Move is
//   the row's Move (move.js) and the ⋯ menu the row's menu (row-menu.js).
// - Task text (results, prompts, errors, output) is untrusted: text nodes
//   only, never markup, and nothing in it is made a link. A long section
//   shows the server's cut and its "Show all N lines"; pressed, the rest is
//   read with `?full=<section>` and the reading place stays. Copy copies what
//   the server says it copies: a section cut short (`full: true`) is read in
//   full first.
// - A change of this task from the feed reads it again, once; the reply
//   draft, the reading place and the open folds stay. A task that is gone
//   closes the pane with the server's sentence.
// - Focus: the pane gives it to its heading when it opens; Escape (the app)
//   closes it and the focus goes back to the row. Under 720 px the pane is
//   the whole window and its back bar comes first.

import { ApiError, SessionExpired } from "./api.js";
import { attachmentsSection } from "./attachments.js";
import { BOOT_WORDS, fill } from "./boot-words.js";
import { announce, button, callout, confirmDialog, errorCard, h, icon, keyValues, loadingBlock, tag } from "./kit.js";
import { openMove, taskView } from "./move.js";
import { replyBox } from "./reply.js";
import { openRowMenu } from "./row-menu.js";
import { ACT_POSTS, DANGER_ACTS, KEY_ACTS, actButtons, actLabel, bandChip, moreButton } from "./row.js";
import { routeHash } from "./shell.js";
import { pageUndo } from "./undo.js";

/** The folds the person opened or closed, by fold id: kept while the page is open (the session). */
const FOLDS = new Map();
/** The folds open until the person closes them; the others start closed (the server's `folded` ones among them). */
const OPEN_FIRST = new Set(["from", "receipt"]);
/** "Open full width" pressed: the next pane opens full width too, until pressed again. */
let fullWidth = false;
/** The pane's Previous or Next was pressed: the next pane gives the focus back to that button. */
let navFocus = null;

/** The pane's look of an act: the kit button kind and icon, by action key. */
const LOOK = {
  runNow: { icon: "play" },
  later: { icon: "clock" },
  reschedule: { icon: "clock" },
  reply: { icon: "reply" },
  run_job_now: { icon: "play" },
  copy: { icon: "copy" },
  cancel: { kind: "danger", icon: "x" },
  stopSeries: { kind: "danger" },
  markRead: { kind: "quiet" },
  markUnread: { kind: "quiet" },
};
/** The tag of the head's state, by the answer's `status`: its tone and lead mark. */
const STATE_LOOK = { failed: { tone: "failed" }, running: { spin: true }, submitted: { icon: "batch" } };
/** Text sections the pane draws as code (a command's output), not as reading text. */
const MONO = new Set(["output", "error"]);

/** `el` with the class `cls` added: a kit button the pane's CSS places. */
function marked(el, cls) {
  el.classList.add(cls);
  return el;
}

/** True when the fold `d` is open, in a browser and in a test's DOM. */
const isOpen = (d) => d.open === true || (d.open === undefined && d.hasAttribute("open"));

/** Draws the pane of task `ctx.id` in `root`; returns the handle the app drives (actions, changed, leave). */
export function render(root, words, ctx) {
  const doc = root.ownerDocument ?? globalThis.document;
  const id = ctx.id;
  const group = ctx.group ?? null;
  let answer = null;
  /** The 404 answer of a task that is not here, or a load that failed (`error` or `unreachable`). */
  let missing = null;
  let failure = null;
  let left = false;
  let seq = 0;
  let loading = null;
  let again = false;
  /** The page's own writes on this task since it was read: their events are not news. */
  let own = 0;
  /** Sections read in full with `?full=`, by their `full` key. */
  const fulls = new Map();
  /** The progress lines drawn, kept while "3 new lines" waits to be pressed. */
  let progress = null;
  let reply = null;
  let heldTimer = null;
  /** The first answer opens the task (`open=1`): an unread result is marked read once. */
  let opening = true;
  /** The heading takes the focus at the first draw of an answer. */
  let needFocus = true;

  const back = marked(button({ label: words.nav[ctx.route?.view] ?? words.nav.agenda, kind: "quiet", icon: "left", onClick: close }), "pbk");
  const where = h("span", { class: "ppos" });
  const prev = button({ label: words.pane.previous, kind: "quiet", size: "sm", icon: "up", onClick: () => step("previous") });
  const next = button({ label: words.pane.next, kind: "quiet", size: "sm", icon: "down", onClick: () => step("next") });
  const wide = marked(button({ label: words.pane.openFullWidth, kind: "quiet", size: "sm", onClick: toggleWide }), "pfw");
  const closeButton = marked(button({ label: words.acts.close, kind: "quiet", size: "sm", icon: "x", onClick: close }), "pcl");
  const nav = h("span", { class: "pnv" }, where, prev, next);
  const bar = h("div", { class: "pnh" }, back, nav, h("span", { class: "sp" }), wide, closeButton);
  const body = h("div", { class: "pnb" });
  root.replaceChildren(bar, body);
  setWide(fullWidth);

  const store = () => pageUndo({ toasts: ctx.toasts, words, send: (req) => ctx.api.post(req.path, req.body) });

  // ── loading ────────────────────────────────────────────────────────────
  /** Reads the task; a second call while one is on its way reads once more after it. The first read opens it (`open=1`). */
  function load() {
    if (loading) {
      again = true;
      return loading;
    }
    loading = fetchOnce().finally(() => {
      loading = null;
      if (again && !left) {
        again = false;
        void load();
      }
    });
    return loading;
  }

  async function fetchOnce() {
    const mine = ++seq;
    const params = {};
    if (opening) params.open = "1";
    if (group) params.group = group;
    if (progress) params.since = String(progress.seq);
    let next;
    try {
      next = await taskView(ctx.api, "task", id, params);
    } catch (err) {
      if (left || mine !== seq) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      if (err instanceof ApiError && err.status === 404 && err.body?.title) {
        // Gone while it was open: the pane closes with the server's sentence.
        if (answer) {
          ctx.toasts?.show({ text: err.body.title });
          return close();
        }
        missing = err.body;
      } else if (answer) return void ctx.toasts?.show({ text: BOOT_WORDS.refresh_failed, tone: "error" });
      else failure = err instanceof ApiError ? "error" : "unreachable";
      return draw();
    }
    if (left || mine !== seq) return;
    opening = false;
    if (next.marked_read) {
      // Opening marked it read: its event is this page's own, and the list shows it read.
      own++;
      ctx.wrote?.();
    }
    answer = next;
    missing = null;
    failure = null;
    draw();
  }

  // ── drawing ────────────────────────────────────────────────────────────
  function draw() {
    if (left) return;
    const top = body.scrollTop ?? 0;
    drawBar();
    if (missing) body.replaceChildren(missingEl(missing));
    else if (failure) body.replaceChildren(failedEl());
    else if (!answer) body.replaceChildren(loadingBlock({ label: words.loading.loading, lines: [80, 50, 65, 40] }));
    else body.replaceChildren(...paneEls(answer).flat());
    body.scrollTop = top;
    if (needFocus && (answer || missing || failure)) {
      needFocus = false;
      focusFirst();
    }
  }

  /** The first draw of a pane: focus on its heading, or on the Previous or Next just pressed; never taken from a list row (j and k). */
  function focusFirst() {
    const active = doc.activeElement;
    const pressed = navFocus === "previous" ? prev : navFocus === "next" ? next : null;
    navFocus = null;
    if (pressed && pressed.getAttribute("aria-disabled") !== "true") return pressed.focus({ preventScroll: true });
    if (!active || active === root || active === doc.body || !doc.body.contains(active) || root.contains(active)) body.querySelector("h2")?.focus({ preventScroll: true });
  }

  function drawBar() {
    const pos = answer?.head?.position ?? null;
    nav.hidden = !pos;
    where.replaceChildren(...(pos ? [pos.text] : []));
    for (const [b, to] of [
      [prev, pos?.previous],
      [next, pos?.next],
    ]) {
      if (to) b.removeAttribute("aria-disabled");
      else b.setAttribute("aria-disabled", "true");
    }
  }

  function missingEl(body404) {
    const acts = (body404.acts ?? []).map((a) => button({ label: a.label, onClick: close }));
    return h("div", { class: "pmis" }, h("h2", { tabindex: "-1" }, body404.title), body404.line ? h("p", { class: "hint" }, body404.line) : null, acts.length ? h("div", { class: "acts" }, acts) : null);
  }

  function failedEl() {
    return h(
      "div",
      { class: "pmis" },
      h("h2", { tabindex: "-1" }, words.loading.failed.task),
      h("p", { class: "hint" }, failure === "error" ? words.loading.answeredError : words.loading.noAnswer),
      h("div", { class: "acts" }, button({ label: words.loading.retry, icon: "retry", onClick: retryLoad }), button({ label: words.acts.close, kind: "quiet", onClick: close })),
    );
  }

  function retryLoad() {
    failure = null;
    needFocus = true;
    draw();
    void load();
  }

  /** The head, the acts and the sections, in the answer's order. */
  function paneEls(a) {
    const held = store().holds(id);
    const look = STATE_LOOK[a.status] ?? {};
    const state = tag(a.head.state, look.tone);
    if (look.spin) state.prepend(h("span", { class: "spin" }));
    if (look.icon) state.prepend(icon(look.icon, "s"));
    const title = h("h2", { tabindex: "-1", class: held?.kind === "cancel" && "del" }, a.head.title);
    const meta = h("div", { class: "meta" }, state, a.head.line ? h("span", {}, a.head.line) : null, bandChip(a.head.band));
    return [title, meta, a.action_note ? callout({ body: a.action_note }) : null, actsEl(a, held), ...a.sections.map((s) => sectionEl(s, a))].filter(Boolean);
  }

  /** The acts row: the server's acts with the ⋯ menu, the lines of allowed acts that say what they do now; or, while an act is held, its words and count. */
  function actsEl(a, held) {
    clearTimeout(heldTimer);
    if (held) {
      const count = h("span", { class: "why" }, countWords(held.deadline));
      const tick = () => {
        count.replaceChildren(countWords(held.deadline));
        const rest = held.deadline - Date.now();
        if (rest > 0 && !left) heldTimer = setTimeout(tick, rest % 1000 || 1000);
      };
      heldTimer = setTimeout(tick, Math.max(0, held.deadline - Date.now()) % 1000 || 1000);
      return h("div", { class: ["acts", "held"] }, tag(held.kind === "cancel" ? words.held.cancelling : words.held.moving), count);
    }
    const off = ctx.offline?.() ? BOOT_WORDS.offline_reason : null;
    const buttons = actButtons(a.acts, (act, e) => void onAct(act, e?.currentTarget), { off, look: (act) => lookOf(act) });
    const notes = [...new Set(a.acts.map((x) => (x.state?.allowed ? x.state.note : null)).filter(Boolean))];
    return [h("div", { class: "acts" }, buttons, moreButton(words.shortcuts.menu, openMenu)), ...notes.map((n) => h("p", { class: "why" }, n))];
  }

  function lookOf(act) {
    if (act.key === "retry") return { kind: act.state?.allowed && !act.state.confirm ? "primary" : "secondary", icon: "retry" };
    const look = LOOK[act.key] ?? {};
    return { kind: look.kind ?? "secondary", icon: look.icon };
  }

  function countWords(deadline) {
    return fill(words.held.undoIn, { n: Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) });
  }

  /** A section with its heading. */
  function sec(s, ...content) {
    return h("section", { class: "sec", "data-section": s.id }, s.title ? h("h3", {}, s.title) : null, content);
  }

  /** A fold: open or closed as the person left it this session, else as the section starts. */
  function fold(key, title, content, open) {
    const d = h("details", { class: ["sec", "fold", "disc"], "data-section": key, open: FOLDS.get(key) ?? open }, h("summary", {}, icon("right", "s"), h("h3", {}, title)), h("div", { class: "dc" }, content));
    d.addEventListener("toggle", () => FOLDS.set(key, isOpen(d)));
    return d;
  }

  /** A text of the task as text: the server's cut with its "Show all N lines", or the full text once read. */
  function textBlock(block, mono) {
    const full = block.more ? fulls.get(block.more.full) : null;
    const shown = full ?? block;
    const el = h("div", { class: mono ? "code" : "res" }, shown.text);
    if (full) return [el, full.more ? h("p", { class: "hint" }, full.more.label) : null];
    const more = block.more ? marked(button({ label: block.more.label, kind: "quiet", size: "sm", onClick: () => void expand(block.more.full) }), "pmo") : null;
    return [el, more];
  }

  /** "Show all N lines": the rest read with `?full=`; the reading place stays. */
  async function expand(key) {
    try {
      await fullOf(key);
    } catch (err) {
      return ctx.refused(words.acts.showMore, err);
    }
    draw();
  }

  async function fullOf(key) {
    if (!fulls.has(key)) fulls.set(key, await taskView(ctx.api, "task", id, { full: key }));
    return fulls.get(key);
  }

  function sectionEl(s, a) {
    switch (s.id) {
      case "failure":
        return h(
          "div",
          { class: ["call", "f", "pfl"] },
          h("b", {}, s.sentence),
          [s.tried, s.help].filter(Boolean).join(" ") || null,
          s.copy ? h("div", { class: "pcp" }, s.copy.lead ? h("span", {}, s.copy.lead) : null, chipOf(s.copy.value, s.copy.value)) : null,
        );
      case "attempts":
      case "history":
        return s.id === "history" ? fold("history", s.title, linesEl(s.lines), false) : sec(s, linesEl(s.lines));
      case "error":
        return fold("error", s.title, textBlock(s, true), false);
      case "summary":
      case "result":
      case "output":
      case "prompt":
        return sec(s, textBlock(s, MONO.has(s.id)));
      case "summary_missing":
        return sec(s, h("p", { class: "hint" }, s.text));
      case "why":
        return callout({ tone: "accent", body: s.text });
      case "batch":
        return callout({ body: s.text });
      case "hidden":
        return sec(s, callout({ body: s.text }));
      case "progress":
        return progressEl(s);
      case "command":
        return sec(s, h("div", { class: "code" }, s.command, h("br"), h("span", { class: "d" }, s.folder)));
      case "schedule":
        return sec(s, keyValues(rowsOf(s.rows)));
      case "conversation":
        return conversationEl(s, a);
      case "from":
        return fold(
          "from",
          s.title,
          [
            h("p", { class: "pln" }, s.line),
            s.copy ? h("div", { class: "pcp" }, chipOf(s.copy.text, s.copy.value)) : null,
            s.hint ? h("p", { class: "hint" }, s.hint) : null,
            s.acts.length ? h("div", { class: "acts" }, actButtons(s.acts, (act) => void onAct(act), { look: () => ({ kind: "quiet" }) })) : null,
          ],
          true,
        );
      case "attachments":
        return attachmentsSection(s, { words, refused: ctx.refused, offline: ctx.offline });
      case "receipt":
        return fold(
          "receipt",
          s.title,
          [h("p", { class: "pln" }, s.text, " · ", h("span", { class: ["rmk", s.mark.tone] }, s.mark.text)), fold("numbers", s.numbers_label, keyValues(rowsOf(s.numbers)), false)],
          true,
        );
      case "details":
        return fold("details", s.title, keyValues(rowsOf(s.rows)), false);
      default:
        return null;
    }
  }

  function linesEl(lines) {
    return lines.map((l) => h("div", { class: "logl" }, l));
  }

  /** Label and value rows; a copy row's value is a copy chip. */
  function rowsOf(rows) {
    return rows.map((r) => ({ label: r.label, value: r.copy ? chipOf(r.value, r.value) : r.value }));
  }

  /** A copy chip that shows `text` and copies `value` (the resume command's chip shows its start). */
  function chipOf(text, value) {
    return h("span", { class: "cpy" }, h("span", {}, text), h("button", { type: "button", onclick: () => void copy(value, words.acts.copy) }, icon("copy", "s"), words.acts.copy));
  }

  async function copy(text, label) {
    try {
      await globalThis.navigator.clipboard.writeText(text);
    } catch (err) {
      return ctx.refused(label, err);
    }
    announce(BOOT_WORDS.copied);
    ctx.toasts?.show({ text: BOOT_WORDS.copied });
  }

  /** A running command's last lines; new ones wait under the server's "3 new lines" until pressed. */
  function progressEl(s) {
    const waiting = s.new_lines && progress && progress.seq !== s.seq ? progress : null;
    if (!waiting) progress = { lines: s.lines, seq: s.seq };
    const show = () => {
      progress = { lines: s.lines, seq: s.seq };
      draw();
    };
    return sec(s, h("div", { class: "code" }, linesEl((waiting ?? s).lines)), waiting ? marked(button({ label: s.new_lines, size: "sm", icon: "down", onClick: show }), "pnl") : null);
  }

  function conversationEl(s, a) {
    const turns = s.turns.map((t) => h("div", { class: ["turn", t.role] }, h("span", { class: "who" }, t.who), h("div", {}, textBlock(t, false))));
    const earlier = s.earlier ? button({ label: s.earlier.label, kind: "quiet", size: "sm", onClick: () => void onAct(s.earlier) }) : null;
    let box = null;
    if (s.reply) {
      if (!reply) reply = replyBox(s.reply, { taskId: id, onSend: sendReply });
      else reply.update(s.reply);
      box = reply.element;
    } else reply = null;
    return sec(s, turns, s.more ? h("p", { class: "hint" }, s.more) : null, earlier, box, s.note ? h("p", { class: "hint" }, s.note) : null);
  }

  /** Sends the reply; the server's 201 is the new task, which the pane opens. A refusal keeps the text (reply.js). */
  async function sendReply(text) {
    if (ctx.offline?.()) {
      ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
      return false;
    }
    let child;
    try {
      child = await ctx.api.post(`/api/tasks/${encodeURIComponent(id)}/reply`, { text });
    } catch (err) {
      ctx.refused(words.acts.reply, err);
      return false;
    }
    ctx.wrote?.();
    if (child?.task_id) ctx.go(routeHash({ view: ctx.route?.view ?? "agenda", pane: { kind: "task", id: child.task_id } }));
    return true;
  }

  // ── acts ───────────────────────────────────────────────────────────────
  /**
   * One act of the pane by its key and server state: not allowed, its
   * reason; held already, the held words; a question, the server's words
   * first; then the write and one read of the task.
   */
  async function onAct(act, anchor) {
    if (act.key === "copy") return copySection(act);
    if (act.key === "open_job") return ctx.go(routeHash({ view: "jobs", pane: { kind: "job", id: act.job_id } }));
    if (act.key === "open_task") return ctx.go(routeHash({ view: ctx.route?.view ?? "agenda", pane: { kind: "task", id: act.task_id } }));
    const state = act.state;
    if (!state) return;
    if (heldNow()) return;
    if (!state.allowed) return ctx.toasts?.show({ text: state.reason });
    if (ctx.offline?.()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    if (act.key === "reply") return focusReply();
    if (act.key === "later" || act.key === "reschedule") return move(anchor);
    if (act.key === "run_job_now") return post(act.label, `/api/jobs/${encodeURIComponent(act.job_id)}/run-now`);
    const req = ACT_POSTS[act.key];
    if (!req) return;
    const path = `/api/tasks/${encodeURIComponent(id)}/${req.path}`;
    // A Cancel the server undoes is held 5 seconds and sent as "only if it still waits", as on the row.
    if (act.key === "cancel" && state.undo && !state.confirm) return hold({ ...state.undo, send: { method: "POST", path, body: { waiting: true } } }, "cancel");
    if (state.confirm && !(await confirmDialog(state.confirm, { danger: DANGER_ACTS.has(act.key) })).go) return;
    await post(act.label || actLabel(words, act.key), path, req.body);
  }

  /** Sends one write; the task is read again and the list hears it as the page's own. */
  async function post(label, path, payload) {
    try {
      await ctx.api.post(path, payload);
      own++;
      ctx.wrote?.();
    } catch (err) {
      ctx.refused(label, err);
    }
    await load();
  }

  async function copySection(act) {
    let text;
    try {
      text = act.full ? (await fullOf(act.section)).text : sectionText(act.section);
    } catch (err) {
      return ctx.refused(act.label, err);
    }
    if (text !== undefined) await copy(text, act.label);
  }

  /** The text a Copy act copies, as the pane shows it. */
  function sectionText(key) {
    if (key === "title") return answer.head.title;
    const s = answer.sections.find((x) => x.id === key);
    return key === "command" ? s?.command : s?.text;
  }

  function heldNow() {
    const held = store().holds(id);
    if (!held) return false;
    announce(held.kind === "cancel" ? words.held.cancelling : words.held.moving);
    return true;
  }

  function hold(u, kind) {
    const label = kind === "cancel" ? words.acts.cancel : words.acts.move;
    store().hold({ id, kind, line: u.line, kept: u.kept, send: u.send, onRefused: (err) => ctx.refused(label, err) });
  }

  /** The held acts as they change, here or at the row: this task's drawn held or as it is; a sent or refused one read again. */
  const watching = store().watch((e) => {
    if (left || (e.id !== id && e.kind !== "restore")) return;
    if (e.kind === "sent") {
      own++;
      return void load();
    }
    if (e.kind === "refused" || e.kind === "restore") return void load();
    if (answer && !missing && !failure) draw();
  });

  /** Move at the pane's Move button: the row's popover; a choice is held 5 seconds. */
  async function move(anchor) {
    const at = anchor ?? body.querySelector(".acts .btn") ?? body;
    await openMove(at, id, { api: ctx.api, refused: ctx.refused, words, label: words.acts.move }, { onChoose: (choice) => hold(choice, "move"), onAct: () => {}, onClose: () => {} });
  }

  function openMenu(anchor) {
    if (!answer) return;
    if (ctx.offline?.()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    if (heldNow()) return;
    void openRowMenu(anchor, { task_id: id, title: answer.head.title, action_note: answer.action_note }, { api: ctx.api, refused: ctx.refused, words }, { run: menuAct, onClose: () => {} });
  }

  /** One item of the ⋯ menu: the same acts as the buttons. */
  async function menuAct(entry) {
    if (entry.key === "open") return body.querySelector("h2")?.focus({ preventScroll: true });
    if (entry.copy !== undefined) return copy(entry.copy, entry.label);
    return onAct(entry, body.querySelector(".acts .more"));
  }

  function focusReply() {
    reply?.focus();
  }

  /** A key on the pane's task: the first of its action keys the pane has an act for. */
  function keyAct(action) {
    if (!answer) return;
    const acts = Object.fromEntries(answer.acts.map((x) => [x.key, x]));
    if (action === "read") {
      const act = acts.markRead ?? acts.markUnread;
      return act ? void onAct(act) : undefined;
    }
    const key = KEY_ACTS[action].find((k) => acts[k] || answer.action_states?.[k]);
    if (key) void onAct(acts[key] ?? { key, label: actLabel(words, key), state: answer.action_states[key] });
  }

  // ── the frame ──────────────────────────────────────────────────────────
  /** Previous or Next: the neighbour in the list the pane came from, as the server names it. */
  function step(dir) {
    const to = answer?.head?.position?.[dir];
    if (!to) return;
    navFocus = dir;
    ctx.go(routeHash({ view: ctx.route?.view ?? "agenda", pane: { kind: "task", id: to, group } }));
  }

  function close() {
    ctx.go(routeHash({ ...(ctx.route ?? { view: "agenda", query: "" }), pane: null }));
  }

  function setWide(on) {
    const app = root.parentNode;
    if (on) app?.setAttribute?.("data-full", "");
    else app?.removeAttribute?.("data-full");
    wide.setAttribute("aria-pressed", String(on));
  }

  function toggleWide() {
    fullWidth = !fullWidth;
    setWide(fullWidth);
  }

  draw();
  void load();

  return {
    /** A task change from the feed: this task's, or anything (`null`), reads it once; the page's own writes are not news. */
    changed(ids) {
      if (left) return;
      if (ids && !ids.includes(id)) return;
      if (ids && own > 0) {
        own--;
        return;
      }
      void load();
    },
    actions: {
      runNow: () => keyAct("runNow"),
      move: () => keyAct("move"),
      cancel: () => keyAct("cancel"),
      stopSeries: () => keyAct("stopSeries"),
      read: () => keyAct("read"),
      reply: () => (reply ? focusReply() : keyAct("reply")),
      // ⌘↵ in the reply box sends it.
      send: () => reply?.sendIfFocused(),
      // ⌘Z: the last Cancel or Move still held is not sent.
      undo: () => store().undoLast(),
    },
    leave() {
      left = true;
      watching();
      clearTimeout(heldTimer);
      setWide(false);
    },
  };
}
