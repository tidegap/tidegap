// Telegram's card in Settings › Notifications (mockups `telegram` and the
// "Disconnect Telegram" part of `confirmations`), drawn from Telegram's
// entry in the channels answer: the token step (three steps and one field),
// pairing (the QR code, the code, the command and the link, the time left),
// paired (who with, commands, events, quiet hours, acts) and each problem
// with the act that fixes it. Every word, step, code and link is the
// server's; the time left is the one number the page counts. At zero the
// page reads the answer again: the server says whether pairing ended.
//
// The token goes only into its request: the field is emptied once Connect
// sent it, when the card closes and when the section leaves.

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS } from "./boot-words.js";
import { announce, button, callout, copyChip, h, icon, keyValues, spinner, statusDot, uid } from "./kit.js";
import { QrCode } from "./qr.js";

const SVG = "http://www.w3.org/2000/svg";

/** The QR code of `text` as SVG: dark modules on a white plate with a 4-module quiet zone, drawn here, no request. */
export function qrSvg(text, doc = globalThis.document) {
  const qr = QrCode.encodeText(text, QrCode.Ecc.MEDIUM);
  const n = qr.size + 8;
  const s = (tag, attrs) => {
    const el = doc.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };
  const svg = s("svg", { viewBox: `0 0 ${n} ${n}`, "shape-rendering": "crispEdges", "aria-hidden": "true", focusable: "false" });
  svg.append(s("rect", { width: n, height: n, fill: "#ffffff" }));
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.getModule(x, y)) continue;
      let w = 1;
      while (x + w < qr.size && qr.getModule(x + w, y)) w++;
      svg.append(s("rect", { x: x + 4, y: y + 4, width: w, height: 1, fill: "#000000" }));
      x += w - 1;
    }
  }
  return svg;
}

/** "9:41" from seconds. */
const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/** Stops the countdown of `tg` (the section's Telegram state). */
export function stopTelegram(tg) {
  if (tg?.timer) clearInterval(tg.timer);
  if (tg) tg.timer = null;
}

/** Empties the token field and forgets it. */
export function wipeTelegram(tg) {
  if (tg?.input) tg.input.value = "";
  if (tg) tg.input = null;
}

/**
 * Telegram's card. `env`: { ctx, tg (kept across draws), offline(),
 * actButton(c, k, act, opts), eventChips(c), quietSwitch(c), load(), redraw(), close() }.
 */
