// Move (design.md "Move"; mockups `later`, `reschedule`): one popover at the
// row, drawn from `GET /api/view/move/<id>`. The presets come with their
// times and states as the server words them; a preset that cannot work now
// stays grey with its reason and, when the server names one, the act that
// makes it work. "Pick a time…" turns the popover into the picker: three
// ways, two system selects of the server's days and times, and a preview the
// server checks (`?mode=&day=&time=`); the page checks nothing and shows the
// server's refusal under its field as given. Choosing hands the server's
// undo (`{line, kept, send}`) to `onChoose`; nothing is sent here.

import { zone } from "./api.js";
import { button, field, h, icon, loadingBlock, menu, openPopover, segmented, select, uid } from "./kit.js";
import { bandChip } from "./row.js";

/** GET a view that names one task (`/api/view/<name>/<id>`), in the page's zone, with `params`. */
export function taskView(api, name, id, params = {}) {
  const query = new URLSearchParams(params);
  const tz = zone();
  if (tz) query.set("tz", tz);
  return api.get(`/api/view/${name}/${encodeURIComponent(id)}?${query}`);
}

/** The icon of each preset (One hour later: the clock). */
const PRESET_ICONS = { tonight: "moon", tomorrow_morning: "sun", after_limit_reset: "gauge" };
/** Waiting this long after the last change before the preview asks the server. */
export const PREVIEW_WAIT_MS = 200;

/**
 * Opens Move for task `id` at `anchor`. ctx: { api, refused, words };
 * handlers: onChoose(undo), onAct(act) (a preset's act, "Connect it"),
 * onClose(). Returns the popover handle, or null when the answer failed or
 * the popover closed while it loaded.
 */
export async function openMove(anchor, id, { api, refused, words, label = "" }, { onChoose, onAct, onClose }) {
  /** The picker's preview wait: it ends with the popover. */
  const timers = { preview: null };
  const pop = openPopover(anchor, loadingBlock({ label: words.loading.loading }), {
    label,
    onClose: () => {
      clearTimeout(timers.preview);
      onClose?.();
    },
  });
  pop.element.classList.add("mv");
  let answer;
  try {
    answer = await taskView(api, "move", id);
  } catch (err) {
    pop.close(true);
    refused(label, err);
    return null;
  }
  // Closed meanwhile (Escape, a press outside, another popover): nothing to draw into.
  if (!pop.open) return null;
  pop.element.setAttribute("aria-label", answer.title);
  const choose = (undo) => {
    pop.close(true);
    onChoose(undo);
  };
  presets(pop, answer, { choose, onAct, api, timers });
  return pop;
}

/**
 * The first face (mockup `later`): the title, the presets with the time each
 * starts from, the server's note under them (it speaks of the presets, not
 * of Pick a time), then Pick a time… with its hint.
 */
function presets(pop, answer, ctx) {
  const { choose, onAct } = ctx;
  const items = [{ heading: answer.title }];
  for (const p of answer.presets) items.push({ icon: PRESET_ICONS[p.preset] ?? "clock", label: p.label, end: p.time ?? "—", state: p.state, onSelect: () => p.undo && choose(p.undo) });
  if (answer.pick) items.push({ separator: true }, { icon: "cal", label: answer.pick.label, end: answer.pick.hint, onSelect: () => picker(pop, answer, ctx) });
  // A choice keeps the popover open until it is made; menu() closes nothing itself.
  const list = menu({ label: answer.title, items, done: () => {} });
  // A grey preset keeps its reason; the act that helps ("Connect it") follows the item, never inside it.
  const buttons = [...list.querySelectorAll(".mi")];
  answer.presets.forEach((p, i) => {
    const el = buttons[i];
    if (el && !p.state.allowed && p.act) el.after(h("button", { type: "button", class: ["lnk", "mia"], onclick: () => onAct(p.act) }, p.act.label));
  });
  if (answer.note) list.querySelector(".msep")?.before(h("p", { class: ["hint", "mvn"] }, answer.note));
  pop.element.replaceChildren(list);
  pop.place();
  (buttons.find((b) => b.getAttribute("aria-disabled") !== "true") ?? buttons[0])?.focus();
}

