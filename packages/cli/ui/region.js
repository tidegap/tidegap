// Settings › Grid region (mockup `settings-region`): one answer and one search
// list, both the server's (`answer.region` of GET /api/view/settings).
//
// The answer on top: the region in words and code, its pills, where it came
// from, the server's notes, Details. Under it one control to change it: the
// search field when the region is automatic, else Change…, which opens the
// same search in place. The list is the server's for what was typed
// (`?q=`): typing waits a moment, a newer request cancels the older one and
// a stale answer never replaces a newer one; the page never filters, sorts
// or counts it. A pick shows the item's own "Use …" button; it posts once
// (`POST /api/settings/region`), a refusal shows the server's sentence at the
// field, a stored change toasts the item's `done` sentence and reads the
// answer again (the nav hint follows; the `settings` event does the same in
// every other open page). Locked (the region was given at start, or by the
// key file): Change… stays visible, disabled, with the server's reason.

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS } from "./boot-words.js";
import { actionButton, announce, button, callout, disclosure, h, icon, tag, uid } from "./kit.js";

/** How long typing waits before it asks the server. */
export const SEARCH_WAIT_MS = 250;

/** The states whose control is the search field itself; every other one opens it with Change…. */
const FIELD_STATES = new Set(["automatic", "fallback"]);

const norm = (q) => q.trim();

const shown = (el, on) => (on ? el.removeAttribute("hidden") : el.setAttribute("hidden", ""));

/**
 * Draws the region section into `body`. `state` lives across redraws: what
 * was typed, the list for it, the item picked, a save in flight, a refusal.
 */
