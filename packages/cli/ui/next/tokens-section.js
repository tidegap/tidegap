// Settings › Browser extension (mockup `apps`): the access tokens in the
// server's order, each with its name, kind, when it was added and last used,
// and Revoke… (asks first with the server's words); a revoked token stays
// listed, grey. "Connect the browser extension" makes a new token: its name,
// then Create access token (one request per press; a refused name shows the
// server's sentence at the field). The new token is shown once, beside the
// list, with Copy and the server's steps; Done drops it.
//
// The section reads `GET /api/view/tokens` itself (the settings answer has no
// part for it), again whenever the frame reads the settings answer again and
// after each write; each answer carries the section's nav item. In the Mac
// window the server sends no name field and Create and Revoke grey, its
// reason drawn once under Create; the page never asks which window it is in.
//
// The new token lives only in its box (a read-only text field's value): no
// variable, closure, route, history state, log, toast or error text holds
// it. It stays through every read of the list; Done, a route that leaves and
// a section switch empty the box and drop the card. While a token is shown or
// a name typed, unsaved() keeps the browser's own leave prompt; a typed name
// also asks the server's discard question before an in-page route leaves
// (the router's leave-guard, as the Notifications cards).

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS } from "./boot-words.js";
import { actionButton, announce, button, callout, confirmDialog, errorCard, field, h, icon, loadingBlock, spinner, tag, uid } from "./kit.js";

/** The kind's mark. */
const MARK = { extension: "plug", macos: "pc" };

/** A data-k name from a token id: letters, digits and hyphens only. */
const key = (...parts) => parts.join("-").replace(/[^a-z0-9-]/gi, "-");

/** Hidden until it has something to say. */
const hide = (el) => ((el.hidden = true), el);

