// Settings (mockup `settings`): one view with its own short navigation, the
// sections the server names, in its order, each with its state as a hint.
// The section is part of the route (`#/settings/<id>`), so a reload or Back
// restores it; a section switch mounts this view again.
//
// A built section registers in SECTIONS: its id and its draw function
// `draw(body, { section, item, words, ctx, state, redraw, reload })`: `section` is the
// answer's part of that id, `item` its nav entry (the server's label), `state`
// what it keeps across redraws, `redraw()` draws the view again and `reload()` asks the answer again. It may return a handle with mayLeave(to)
// and unsaved() (the router's leave-guard, as the job form), offline() and
// leave(gone) (`gone` when the route left, not for a redraw). A section with no draw function shows the frame's "not built" state
// under the server's label.
//
// Grid region: region.js. Run limits: limits.js. Notifications: notifications.js.
// Browser extension: tokens-section.js.
//
// General: the theme (System, Light, Dark) saves on click through
// `POST /api/settings/appearance`; the page repaints at once and follows the
// server's answer. The version, the Update row, this page, help, and what is
// where. Update starts only on a click (`POST /api/update` with its confirm
// header); while a run is live the button is grey and the view asks again
// every few seconds for its progress. A copy with no update step shows the
// step and no button, and so does a click the server answers with one.

import { ApiError, SessionExpired } from "./api.js";
import { BOOT_WORDS } from "./boot-words.js";
import { applyTheme, button, callout, errorCard, h, icon, keyValues, loadingBlock, segmented, uid } from "./kit.js";
import { drawLimits } from "./limits.js";
import { drawNotifications } from "./notifications.js";
import { drawRegion } from "./region.js";
import { drawTokens } from "./tokens-section.js";

/** The built sections, by the server's id. */
const SECTIONS = new Map([
  ["general", drawGeneral],
  ["region", drawRegion],
  ["limits", drawLimits],
  ["notifications", drawNotifications],
  ["extension", drawTokens],
]);

/** A section's draw function, for the section units that build one. */
export function registerSection(id, draw) {
  SECTIONS.set(id, draw);
}

