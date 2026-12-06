// Move (design.md "Move"; mockups `later`, `reschedule`): one popover at the
// row, drawn from `GET /api/view/move/<id>`. The presets come with their
// times, lines, bands and states as the server words them; a preset that
// cannot work now stays grey with its reason and, when the server names
// one, the act that makes it work. "Pick a time…" turns the popover into the
// picker: three ways, the system date and time fields, and a preview the
// server checks (`?mode=&day=&time=`); the page checks nothing and shows the
// server's refusal under its field as given. Choosing hands the server's
// undo (`{line, kept, send}`) to `onChoose`; nothing is sent here.

import { zone } from "./api.js";
import { button, field, h, icon, input, loadingBlock, menu, openPopover, segmented } from "./kit.js";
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
 * onClose(). Returns the popover handle, or null when the answer failed.
 */
export async function openMove(anchor, id, { api, refused, words, label = "" }, { onChoose, onAct, onClose }) {
  const pop = openPopover(anchor, loadingBlock({ label: words.loading.loading }), { label, onClose });
  pop.element.classList.add("mv");
  let answer;
  try {
    answer = await taskView(api, "move", id);
  } catch (err) {
    pop.close(true);
    refused(label, err);
    return null;
  }
  pop.element.setAttribute("aria-label", answer.title);
  const choose = (undo) => {
    pop.close(true);
    onChoose(undo);
  };
  presets(pop, answer, { choose, onAct, api });
  return pop;
}

/** The first face: the title, the presets, Pick a time…, the server's note. */
function presets(pop, answer, { choose, onAct, api }) {
  const items = [{ heading: answer.title }];
  for (const p of answer.presets) items.push({ icon: PRESET_ICONS[p.preset] ?? "clock", label: p.label, end: p.time ?? "—", state: p.state, onSelect: () => p.undo && choose(p.undo) });
  if (answer.pick) items.push({ separator: true }, { icon: "cal", label: answer.pick.label, onSelect: () => picker(pop, answer, { choose, onAct, api }) });
  // A choice keeps the popover open until it is made; menu() closes nothing itself.
  const list = menu({ label: answer.title, items, done: () => {} });
  // Each allowed preset's line: what will happen. A grey one keeps its reason and the act that helps.
  const buttons = [...list.querySelectorAll(".mi")];
  answer.presets.forEach((p, i) => {
    const el = buttons[i];
    if (!el) return;
    if (p.state.allowed && p.line) el.append(h("span", { class: "r" }, p.line));
    if (!p.state.allowed && p.act) el.querySelector(".r")?.append(" ", h("button", { type: "button", class: "lnk", onclick: () => onAct(p.act) }, p.act.label));
  });
  // The note is the server's, drawn only when it sends one.
  pop.element.replaceChildren(...[list, answer.note ? h("p", { class: ["hint", "mvn"] }, answer.note) : null].filter(Boolean));
  (buttons.find((b) => b.getAttribute("aria-disabled") !== "true") ?? buttons[0])?.focus();
}

/** The second face: Pick a time. Every change asks the server for its preview. */
function picker(pop, answer, { choose, onAct, api }) {
  const pick = answer.pick;
  const v = pick.values;
  let mode = pick.modes[0].mode;
  let preview = null;
  let timer = null;
  let seq = 0;
  const day = input({ attrs: { type: "date", min: v.min_day } });
  const time = input({ attrs: { type: "time", step: "60" } });
  day.value = v.day;
  time.value = v.time;
  const fieldsBox = h("div", { class: "mvf" });
  const hint = h("p", { class: "hint" });
  const out = h("div", { class: "mvp", "aria-live": "polite" });
  const foot = h("div", { class: "mvb" });

  const modeOf = () => pick.modes.find((m) => m.mode === mode);
  function drawFields() {
    const m = modeOf();
    hint.replaceChildren(m.hint);
    const before = mode === "before";
    const err = preview?.error;
    const dayField = field({ label: before ? pick.fields.finish_by : pick.fields.day, control: day, error: err?.field === "day" ? err.text : undefined });
    const timeField = m.fields.includes("time") ? field({ label: pick.fields.time, control: time, error: err?.field === "time" ? err.text : undefined }) : null;
    fieldsBox.replaceChildren(timeField ? h("div", { class: "pair" }, dayField, timeField) : dayField);
    const free = err && err.field !== "day" && err.field !== "time" ? h("span", { class: "err" }, icon("alert", "s"), err.text) : null;
    out.replaceChildren(...[preview?.line ? h("div", { class: "call" }, preview.line, preview.band ? [" ", bandChip(preview.band)] : null) : null, free].filter(Boolean));
    const go = preview?.go ?? { allowed: false };
    const goButton = button({ label: pick.go, kind: "primary", attrs: go.allowed ? {} : { "aria-disabled": "true" }, onClick: () => go.allowed && preview?.undo && choose(preview.undo) });
    foot.replaceChildren(...[!go.allowed && go.reason ? h("span", { class: "why" }, go.reason) : null, button({ label: pick.cancel, onClick: () => pop.close(true) }), goButton].filter(Boolean));
  }

  async function ask() {
    const mine = ++seq;
    const params = { mode, day: day.value };
    if (modeOf().fields.includes("time")) params.time = time.value;
    try {
      const next = await taskView(api, "move", answer.task_id, params);
      if (mine !== seq) return;
      preview = next;
    } catch {
      if (mine !== seq) return;
      preview = null;
    }
    drawFields();
  }
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void ask(), PREVIEW_WAIT_MS);
  };
  day.addEventListener("input", later);
  time.addEventListener("input", later);
  const modes = segmented({
    label: pick.label,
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
  const back = h("button", { type: "button", class: "mvh", onclick: () => presets(pop, answer, { choose, onAct, api }) }, icon("left", "s"), pick.label);
  pop.element.replaceChildren(h("div", { class: "mvk" }, back, modes, hint, fieldsBox, out, foot));
  drawFields();
  void ask();
  day.focus();
}