export function drawTokens(body, { item, words, ctx, state, redraw, nav }) {
  const doc = body.ownerDocument ?? globalThis.document;
  // The first draw and every new settings answer: the tokens again.
  if (state.item !== item) {
    state.item = item;
    void load();
  }

  const offline = () => Boolean(ctx.offline?.());
  const offState = { allowed: false, reason: BOOT_WORDS.offline_reason };
  /** The state an act shows now: the server's, or disabled with the offline reason. */
  const live = (st) => (st && offline() ? offState : st);

  const a = state.answer;
  if (!a) {
    body.append(
      state.failure
        ? errorCard({
            title: words.loading.failed.settings,
            body: state.failure === "error" ? words.loading.answeredError : words.loading.noAnswer,
            actions: [button({ label: words.loading.retry, icon: "retry", onClick: () => void load(), attrs: { "data-k": "retry" } })],
          })
        : loadingBlock({ label: words.loading.loading, lines: [40, 70, 45, 60] }),
    );
    return handle();
  }

  const tokens = a.tokens ?? [];
  // The Mac window's one reason for Create and Revoke: drawn once above the list, every grey control points at it.
  const whyId = uid("why");
  /** Whether a grey control shows the answer's shared reason (not the offline one). */
  const sharedWhy = (st, raw, reasonWith) => Boolean(a.browser_only && st && !st.allowed && st === raw && reasonWith === "browser_only");
  const main = h(
    "div",
    { class: "nt-main" },
    h("h2", {}, a.title),
    a.intro ? h("p", { class: "hint" }, a.intro) : null,
    h(
      "div",
      { class: ["card", "tk-list"] },
      a.error ? callout({ tone: "failed", body: a.error }) : null,
      a.browser_only ? h("p", { class: ["why", "tk-why"], id: whyId }, a.browser_only) : null,
      tokens.length ? h("div", { class: "tk-rows" }, tokens.map(rowOf)) : a.empty ? h("p", { class: ["hint", "tk-empty"] }, a.empty) : null,
      a.connect ? connectBlock(a.connect) : null,
    ),
  );
  body.classList.add("nt", "tk");
  body.append(h("div", { class: "nt-wrap" }, main, state.created?.el ?? null));

  if (state.focus) {
    const want = state.focus;
    state.focus = null;
    const el = want === "created" ? state.created?.box : body.querySelector(`[data-k=${want}]`);
    el?.focus?.({ preventScroll: want !== "created" });
    if (want === "created") el?.select?.();
  }
  return handle();

  // ── reading ────────────────────────────────────────────────────────────
  /** The list again; a shown token stays. */
  async function load() {
    if (state.loading) {
      state.again = true;
      return;
    }
    state.loading = true;
    try {
      const next = await ctx.api.view("tokens");
      if (state.gone) return;
      state.answer = next;
      state.failure = null;
      nav?.(next.nav);
    } catch (err) {
      if (state.gone) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      if (state.answer) ctx.toasts?.show({ text: BOOT_WORDS.refresh_failed, tone: "error" });
      else state.failure = err instanceof ApiError ? "error" : "unreachable";
    } finally {
      state.loading = false;
    }
    if (state.gone) return;
    if (state.again) {
      state.again = false;
      return load();
    }
    redraw();
  }

  // ── the list ───────────────────────────────────────────────────────────
  function rowOf(t) {
    const revoked = t.state === "revoked";
    const nameEl = h("div", { class: "nm" }, t.name, t.state_label ? [" ", tag(t.state_label)] : null);
    const parts = [nameEl, t.line ? h("div", { class: "hint" }, t.line) : null];
    let act = null;
    if (t.revoke) {
      const k = key("rv", t.id);
      const st = live(t.revoke.state);
      // The server's reason is drawn once above the list: this grey button points at it.
      const out = sharedWhy(st, t.revoke.state, t.revoke.reason_with)
        ? button({ label: t.revoke.label, kind: "danger", size: "sm", attrs: { "aria-disabled": "true", "aria-describedby": whyId } })
        : actionButton(st, { label: t.revoke.label, kind: "danger", size: "sm", onClick: () => void revoke(t, k) });
      const btn = out?.tagName?.toLowerCase() === "button" ? out : out?.querySelector?.("button");
      btn?.setAttribute("data-k", k);
      if (state.busy === k) btn?.setAttribute("aria-busy", "true");
      // A grey Revoke with its own reason: the reason under the line, the button in its column.
      const why = out?.querySelector?.(".why");
      if (why) parts.push(why);
      act = btn;
    }
    return h(
      "div",
      { class: ["chrow", revoked && "rvk"], "data-row": key(t.id) },
      h("span", { class: "chic", "aria-hidden": "true" }, icon(MARK[t.kind] ?? "plug", "s")),
      h("div", { class: "nt-b" }, parts),
      h("div", { class: "ac" }, act),
    );
  }

  /** Revoke…: the server's question (Keep / Revoke), then one request, its words, and the list again. */
  async function revoke(t, k) {
    const st = t.revoke.state;
    if (offline() || state.busy || !st?.allowed) return;
    if (st.confirm) {
      const { go } = await confirmDialog(st.confirm, { danger: true, root: doc.body });
      if (!go || state.gone) return;
    }
    state.busy = k;
    redraw();
    let ok = false;
    try {
      await ctx.api.post(t.revoke.path);
      ok = true;
      if (t.revoke.done) ctx.toasts?.show({ text: t.revoke.done });
    } catch (err) {
      ctx.refused(t.revoke.label, err);
    }
    state.busy = null;
    if (state.gone) return;
    // The row leaves: the focus goes to the next live token's Revoke, else the one before, else the name field.
    const liveRows = (state.answer?.tokens ?? []).filter((x) => x.revoke);
    const at = liveRows.findIndex((x) => x.id === t.id);
    const next = ok ? (liveRows[at + 1] ?? liveRows[at - 1]) : t;
    state.focus = next ? key("rv", next.id) : "tk-name";
    await load();
  }

  // ── connecting a new one ───────────────────────────────────────────────
  function connectBlock(c) {
    const create = c.create;
    const st = live(create?.state);
    const n = c.name;
    let fieldEl = null;
    if (n) {
      const inp = h("input", {
        type: "text",
        class: "inp",
        name: "name",
        autocomplete: "off",
        spellcheck: "false",
        maxlength: n.max ?? undefined,
        placeholder: n.placeholder ?? undefined,
        "data-k": "tk-name",
      });
      inp.value = state.name ?? "";
      inp.addEventListener("input", () => {
        state.name = inp.value;
      });
      fieldEl = field({ label: n.label, note: n.note, error: state.error, control: inp });
      fieldEl.querySelector(".err")?.setAttribute("role", "alert");
    }

    let createEl = null;
    if (create && st) {
      if (st.allowed) {
        createEl = h("button", { type: "submit", class: ["btn", "pri"], "data-k": "tk-create", "aria-busy": state.creating ? "true" : undefined, "aria-disabled": state.creating ? "true" : undefined }, state.creating ? spinner() : null, create.label);
      } else if (sharedWhy(st, create.state, create.reason_with)) {
        createEl = h("button", { type: "button", class: "btn", "data-k": "tk-create", "aria-disabled": "true", "aria-describedby": whyId }, create.label);
      } else {
        const own = uid("why");
        const btn = h("button", { type: "button", class: "btn", "data-k": "tk-create", "aria-disabled": "true", "aria-describedby": own }, create.label);
        createEl = h("span", { class: ["dw", "bs"] }, btn, h("span", { class: "why", id: own }, st.reason));
      }
    }

    const titleId = uid("h");
    const formEl = h("form", { class: "form", novalidate: true, autocomplete: "off", "aria-labelledby": titleId }, fieldEl, createEl ? h("div", { class: "tk-go" }, createEl) : null);
    formEl.addEventListener("submit", (e) => {
      e.preventDefault();
      void make(c);
    });
    return h("div", { class: ["fs", "tk-cn"] }, h("h4", { id: titleId }, c.title), formEl);
  }

  /** Create access token: what was typed, in one request at a time; the new token goes into its box only. */
  async function make(c) {
    const create = c.create;
    if (state.creating || offline() || !create?.state?.allowed) return;
    const name = String(body.querySelector("[data-k=tk-name]")?.value ?? state.name ?? "");
    state.creating = true;
    state.error = null;
    state.focus = "tk-create";
    redraw();
    let out = null;
    let failed = null;
    try {
      out = await ctx.api.post(create.path, { ...(create.body ?? {}), name });
    } catch (err) {
      failed = err;
    }
    state.creating = false;
    if (state.gone) return;
    // A refused name: the server's plain sentence at the field; anything else is a refusal toast.
    if (failed instanceof ApiError && failed.field === "name") {
      state.error = failed.body?.line ?? failed.message;
      state.focus = "tk-name";
      return redraw();
    }
    if (failed) {
      ctx.refused(create.label, failed);
      state.focus = "tk-name";
      return redraw();
    }
    state.name = "";
    // A new token replaces a shown one; a refused press above keeps it.
    drop();
    state.created = createdCard(c.created, out?.title ?? "", out?.token ?? "");
    out = null;
    state.focus = "created";
    await load();
  }

  /** The new token's card: its box, Copy, the server's steps and Done. The token is the box's value and nowhere else. */
  function createdCard(w, title, value) {
    const titleId = uid("tk");
    const hintId = uid("hint");
    const box = h("textarea", { class: ["inp", "ro", "mn", "tk-val"], readonly: true, rows: 1, spellcheck: "false", autocomplete: "off", "aria-labelledby": titleId, "aria-describedby": hintId, "data-k": "tk-token" });
    box.value = value;
    const said = hide(h("span", { class: "hint", role: "status" }));
    const copy = button({ label: w.copy, kind: "primary", icon: "copy", attrs: { "data-k": "tk-copy" } });
    copy.addEventListener("click", async () => {
      try {
        await globalThis.navigator.clipboard.writeText(box.value);
        said.textContent = w.copied;
        said.hidden = false;
        announce(w.copied);
      } catch {
        // The token stays selected to copy by hand, with the server's words.
        said.textContent = w.copy_failed ?? "";
        said.hidden = !w.copy_failed;
        box.focus();
        box.select?.();
      }
    });
    const done = button({ label: w.done, attrs: { "data-k": "tk-done" } });
    done.addEventListener("click", () => finish());
    const el = h(
      "section",
      { class: ["card", "nt-card", "tk-new"], "aria-labelledby": titleId, "data-card": "token" },
      h("h3", { id: titleId }, title),
      callout({ tone: "accent", body: h("span", { id: hintId }, w.hint) }),
      h("div", { class: "tk-box" }, box, copy),
      said,
      (w.steps ?? []).length ? h("ol", { class: ["hint", "nt-steps"] }, w.steps.map((s) => h("li", {}, s))) : null,
      h("div", { class: "tk-ft" }, done),
    );
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      finish();
    });
    return { el, box };

    function finish() {
      drop();
      state.focus = "tk-name";
      redraw();
    }
  }

  /** Empties the new token's box and drops its card. */
  function drop() {
    const c = state.created;
    if (!c) return;
    c.box.value = "";
    c.el.remove();
    state.created = null;
  }

  // ── the section's handle ───────────────────────────────────────────────
  function handle() {
    const typed = () => Boolean(state.name);
    return {
      unsaved: () => Boolean(state.created) || typed(),
      /** A typed name: the server's question; the route that then leaves wipes it. An untouched field asks nothing; a shown token goes with the route. */
      async mayLeave() {
        const q = state.answer?.connect?.discard;
        if (!q || !typed()) return true;
        const { go } = await confirmDialog({ title: q.title, body: q.body, keep: q.keep, go: q.discard }, { danger: true, root: doc.body });
        return go;
      },
      offline: () => redraw(),
      leave(gone) {
        if (!gone) return;
        state.gone = true;
        drop();
        state.name = "";
        const inp = body.querySelector("[data-k=tk-name]");
        if (inp) inp.value = "";
      },
    };
  }
}