export function telegramCard(c, env) {
  const { ctx, tg } = env;
  const titleId = uid("dlg");
  const tokenOpen = Boolean(tg.token && c.token);
  const pairing = !tokenOpen && c.state === "pairing" ? c.pairing : null;

  const dot = statusDot(c.state_label, DOT[c.tone] ?? "off");
  if (pairing) dot.append(" · ", countdown(pairing));

  // A new step (or the card just opened) is said once; the time left is not.
  const step = `${tokenOpen ? "token" : c.state}`;
  if (tg.step !== step) {
    if (tg.step !== undefined) announce(tokenOpen ? c.token.field.label : c.state_label);
    tg.step = step;
  }

  const el = h(
    "section",
    { class: ["card", "nt-card", "nt-tgc"], "aria-labelledby": titleId, "data-card": "telegram" },
    h("div", { class: "nt-ch" }, h("span", { class: ["chic", "k-telegram"], "aria-hidden": "true" }, c.mark), h("h3", { id: titleId }, c.label), dot),
    tokenOpen ? tokenStep(c, titleId) : pairing ? pairingStep(c, pairing) : placeOf(c),
  );
  el.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    env.close();
  });
  return el;

  // ── the token ──────────────────────────────────────────────────────────
  function tokenStep(c, titleId) {
    const t = c.token;
    const f = t.field;
    const id = uid("f");
    const hintId = uid("hint");
    const errId = uid("err");
    // The field lives across redraws (a settings event) until it is sent or the card closes.
    tg.input ??= h("input", { type: "password", class: ["inp", "mn"], name: f.name, autocomplete: "off", spellcheck: "false", "data-k": "f-token" });
    const inp = tg.input;
    inp.setAttribute("id", id);
    if (f.placeholder) inp.setAttribute("placeholder", f.placeholder);
    const described = [tg.error && errId, f.hint && hintId].filter(Boolean).join(" ");
    if (described) inp.setAttribute("aria-describedby", described);
    else inp.removeAttribute("aria-describedby");
    if (tg.error) inp.setAttribute("aria-invalid", "true");
    else inp.removeAttribute("aria-invalid");
    const off = env.offline();
    const whyId = uid("why");
    const connectBtn = h("button", { type: "submit", class: ["btn", "pri"], "data-k": "tg-connect", "aria-disabled": off || tg.busy ? "true" : undefined, "aria-describedby": off ? whyId : undefined }, tg.busy ? spinner() : null, t.connect.label);
    const formEl = h(
      "form",
      { class: "form", novalidate: true, autocomplete: "off", "aria-labelledby": titleId, "aria-busy": tg.busy ? "true" : undefined },
      h(
        "div",
        { class: "fld" },
        h("label", { for: id }, f.label),
        inp,
        tg.error ? h("span", { class: "err", id: errId, role: "alert" }, icon("alert", "s"), tg.error) : null,
        f.hint ? h("span", { class: "hint", id: hintId }, f.hint) : null,
      ),
      h(
        "div",
        { class: "nt-ft" },
        h("div", { class: "nt-fb" }, button({ label: t.cancel, onClick: () => env.close(), attrs: { "data-k": "tg-cancel" } }), h("span", { class: ["dw", "bs"] }, connectBtn, off ? h("span", { class: "why", id: whyId }, BOOT_WORDS.offline_reason) : null)),
      ),
    );
    formEl.addEventListener("submit", (e) => {
      e.preventDefault();
      void connect(t);
    });
    return [
      c.intro ? h("p", { class: ["hint", "nt-in"] }, c.intro) : null,
      h(
        "ol",
        { class: ["hint", "nt-steps"], "aria-labelledby": titleId },
        t.steps.map((s) => h("li", {}, withCopy(s.text, s.copy))),
      ),
      formEl,
    ];
  }

  /** A step's text with its copy chip in place of the value it names. */
  function withCopy(text, value) {
    if (!value || !text.includes(value)) return text;
    const at = text.indexOf(value);
    return [text.slice(0, at), chip(value, value), text.slice(at + value.length)];
  }

  /** Connect: the token in one request, then pairing starts; the field is emptied once it is sent. */
  async function connect(t) {
    if (tg.busy || env.offline() || !tg.input) return;
    const value = String(tg.input.value ?? "");
    tg.busy = true;
    tg.error = null;
    env.redraw();
    let failed = null;
    try {
      await ctx.api.post(t.connect.path, { [t.field.name]: value });
    } catch (err) {
      failed = err;
    }
    tg.busy = false;
    if (tg.gone) return;
    if (failed instanceof SessionExpired) return ctx.refused(t.connect.label, failed);
    if (failed) {
      // The sentence goes at the field; what was typed stays there to be fixed.
      tg.error = failed instanceof ApiError && failed.message ? failed.message : BOOT_WORDS.network_error;
      tg.focus = "f-token";
      return env.redraw();
    }
    wipeTelegram(tg);
    tg.token = false;
    ctx.toasts?.show({ text: t.connect.done });
    if (t.then?.path) {
      try {
        await ctx.api.post(t.then.path);
      } catch (err) {
        ctx.refused(t.connect.label, err);
      }
    }
    if (tg.gone) return;
    tg.focus = "card";
    await env.load();
  }

  // ── pairing ────────────────────────────────────────────────────────────
  function countdown(p) {
    const cd = p.countdown;
    // The deadline as this page's clock reads it: the server's seconds left, from when its answer arrived.
    if (tg.deadline?.expires !== cd.expires_at) tg.deadline = { expires: cd.expires_at, at: Date.now() + cd.seconds_left * 1000 };
    const left = () => Math.max(0, Math.ceil((tg.deadline.at - Date.now()) / 1000));
    const out = h("span", { role: "timer", "data-k": "tg-left" }, cd.line.replace("{t}", clock(left())));
    stopTelegram(tg);
    if (left() <= 0) {
      zero(cd.expires_at);
      return out;
    }
    tg.timer = setInterval(() => {
      const s = left();
      out.textContent = cd.line.replace("{t}", clock(s));
      if (s > 0) return;
      stopTelegram(tg);
      zero(cd.expires_at);
    }, 1000);
    return out;
  }

  /**
   * At zero the server says what happened: read the answer again. While it
   * still holds the same deadline (its own end is a moment behind), read again
   * every few seconds, a bounded number of times.
   */
  function zero(expires) {
    if (tg.readAt !== expires) {
      tg.readAt = expires;
      tg.reads = 1;
      return void env.load();
    }
    if (tg.reads >= ZERO_READS) return;
    tg.timer = setInterval(() => {
      stopTelegram(tg);
      tg.reads++;
      void env.load();
    }, ZERO_RETRY_MS);
  }

  function pairingStep(c, p) {
    const cancel = c.acts?.cancel;
    return [
      p.intro ? h("p", { class: ["hint", "nt-in"] }, p.intro) : null,
      h(
        "div",
        { class: "nt-pair" },
        h("div", { class: "qr" }, qrSvg(p.link.value)),
        h(
          "div",
          { class: "nt-pcol" },
          h("div", {}, h("div", { class: "hint" }, p.code.label), h("div", { class: "nt-code", "data-k": "tg-code" }, p.code.text)),
          h("div", {}, h("div", { class: "hint" }, p.command.label), chip(p.command.value, p.command.value, p.copy)),
          h("div", {}, h("div", { class: "hint" }, p.link.label), chip(p.link.text, p.link.value, p.copy)),
        ),
      ),
      h(
        "div",
        { class: "acts" },
        p.open?.href ? h("a", { class: "btn", href: p.open.href, target: "_blank", rel: "noopener", "data-k": "tg-open" }, icon("ext", "s"), p.open.label) : null,
        h("span", { class: "sp" }),
        cancel ? env.actButton(c, "cancel", cancel, { quiet: true }) : null,
      ),
    ];
  }

  /** A copy chip that shows `text` and copies `value`. */
  function chip(text, value, label = BOOT_WORDS.copy) {
    const out = copyChip({ value, label, copied: BOOT_WORDS.copied });
    out.firstElementChild.textContent = text;
    return out;
  }

  // ── paired, not paired, a problem ──────────────────────────────────────
  function placeOf(c) {
    const kv = [c.bot && typeof c.bot === "object" ? c.bot : null, c.paired_with, c.commands, c.last].filter(Boolean);
    const acts = Object.entries(c.acts ?? {}).filter(([k]) => k !== "set_up" && k !== "cancel");
    const tone = DOT[c.tone] === "ok" ? undefined : DOT[c.tone];
    return [
      c.state === "not_set_up" || c.state === "not_paired" ? h("p", { class: ["hint", "nt-in"] }, c.intro) : null,
      kv.length ? keyValues(kv) : null,
      typeof c.bot === "string" && !kv.length && c.bot !== c.line ? h("p", { class: "hint" }, c.bot) : null,
      (c.problems ?? []).map((p, i) =>
        problem(p.text, p.hint, tone, Object.entries(p.acts ?? {}).map(([k, act]) => env.actButton(c, k, act, { quiet: k !== Object.keys(p.acts)[0], dataK: `telegram-p${i}-${k}` }))),
      ),
      c.manual ? callout({ title: c.manual.title, body: [c.manual.lead, " ", chip(c.manual.value, c.manual.value, c.manual.copy)] }) : null,
      c.lookup_error ? callout({ tone: "warn", body: c.lookup_error }) : null,
      c.profile_error ? callout({ tone: "warn", body: c.profile_error }) : null,
      c.events ? env.eventChips(c) : null,
      // The last message is a row of its own here, not a hint beside the switch.
      c.quiet ? env.quietSwitch({ ...c, last: null }) : null,
      acts.length ? h("div", { class: ["acts", "nt-acts"] }, acts.map(([k, act]) => env.actButton(c, k, act, { primary: k === "pair", danger: k === "disconnect" || k === "remove_token" }))) : null,
      c.avatar ? h("p", { class: ["hint", "nt-av"] }, c.avatar.before, " ", h("a", { href: c.avatar.href, download: "" }, c.avatar.link), c.avatar.after) : null,
    ];
  }

  function problem(text, hint, tone, acts) {
    const out = callout({ tone, title: text, body: hint ?? "" });
    if (acts.length) out.append(h("div", { class: "acts" }, acts));
    return out;
  }
}

/** The answer's tones as the state dot's. */
/** Reads at the deadline: the first at zero, then every ZERO_RETRY_MS while the server still shows it. */
const ZERO_READS = 5;
const ZERO_RETRY_MS = 3_000;
const DOT = { ok: "ok", danger: "failed", warn: "warn", muted: "off" };