export function render(root, words, ctx) {
  const doc = root.ownerDocument ?? globalThis.document;
  let answer = null;
  let failure = null;
  let left = false;
  let seq = 0;
  let again = false;
  let loading = null;
  let section = null;
  // What a section keeps across its redraws (a save in flight, its refusal), by id.
  const kept = new Map();

  const current = () => {
    const nav = answer?.nav ?? [];
    return nav.find((n) => n.id === ctx.route?.section) ?? nav[0] ?? null;
  };

  async function load() {
    if (loading) {
      again = true;
      return loading;
    }
    const mine = ++seq;
    loading = (async () => {
      try {
        const next = await ctx.api.view("settings");
        if (mine !== seq || left) return;
        answer = next;
        failure = null;
      } catch (err) {
        if (mine !== seq || left) return;
        if (err instanceof SessionExpired) return ctx.refused("", err);
        if (answer) return ctx.toasts?.show({ text: BOOT_WORDS.refresh_failed, tone: "error" });
        // An extension token never sees Settings: the server's sentence instead of the load-failed card.
        failure = err instanceof ApiError && err.status === 403 && typeof err.body?.line === "string" ? { line: err.body.line } : err instanceof ApiError ? "error" : "unreachable";
      }
      draw();
    })();
    await loading;
    loading = null;
    if (again && !left) {
      again = false;
      await load();
    }
  }

  function navEl(items, at) {
    return h(
      "nav",
      { class: "snav", "aria-label": answer.title },
      h("div", { class: "mh", "aria-hidden": "true" }, answer.title),
      items.map((n) =>
        h(
          "a",
          { class: "nav", href: `#/settings/${encodeURIComponent(n.id)}`, "aria-current": n.id === at?.id ? "page" : undefined, "data-id": n.id },
          h("span", { class: "nl" }, n.label),
          n.hint ? h("small", { "aria-hidden": "true" }, n.tone === "danger" ? h("span", { class: ["sdot", "f"] }, n.hint) : n.hint) : null,
          n.aria ? h("span", { class: "sr" }, " ", n.aria) : null,
        ),
      ),
    );
  }

  /** A section's own answer carries its navigation item: the item is redrawn in place when it changed (a channel failing after Send test). */
  function setNav(id, next) {
    const items = answer?.nav ?? [];
    const i = items.findIndex((n) => n.id === id);
    if (left || i < 0 || !next || ["hint", "tone", "aria"].every((k) => items[i][k] === next[k])) return;
    // In place: the item stays the same object, so the section does not take it for a new settings answer.
    Object.assign(items[i], { hint: next.hint, tone: next.tone, aria: next.aria });
    const old = root.querySelector(".snav");
    if (!old) return;
    old.before(navEl(items, current()));
    old.remove();
  }

  function draw() {
    if (left) return;
    section?.leave?.();
    section = null;
    if (!answer) {
      if (failure?.line) return void root.replaceChildren(callout({ body: failure.line }));
      root.replaceChildren(
        failure
          ? errorCard({ title: words.loading.failed.settings, body: failure === "error" ? words.loading.answeredError : words.loading.noAnswer, actions: [button({ label: words.loading.retry, icon: "retry", onClick: () => void load() })] })
          : loadingBlock({ label: words.loading.loading, lines: [40, 70, 45, 60] }),
      );
      return;
    }
    // Focus inside the body comes back to the same control after a redraw: the nearest one that names itself with data-k (a radio of the theme is inside its group).
    const active = doc.activeElement;
    let named = root.contains(active) ? active : null;
    while (named && named !== root && !named.getAttribute?.("data-k")) named = named.parentNode;
    const keep = named && named !== root ? named.getAttribute("data-k") : null;
    const at = current();
    const body = h("div", { class: "sbody" });
    root.replaceChildren(h("div", { class: "set" }, navEl(answer.nav ?? [], at), body));
    if (!at) return;
    const drawSection = SECTIONS.get(at.id);
    if (!kept.has(at.id)) kept.set(at.id, {});
    if (drawSection) section = drawSection(body, { section: answer[at.id], item: at, words, ctx, state: kept.get(at.id), redraw: draw, reload: () => void load(), nav: (next) => setNav(at.id, next) }) ?? null;
    else body.append(h("h2", {}, at.label), h("p", { class: ["hint", "snb"] }, words.not_built));
    // A section that moved the focus itself (Change… opens its search, a cell its editor) keeps it there.
    const now = doc.activeElement;
    const moved = now && now !== active && now !== doc.body;
    const box = keep && !moved ? root.querySelector(`[data-k=${keep}]`) : null;
    (box?.querySelector('[tabindex="0"]') ?? box)?.focus?.({ preventScroll: true });
  }

  draw();
  void load();

  return {
    reload: () => void load(),
    // A task event changes nothing here: no pending count.
    changed() {},
    /** The `appearance` and `settings` events: the server's answer again. */
    setting() {
      void load();
    },
    offline() {
      if (section?.offline) section.offline();
      else draw();
    },
    get mayLeave() {
      return section?.mayLeave ? (to) => section.mayLeave(to) : undefined;
    },
    unsaved: () => Boolean(section?.unsaved?.()),
    leave() {
      left = true;
      // `true`: the route left, not a redraw; a section drops its timers.
      section?.leave?.(true);
    },
  };
}

/** How often the view asks again while an update runs. */
const UPDATE_POLL_MS = 2_000;

