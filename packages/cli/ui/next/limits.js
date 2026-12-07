// Settings › Run limits (mockup `settings-limits`): the server's table of
// runners against the four limits (`answer.limits` of GET /api/view/settings).
//
// Each cell shows the server's value and, under it, where it comes from; a
// limit that does not apply is the server's dash and words, not a button.
// A cell that applies is the button: it opens a small editor at the cell
// with the server's title, draft, hint, No limit, Use default, Cancel and
// Save. Save sends what was typed (`POST /api/view/limits`, the cell's
// `editor.write` plus `value`); the page parses nothing. No limit shows the
// server's warning first and saves only on its own button. A refusal shows
// the server's sentence under the field and keeps what was typed; a press
// while a save is in flight sends nothing. A stored change toasts the
// server's sentence and draws the answer it sent back; the answer is read
// again for the nav hint. Each cell saves by itself, so the section has no
// leave-guard. In a narrow column the table is one card per runner (CSS).

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS } from "./boot-words.js";
import { actionButton, button, callout, h, icon, input, openPopover, uid } from "./kit.js";

/**
 * Draws the section into `body`. `state` lives across redraws: the cell
 * being edited (`edit`: row key, setting, what was typed, the mode, a
 * refusal, a save in flight) and the popover open for it.
 */
