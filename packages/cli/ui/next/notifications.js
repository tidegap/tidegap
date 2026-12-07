// Settings › Notifications (mockup `settings-channels`): the daily summary
// time, then every channel kind in one list in the server's order, each with
// its state as a word and a dot. A set-up channel opens to its events, quiet
// hours and acts; a failing one shows its problem and acts. Set up and Edit
// open the kind's one-step card beside the list: fill it, press Connect (Enter
// submits); Connect tests and saves on the server. The page validates
// nothing: a refused value shows the server's sentence at its field.
//
// The section reads `GET /api/view/channels` itself (the settings answer has
// no part for it), again whenever the frame reads the settings answer again
// (the `settings` event) and after each write.
//
// What was typed into a card lives only in the card's inputs: Connect reads
// them into its one request, and the card is dropped once it is sent, so no
// typed address, token or URL stays in the page, the route, a log or a toast.
// While a card holds typed text, unsaved() keeps the browser's own leave
// prompt and mayLeave() asks the card's discard question when the server
// gives one (the router's leave-guard, as the job form).
//
// Telegram's row shows its state; its card (the token, pairing, paired, a
// problem) is drawn by telegram.js in the card's place.
//
// The card sits beside the list on a wide section; under NARROW_PX it opens
// in place, under its row (design.md "narrow").

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS } from "./boot-words.js";
import { actionButton, announce, button, callout, confirmDialog, disclosure, errorCard, h, icon, loadingBlock, segmented, spinner, statusDot, uid } from "./kit.js";
import { DOT, stopTelegram, telegramCard, wipeTelegram } from "./telegram.js";

/** The section's width under which the card opens under its row, not beside the list. */
const NARROW_PX = 800;

/** Hidden until it has something to say. */
const hide = (el) => ((el.hidden = true), el);

/** A data-k name from a kind or a field name: letters, digits and hyphens only. */
const key = (...parts) => parts.join("-").replace(/[^a-z0-9-]/gi, "-");

/** Two answers that differ at most in the seconds left (the page counts those itself). */
function sameAnswer(a, b) {
  const plain = (x) => JSON.stringify(x, (k, v) => (k === "seconds_left" ? undefined : v));
  return Boolean(a) && plain(a) === plain(b);
}