/** General: the theme, the version, the Update row, this page, help, and what is where. */
function drawGeneral(body, { section: g, words, ctx, state, redraw, reload }) {
  if (!g) {
    body.append(h("p", { class: ["hint", "snb"] }, words.not_built));
    return null;
  }
  state.saving ??= null;
  state.update ??= { posting: false, printed: null, error: null };
  const a = g.appearance;
  const parts = [];
  if (a) parts.push(appearanceField(a));
  parts.push(
    keyValues(
      [
        g.version && { label: g.version.label, value: g.version.value },
        g.update && { label: g.update.label, value: updateValue(g.update) },
        g.this_page && { label: g.this_page.label, value: g.this_page.text },
        g.help && { label: g.help.label, value: helpLinks(g.help.links ?? []) },
      ].filter(Boolean),
    ),
  );
  body.append(
    h("h2", {}, g.title),
    g.intro ? h("p", { class: "hint" }, g.intro) : null,
    h("div", { class: "form" }, parts),
    g.what_is_where ? callout({ title: g.what_is_where.label, body: g.what_is_where.text }) : null,
  );
  // A live run: its progress comes from the next answers.
  const poll = g.update?.run?.state === "running" ? setTimeout(reload, UPDATE_POLL_MS) : null;
  return poll ? { leave: () => clearTimeout(poll) } : null;

  /** The release check's sentence, the run's progress or result, and the Update button or the step. */
  function updateValue(u) {
    const st = state.update;
    const parts = [h("span", {}, u.text)];
    if (st.printed) {
      parts.push(h("span", { class: "hint", role: "status" }, st.printed.line), h("code", { "data-k": "update-step" }, st.printed.command));
      return h("span", { class: "upd" }, parts);
    }
    if (u.run) parts.push(h("span", { class: u.run.state === "failed" ? "err" : "hint", role: "status", "data-k": "update-run" }, u.run.text));
    if (u.button) {
      const grey = st.posting || u.button.disabled;
      parts.push(button({ label: grey ? u.button.busy : u.button.label, size: "sm", onClick: () => void startUpdate(u), attrs: { "data-k": "update", disabled: grey } }));
    } else if (u.step) {
      parts.push(h("code", { "data-k": "update-step" }, u.step));
    }
    if (st.error) parts.push(h("span", { class: "err", role: "alert" }, icon("alert", "s"), st.error));
    return h("span", { class: "upd" }, parts);
  }

  /** One click: the server decides what it does; nothing starts without it. */
  async function startUpdate(u) {
    const st = state.update;
    if (st.posting || u.button?.disabled || ctx.offline?.()) return;
    st.posting = true;
    st.error = null;
    redraw();
    try {
      const res = await ctx.api.post("/api/update", { target: "cli" }, { "x-tidegap-confirm": "update" });
      if (res?.state === "printed") st.printed = { line: String(res.line ?? ""), command: String(res.command ?? "") };
      // 202: the run is live from now on, so the button stays grey until the next answer shows its progress.
      else if (res?.run) {
        u.run = { state: "running", text: String(res.run.line ?? "") };
        if (u.button) u.button.disabled = true;
      }
    } catch (err) {
      if (err instanceof SessionExpired) {
        st.posting = false;
        return ctx.refused(u.label, err);
      }
      st.error = err instanceof ApiError && err.message ? err.message : BOOT_WORDS.network_error;
    }
    st.posting = false;
    redraw();
    reload();
  }

  function appearanceField(ap) {
    const labId = uid("lab");
    const offline = ctx.offline?.();
    const why = ap.blocked ?? (offline ? BOOT_WORDS.offline_reason : null);
    const shown = state.saving ?? ap.theme;
    const options = (ap.choices ?? []).map((c) => ({ value: c.value, label: c.label, disabled: Boolean(why) }));
    const seg = options.length ? segmented({ label: ap.label, options, value: shown, onChange: (v) => void save(ap, v) }) : null;
    seg?.setAttribute("aria-labelledby", labId);
    seg?.removeAttribute("aria-label");
    seg?.setAttribute("data-k", "theme");
    const hintId = uid("hint");
    const whyId = uid("why");
    const errId = uid("err");
    // Both of the server's "System follows…" sentences; the stylesheet shows the one of the Mac's light or dark now.
    const now = ap.system_now ? [" ", h("span", { class: "sys-l" }, ap.system_now.light), h("span", { class: "sys-d" }, ap.system_now.dark)] : null;
    const described = [state.error && errId, why && whyId, (ap.note || now) && hintId].filter(Boolean).join(" ");
    if (described) seg?.setAttribute("aria-describedby", described);
    if (state.error) seg?.setAttribute("aria-invalid", "true");
    return h(
      "div",
      { class: "fld" },
      h("span", { class: "lab", id: labId }, ap.label),
      seg,
      state.error ? h("span", { class: "err", id: errId, role: "alert" }, icon("alert", "s"), state.error) : null,
      why ? h("span", { class: "why", id: whyId }, why) : null,
      ap.note || now ? h("span", { class: "hint", id: hintId }, ap.note ?? null, now) : null,
    );
  }

  /** Saves the theme on click: one request at a time, the page repaints at once and follows the answer. */
  async function save(ap, value) {
    if (state.saving !== null || value === ap.theme || ap.blocked || ctx.offline?.()) {
      redraw();
      return;
    }
    const before = ap.theme;
    state.saving = value;
    state.error = null;
    applyTheme(value);
    try {
      const next = await ctx.api.post("/api/settings/appearance", { theme: value });
      g.appearance = { label: ap.label, ...next };
      applyTheme(next?.theme ?? value);
    } catch (err) {
      applyTheme(before);
      if (err instanceof SessionExpired) {
        state.saving = null;
        return ctx.refused(ap.label, err);
      }
      state.error = err instanceof ApiError && err.message ? err.message : BOOT_WORDS.network_error;
    }
    state.saving = null;
    redraw();
    if (!state.error) reload();
  }

  function helpLinks(links) {
    const out = [];
    links.forEach((l, i) => {
      if (i) out.push(" · ");
      if (l.href) out.push(h("a", { href: l.href, target: "_blank", rel: "noopener" }, l.label));
      else if (l.action === "shortcuts") out.push(h("button", { type: "button", class: "lnk", onclick: () => ctx.shortcuts?.() }, l.label));
    });
    return h("span", {}, out);
  }
}