export function drawRegion(body, { section: r, item, ctx, state, redraw, reload }) {
  if (!r || r.blocked) {
    body.append(h("h2", {}, item.label), r?.blocked ? callout({ tone: "warn", body: r.blocked }) : h("p", { class: "hint" }, item.aria));
    return null;
  }
  state.query ??= "";
  state.seq ??= 0;
  const fieldMode = FIELD_STATES.has(r.state);
  const why = ctx.offline?.() ? BOOT_WORDS.offline_reason : null;
  const offlineState = why ? { allowed: false, reason: why } : null;
  // The list in view: the server's for what was typed; with nothing typed, the answer's own.
  const search = () => (norm(state.query) && state.search ? state.search : r.search);

  const parts = [];
  parts.push(
    h("div", { class: "rg-a" }, h("b", {}, r.answer), (r.pills ?? []).map((p) => tag(p.text, p.tone))),
    r.line ? h("p", { class: ["hint", "rg-l"] }, r.line) : null,
  );
  for (const n of r.notes ?? []) {
    const link = n.link ? [" ", h("a", { href: n.link.href, target: "_blank", rel: "noopener" }, n.link.label)] : null;
    parts.push(n.tone === "warn" ? callout({ tone: "warn", body: [n.text, link] }) : h("p", { class: ["hint", "rg-n"] }, n.text, link));
  }
  // A folded Details (how to add the key) sits under the notes; a plain one is the line at the end.
  const d = r.details;
  if (d?.folded) {
    const content = [d.text ? h("p", { class: "hint" }, d.text) : null, d.value ? h("code", {}, d.value) : null, d.link ? h("p", {}, h("a", { href: d.link.href, target: "_blank", rel: "noopener" }, d.link.label)) : null];
    parts.push(disclosure({ label: d.label, open: false, content }));
  }

  const change = r.change ? { ...r.change, state: offlineState ?? r.change.state } : null;
  const listId = uid("rl");
  let changeBtn = null;
  if (!fieldMode && change) {
    const acts = [];
    changeBtn = actionButton(change.state, {
      label: change.label,
      onClick: () => {
        state.open = !state.open;
        state.expanded = state.open;
        state.focus = state.open ? "rq" : "rchange";
        redraw();
      },
    });
    const btn = changeBtn.querySelector("button") ?? changeBtn;
    btn.setAttribute("data-k", "rchange");
    if (change.state.allowed) {
      btn.setAttribute("aria-expanded", state.open ? "true" : "false");
      btn.setAttribute("aria-controls", listId);
    }
    acts.push(changeBtn);
    if (r.use_auto) {
      const auto = actionButton(offlineState ?? r.use_auto.state, { label: r.use_auto.label, kind: "quiet", onClick: () => void save(r.use_auto.value, r.use_auto.done) });
      (auto.querySelector("button") ?? auto).setAttribute("data-k", "rauto");
      acts.push(auto);
    }
    parts.push(h("div", { class: ["acts", "rg-acts"] }, acts));
  }

  let listEl = null;
  let pickEl = null;
  let inputEl = null;
  let errEl = null;
  const searchOpen = !why && (fieldMode ? change?.state.allowed : state.open && change?.state.allowed);
  if (searchOpen) parts.push(searchBlock());
  // The search is this state's only control: offline or not allowed, it stays in view, disabled, with the reason.
  else if (fieldMode && change) parts.push(closedField(change.state.reason));
  if (d && !d.folded) parts.push(h("p", { class: "rg-d" }, icon("right", "s"), d.label, " · ", h("code", {}, d.value)));

  body.append(h("h2", {}, r.title), h("div", { class: "rg" }, parts));
  // A redraw that keeps the search where it was: list and pick follow the state.
  state.dom = { update: () => (listEl ? fillList() : undefined) };
  const mine = state.dom;
  if (state.focus) {
    // The first of the keys this draw holds: a stored change can turn the field into Change… or back.
    const el = [state.focus].flat().map((k) => body.querySelector(`[data-k=${k}]`)).find(Boolean);
    state.focus = null;
    el?.focus?.({ preventScroll: true });
  }

  return {
    offline: redraw,
    leave(gone) {
      // A redraw or the route left: the next draw (if any) picks the list up from the state.
      if (state.dom === mine) state.dom = null;
      // The route left: the waiting search and the one in flight go too.
      if (gone) {
        clearTimeout(state.timer);
        state.timer = null;
        state.ctrl?.abort();
      }
    },
  };

  function closedField(reason) {
    const s = search();
    const inputId = uid("rq");
    const whyId = uid("rw");
    const field = h("input", { id: inputId, class: ["inp", "rg-q"], type: "text", disabled: true, placeholder: s.placeholder, "aria-describedby": reason ? whyId : undefined, "data-k": "rq" });
    return h("div", { class: ["fld", "rg-f"] }, h("label", { for: inputId }, s.label), h("span", { class: "rg-in" }, icon("search", "s"), field), reason ? h("span", { class: "why", id: whyId }, reason) : null);
  }

  function searchBlock() {
    const s = search();
    const inputId = uid("rq");
    const errId = uid("re");
    inputEl = h("input", {
      id: inputId,
      class: ["inp", "rg-q"],
      type: "text",
      role: "combobox",
      autocomplete: "off",
      spellcheck: "false",
      maxlength: "64",
      "aria-autocomplete": "list",
      "aria-controls": listId,
      "aria-expanded": "false",
      placeholder: s.placeholder,
      "data-k": "rq",
    });
    inputEl.value = state.query;
    if (state.error) {
      inputEl.setAttribute("aria-invalid", "true");
      inputEl.setAttribute("aria-describedby", errId);
    }
    // The caret goes back to the end of what was typed when a redraw gives the field the focus again.
    if (state.query) inputEl.addEventListener("focus", () => inputEl.setSelectionRange?.(inputEl.value.length, inputEl.value.length), { once: true });
    inputEl.addEventListener("click", () => {
      if (!state.expanded) {
        state.expanded = true;
        fillList();
      }
    });
    inputEl.addEventListener("input", () => {
      state.query = inputEl.value;
      state.chosen = null;
      state.active = null;
      state.error = null;
      state.expanded = true;
      clearTimeout(state.timer);
      state.timer = setTimeout(() => void ask(state.query), SEARCH_WAIT_MS);
    });
    inputEl.addEventListener("keydown", onKey);
    listEl = h("ul", { id: listId, class: ["pop", "rg-list"], role: "listbox", "aria-label": s.label });
    pickEl = h("div", { class: "rg-pick" });
    errEl = h("span", { class: "err", id: errId, role: "alert" });
    fillList();
    return h(
      "div",
      { class: ["fld", "rg-f"] },
      h("label", { for: inputId }, s.label),
      h("span", { class: "rg-in" }, icon("search", "s"), inputEl),
      errEl,
      listEl,
      pickEl,
    );
  }

  /** The options in view: the server's automatic choice first, then its items in its order. */
  function options() {
    const s = search();
    return [s.auto, ...(s.items ?? [])].filter(Boolean);
  }

  function fillList() {
    const s = search();
    const opts = options();
    const open = Boolean(state.expanded);
    if (state.active && !opts.some((o) => o.value === state.active)) state.active = null;
    shown(listEl, open && opts.length > 0);
    inputEl.setAttribute("aria-expanded", open && opts.length ? "true" : "false");
    const ids = new Map();
    listEl.replaceChildren(
      ...opts.map((o) => {
        const id = uid("ro");
        ids.set(o.value, id);
        return h(
          "li",
          {
            id,
            class: ["mi", o.value === state.active && "hl"],
            role: "option",
            "aria-selected": o.value === state.chosen ? "true" : "false",
            "data-value": o.value,
            onmousedown: (e) => e.preventDefault(),
            onclick: () => pick(o),
          },
          o === s.auto ? icon("pin", "s") : o.current ? icon("check", "s") : h("span", {}),
          h("span", { class: "rg-o" }, o.label),
          o.detail ? h("span", { class: "k" }, o.detail) : null,
        );
      }),
    );
    if (state.active && open) inputEl.setAttribute("aria-activedescendant", ids.get(state.active));
    else inputEl.removeAttribute("aria-activedescendant");
    errEl.replaceChildren(...(state.error ? [icon("alert", "s"), state.error] : []));
    shown(errEl, Boolean(state.error));
    const chosen = opts.find((o) => o.value === state.chosen);
    const parts = [];
    if (open && s.no_match) parts.push(h("p", { class: ["hint", "rg-nm"] }, s.no_match));
    if (chosen && !chosen.current) {
      const use = button({ label: chosen.use, kind: "primary", onClick: () => void save(chosen.value, chosen.done), attrs: { "data-k": "ruse", "aria-busy": state.saving ? "true" : undefined } });
      parts.push(h("div", { class: "rg-use" }, use, s.note ? h("span", { class: "hint" }, s.note) : null));
    }
    pickEl.replaceChildren(...parts);
  }

  function pick(o) {
    if (state.chosen === o.value && !o.current) return void save(o.value, o.done);
    state.chosen = o.value;
    state.active = o.value;
    fillList();
  }

  function onKey(e) {
    const opts = options();
    const at = opts.findIndex((o) => o.value === state.active);
    const move = (i) => {
      e.preventDefault();
      if (!opts.length) return;
      state.expanded = true;
      state.active = opts[(i + opts.length) % opts.length].value;
      fillList();
      listEl.querySelector?.(".hl")?.scrollIntoView?.({ block: "nearest" });
    };
    if (e.key === "ArrowDown") move(at < 0 ? 0 : at + 1);
    else if (e.key === "ArrowUp") move(at < 0 ? opts.length - 1 : at - 1);
    else if (e.key === "Home" && state.expanded && state.active) move(0);
    else if (e.key === "End" && state.expanded && state.active) move(opts.length - 1);
    else if (e.key === "Enter") {
      const o = opts[at];
      if (!o) return;
      e.preventDefault();
      pick(o);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (fieldMode) {
        state.expanded = false;
        state.active = null;
        fillList();
        return;
      }
      state.open = false;
      state.expanded = false;
      state.focus = "rchange";
      redraw();
    }
  }

  /** Asks the server's list for `q`; only the newest request's answer is kept. */
  async function ask(q) {
    state.ctrl?.abort();
    const ctrl = new AbortController();
    state.ctrl = ctrl;
    const seq = ++state.seq;
    try {
      const next = await ctx.api.view("settings", norm(q) ? { q: norm(q) } : {}, { signal: ctrl.signal });
      if (seq !== state.seq) return;
      if (next?.region?.search) state.search = next.region.search;
    } catch (err) {
      if (seq !== state.seq || ctrl.signal.aborted) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      state.error = err instanceof ApiError && err.message ? err.message : BOOT_WORDS.network_error;
    }
    const s = search();
    // The server's words for the result: how many match, or none.
    const said = norm(state.query) ? (s.count ?? s.no_match) : null;
    if (said) announce(said);
    state.dom?.update();
  }

  /** Stores `value`: one request at a time; the answer is read again after it. */
  async function save(value, done) {
    if (state.saving || ctx.offline?.()) return;
    state.saving = value;
    state.error = null;
    if (listEl) fillList();
    let ok = false;
    try {
      await ctx.api.post("/api/settings/region", { zone: value });
      ok = true;
    } catch (err) {
      if (err instanceof SessionExpired) {
        state.saving = null;
        return ctx.refused(r.title, err);
      }
      state.error = err instanceof ApiError && err.message ? err.message : BOOT_WORDS.network_error;
    }
    state.saving = null;
    if (ok) {
      clearTimeout(state.timer);
      state.ctrl?.abort();
      state.seq++;
      Object.assign(state, { query: "", search: null, chosen: null, active: null, expanded: false, open: false, focus: ["rchange", "rq"] });
      ctx.toasts?.show({ text: done });
      redraw();
      reload();
      return;
    }
    redraw();
  }
}