/** Sets or clears the error under one field (the server's words); the field's control stays where it is. */
function fieldError(box, control, text) {
  [...box.children].find((c) => c.classList.contains("err"))?.remove();
  if (!text) {
    control.removeAttribute("aria-invalid");
    control.removeAttribute("aria-describedby");
    return;
  }
  const err = h("span", { class: "err", id: uid("err") }, icon("alert", "s"), text);
  control.after(err);
  control.setAttribute("aria-invalid", "true");
  control.setAttribute("aria-describedby", err.getAttribute("id"));
}

/**
 * The second face (mockup `reschedule`): Pick a time. The day and time are
 * two system selects of the server's choices, in its forms (`Today`,
 * `Mon 7 Dec`, `07:30`); the page formats no date. Every change asks the
 * server for its preview. The fields are made once: a preview changes the
 * words around them, never the controls, so the focus stays where it is.
 */
function picker(pop, answer, ctx) {
  const { choose, timers } = ctx;
  const pick = answer.pick;
  const v = pick.values;
  let mode = pick.modes[0].mode;
  let preview = null;
  let seq = 0;
  const day = select({ options: pick.choices.days, value: v.day });
  const time = select({ options: pick.choices.times, value: v.time });
  const dayField = field({ label: pick.fields.day, control: day });
  const timeField = field({ label: pick.fields.time, control: time });
  const dayLabel = dayField.querySelector("label");
  const fieldsBox = h("div", { class: ["pair", "mvf"] }, dayField, timeField);
  const hint = h("p", { class: "hint" });
  const out = h("div", { class: "mvp", "aria-live": "polite" });
  const foot = h("div", { class: "mvb" });

  const modeOf = () => pick.modes.find((m) => m.mode === mode);
  function drawFields() {
    const m = modeOf();
    hint.replaceChildren(m.hint);
    dayLabel.replaceChildren(mode === "before" ? pick.fields.finish_by : pick.fields.day);
    timeField.hidden = !m.fields.includes("time");
    fieldsBox.classList.toggle("one", timeField.hidden);
    const err = preview?.error;
    fieldError(dayField, day, err?.field === "day" ? err.text : null);
    fieldError(timeField, time, err?.field === "time" ? err.text : null);
    const free = err && err.field !== "day" && err.field !== "time" ? h("span", { class: "err" }, icon("alert", "s"), err.text) : null;
    // "Runs Sun 6 Dec at 03:00 · [very clean] 31 g/kWh": the server's parts; grams only when it sends them.
    const call = preview?.runs
      ? h("div", { class: "call" }, preview.runs, preview.band ? [" · ", bandChip(preview.band), preview.grams ? [" ", preview.grams] : null] : null)
      : null;
    out.replaceChildren(...[call, preview?.sample ? h("p", { class: "hint" }, preview.sample) : null, free].filter(Boolean));
    const go = preview?.go ?? { allowed: false };
    const goButton = button({ label: pick.go, kind: "primary", attrs: go.allowed ? {} : { "aria-disabled": "true" }, onClick: () => go.allowed && preview?.undo && choose(preview.undo) });
    foot.replaceChildren(...[!go.allowed && go.reason ? h("span", { class: "why" }, go.reason) : null, button({ label: pick.cancel, onClick: () => pop.close(true) }), goButton].filter(Boolean));
    pop.place();
  }

  async function ask() {
    const mine = ++seq;
    const params = { mode, day: day.value };
    if (modeOf().fields.includes("time")) params.time = time.value;
    try {
      const next = await taskView(ctx.api, "move", answer.task_id, params);
      if (mine !== seq || !pop.open) return;
      preview = next;
    } catch {
      if (mine !== seq || !pop.open) return;
      preview = null;
    }
    drawFields();
  }
  const later = () => {
    clearTimeout(timers.preview);
    timers.preview = setTimeout(() => void ask(), PREVIEW_WAIT_MS);
  };
  day.addEventListener("change", later);
  time.addEventListener("change", later);
  const modes = segmented({
    label: pick.head,
    options: pick.modes.map((m) => ({ value: m.mode, label: m.label })),
    value: mode,
    onChange: (next) => {
      mode = next;
      if (mode === "before") {
        day.value = v.finish_by.day;
        time.value = v.finish_by.time;
      }
      preview = null;
      drawFields();
      void ask();
    },
  });
  const back = h("button", { type: "button", class: "mvh", onclick: () => presets(pop, answer, ctx) }, icon("left", "s"), pick.head);
  pop.element.replaceChildren(h("div", { class: "mvk" }, back, modes, hint, fieldsBox, out, foot));
  drawFields();
  void ask();
  day.focus();
}
