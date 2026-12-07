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
// after each write. In the Mac window the server sends Create and Revoke
// grey with its reason; the page never asks which window it is in.
//
// The new token lives only in its box (a read-only text field's value): no
// variable, closure, route, history state, log, toast or error text holds
// it. Done, a route that leaves, a section switch and any read of the list
// other than Create's own empty the box and drop the card. While it is shown,
// unsaved() keeps the browser's own leave prompt; the server gives no words
// to ask before an in-page route leaves, so the route goes and the token is
// dropped.

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS } from "./boot-words.js";
import { actionButton, announce, button, callout, confirmDialog, errorCard, h, icon, loadingBlock, spinner, tag, uid } from "./kit.js";

/** The kind's mark. */
const MARK = { extension: "plug", macos: "pc" };

/** A data-k name from a token id: letters, digits and hyphens only. */
const key = (...parts) => parts.join("-").replace(/[^a-z0-9-]/gi, "-");

/** Hidden until it has something to say. */
const hide = (el) => ((el.hidden = true), el);

export function drawTokens(body, { item, words, ctx, state, redraw }) {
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
  const main = h(
    "div",
    { class: "nt-main" },
    h("h2", {}, a.title),
    a.intro ? h("p", { class: "hint" }, a.intro) : null,
    h(
      "div",
      { class: ["card", "tk-list"] },
      a.error ? callout({ tone: "failed", body: a.error }) : null,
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
  /** The list again; `keep` only for Create's own read, which shows the new token. */
  async function load(keep = false) {
    if (!keep) drop();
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
      return load(true);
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
      const out = actionButton(live(t.revoke.state), { label: t.revoke.label, kind: "danger", size: "sm", onClick: () => void revoke(t, k) });
      const btn = out?.tagName?.toLowerCase() === "button" ? out : out?.querySelector?.("button");
      btn?.setAttribute("data-k", k);
      if (state.busy === k) btn?.setAttribute("aria-busy", "true");
      // A grey Revoke: its reason under the line, the button in its column.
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
      await ctx.api.post(`/api/clients/${encodeURIComponent(t.id)}/revoke`);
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
    const id = uid("f");
    const errId = uid("err");
    const whyId = st && !st.allowed ? uid("why") : null;
    const inp = h("input", {
      type: "text",
      id,
      class: "inp",
      name: "name",
      autocomplete: "off",
      spellcheck: "false",
      maxlength: c.name_max ?? undefined,
      placeholder: c.name_placeholder ?? undefined,
      "data-k": "tk-name",
      readonly: whyId ? true : undefined,
      "aria-disabled": whyId ? "true" : undefined,
      "aria-describedby": [state.error && errId, whyId].filter(Boolean).join(" ") || undefined,
      "aria-invalid": state.error ? "true" : undefined,
    });
    inp.value = state.name ?? "";
    inp.addEventListener("input", () => {
      state.name = inp.value;
    });
    const errEl = state.error ? h("span", { class: "err", id: errId, role: "alert" }, icon("alert", "s"), state.error) : null;

    let createEl = null;
    if (create && st) {
      if (st.allowed) {
        const btn = h("button", { type: "submit", class: ["btn", "pri"], "data-k": "tk-create", "aria-busy": state.creating ? "true" : undefined, "aria-disabled": state.creating ? "true" : undefined }, state.creating ? spinner() : null, create.label);
        createEl = btn;
      } else {
        const btn = h("button", { type: "button", class: "btn", "data-k": "tk-create", "aria-disabled": "true", "aria-describedby": whyId }, create.label);
        createEl = h("span", { class: ["dw", "bs"] }, btn, h("span", { class: "why", id: whyId }, st.reason));
      }
    }

    const titleId = uid("h");
    const formEl = h(
      "form",
      { class: "form", novalidate: true, autocomplete: "off", "aria-labelledby": titleId },
      h("div", { class: "fld" }, h("label", { for: id }, c.name_label), inp, errEl),
      createEl ? h("div", { class: "tk-go" }, createEl) : null,
    );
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
    const field = body.querySelector("[data-k=tk-name]");
    const name = String(field?.value ?? state.name ?? "");
    drop();
    state.creating = true;
    state.error = null;
    state.focus = "tk-create";
    redraw();
    let out = null;
    let failed = null;
    try {
      out = await ctx.api.post("/api/clients", { ...(create.body ?? {}), name });
    } catch (err) {
      failed = err;
    }
    state.creating = false;
    if (state.gone) return;
    if (failed instanceof SessionExpired) return ctx.refused(create.label, failed);
    if (failed) {
      state.error = failed instanceof ApiError && failed.message ? failed.message : BOOT_WORDS.network_error;
      state.focus = "tk-name";
      return redraw();
    }
    state.name = "";
    state.created = createdCard(c.created, out?.client?.name ?? name, out?.token ?? "");
    out = null;
    state.focus = "created";
    await load(true);
  }

  /** The new token's card: its box, Copy, the server's steps and Done. The token is the box's value and nowhere else. */
  function createdCard(w, name, value) {
    const titleId = uid("dlg");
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
        // The server has no words for a failed copy: the token stays selected to copy by hand.
        said.hidden = true;
        box.focus();
        box.select?.();
      }
    });
    const done = button({ label: w.done, attrs: { "data-k": "tk-done" } });
    done.addEventListener("click", () => finish());
    const el = h(
      "section",
      { class: ["card", "nt-card", "tk-new"], "aria-labelledby": titleId, "data-card": "token" },
      h("h3", { id: titleId }, w.title, " “", name, "”"),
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
    return {
      unsaved: () => Boolean(state.created),
      offline: () => redraw(),
      leave(gone) {
        if (!gone) return;
        state.gone = true;
        drop();
        state.name = "";
      },
    };
  }
}