export function drawLimits(body, { section: l, item, ctx, state, redraw, reload }) {
  if (!l || l.blocked) {
    body.append(h("h2", {}, item.label), l?.blocked ? callout({ tone: "warn", body: l.blocked }) : h("p", { class: "hint" }, item.aria));
    return null;
  }
  const columns = l.columns ?? [];
  const rows = l.rows ?? [];
  const keyOf = (view, ri, ci) => `l${view}-${ri}-${ci}`;
  const editing = (row, cell) => state.edit && state.edit.row === row.key && state.edit.setting === cell.setting;
  const editable = (cell) => cell.applies && cell.editable !== false;

  /** The cell as the button that opens its editor; in a card the source follows the value on the line. */
  function cellButton(view, row, ri, cell, ci) {
    const attrs = { type: "button", class: ["cell", editing(row, cell) && "on", cell.tone === "accent" && "set"], "data-k": keyOf(view, ri, ci), onclick: () => open(row, cell, view) };
    if (view === "c") return [h("button", attrs, cell.value), " · ", cell.source];
    return h("button", attrs, h("span", { class: "cv" }, cell.value), h("small", {}, cell.source));
  }

  /** A cell that opens nothing: the server's dash and "does not apply", or a value it marks not editable. */
  function cellText(cell) {
    return h("div", { class: ["cell", !cell.applies && "na"] }, h("span", { class: "cv" }, cell.value), h("small", {}, cell.source));
  }

  const table = h(
    "table",
    { class: "lm-t" },
    h("thead", {}, h("tr", {}, l.runner_column ? h("th", { scope: "col" }, l.runner_column) : h("td", {}), columns.map((c) => h("th", { scope: "col" }, c.label)))),
    h(
      "tbody",
      {},
      rows.map((row, ri) =>
        h(
          "tr",
          {},
          h("th", { scope: "row" }, row.label),
          (row.cells ?? []).map((cell, ci) => h("td", {}, editable(cell) ? cellButton("t", row, ri, cell, ci) : cellText(cell))),
        ),
      ),
    ),
  );

  // Narrow: one card per runner, only the limits that apply to it.
  const cards = h(
    "div",
    { class: "lm-c" },
    rows.map((row, ri) =>
      h(
        "div",
        { class: "lm-k" },
        h("b", {}, row.label),
        h(
          "dl",
          { class: "kv" },
          (row.cells ?? []).map((cell, ci) => (cell.applies ? [h("dt", {}, columns[ci]?.label), h("dd", {}, editable(cell) ? cellButton("c", row, ri, cell, ci) : [cell.value, " · ", cell.source])] : null)),
        ),
      ),
    ),
  );

  body.append(
    h("h2", {}, l.title),
    l.intro ? h("p", { class: "hint" }, l.intro) : null,
    h("div", { class: "lm" }, table, cards),
    ...(l.ignored ?? []).map((line) => h("p", { class: ["hint", "lm-ig"] }, line)),
  );

  // The editor stays open across a redraw (an event read the answer again): at the same cell, with what was typed.
  if (state.edit) {
    const at = find(state.edit.row, state.edit.setting);
    const anchor = at && body.querySelector(`[data-k=${keyOf(state.edit.view, at.ri, at.ci)}]`);
    if (anchor) showEditor(anchor, at.cell);
    else state.edit = null;
  } else if (state.focus) {
    // After a save: back to the cell that was edited, wherever the new answer put it.
    const at = find(state.focus.row, state.focus.setting);
    if (at) body.querySelector(`[data-k=${keyOf(state.focus.view, at.ri, at.ci)}]`)?.focus?.({ preventScroll: true });
    state.focus = null;
  }

  return {
    offline: redraw,
    leave() {
      // A redraw or the route left: the popover goes with the cells; `state.edit` keeps what was typed.
      const pop = state.pop;
      state.pop = null;
      pop?.close(false);
    },
  };

  function find(rowKey, setting) {
    const ri = rows.findIndex((r) => r.key === rowKey);
    const ci = ri < 0 ? -1 : (rows[ri].cells ?? []).findIndex((c) => c.applies && c.setting === setting);
    return ci < 0 ? null : { ri, ci, cell: rows[ri].cells[ci] };
  }

  function open(row, cell, view) {
    state.edit = { row: row.key, setting: cell.setting, view, text: cell.editor?.draft ?? "", mode: "field", error: null, saving: false };
    redraw();
  }

  function showEditor(anchor, cell) {
    const ed = cell.editor ?? {};
    const edit = state.edit;
    anchor.classList.add("on");
    const win = anchor.ownerDocument?.defaultView ?? globalThis;
    const pop = openPopover(anchor, editorContent(), {
      label: ed.title,
      onClose: () => {
        anchor.classList.remove("on");
        win.removeEventListener?.("scroll", follow, true);
        win.removeEventListener?.("resize", follow);
        // Escape, Cancel or a press outside: the editor is done. A redraw keeps `state.edit`.
        if (state.pop === pop) {
          state.pop = null;
          state.edit = null;
        }
      },
    });
    pop.element.classList.add("lm-ed");
    state.pop = pop;
    fit();
    // The editor stays at its cell while the page scrolls or the window changes size.
    win.addEventListener?.("scroll", follow, true);
    win.addEventListener?.("resize", follow);
    focusIn();

    function follow(e) {
      if (!pop.element.contains(e?.target)) pop.place();
    }

    /**
     * Under its cell, as the mockup. With no room under it (a low cell, a narrow
     * window) the cell scrolls up as far as that needs and stays in view; where
     * the page cannot scroll that far, the editor goes above or over the cell.
     */
    function fit() {
      pop.place();
      if (pop.element.getAttribute("data-side") === "below") return;
      const box = scroller(anchor);
      if (!box) return;
      const a = anchor.getBoundingClientRect();
      const top = box === box.ownerDocument.scrollingElement ? 0 : box.getBoundingClientRect().top;
      const short = a.bottom + POP_ROOM + pop.element.offsetHeight - win.innerHeight;
      box.scrollBy?.(0, Math.min(Math.ceil(short) + 1, a.top - top));
      pop.place();
    }

    function paint() {
      pop.element.replaceChildren(editorContent());
      fit();
    }

    function focusIn() {
      const el = pop.element.querySelector(edit.mode === "nolimit" ? "[data-k=lsave]" : "[data-k=lin]");
      el?.focus?.();
      if (edit.mode !== "nolimit") el?.setSelectionRange?.(el.value.length, el.value.length);
    }

    function editorContent() {
      const why = ctx.offline?.() ? BOOT_WORDS.offline_reason : null;
      const offline = why ? { allowed: false, reason: why } : null;
      const errId = uid("le");
      const hintId = uid("lh");
      const parts = [h("div", { class: "mh" }, ed.title)];
      const acts = [];
      if (edit.mode === "nolimit") {
        parts.push(input({ value: ed.no_limit.label, readOnly: true, attrs: { "aria-label": ed.title } }));
        parts.push(callout({ tone: "warn", body: ed.no_limit.warning }));
        acts.push(h("span", { class: "sp" }));
        acts.push(button({ label: ed.cancel, kind: "quiet", size: "sm", onClick: () => mode("field") }));
        // The value to send is the server's (`no_limit.value`); the page invents none.
        acts.push(saveButton(ed.no_limit.save, ed.no_limit.value, offline));
      } else {
        const field = input({ value: edit.text, attrs: { type: "text", autocomplete: "off", spellcheck: "false", maxlength: "32", "data-k": "lin", "aria-label": ed.title } });
        field.setAttribute("aria-describedby", [edit.error && errId, ed.hint && hintId].filter(Boolean).join(" "));
        if (edit.error) field.setAttribute("aria-invalid", "true");
        field.addEventListener("input", () => {
          edit.text = field.value;
          if (edit.error) {
            edit.error = null;
            paint();
            focusIn();
          }
        });
        field.addEventListener("keydown", (e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          // A refused value stays refused until it is changed, as the disabled Save says.
          if (!edit.error) void save(edit.text);
        });
        parts.push(field);
        if (edit.error) parts.push(h("span", { class: "err", id: errId, role: "alert" }, icon("alert", "s"), edit.error));
        if (ed.hint) parts.push(h("span", { class: "hint", id: hintId }, ed.hint));
        if (ed.no_limit?.value) acts.push(actionButton(offline ?? { allowed: true }, { label: ed.no_limit.label, size: "sm", onClick: () => mode("nolimit") }));
        if (ed.use_default) acts.push(actionButton(offline ?? ed.use_default.state, { label: ed.use_default.label, size: "sm", onClick: () => void save(null) }));
        acts.push(h("span", { class: "sp" }));
        acts.push(button({ label: ed.cancel, kind: "quiet", size: "sm", onClick: () => pop.close(true) }));
        acts.push(saveButton(ed.save, null, offline, edit.error ? errId : null));
      }
      parts.push(h("div", { class: "lm-a" }, acts));
      return h("div", { class: "lm-e" }, parts);
    }

    function saveButton(label, value, offline, refusedBy) {
      if (offline) return actionButton(offline, { label, kind: "primary", size: "sm" });
      // A refused value stays refused until it is changed.
      const attrs = { "data-k": "lsave", "aria-busy": edit.saving ? "true" : undefined };
      if (refusedBy) Object.assign(attrs, { disabled: true, "aria-describedby": refusedBy });
      return button({ label, kind: "primary", size: "sm", attrs, onClick: () => void save(value === null ? edit.text : value) });
    }

    function mode(next) {
      edit.mode = next;
      edit.error = null;
      paint();
      focusIn();
    }

    /** Sends one value: one request at a time; the answer is the new section. */
    async function save(value) {
      if (edit.saving || ctx.offline?.()) return;
      edit.saving = true;
      paint();
      let res = null;
      try {
        res = await ctx.api.post("/api/view/limits", { ...ed.write, value });
      } catch (err) {
        edit.saving = false;
        if (err instanceof SessionExpired) return ctx.refused(ed.title, err);
        edit.error = err instanceof ApiError && err.message ? err.message : BOOT_WORDS.network_error;
        edit.mode = "field";
        if (state.edit !== edit) return;
        if (state.pop === pop) {
          paint();
          focusIn();
        } else redraw();
        return;
      }
      if (state.edit === edit) state.edit = null;
      // The answer is the new section: drawn at once; the view is read again for the nav hint.
      if (res?.limits) Object.assign(l, res.limits);
      state.focus = { row: edit.row, setting: edit.setting, view: edit.view };
      if (state.pop === pop) {
        state.pop = null;
        pop.close(false);
      }
      ctx.toasts?.show({ text: res?.done ?? ed.done });
      redraw();
      reload();
    }
  }
}

/** The room a popover keeps under its anchor and above the window's foot (placePopover's gap and margin). */
const POP_ROOM = 4 + 8;

/** The nearest box that scrolls `el` up and down: an ancestor with room to scroll, else the page. */
function scroller(el) {
  const doc = el.ownerDocument;
  const view = doc?.defaultView;
  for (let p = el.parentElement; p && view?.getComputedStyle; p = p.parentElement) {
    if (p.scrollHeight > p.clientHeight && /auto|scroll/.test(view.getComputedStyle(p).overflowY)) return p;
  }
  return doc?.scrollingElement ?? null;
}