export function drawNotifications(body, { item, words, ctx, state, redraw, nav }) {
  const doc = body.ownerDocument ?? globalThis.document;
  state.open ??= new Set();
  state.tg ??= {};
  const tg = state.tg;
  // Telegram's countdown starts again with this draw, from the answer it draws.
  stopTelegram(tg);
  watchWidth();
  // The first draw and every new settings answer: the channels again.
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
  if (a.blocked) {
    body.append(h("h2", {}, a.title), callout({ body: a.blocked }));
    return handle();
  }

  const channels = a.channels ?? [];
  // A card whose kind left the answer closes.
  if (state.card && !channels.some((c) => c.kind === state.card.kind && (c.form || c.kind === "telegram"))) state.card = null;
  const telegram = state.open.has("telegram") ? channels.find((c) => c.kind === "telegram") : null;
  const tgCard = telegram ? telegramCard(telegram, { ctx, tg, offline, actButton, eventChips, quietSwitch, load, redraw, close: closeTelegram }) : null;
  const cardEl = tgCard ?? state.card?.el ?? null;
  const cardKind = tgCard ? "telegram" : state.card?.kind;
  // Narrow: the card goes in the list, right under its row.
  const inList = Boolean(state.narrow && cardEl);

  const main = h(
    "div",
    { class: "nt-main" },
    h("h2", {}, a.title),
    a.intro ? h("p", { class: "hint" }, a.intro) : null,
    a.digest ? digestBlock(a.digest) : null,
    h("div", { class: ["card", "nt-list"] }, channels.map((c) => [rowOf(c), inList && c.kind === cardKind ? cardEl : null])),
    a.desktop ? h("p", { class: ["hint", "nt-desk"] }, a.desktop) : null,
  );
  body.classList.add("nt");
  body.append(h("div", { class: ["nt-wrap", inList && "nt-in-list"] }, main, inList ? null : cardEl));
  syncCard();

  // Focus the section asked for: the card's first field once it opens, the row's control once it closes or its channel changed.
  // Telegram's card asks for its field ("f-token") or the card itself.
  if (tg.focus) {
    state.focus = tg.focus === "card" ? "card" : { k: tg.focus };
    tg.focus = null;
  }
  if (state.focus) {
    const want = state.focus;
    state.focus = null;
    const el =
      want === "card"
        ? (tgCard ? (tgCard.querySelector("input") ?? tgCard.querySelector("button")) : state.card?.first?.())
        : body.querySelector(`[data-k=${want.k}]`) ?? body.querySelector(`[data-row=${want.row}]`)?.querySelector("button");
    el?.focus?.({ preventScroll: want === "card" ? false : true });
  }
  return handle();

  // ── the width ──────────────────────────────────────────────────────────
  /** Watches the section's width (one observer, dropped when the section leaves); crossing NARROW_PX draws again. */
  function watchWidth() {
    const RO = globalThis.ResizeObserver;
    if (!RO || state.gone) return;
    if (state.watched === body) return;
    state.ro?.disconnect();
    state.watched = body;
    state.ro = new RO((entries) => {
      const w = entries[entries.length - 1]?.contentRect?.width ?? 0;
      const narrow = w > 0 && w < NARROW_PX;
      if (narrow === Boolean(state.narrow) || state.gone) return;
      state.narrow = narrow;
      redraw();
    });
    state.ro.observe(body);
  }

  // ── reading ────────────────────────────────────────────────────────────
  /** Reads the channels again; `quiet` (Telegram's pairing reads) draws only when the answer changed beyond the time left. */
  async function load({ quiet = false } = {}) {
    if (state.loading) {
      state.again = true;
      return;
    }
    state.loading = true;
    let same = false;
    try {
      const next = await ctx.api.view("channels");
      if (state.gone) return;
      same = quiet && sameAnswer(state.answer, next);
      state.answer = next;
      state.failure = null;
      nav?.(next.nav);
    } catch (err) {
      if (state.gone) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      // A pairing read that failed waits for the next one; it says nothing.
      if (quiet && state.answer) {
        state.loading = false;
        return redraw();
      }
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
    // The same answer, a few seconds on: the next read only, no redraw (the focus and the copy chips stay as they are).
    if (same && telegram?.pairing?.read_every_s > 0) {
      // A draw while this read was out has set its own next read: keep one.
      if (tg.poll) clearTimeout(tg.poll);
      tg.poll = setTimeout(() => ((tg.poll = null), void load({ quiet: true })), telegram.pairing.read_every_s * 1000);
      return;
    }
    redraw();
  }

  // ── the daily summary ──────────────────────────────────────────────────
  function digestBlock(d) {
    const id = uid("dg");
    const hintId = uid("hint");
    const whyId = uid("why");
    const errId = uid("err");
    const off = offline();
    // A native select of the server's 24-hour times (the time field draws 12-hour in some locales).
    const inp = h(
      "select",
      { class: ["inp", "nt-at"], id, "data-k": "digest", "aria-describedby": [state.digestError && errId, off && whyId, d.line && hintId].filter(Boolean).join(" ") || undefined },
      (d.options ?? []).map((o) => h("option", { value: o.value }, o.label)),
    );
    inp.value = d.at ?? "";
    if (state.digestError) inp.setAttribute("aria-invalid", "true");
    if (off) inp.setAttribute("aria-disabled", "true");
    inp.addEventListener("change", () => {
      // Offline the choice goes back: nothing can be saved.
      if (off) return void (inp.value = d.at ?? "");
      void saveDigest(d, inp.value);
    });
    return h(
      "div",
      { class: ["card", "nt-dg"] },
      h("label", { for: id }, d.label),
      inp,
      d.line ? h("span", { class: "hint", id: hintId }, d.line) : null,
      off ? h("span", { class: "why", id: whyId }, BOOT_WORDS.offline_reason) : null,
      state.digestError ? h("span", { class: "err", id: errId, role: "alert" }, icon("alert", "s"), state.digestError) : null,
    );
  }

  /** Sends the time as typed: one request at a time, the last value typed meanwhile after it. */
  async function saveDigest(d, value) {
    if (offline() || !d.save?.path) return;
    if (state.digestSaving) {
      state.digestNext = value;
      return;
    }
    state.digestSaving = true;
    state.digestError = null;
    let ok = false;
    try {
      await ctx.api.post(d.save.path, { [d.save.key]: value });
      ok = true;
    } catch (err) {
      if (err instanceof SessionExpired) {
        state.digestSaving = false;
        return ctx.refused(d.label, err);
      }
      state.digestError = err instanceof ApiError && err.message ? err.message : BOOT_WORDS.network_error;
    }
    state.digestSaving = false;
    if (state.gone) return;
    const next = state.digestNext;
    state.digestNext = undefined;
    if (next !== undefined && next !== value) return saveDigest(d, next);
    if (ok) ctx.toasts?.show({ text: d.done });
    if (!ok) state.focus = { k: "digest" };
    if (ok) await load();
    else redraw();
  }

  // ── the list ───────────────────────────────────────────────────────────
  function rowOf(c) {
    const set = c.state !== "not_set_up";
    const isTelegram = c.kind === "telegram";
    const open = state.open.has(c.kind);
    const acts = c.acts ?? {};
    // The server says what the row's right edge holds.
    const row = c.row ?? { dot: set, acts: [], primary: null, open: null };
    const inAc = row.acts ?? [];

    const name = set
      ? h("button", { type: "button", class: "nm-t", "aria-expanded": String(open), "data-k": key(c.kind, "open"), onclick: () => toggle(c.kind) }, c.label)
      : h("span", {}, c.label);
    const parts = [h("div", { class: "nm" }, name, c.line ? h("small", {}, c.line) : null)];

    if (isTelegram) {
      // Its card holds the rest; closed, the row says what is wrong.
      if (!open) for (const p of c.problems ?? []) parts.push(callout({ tone: DOT[p.tone] ?? "failed", body: [p.text, p.hint ? ` ${p.hint}` : ""].join("") }));
      if (c.summary) parts.push(h("div", { class: "hint" }, c.summary));
    } else {
      if (c.problem && c.state !== "off") parts.push(callout({ tone: "failed", body: [c.problem.text, c.problem.hint ? ` ${c.problem.hint}` : ""].join("") }));
      else if (c.problem) parts.push(h("div", { class: "hint" }, c.problem.text));
      if (c.warning) parts.push(callout({ tone: "warn", body: c.warning }));
      if (set && !open && c.summary) parts.push(h("div", { class: "hint" }, c.summary));
      if (open && c.events) parts.push(eventChips(c));
      if (open && c.quiet) parts.push(quietSwitch(c));
      const shown = Object.entries(acts).filter(([k]) => !inAc.includes(k));
      if (shown.length && (open || c.state === "failing")) parts.push(h("div", { class: "acts" }, shown.map(([k, act]) => actButton(c, k, act))));
    }

    const ac = [
      row.dot ? statusDot(c.state_label, DOT[c.tone] ?? "off") : null,
      inAc.map((k) => (acts[k] ? actButton(c, k, acts[k], { primary: k === row.primary, quiet: k === "edit" }) : null)),
      // Open, on a collapsed row that opens to more.
      row.open && !open ? button({ label: row.open, size: "sm", onClick: () => toggle(c.kind), attrs: { "aria-expanded": "false", "data-k": key(c.kind, "open-btn") } }) : null,
    ];
    return h(
      "div",
      { class: ["chrow", open && "open"], "data-row": key(c.kind) },
      h("span", { class: ["chic", `k-${key(c.kind)}`], "aria-hidden": "true" }, c.mark),
      h("div", { class: "nt-b" }, parts),
      h("div", { class: "ac" }, ac),
    );
  }

  function toggle(kind) {
    if (kind === "telegram") return state.open.has(kind) ? closeTelegram() : openTelegram(false);
    if (state.open.has(kind)) state.open.delete(kind);
    else state.open.add(kind);
    redraw();
  }

  /** Telegram's card in the card's place (an open form card closes); `token` opens its token step. */
  function openTelegram(token) {
    if (state.card) {
      state.card.wipe();
      state.card = null;
    }
    tg.token = token;
    tg.error = null;
    state.open.add("telegram");
    state.focus = "card";
    redraw();
  }

  /** Closes Telegram's card, empties its token field, and puts the focus back on the row. */
  function closeTelegram() {
    wipeTelegram(tg);
    tg.token = false;
    tg.error = null;
    tg.step = undefined;
    state.open.delete("telegram");
    state.focus = { k: key("telegram", "open"), row: "telegram" };
    redraw();
  }

  function actButton(c, k, act, { primary, quiet, danger: dng, dataK } = {}) {
    const danger = dng ?? k === "remove";
    const opens = Boolean(act.opens);
    const st = opens ? act.state : live(act.state);
    // A remove is a quiet word; a danger the caller names (Telegram's Disconnect) keeps its frame.
    const kind = primary ? "primary" : quiet || (danger && dng === undefined) ? "quiet" : "secondary";
    const out = actionButton(st, { label: act.label, kind, size: "sm", reasonAt: "beside", onClick: (s, e) => void run(c, k, act, s, e) });
    const btn = out?.tagName?.toLowerCase() === "button" ? out : out?.querySelector?.("button");
    const name = dataK ?? key(c.kind, k);
    btn?.setAttribute("data-k", name);
    if (danger) btn?.classList.add("dng");
    if (state.busy === name) btn?.setAttribute("aria-busy", "true");
    return out;
  }

  /**
   * One act of a channel: ask first when the server asks (its option, ticked,
   * goes into the body), then open its card or form, read again (`refetch`),
   * or send, toast the server's words and read again.
   */
  async function run(c, k, act) {
    if (act.refetch) return load();
    if (act.opens && c.kind !== "telegram") return openCard(c, key(c.kind, k));
    if (!act.opens && (offline() || state.busy || !act.path)) return;
    let body = act.body;
    if (act.state?.confirm) {
      const { go, option } = await confirmDialog({ ...act.state.confirm, option: act.option }, { danger: true, root: doc.body });
      if (!go || state.gone) return;
      if (option && act.option?.key) body = { ...body, [act.option.key]: true };
    }
    if (act.opens) return openTelegram(true);
    state.busy = key(c.kind, k);
    redraw();
    try {
      await ctx.api.post(act.path, body);
      if (act.done) ctx.toasts?.show({ text: act.done });
    } catch (err) {
      ctx.refused(act.label, err);
    }
    state.busy = null;
    if (state.gone) return;
    // After Remove the row is a "not set up" one: focus its first control.
    state.focus = { k: key(c.kind, k), row: key(c.kind) };
    await load();
  }

  function eventChips(c) {
    const off = offline();
    const whyId = uid("why");
    return h(
      "div",
      { class: "nt-ev" },
      h(
        "div",
        { class: "evc", role: "group", "aria-label": c.label },
        // Native checkboxes drawn as chips; each change is one save, then the server's answer.
        c.events.map((e) => {
          const box = h("input", {
            type: "checkbox",
            class: "sr",
            "aria-disabled": off ? "true" : undefined,
            "aria-describedby": off ? whyId : undefined,
            "data-k": key(c.kind, "ev", e.kind),
          });
          box.checked = Boolean(e.on);
          box.addEventListener("click", (ev) => {
            if (off) ev.preventDefault();
          });
          box.addEventListener("change", () => {
            const next = c.events.filter((x) => (x.kind === e.kind ? box.checked : x.on)).map((x) => x.kind);
            void saveSettings(c, { events: next }, key(c.kind, "ev", e.kind));
          });
          return h("label", { class: ["chipb", e.on && "on", off && "dis"] }, box, h("span", {}, e.label));
        }),
      ),
      off ? h("span", { class: "why", id: whyId }, BOOT_WORDS.offline_reason) : null,
    );
  }

  function quietSwitch(c) {
    const off = offline();
    const labId = uid("lab");
    const whyId = uid("why");
    const hintId = uid("hint");
    const box = h("input", {
      type: "checkbox",
      role: "switch",
      class: "tg",
      "aria-labelledby": labId,
      "aria-describedby": [off && whyId, c.last && hintId].filter(Boolean).join(" ") || undefined,
      "aria-disabled": off ? "true" : undefined,
      "data-k": key(c.kind, "quiet"),
    });
    box.checked = Boolean(c.quiet.on);
    box.addEventListener("click", (e) => {
      if (off) e.preventDefault();
    });
    box.addEventListener("change", () => void saveSettings(c, { quiet: box.checked ? "night" : "off" }, key(c.kind, "quiet")));
    return h(
      "label",
      { class: ["nt-q", off && "dis"] },
      box,
      h("span", { id: labId }, c.quiet.label),
      c.last ? h("span", { class: "hint", id: hintId }, `· ${c.last}`) : null,
      off ? h("span", { class: "why", id: whyId }, BOOT_WORDS.offline_reason) : null,
    );
  }

  /** A channel's events or quiet hours, as chosen: one request at a time, then the answer again. */
  async function saveSettings(c, change, k) {
    if (offline() || state.busy || !c.settings?.path) return redraw();
    state.busy = k;
    try {
      await ctx.api.post(c.settings.path, change);
      if (c.settings.done) announce(c.settings.done);
    } catch (err) {
      ctx.refused(c.quiet?.label ?? c.label, err);
    }
    state.busy = null;
    if (state.gone) return;
    state.focus = { k, row: key(c.kind) };
    await load();
  }

  // ── the card ───────────────────────────────────────────────────────────
  function openCard(c, opener) {
    const f = c.form;
    if (!f) return;
    if (state.open.has("telegram")) {
      wipeTelegram(tg);
      state.open.delete("telegram");
    }
    state.card = buildCard(c, f, opener);
    state.focus = "card";
    redraw();
  }

  /** Closes the card, drops what was typed in it, and puts the focus back on the control that opened it. */
  function closeCard() {
    const card = state.card;
    if (!card) return;
    card.wipe();
    state.card = null;
    state.focus = { k: card.opener, row: key(card.kind) };
    redraw();
  }

  /** The open card's buttons follow the link's state after a redraw. */
  function syncCard() {
    state.card?.sync(offline());
  }

  function buildCard(c, f, opener) {
    const titleId = uid("dlg");
    const controls = new Map();
    const initial = new Map();
    const errs = new Map();
    let busy = false;
    // The service the server chose: a new channel's first one, an edit's own (its values are already in the fields).
    let presetId = f.presets?.value ?? (c.state === "not_set_up" ? (f.presets?.options?.[0]?.id ?? null) : null);

    const close = h("button", { type: "button", class: ["btn", "qt", "sm", "nt-x"], "aria-label": f.cancel, "data-k": "card-close", onclick: () => closeCard() }, icon("x", "s"));
    const fieldEls = (f.fields ?? []).map((fd) => [fd, fieldOf(fd)]);
    const mainFields = fieldEls.filter(([fd]) => !fd.advanced).map(([, el]) => el);
    const moreFields = fieldEls.filter(([fd]) => fd.advanced).map(([, el]) => el);
    // Its summary names the server and port the service fills in.
    const moreLabel = h("span", {}, f.advanced_label);
    const more = moreFields.length ? disclosure({ label: moreLabel, content: moreFields }) : null;
    const presetNote = hide(h("span", { class: "hint" }));
    const presets = f.presets?.options?.length ? presetField() : null;
    const footErrId = uid("err");
    const footErr = hide(h("span", { class: "err", id: footErrId, role: "alert" }));
    const connectLabel = h("span", {}, f.connect.label);
    const connectBtn = h("button", { type: "submit", class: ["btn", "pri"], "data-k": "card-connect" }, connectLabel);
    const connectWhy = hide(h("span", { class: "why", id: uid("why") }, BOOT_WORDS.offline_reason));
    const cancelBtn = button({ label: f.cancel, onClick: () => closeCard(), attrs: { "data-k": "card-cancel" } });

    const formEl = h(
      "form",
      { class: "form", novalidate: true, autocomplete: "off", "aria-labelledby": titleId },
      presets,
      mainFields,
      more,
      h("div", { class: "nt-ft" }, f.note ? h("span", { class: "hint" }, f.note) : null, footErr, h("div", { class: "nt-fb" }, cancelBtn, h("span", { class: ["dw", "bs"] }, connectBtn, connectWhy))),
    );
    formEl.addEventListener("submit", (e) => {
      e.preventDefault();
      void connect();
    });

    const stepList = (f.steps ?? []).length
      ? h(
          "ol",
          { class: ["hint", "nt-steps"] },
          f.steps.map((s) => h("li", {}, s.link ? h("a", { href: s.link, target: "_blank", rel: "noopener" }, s.text) : s.text)),
        )
      : null;
    // Named steps fold under their name ("Where to get one"), not above the fields.
    const steps = stepList && f.steps_label ? disclosure({ label: f.steps_label, content: stepList }) : stepList;
    steps?.classList.add("nt-stepd");
    const el = h(
      "section",
      { class: ["card", "nt-card"], "aria-labelledby": titleId, "data-card": key(c.kind) },
      h("div", { class: "nt-ch" }, h("span", { class: ["chic", `k-${key(c.kind)}`], "aria-hidden": "true" }, c.mark), h("h3", { id: titleId }, f.title), close),
      h("p", { class: ["hint", "nt-in"] }, f.intro, f.docs?.href ? [" ", h("a", { href: f.docs.href, target: "_blank", rel: "noopener" }, f.docs.label)] : null),
      steps,
      formEl,
    );
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      closeCard();
    });
    // A new channel starts with its service's values; what the card opened with is not "typed".
    if (presetId && c.state === "not_set_up") applyPreset(presetId);
    else if (presetId) showPreset(presetId);
    for (const [n, ctl] of controls) initial.set(n, String(ctl.value ?? ""));

    return {
      kind: c.kind,
      el,
      opener,
      discard: f.discard ?? null,
      first: () => formEl.querySelector("[role=radio][tabindex=\"0\"]") ?? [...controls.values()][0] ?? connectBtn,
      typed: () => [...controls.entries()].some(([n, ctl]) => String(ctl.value ?? "") !== (initial.get(n) ?? "")),
      wipe() {
        for (const ctl of controls.values()) ctl.value = "";
      },
      sync(off) {
        const no = off || busy;
        if (no) connectBtn.setAttribute("aria-disabled", "true");
        else connectBtn.removeAttribute("aria-disabled");
        connectWhy.hidden = !off;
        if (off) connectBtn.setAttribute("aria-describedby", connectWhy.getAttribute("id"));
        else connectBtn.removeAttribute("aria-describedby");
      },
    };

    function presetField() {
      const labId = uid("lab");
      const seg = segmented({ label: f.presets.label, options: f.presets.options.map((p) => ({ value: p.id, label: p.label })), value: presetId, onChange: (v) => applyPreset(v) });
      const group = seg.getAttribute("role") === "radiogroup" ? seg : seg.querySelector("[role=radiogroup]");
      group.setAttribute("aria-labelledby", labId);
      group.removeAttribute("aria-label");
      group.setAttribute("data-k", "card-preset");
      group.classList.add("nt-seg");
      // No service chosen yet (an edit): the first one is reachable by Tab.
      if (!presetId) group.querySelector("[role=radio]")?.setAttribute("tabindex", "0");
      return h("div", { class: "fld" }, h("span", { class: "lab", id: labId }, f.presets.label), seg, presetNote);
    }

    /** A service's note and its server-and-port words, without touching the fields. */
    function showPreset(id) {
      presetId = id;
      const p = f.presets?.options?.find((o) => o.id === id);
      presetNote.textContent = p?.note ?? "";
      presetNote.hidden = !p?.note;
      if (p?.advanced_label) moreLabel.textContent = p.advanced_label;
      return p;
    }

    /** A service's values into its fields (what the person typed there is replaced), and its note; "Other" opens the server fields. */
    function applyPreset(id) {
      const p = showPreset(id);
      for (const [n, v] of Object.entries(p?.values ?? {})) {
        const ctl = controls.get(n);
        if (ctl) ctl.value = String(v);
      }
      if (p?.opens_advanced && more) more.open = true;
    }

    function fieldOf(fd) {
      const id = uid("f");
      const hint = [fd.help, fd.stored].filter(Boolean).join(" ");
      const hintEl = hint ? h("span", { class: "hint", id: uid("hint") }, hint) : null;
      const errEl = hide(h("span", { class: "err", id: uid("err") }));
      const attrs = { id, name: fd.name, class: ["inp", fd.input === "textarea" && "mn"], autocomplete: "off", spellcheck: "false", placeholder: fd.placeholder ?? undefined, "data-k": key("f", fd.name) };
      let ctl;
      let wrap;
      if (fd.input === "select") {
        ctl = h("select", attrs, (fd.options ?? []).map((o) => h("option", { value: o.value }, o.label)));
      } else if (fd.input === "textarea") {
        ctl = h("textarea", attrs);
      } else {
        const type = fd.input === "password" ? "password" : fd.input === "url" ? "url" : "text";
        ctl = h("input", { ...attrs, type, inputmode: fd.input === "number" ? "numeric" : undefined });
      }
      const start = fd.value === null || fd.value === undefined ? (fd.input === "select" ? (fd.options?.[0]?.value ?? "") : "") : String(fd.value);
      ctl.value = start;
      initial.set(fd.name, start);
      controls.set(fd.name, ctl);
      errs.set(fd.name, { errEl, hintEl, ctl });
      if (hintEl) ctl.setAttribute("aria-describedby", hintEl.getAttribute("id"));
      if (fd.input === "password" && fd.show) {
        const show = button({ label: fd.show, kind: "quiet", size: "sm", attrs: { "aria-pressed": "false", "aria-controls": id, class: ["btn", "qt", "sm", "nt-show"] } });
        show.addEventListener("click", () => {
          const shown = ctl.getAttribute("type") === "text";
          ctl.setAttribute("type", shown ? "password" : "text");
          show.setAttribute("aria-pressed", String(!shown));
          if (fd.hide) show.textContent = shown ? fd.show : fd.hide;
        });
        wrap = h("div", { class: "nt-pw" }, ctl, show);
      }
      return h("div", { class: "fld" }, h("label", { for: id }, fd.label), wrap ?? ctl, errEl, hintEl);
    }

    /** Puts the server's sentence at its field (or under the form), and the focus on that field. */
    function refusal(err) {
      for (const { errEl, hintEl, ctl } of errs.values()) {
        errEl.hidden = true;
        errEl.replaceChildren();
        ctl.removeAttribute("aria-invalid");
        if (hintEl) ctl.setAttribute("aria-describedby", hintEl.getAttribute("id"));
        else ctl.removeAttribute("aria-describedby");
      }
      footErr.hidden = true;
      footErr.replaceChildren();
      const text = err instanceof ApiError && err.message ? err.message : BOOT_WORDS.network_error;
      const at = err instanceof ApiError && err.field ? errs.get(err.field) : null;
      if (at) {
        at.errEl.replaceChildren(icon("alert", "s"), text);
        at.errEl.hidden = false;
        at.ctl.setAttribute("aria-invalid", "true");
        at.ctl.setAttribute("aria-describedby", [at.errEl.getAttribute("id"), at.hintEl?.getAttribute("id")].filter(Boolean).join(" "));
        // An advanced field opens its part first.
        for (let p = at.ctl.parentNode; p; p = p.parentNode) if (p.tagName?.toLowerCase() === "details") p.open = true;
        at.ctl.focus();
        return;
      }
      footErr.replaceChildren(icon("alert", "s"), text);
      footErr.hidden = false;
      connectBtn.setAttribute("aria-describedby", footErrId);
      connectBtn.focus();
    }

    /** Connect: what was typed, in one request; nothing is kept once it is sent. */
    async function connect() {
      if (busy || offline()) return;
      const fields = {};
      for (const [n, ctl] of controls) {
        const v = String(ctl.value ?? "");
        if (v.trim() !== "") fields[n] = v;
      }
      busy = true;
      formEl.setAttribute("aria-busy", "true");
      connectBtn.setAttribute("aria-disabled", "true");
      connectBtn.prepend(spinner());
      if (f.busy) connectLabel.textContent = f.busy;
      let failed = null;
      try {
        await ctx.api.post(f.connect.path, { ...(f.connect.body ?? {}), fields });
      } catch (err) {
        failed = err;
      }
      busy = false;
      formEl.removeAttribute("aria-busy");
      connectBtn.querySelector(".spin")?.remove();
      connectLabel.textContent = f.connect.label;
      if (state.gone || state.card?.el !== el) return;
      if (failed instanceof SessionExpired) return ctx.refused(f.connect.label, failed);
      if (failed) {
        syncCard();
        return refusal(failed);
      }
      ctx.toasts?.show({ text: f.connect.done });
      closeCard();
      await load();
    }
  }

  // ── the section's handle ───────────────────────────────────────────────
  function handle() {
    return {
      unsaved: () => Boolean(state.card?.typed() || tg.input?.value),
      /** Typed text in the card or the Telegram token field: the server's question once; untouched, no question. */
      async mayLeave() {
        const card = state.card;
        const q = card?.typed() ? card.discard : tg.input?.value ? (state.answer?.channels ?? []).find((c) => c.kind === "telegram")?.token?.discard : null;
        if (!q) return true;
        const { go } = await confirmDialog({ title: q.title, body: q.body, keep: q.keep, go: q.discard ?? q.go }, { danger: true, root: doc.body });
        return go;
      },
      offline: () => redraw(),
      leave(gone) {
        // A redraw starts the countdown again; a route that left keeps no timer.
        stopTelegram(tg);
        if (!gone) return;
        state.gone = true;
        state.ro?.disconnect();
        state.ro = null;
        state.watched = null;
        tg.gone = true;
        wipeTelegram(tg);
        state.card?.wipe();
        state.card = null;
      },
    };
  }
}
