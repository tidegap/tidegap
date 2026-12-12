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
import { hasDraft, replyBox } from "./reply.js";
import { openRowMenu } from "./row-menu.js";
import { ACT_ICONS, ACT_POSTS, DANGER_ACTS, KEY_ACTS, actButtons, actLabel, bandChip, moreButton } from "./row.js";
import { routeHash } from "./shell.js";
import { pageUndo } from "./undo.js";

/** The folds the person opened or closed, by fold id: kept while the page is open (the session). */
const FOLDS = new Map();
/** "Open full width" pressed: the next pane opens full width too, until pressed again. */
let fullWidth = false;
/** The pane's Previous or Next was pressed: the next pane gives the focus back to that button. */
let navFocus = null;
/**
 * The tasks whose reply box is open: opened by Reply (the pane's act, `R`,
 * or the row's Reply), it stays open for that task while the page is open,
 * as its draft does (reply.js). Closed, the pane shows the Reply act only
 * (mockup `task-completed`); open, the box at the end of the conversation
 * (mockup `task-reply`).
 */
const REPLY_OPEN = new Set();
/** The task whose next pane opens with its reply box focused (the row's Reply). */
let replyOnOpen = null;
/** Runs opened from a job's pane, by task id: `{ hash, label }`, where Back and Escape go and what Back says. */
const BACK_TO = new Map();

/** A run opened from the job pane: its task pane's Back (and Escape) returns to `hash`, named `label` (the job's title). */
export function openRunFrom(taskId, back) {
  BACK_TO.set(taskId, back);
}

/**
 * The pane's frame, the same for a task and a job: the back bar (under
 * 720 px), the place in its list with Previous and Next, "Open full width"
 * and Close over the body; the pane is a region named by its heading
 * (`pane-title`). `close()` and `step(dir)` are the pane's; `back` names
 * where Back goes when that is not the view (a run's job). Returns
 * { body, prev, next, position(pos), leave() }.
 */
export function paneFrame(root, words, ctx, { close, step, back: backName }) {
  const backLabel = backName ?? words.nav[ctx.route?.view] ?? words.nav.agenda;
  const back = marked(button({ label: backLabel, kind: "quiet", icon: "left", onClick: close }), "pbk");
  if (words.pane.backTo) back.setAttribute("aria-label", fill(words.pane.backTo, { view: backLabel }));
  const where = h("span", { class: "ppos" });
  const prev = button({ label: words.pane.previous, kind: "quiet", size: "sm", icon: "up", onClick: () => step("previous") });
  const next = button({ label: words.pane.next, kind: "quiet", size: "sm", icon: "down", onClick: () => step("next") });
  const wide = marked(button({ label: words.pane.openFullWidth, kind: "quiet", size: "sm", onClick: () => setWide((fullWidth = !fullWidth)) }), "pfw");
  const closeButton = marked(button({ label: words.acts.close, kind: "quiet", size: "sm", icon: "x", onClick: close }), "pcl");
  const nav = h("span", { class: "pnv" }, prev, next, where);
  nav.hidden = true;
  const bar = h("div", { class: "pnh" }, back, nav, h("span", { class: "sp" }), wide, closeButton);
  const body = h("div", { class: "pnb" });
  root.replaceChildren(bar, body);
  root.setAttribute("role", "region");
  root.setAttribute("aria-labelledby", "pane-title");
  function setWide(on) {
    const app = root.parentNode;
    if (on) app?.setAttribute?.("data-full", "");
    else app?.removeAttribute?.("data-full");
    wide.setAttribute("aria-pressed", String(on));
  }
  setWide(fullWidth);
  return {
    body,
    prev,
    next,
    /** The pane's place in its list ({ text, previous, next }), or null: no Previous and Next. */
    position(pos) {
      nav.hidden = !pos;
      where.replaceChildren(...(pos ? [pos.text] : []));
      for (const [b, to] of [
        [prev, pos?.previous],
        [next, pos?.next],
      ]) {
        if (to) b.removeAttribute("aria-disabled");
        else b.setAttribute("aria-disabled", "true");
      }
    },
    leave() {
      setWide(false);
      root.removeAttribute("role");
      root.removeAttribute("aria-labelledby");
    },
  };
}

/** The row's Reply: the pane of `id`, about to open, opens its reply box with the focus in it. */
export function openReplyOn(id) {
  REPLY_OPEN.add(id);
  replyOnOpen = id;
}

/** The focusable things of the pane's body, for putting the focus back after a redraw. */
const FOCUSABLE = ["button", "summary", "[href]", "textarea", "input", "[tabindex]"].join();

/** The pane's look of an act beyond the row's icons (row.js): the kit button kind, and the icons of the pane's own acts. */
const LOOK = {
  run_job_now: { icon: "play" },
  copy: { icon: "copy" },
  cancel: { kind: "danger", icon: "x" },
  stopSeries: { kind: "danger" },
  markRead: { kind: "quiet" },
  markUnread: { kind: "quiet" },
};
/** Sections drawn above the acts, as the design draws them: what failed, why this hour, who runs it now. */
const LEAD = new Set(["failure", "why", "batch"]);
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
/** The Journal query keys its place reads (a jump or a page cursor moves the list, not the place). */
const JOURNAL_PLACE_KEYS = ["q", "status", "job", "date", "from", "to", "runner", "new"];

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
  let loading = null;
  let again = false;
  /** Copy chips drawn, for their ids. */
  let chips = 0;
  /** Sections read in full with `?full=`, by their `full` key, with the cut text each extends. */
  const fulls = new Map();
  /** The progress lines drawn, kept while "3 new lines" waits to be pressed. */
  let progress = null;
  let reply = null;
  let heldTimer = null;
  /** The first answer opens the task (`open=1`): an unread result is marked read once. */
  let opening = true;
  /** The heading takes the focus at the first draw of an answer. */
  let needFocus = true;
  /** Until when a feed event of this task is this page's own write, already read (5 s after the write). */
  let ownUntil = 0;
  /** A popover of the pane is open (Move, the ⋯ menu): a redraw waits until it closes, so its anchor stays where the focus goes back to. */
  let popovers = 0;
  let drawLater = false;

  /** Opened from a job's runs: Back and Escape go to that job's pane. */
  const backTo = BACK_TO.get(id) ?? null;
  const frame = paneFrame(root, words, ctx, { close, step, back: backTo?.label });
  const { body, prev, next } = frame;

  const undo = pageUndo({ toasts: ctx.toasts, words, send: (req) => ctx.api.post(req.path, req.body) });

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
    const params = {};
    if (opening) params.open = "1";
    if (group) params.group = group;
    // The Journal's place follows its filters: the pane asks with the list's own query.
    if (group === "journal") for (const [k, v] of new URLSearchParams(ctx.route?.query ?? "")) if (JOURNAL_PLACE_KEYS.includes(k)) params[k] = v;
    if (progress) params.since = String(progress.seq);
    let next;
    try {
      next = await taskView(ctx.api, "task", id, params);
    } catch (err) {
      if (left) return;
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
    if (left) return;
    opening = false;
    if (next.marked_read) {
      // Opening marked it read: its event is this page's own, here and in the list, whose row stays where it is.
      ownWrite();
      ctx.opened?.();
    }
    // A result read here leaves the server's "New results" or "Failed": the pane keeps the place it opened with,
    // as the list keeps its row, until the person opens another task.
    if (group && !next.head?.position && answer?.head?.position) next = { ...next, head: { ...next.head, position: answer.head.position } };
    answer = next;
    missing = null;
    failure = null;
    draw();
  }

  // ── drawing ────────────────────────────────────────────────────────────
  function draw() {
    if (left) return;
    if (popovers > 0 && answer) {
      drawLater = true;
      return;
    }
    const top = body.scrollTop ?? 0;
    const kept = focusOf(doc.activeElement);
    drawBar();
    if (missing) body.replaceChildren(missingEl(missing));
    else if (failure) body.replaceChildren(failedEl());
    else if (!answer) body.replaceChildren(loadingBlock({ label: words.loading.loading, lines: [80, 50, 65, 40] }));
    else body.replaceChildren(...paneEls(answer).flat());
    body.scrollTop = top;
    if (needFocus && (answer || missing || failure)) {
      needFocus = false;
      focusFirst();
      if (replyOnOpen === id && answer) {
        replyOnOpen = null;
        reply?.focus();
      }
    } else if (kept) refocus(kept);
  }

  /** Where the focus is in the pane's body, so a redraw (an act, a refetch, a feed event) puts it back; null outside the body. */
  function focusOf(el) {
    if (!el || !body.contains(el)) return null;
    if (reply?.element.contains(el)) return { reply: el, start: el.selectionStart, end: el.selectionEnd };
    const all = [...body.querySelectorAll(FOCUSABLE)];
    return { section: el.closest?.("[data-section]")?.getAttribute("data-section") ?? null, text: el.textContent, index: all.indexOf(el) };
  }

  /** The focus back on the same control: the reply field with its caret, else the same words in the same section, else the same place, else the heading. */
  function refocus(kept) {
    if (kept.reply) {
      if (!kept.reply.isConnected) return;
      kept.reply.focus({ preventScroll: true });
      if (typeof kept.start === "number") kept.reply.setSelectionRange?.(kept.start, kept.end);
      return;
    }
    const all = [...body.querySelectorAll(FOCUSABLE)];
    const same = all.find((x) => x.textContent === kept.text && (x.closest?.("[data-section]")?.getAttribute("data-section") ?? null) === kept.section);
    const to = same ?? all[kept.index] ?? body.querySelector("h2");
    to?.focus({ preventScroll: true });
  }

  /** The first draw of a pane: focus on its heading, or on the Previous or Next just pressed; never taken from a list row (j and k). */
  function focusFirst() {
    const active = doc.activeElement;
    const pressed = navFocus === "previous" ? prev : navFocus === "next" ? next : null;
    navFocus = null;
    if (pressed && pressed.getAttribute("aria-disabled") !== "true") {
      // The focus stays on Previous or Next: the new task's title is said.
      if (answer) announce(answer.head.title);
      return pressed.focus({ preventScroll: true });
    }
    if (!active || active === root || active === doc.body || !doc.body.contains(active) || root.contains(active)) body.querySelector("h2")?.focus({ preventScroll: true });
  }

  function drawBar() {
    frame.position(answer?.head?.position ?? null);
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
    const held = undo.holds(id);
    const look = STATE_LOOK[a.status] ?? {};
    const state = tag(a.head.state, look.tone);
    if (look.spin) state.prepend(h("span", { class: "spin" }));
    if (look.icon) state.prepend(icon(look.icon, "s"));
    const title = h("h2", { tabindex: "-1", id: "pane-title", class: held?.kind === "cancel" && "del" }, a.head.title);
    const meta = h("div", { class: "meta" }, state, headParts(a.head));
    const lead = a.sections.filter((s) => LEAD.has(s.id));
    const rest = a.sections.filter((s) => !LEAD.has(s.id));
    return [title, meta, ...lead.map((s) => sectionEl(s, a)), a.action_note ? callout({ body: a.action_note }) : null, actsEl(a, held), ...rest.map((s) => sectionEl(s, a))].filter(Boolean);
  }

  /** The head's line as the server gives it in parts: words, the band of the hour, the receipt's mark. */
  function headParts(head) {
    const parts = head.parts ?? (head.line ? [{ text: head.line }] : []);
    return parts.map((p) => (p.band ? bandChip(p.band) : p.mark ? h("span", { class: ["rmk", p.mark.tone] }, p.mark.text) : h("span", { class: "hp" }, p.text)));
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
    const look = LOOK[act.key] ?? {};
    const primary = act.key === "retry" && act.state?.allowed && !act.state.confirm;
    return { kind: primary ? "primary" : (look.kind ?? "secondary"), icon: look.icon ?? ACT_ICONS[act.key] };
  }

  function countWords(deadline) {
    return fill(words.held.undoIn, { n: Math.max(0, Math.ceil((deadline - Date.now()) / 1000)) });
  }

  function sec(s, ...content) {
    const head = s.title ? h("h3", {}, s.title) : null;
    // A section's own Copy act (the prompt's); the From section's `copy` is its chip, drawn in the section.
    const copyIt = s.copy?.key === "copy" ? marked(button({ label: s.copy.label, kind: "quiet", size: "sm", icon: "copy", onClick: () => void onAct(s.copy) }), "pcs") : null;
    return h("section", { class: "sec", "data-section": s.id }, copyIt ? h("div", { class: "sh" }, head, copyIt) : head, content);
  }

  /** A fold: open or closed as the person left it this session, else as the section starts. */
  function fold(key, title, content, open) {
    const d = h("details", { class: ["sec", "fold", "disc"], "data-section": key, open: FOLDS.get(key) ?? open }, h("summary", {}, icon("right", "s"), h("h3", {}, title)), h("div", { class: "dc" }, content));
    d.addEventListener("toggle", () => FOLDS.set(key, isOpen(d)));
    return d;
  }

  /** A text of the task as text: the server's cut with its "Show all N lines", or the full text once read. */
  function textBlock(block, mono) {
    const cached = block.more ? fulls.get(block.more.full) : null;
    // A full text read for an earlier answer (a retry failed again with another message) is not this one's.
    const full = cached && cached.of === block.text ? cached.value : null;
    const shown = full ?? block;
    const el = h("div", { class: mono ? "code" : "res", tabindex: full ? "-1" : null }, shown.text);
    if (full) return [el, full.more ? h("p", { class: "hint" }, full.more.label) : null];
    const more = block.more ? marked(button({ label: block.more.label, kind: "quiet", size: "sm", onClick: () => void expand(block) }), "pmo") : null;
    return [el, more];
  }

  /** "Show all N lines": the rest read with `?full=`; the reading place stays and the focus goes to the text that grew. */
  async function expand(block) {
    try {
      await fullOf(block.more.full, block.text);
    } catch (err) {
      if (left) return;
      return ctx.refused(words.acts.showMore, err);
    }
    if (left) return;
    draw();
    const grown = [...body.querySelectorAll(".res[tabindex], .code[tabindex]")].find((el) => el.textContent?.startsWith(block.text));
    grown?.focus({ preventScroll: true });
  }

  /** The whole text of a section cut short, read once for the cut `of` it extends. */
  async function fullOf(key, of) {
    const cached = fulls.get(key);
    if (cached && cached.of === of) return cached.value;
    const value = await taskView(ctx.api, "task", id, { full: key });
    fulls.set(key, { of, value });
    return value;
  }

  function sectionEl(s, a) {
    switch (s.id) {
      case "failure":
        return h(
          "div",
          { class: ["call", "f", "pfl"] },
          h("b", {}, s.sentence),
          s.body ?? null,
          s.copy ? h("div", { class: "pcp" }, s.copy.lead ? h("span", {}, s.copy.lead) : null, chipOf(s.copy.value, s.copy.value)) : null,
        );
      case "attempts":
        return sec(s, linesEl(s.lines));
      case "history":
        return fold("history", s.title, linesEl(s.lines), false);
      case "error":
        return fold("error", s.title, textBlock(s, true), false);
      case "summary":
      case "result":
      case "output":
      case "prompt":
        return sec(s, textBlock(s, MONO.has(s.id)));
      case "summary_missing":
      case "unreadable":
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
      {
        // The command and its folder in one box (mockup `task-failed-command`); a long command shows the server's cut.
        const [code, more] = textBlock({ text: s.command, more: s.more ?? null }, true);
        code.append(h("br"), h("span", { class: "d" }, s.folder));
        return sec(s, code, more);
      }
      case "schedule":
        return sec(s, keyValues(rowsOf(s.rows)));
      case "conversation":
        return conversationEl(s, a);
      case "from":
        return sec(
          s,
          h("p", { class: "pln" }, s.line),
          s.copy ? h("div", { class: "pcp" }, chipOf(s.copy.text, s.copy.value)) : null,
          s.hint ? h("p", { class: "hint" }, s.hint) : null,
          s.acts.length ? h("div", { class: "acts" }, actButtons(s.acts, (act) => void onAct(act), { look: () => ({ kind: "quiet" }) })) : null,
        );
      case "attachments":
        return attachmentsSection(s, { refused: ctx.refused, offline: ctx.offline });
      case "receipt":
        return sec(s, h("p", { class: "pln" }, s.text, " · ", h("span", { class: ["rmk", s.mark.tone] }, s.mark.text)), fold("numbers", s.numbers_label, keyValues(rowsOf(s.numbers)), false));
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
    const shown = h("span", {}, text);
    const id = `cpy-${++chips}`;
    shown.setAttribute("id", id);
    return h("span", { class: "cpy" }, shown, h("button", { type: "button", "aria-describedby": id, onclick: () => void copy(value, words.acts.copy) }, icon("copy", "s"), words.acts.copy));
  }

  async function copy(text, label) {
    try {
      await globalThis.navigator.clipboard.writeText(text);
    } catch (err) {
      return ctx.refused(label, err);
    }
    // The toast is said in the page's live region: no second announcement.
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
    if (s.reply && (REPLY_OPEN.has(id) || hasDraft(id))) {
      if (!reply) reply = replyBox(s.reply, { taskId: id, onSend: (text) => sendReply(text, s.reply.sent) });
      else reply.update(s.reply);
      box = reply.element;
    } else reply = null;
    return sec(s, turns, s.more ? h("p", { class: "hint" }, s.more) : null, earlier, box, s.note ? h("p", { class: "hint" }, s.note) : null);
  }

  /** Sends the reply; the server's 201 is the new task, which the pane opens. A refusal keeps the text (reply.js). */
  async function sendReply(text, sent) {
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
    if (sent) ctx.toasts?.show({ text: sent });
    // The new task opens here, unless the person moved on meanwhile.
    if (!left && child?.task_id) ctx.go(routeHash({ ...(ctx.route ?? { view: "agenda", query: "" }), pane: { kind: "task", id: child.task_id } }));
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
    if (act.key === "open_task") return ctx.go(routeHash({ ...(ctx.route ?? { view: "agenda", query: "" }), pane: { kind: "task", id: act.task_id } }));
    const state = act.state;
    if (!state) return;
    if (heldNow()) return;
    if (!state.allowed) return ctx.toasts?.show({ text: state.reason });
    if (ctx.offline?.()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    if (act.key === "reply") return openReply();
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

  /** Reply: the box at the end of the conversation opens (it stays open for this task) with the focus in it. */
  function openReply() {
    REPLY_OPEN.add(id);
    if (!reply) draw();
    reply?.focus();
  }

  /** A write of this page on this task: its feed event within 5 s is not news (the task is read after the write anyway). */
  function ownWrite() {
    ownUntil = Date.now() + 5000;
  }

  /** Sends one write; the task is read again and the list hears it as the page's own. */
  async function post(label, path, payload) {
    try {
      await ctx.api.post(path, payload);
      ownWrite();
      ctx.wrote?.();
    } catch (err) {
      ctx.refused(label, err);
    }
    await load();
  }

  async function copySection(act) {
    let text;
    try {
      text = act.full ? (await fullOf(act.section, sectionText(act.section))).text : sectionText(act.section);
    } catch (err) {
      if (left) return;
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
    const held = undo.holds(id);
    if (!held) return false;
    announce(held.kind === "cancel" ? words.held.cancelling : words.held.moving);
    return true;
  }

  function hold(u, kind) {
    const label = kind === "cancel" ? words.acts.cancel : words.acts.move;
    undo.hold({ id, kind, line: u.line, kept: u.kept, send: u.send, onRefused: (err) => ctx.refused(label, err) });
  }

  /** The held acts as they change, here or at the row: this task's drawn held or as it is; a sent or refused one read again. */
  const watching = undo.watch((e) => {
    if (left || (e.id !== id && e.kind !== "restore")) return;
    if (e.kind === "sent") {
      ownWrite();
      return void load();
    }
    if (e.kind === "refused" || e.kind === "restore") return void load();
    if (answer && !missing && !failure) draw();
  });

  /** Move at the pane's Move button: the row's popover; a choice is held 5 seconds. */
  async function move(anchor) {
    const at = anchor ?? body.querySelector(".acts .btn") ?? body;
    popovers++;
    // Every way the popover ends (a choice, Escape, a failed read) calls its onClose once.
    await openMove(at, id, { api: ctx.api, refused: ctx.refused, words, label: words.acts.move }, { onChoose: (choice) => hold(choice, "move"), onAct: () => {}, onClose: popoverClosed });
  }

  function openMenu(anchor) {
    if (!answer) return;
    if (ctx.offline?.()) return ctx.toasts?.show({ text: BOOT_WORDS.offline_reason });
    if (heldNow()) return;
    popovers++;
    void openRowMenu(anchor, { task_id: id, title: answer.head.title, action_note: answer.action_note }, { api: ctx.api, refused: ctx.refused, words }, { run: menuAct, onClose: popoverClosed });
  }

  /** A popover closed (once per opening): the redraw it held waits for the focus to come back to its anchor, then runs. */
  function popoverClosed() {
    if (popovers === 0) return;
    popovers--;
    queueMicrotask(() => {
      if (popovers > 0 || !drawLater) return;
      drawLater = false;
      draw();
    });
  }

  async function menuAct(entry) {
    if (entry.key === "open") return body.querySelector("h2")?.focus({ preventScroll: true });
    if (entry.copy !== undefined) return copy(entry.copy, entry.label);
    return onAct(entry, body.querySelector(".acts .more"));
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
    ctx.go(routeHash({ ...(ctx.route ?? { view: "agenda", query: "" }), pane: { kind: "task", id: to, group } }));
  }

  function close() {
    if (backTo) return ctx.go(backTo.hash);
    ctx.go(routeHash({ ...(ctx.route ?? { view: "agenda", query: "" }), pane: null }));
  }

  draw();
  void load();

  return {
    /** A task change from the feed: this task's, or anything (`null`), reads it once; the page's own writes are not news. */
    changed(ids) {
      if (left) return;
      if (ids && !ids.includes(id)) return;
      if (ids && Date.now() < ownUntil) {
        ownUntil = 0;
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
      reply: () => (reply ? reply.focus() : keyAct("reply")),
      send: () => reply?.sendIfFocused(),
      undo: () => undo.undoLast(),
      ...(backTo ? { close } : {}),
    },
    /** The link was lost or is back: the acts draw grey with the reason, or as they are. */
    offline() {
      if (answer && !missing && !failure) draw();
    },
    leave() {
      left = true;
      navFocus = null;
      if (replyOnOpen === id) replyOnOpen = null;
      watching();
      clearTimeout(heldTimer);
      BACK_TO.delete(id);
      frame.leave();
    },
  };
}
