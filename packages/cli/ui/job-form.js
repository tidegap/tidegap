// The job form (design.md "Job form"; mockups `job-new-prompt`,
// `job-new-command`, `job-cadences`, `job-invalid`, `job-read-only`,
// `confirmations`): THE job editor, for a new prompt or command job, a
// template, and an existing job, drawn from
// `GET /api/view/job-form[?job=<id>|?template=<id>]`.
//
// - One 480 px column in three questions (What it does, When, Until) and
//   Tell me, the limits under them, the footer with the first run, Cancel
//   and Save. Every label, hint, value, choice and sentence is the answer's
//   or the word list's; the choices are the answer's only.
// - What the person typed stays: switching Runs, Repeats or Until keeps
//   every value; only what the chosen kind uses is sent.
// - `POST /api/view/job-form/check` is asked after a short pause in typing
//   and when a field is left. It answers the errors of the fields left so
//   far (all of them on Save), why Save is off, the schedule's sentence, the
//   first run, the folder hint, the secrets' states, whether the job changed
//   elsewhere, and the Discard question for leaving.
// - A refused Save puts the focus on the first wrong field. A read-only
//   answer draws rows in place of the fields, with the server's reason.
// - Leaving a changed form asks the server's Discard question; an unchanged
//   one leaves. Every way out (Cancel, the way back, Escape, a link, a view
//   key, browser Back) goes through the app's router, which asks the
//   handle's mayLeave(to); unsaved() tells the app to keep the browser's own
//   prompt for closing or reloading the tab.
// - Job names, prompts, commands, folders, secret names and error texts are
//   untrusted: text nodes and input values only.

import { ApiError, SessionExpired, zone } from "./api.js";
import { BOOT_WORDS } from "./boot-words.js";
import { jobAct, jobHash } from "./jobs.js";
import { banner, button, callout, checkbox, confirmDialog, copyChip, field, form, formSection, h, icon, input, keyValues, loadingBlock, pair, segmented, select, spinner, statusDot, tag, textarea } from "./kit.js";
import { bandChip } from "./row.js";
import { routeHash } from "./shell.js";

/** The pause after the last change before the check is asked. */
export const CHECK_PAUSE_MS = 400;
const CHECK_PATH = "/api/view/job-form/check";
/** The fields of the job's template: what a Runs switch starts afresh on the update route. */
const TEMPLATE_KEYS = new Set(["runner", "prompt", "command", "provider", "model", "tools", "cwd", "secrets"]);
const CONTROL_TAGS = new Set(["input", "textarea", "select", "button"]);
/** The field a control names when it is left (the check shows the errors of left fields only); others name their own key. */
const TOUCHES = { every: "cadence.every", days: "cadence.days", "window-on": "window", "window-start": "window.start", "window-end": "window.end", "until-kind": "until", "secret-new": "secrets", summarize: "prompt" };
/** Controls whose leaving names no field. */
const UNTOUCHED = new Set(["save", "cancel", "secret-add", "secret-remove", "reload", "remove", "close"]);
/** The id of the line beside Save that says why it is off: Save is described by it. */
const REASON_ID = "jfo-reason";
/** The dot of a secret's state. */
/** A name not set is a warning in its row (design job-new-command); the row keeps the field's error edge. */
const SECRET_TONES = { set: "ok", not_set: "warn", unknown: "off" };

/** Draws the job form of `ctx.route` in `root`; returns the handle the app drives. */
export function render(root, words, ctx) {
  const doc = root.ownerDocument ?? globalThis.document;
  const w = words.form;
  const jobId = ctx.route?.form?.id ?? null;
  const template = new URLSearchParams(ctx.route?.query ?? "").get("template");
  let answer = null;
  let failure = null;
  let missing = null;
  let left = false;
  /** The form's values as typed; switching a kind keeps the others. */
  let values = {};
  /** The fields as the answer gave them: an edit sends only what differs; the check compares for Discard. */
  let given = null;
  let runner = "prompt";
  let summarize = false;
  let untilKind = "none";
  /** The cadence of each kind as last set, so switching back keeps its days or hours. */
  const cadences = {};
  /** The window's times before it was turned off: turning it on again brings them back. */
  let lastWindow = {};
  /** The check's last answer (before the first: the GET answer's lines). */
  let check = null;
  let checking = false;
  let checkFailed = false;
  let checkSeq = 0;
  /** Changes made, and the count the last answered check saw: equal means the answer is current. */
  let edits = 0;
  let checkedEdits = -1;
  /** The fields left so far; "*" once Save was pressed. */
  const touched = new Set();
  let timer = null;
  let saving = false;
  let saveWaiting = false;
  let leaving = false;
  /** The job was saved or removed: leaving asks nothing. */
  let done = false;
  /** A save answered 409: the GET answer's conflict, until Reload. */
  let conflict = null;
  let newSecret = "";
  /** Each field's error place: key → { control, slot, base (its own describedby) }. */
  const errSlots = new Map();

  const heading = doc.getElementById?.("view-title") ?? null;
  const back = { label: w.back, onClick: () => requestLeave() };
  ctx.setHeader?.({ title: jobId ? undefined : w.newJob, back });

  const body = h("div", { class: "jfo" });
  root.replaceChildren(body);

  // ── loading ────────────────────────────────────────────────────────────
  async function fetchAnswer() {
    return ctx.api.view("job-form", jobId ? { job: jobId } : template ? { template } : {});
  }

  async function load() {
    let next;
    try {
      next = await fetchAnswer();
    } catch (err) {
      if (left) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      if (err instanceof ApiError && err.status === 404) missing = err.body?.text ?? err.message;
      else failure = err instanceof ApiError ? "error" : "unreachable";
      return draw(true);
    }
    if (left) return;
    failure = null;
    missing = null;
    adopt(next);
    check = { guarantee: jobId ? (next.guarantee ?? null) : null, zone: next.zone ?? null, secrets: next.secrets ?? [], secrets_note: next.secrets_note ?? null };
    const ro = next.read_only;
    // A read-only job is named by its title, with its group's tag beside (design "job-read-only").
    ctx.setHeader?.({ title: ro?.title ?? next.title, back, end: ro?.tag ? [tag(ro.tag.text, ro.tag.tone ?? undefined)] : undefined });
    draw(true);
    if (!next.read_only) askCheck(0);
  }

  /** Takes the answer's values as the form's. */
  function adopt(next) {
    answer = next;
    values = structuredClone(next.values ?? {});
    runner = values.runner === "command" ? "command" : "prompt";
    summarize = runner === "command" && typeof values.prompt === "string" && values.prompt.length > 0;
    untilKind = values.until ? "date" : values.count ? "count" : "none";
    if (values.cadence) cadences[values.cadence.kind] = values.cadence;
    given = fields();
  }

  // ── what is sent ───────────────────────────────────────────────────────
  /** The fields of the form as typed, with only what the chosen kinds use. */
  function fields() {
    const v = values;
    const hours = v.cadence?.kind === "hours";
    const out = { title: v.title ?? "", runner, notify: v.notify, cadence: v.cadence, window: hours ? null : (v.window ?? null), time_zone: v.time_zone, cwd: v.cwd ?? null, provider: v.provider, model: v.model ?? null };
    if (runner === "prompt") Object.assign(out, { prompt: v.prompt ?? "", tools: v.tools });
    else {
      Object.assign(out, { command: v.command ?? "", secrets: v.secrets ?? [] });
      if (summarize) out.prompt = v.prompt ?? "";
    }
    out.until = untilKind === "date" ? (v.until ?? "") : null;
    // An empty number of runs is sent empty, as an empty date is, so the check names it instead of saving no end.
    out.count = untilKind === "count" ? (v.count ?? "") : null;
    if (v.caps !== undefined) out.caps = v.caps;
    return out;
  }

  /** The keys whose value differs from what the answer gave. */
  function changedKeys() {
    const now = fields();
    const keys = new Set([...Object.keys(now), ...Object.keys(given)]);
    return [...keys].filter((k) => JSON.stringify(now[k] ?? null) !== JSON.stringify(given[k] ?? null));
  }

  /**
   * What a save sends: every set field for a new job; for an edit, what differs from the answer and the revision.
   * An edit that switches Runs sends every set field instead of the template's changes: the update route starts the
   * other runner from an empty template, where the old runner's fields are already gone.
   */
  function payload() {
    const now = fields();
    const set = Object.fromEntries(Object.entries(now).filter(([, x]) => x !== null && x !== undefined));
    if (!jobId) return set;
    const switched = now.runner !== given.runner;
    const keys = changedKeys().filter((k) => !(switched && TEMPLATE_KEYS.has(k)));
    return { ...(switched ? set : {}), ...Object.fromEntries(keys.map((k) => [k, now[k] ?? null])), revision: answer.revision };
  }

  // ── the check ──────────────────────────────────────────────────────────
  function askCheck(pause = CHECK_PAUSE_MS) {
    clearTimeout(timer);
    timer = setTimeout(() => void runCheck(), pause);
  }

  /** Asks the check now. Resolves its answer, null when it failed, undefined when a newer check took over. */
  async function runCheck() {
    clearTimeout(timer);
    if (left || !answer || answer.read_only) return null;
    const mine = ++checkSeq;
    const seen = edits;
    checking = true;
    checkFailed = false;
    drawFooter();
    const tz = zone();
    const sent = { fields: { ...fields(), revision: answer.revision ?? undefined }, touched: [...touched], given };
    if (jobId) sent.job_id = jobId;
    let next;
    try {
      next = await ctx.api.post(`${CHECK_PATH}${tz ? `?${new URLSearchParams({ tz })}` : ""}`, sent);
    } catch (err) {
      if (left || mine !== checkSeq) return undefined;
      if (err instanceof SessionExpired) {
        ctx.refused("", err);
        return null;
      }
      checking = false;
      checkFailed = true;
      drawFooter();
      return null;
    }
    if (left || mine !== checkSeq) return undefined;
    checking = false;
    check = next;
    checkedEdits = seen;
    drawLines();
    drawFooter();
    return next;
  }

  // ── changes ────────────────────────────────────────────────────────────
  /** A change: counts it and asks the check after the pause; `redraw` draws the form again. */
  function changed(redraw = false) {
    edits++;
    if (redraw) draw();
    askCheck();
  }

  function set(key, value, redraw = false) {
    values[key] = value;
    changed(redraw);
  }

  function setCadence(kind) {
    const prev = values.cadence;
    if (prev) cadences[prev.kind] = prev;
    set("cadence", cadences[kind] ?? { kind }, true);
  }

  /** The data-k of `el` or the nearest element above it in the form. */
  function keyOf(el) {
    for (let n = el; n && n !== body; n = n.parentNode) {
      const k = n.getAttribute?.("data-k");
      if (k) return k;
    }
    return null;
  }

  body.addEventListener("focusout", (e) => {
    const k = keyOf(e.target);
    if (!k || UNTOUCHED.has(k)) return;
    const name = TOUCHES[k] ?? k;
    if (touched.has(name)) return;
    touched.add(name);
    askCheck(0);
  });

  // ── drawing ────────────────────────────────────────────────────────────
  const slots = { notice: h("div"), errors: h("div"), guarantee: h("div"), folder: h("div"), secrets: h("div", { class: "jfo-secrets" }), footer: h("div", { class: "ftr" }) };

  function draw(focusHeading = false) {
    if (left) return;
    const active = doc.activeElement;
    const key = active && body.contains(active) ? keyOf(active) : null;
    if (missing) body.replaceChildren(h("div", { class: "jfo-gone" }, h("p", { class: "hint" }, missing)));
    else if (failure) body.replaceChildren(failedEl());
    else if (!answer) body.replaceChildren(loadingBlock({ label: words.loading.loading, lines: [60, 40, 80, 50] }));
    else if (answer.read_only) {
      body.replaceChildren(readOnlyEl(), slots.footer);
      drawFooter();
    } else {
      body.replaceChildren(slots.notice, formEl(), slots.footer);
      drawLines();
      drawFooter();
    }
    if (focusHeading && (answer || failure || missing)) heading?.focus({ preventScroll: true });
    else if (key) focusIn(body.querySelector(`[data-k="${key}"]`));
  }

  /** Focuses `el` when it is a control, else its chosen radio or its first control. */
  function focusIn(el) {
    if (!el) return;
    const target = CONTROL_TAGS.has(el.tagName.toLowerCase()) ? el : (el.querySelector('[role="radio"][aria-checked="true"]') ?? el.querySelector([...CONTROL_TAGS].join()));
    target?.focus({ preventScroll: true });
  }

  function failedEl() {
    return h(
      "div",
      { class: "jfo-gone" },
      h("p", {}, h("b", {}, words.loading.failed.job)),
      h("p", { class: "hint" }, failure === "error" ? words.loading.answeredError : words.loading.noAnswer),
      h(
        "div",
        { class: "acts" },
        button({
          label: words.loading.retry,
          icon: "retry",
          onClick: () => {
            failure = null;
            draw();
            void load().then(() => heading?.focus({ preventScroll: true }));
          },
        }),
      ),
    );
  }

  /** The answer's choices of `name`. */
  const options = (name) => answer.choices?.[name] ?? [];

  /** Puts `key`'s error place after `anchor`; `control` gets aria-invalid and is described by the error. */
  function reg(key, control, anchor = control) {
    const slot = h("span", { class: "jfo-err" });
    anchor.after(slot);
    errSlots.set(key, { control, slot, base: control.getAttribute("aria-describedby") ?? "" });
  }

  /** A segmented choice with its label above; `k` keeps the focus across a redraw and names its error. */
  function choice(k, label, opts, value, onChange, { shown = true, error = k } = {}) {
    const seg = segmented({ label, options: opts, value, onChange });
    seg.setAttribute("data-k", k);
    const box = h("div", { class: "fld" }, shown ? h("span", { class: "lab" }, label) : null, seg);
    if (error) reg(error, seg);
    return box;
  }

  /** A text field bound to `values[key]`. */
  function textField(key, label, { area, mono, hint, type, placeholder } = {}) {
    const attrs = { "data-k": key, type: area ? undefined : (type ?? "text"), placeholder, spellcheck: mono ? "false" : undefined };
    const value = values[key] ?? "";
    const control = area ? textarea({ value: String(value), mono, attrs }) : input({ value: String(value), mono, attrs });
    control.addEventListener("input", () => set(key, type === "number" ? (control.value === "" ? null : Number(control.value)) : control.value));
    const f = field({ label, hint, control });
    reg(key, control);
    return f;
  }

  function formEl() {
    errSlots.clear();
    const hints = answer.hints ?? {};
    const prompt = runner === "prompt";
    const runs = choice("runner", w.runs, options("runner"), runner, (v) => {
      runner = v;
      changed(true);
    });
    if (prompt && hints.prompt) runs.append(h("span", { class: "hint" }, hints.prompt));
    return form(
      slots.errors,
      formSection(w.whatItDoes, textField("title", w.title), runs, prompt ? promptPart() : commandPart(hints), folderField(), prompt ? null : summaryPart(hints)),
      formSection(w.when, whenPart(hints)),
      formSection(w.until, untilPart()),
      formSection(w.tellMe, choice("notify", w.tellMe, options("notify"), values.notify, (v) => set("notify", v), { shown: false }), hints.notify ? h("span", { class: ["hint", "jfo-under"] }, hints.notify) : null),
      limitsEl(),
    );
  }

  /**
   * "Runs on": where a prompt or a command's summary runs; an unavailable place stays, off, with the server's reason.
   * For the summary (design "job-new-command") the select sits in the summary's field, under its prompt, named by
   * the word list; `inline` gives the select and its warning line ({ el, warn }) for the caller to place and register.
   */
  function runsOnField({ inline = false } = {}) {
    const list = answer.choices?.runs_on ?? [];
    if (!list.length) return null;
    const id = (o) => `${o.provider}|${o.model ?? ""}`;
    const current = list.find((o) => o.provider === values.provider && (o.model ?? null) === (values.model ?? null)) ?? list.find((o) => o.provider === values.provider && !o.model);
    // An unavailable place's reason is in its own option's text; the job's own unavailable choice stays chosen, with a warning under the field.
    const el = h("select", { class: "inp", "data-k": "provider", "aria-label": inline ? w.summaryModel : undefined }, list.map((o) => h("option", { value: id(o), disabled: o.disabled }, o.option ?? o.label)));
    if (current) el.value = id(current);
    const warn = h("span", { class: ["hint", "jfo-warn"], id: "jfo-runs-on-warn" });
    const drawWarn = (o) => {
      warn.replaceChildren(...(o?.warning ? [o.warning] : []));
      warn.hidden = !o?.warning;
    };
    el.addEventListener("change", () => {
      const o = list.find((x) => id(x) === el.value);
      if (!o) return;
      values.provider = o.provider;
      values.model = o.model ?? null;
      drawWarn(o);
      changed();
    });
    drawWarn(current);
    el.setAttribute("aria-describedby", warn.getAttribute("id"));
    if (inline) return { el, warn };
    const f = field({ label: w.runsOn, control: el });
    f.append(warn);
    reg("provider", el, warn);
    return f;
  }

  function promptPart() {
    const tools = select({ options: options("tools"), value: values.tools, attrs: { "data-k": "tools" } });
    tools.addEventListener("change", () => set("tools", tools.value));
    const toolsField = field({ label: w.tools, control: tools });
    reg("tools", tools);
    const on = runsOnField();
    return [textField("prompt", w.prompt, { area: true }), on ? pair(on, toolsField) : toolsField];
  }

  function commandPart(hints) {
    const cmd = textField("command", w.command, { area: true, mono: true });
    if (hints.command) cmd.append(callout({ tone: "warn", body: hints.command }));
    return [cmd, secretsPart(hints)];
  }

  function secretsPart(hints) {
    const names = values.secrets ?? [];
    const add = () => {
      const name = newSecret.trim();
      if (!name || names.includes(name)) return;
      newSecret = "";
      set("secrets", [...names, name], true);
    };
    const entry = input({ value: newSecret, mono: true, attrs: { "data-k": "secret-new", placeholder: w.addSecret, "aria-label": w.addSecret, spellcheck: "false" } });
    entry.addEventListener("input", () => (newSecret = entry.value));
    entry.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      add();
    });
    // "Secrets · passed to …": the name in the label's weight, the server's hint as its quiet note (design job-new-command).
    const label = h("span", { class: "lab" }, w.secrets, hints.secrets ? [" ", h("small", {}, "· ", hints.secrets)] : null);
    const adder = h("div", { class: "pair" }, entry, h("span", {}, button({ label: w.add, onClick: add, attrs: { "data-k": "secret-add" } })));
    const box = h("div", { class: "fld", role: "group", "aria-label": w.secrets }, label, slots.secrets, adder);
    reg("secrets", entry, adder);
    return box;
  }

  /** The secrets' rows: each name, its state from the check (or the answer) and Remove; never a value. */
  function drawSecrets() {
    if (runner !== "command") return;
    const hints = answer.hints ?? {};
    const names = values.secrets ?? [];
    const states = check?.secrets ?? answer.secrets ?? [];
    const rows = names.map((n, i) => {
      const st = states.find((s) => s.name === n);
      const nameId = `jfo-secret-${i}`;
      return h(
        "div",
        { class: ["inp", "jfo-secret", st?.state === "not_set" && "bad"] },
        h("span", { class: "mono", id: nameId }, n),
        h(
          "span",
          { class: "jfo-sst" },
          st ? statusDot(st.label, SECRET_TONES[st.state] ?? "off") : null,
          button({ label: w.removeSecret, kind: "quiet", size: "sm", onClick: () => set("secrets", names.filter((x) => x !== n), true), attrs: { "data-k": "secret-remove", "aria-describedby": nameId } }),
        ),
      );
    });
    const copies = names.map((n) => states.find((s) => s.name === n)).filter((s) => s && s.state !== "set" && s.copy);
    const note = check?.secrets_note ?? answer.secrets_note ?? null;
    slots.secrets.replaceChildren(
      ...rows,
      ...(names.length && hints.secretValue ? [h("span", { class: "hint" }, hints.secretValue)] : []),
      ...copies.map((s) => copyChip({ value: s.copy, label: w.copy, copied: BOOT_WORDS.copied })),
      ...(note ? [h("span", { class: ["hint", "jfo-warn"] }, note)] : []),
    );
  }

  function folderField() {
    const f = textField("cwd", w.folder, { mono: false });
    f.append(slots.folder);
    return f;
  }

  function summaryPart(hints) {
    const box = checkbox({
      label: w.summarize,
      checked: summarize,
      onChange: (on) => {
        summarize = on;
        changed(true);
      },
    });
    box.querySelector("input")?.setAttribute("data-k", "summarize");
    const out = h("div", { class: "fld" }, box);
    if (!summarize) return out;
    const area = textarea({ value: String(values.prompt ?? ""), attrs: { "data-k": "prompt", "aria-label": w.prompt } });
    area.addEventListener("input", () => set("prompt", area.value));
    out.append(area);
    reg("prompt", area);
    // The summary's model, under its prompt (design "job-new-command").
    const model = runsOnField({ inline: true });
    if (model) {
      out.append(model.el, model.warn);
      reg("provider", model.el, model.warn);
    }
    if (hints.summary) out.append(h("span", { class: "hint" }, hints.summary));
    return out;
  }

  function whenPart(hints) {
    const cadence = values.cadence ?? { kind: "daily" };
    const parts = [choice("cadence", words.jobs.repeats, options("cadence"), cadence.kind, setCadence)];
    if (cadence.kind === "weekly") parts.push(daysRow(cadence));
    if (cadence.kind === "hours") parts.push(everyRow(cadence));
    parts.push(windowPart(cadence, hints), zoneField(), slots.guarantee);
    return parts;
  }

  /** The days of "Some days": one pressed button per day, in the answer's order. */
  function daysRow(cadence) {
    const days = answer.choices?.days ?? [];
    if (!days.length) return null;
    const on = new Set(cadence.days ?? []);
    const group = h(
      "div",
      { class: "jfo-days", role: "group", "aria-label": w.days ?? w.someDays, "data-k": "days" },
      days.map((d) => {
        const b = h("button", { type: "button", class: ["btn", "jfo-day"], "aria-pressed": on.has(d.value) ? "true" : "false" }, d.label);
        b.addEventListener("click", () => {
          if (on.has(d.value)) on.delete(d.value);
          else on.add(d.value);
          b.setAttribute("aria-pressed", on.has(d.value) ? "true" : "false");
          touched.add("cadence.days");
          set("cadence", { kind: "weekly", days: days.filter((x) => on.has(x.value)).map((x) => x.value) });
        });
        return b;
      }),
    );
    const box = h("div", { class: "fld" }, group);
    reg("cadence.days", group);
    return box;
  }

  /** "Every [n] hours". */
  function everyRow(cadence) {
    const every = input({ value: cadence.every === undefined ? "" : String(cadence.every), attrs: { "data-k": "every", type: "number", inputmode: "numeric", min: "2", "aria-label": w.everyFewHours } });
    every.addEventListener("input", () => set("cadence", { kind: "hours", ...(every.value === "" ? {} : { every: Number(every.value) }) }));
    const line = h("div", { class: "jfo-inline" }, h("span", {}, w.every), every, h("span", {}, w.hours));
    const box = h("div", { class: "fld" }, line);
    reg("cadence.every", every, line);
    return box;
  }

  /**
   * "Only between [start] and [end]": two selects of the answer's times. Off,
   * the selects stay, grey, with the last times or the answer's default; for
   * "every few hours" the box is off with the answer's reason and no times.
   */
  function windowPart(cadence, hints) {
    const hours = cadence.kind === "hours";
    const win = values.window;
    const on = Boolean(win) && !hours;
    const fallback = answer.window_default ?? { start: "", end: "" };
    const box = checkbox({ label: w.onlyBetween, checked: on, disabled: hours, reason: hours ? hints.window : undefined, onChange: (yes) => set("window", yes ? { ...fallback, ...lastWindow } : ((lastWindow = values.window ?? lastWindow), null), true) });
    box.querySelector("input")?.setAttribute("data-k", "window-on");
    const out = h("div", { class: "fld" }, box);
    const times = answer.choices?.window_times ?? [];
    if (hours || !times.length) return out;
    const shown = on ? win : { ...fallback, ...lastWindow };
    const time = (k, name, label) => {
      const el = select({ options: times, value: shown[name] ?? "", attrs: { "data-k": k, "aria-label": label, disabled: !on } });
      el.addEventListener("change", () => set("window", { ...values.window, [name]: el.value }));
      return el;
    };
    const start = time("window-start", "start", w.onlyBetween);
    const end = time("window-end", "end", w.and);
    const line = h("div", { class: ["jfo-inline", "jfo-win", !on && "off"] }, start, h("span", { class: "hint" }, w.and), end);
    out.append(line);
    reg("window.end", end, line);
    reg("window.start", start, line);
    return out;
  }

  function zoneField() {
    const z = check?.zone ?? answer.zone;
    const list = answer.choices?.time_zone ?? (z ? [z] : []);
    if (!list.length) return null;
    const tz = select({ options: list, value: values.time_zone ?? z?.value, attrs: { "data-k": "time_zone" } });
    tz.addEventListener("change", () => set("time_zone", tz.value));
    const f = field({ label: w.timeZone, control: tz });
    reg("time_zone", tz);
    return f;
  }

  function untilPart() {
    const parts = [
      choice(
        "until-kind",
        w.until,
        options("until"),
        untilKind,
        (v) => {
          untilKind = v;
          changed(true);
        },
        { shown: false, error: null },
      ),
    ];
    if (untilKind === "date") parts.push(boundInput("until", "date", w.endDate));
    if (untilKind === "count") parts.push(boundInput("count", "number", w.numberOfRuns));
    return parts;
  }

  /** A native date or number input bound to `values[key]`, named by its label. */
  function boundInput(key, type, name) {
    const el = input({ value: values[key] === undefined || values[key] === null ? "" : String(values[key]), attrs: { "data-k": key, type, "aria-label": name, min: type === "number" ? "1" : undefined } });
    el.addEventListener("input", () => set(key, type === "number" ? (el.value === "" ? null : Number(el.value)) : el.value));
    const box = h("div", { class: "fld" }, el);
    reg(key, el);
    return box;
  }

  /** The limits a run gets now: the answer's line, opening to its rows (read only: the answer gives no editor). */
  function limitsEl() {
    const line = answer.limits_line;
    const rows = answer.limits ?? [];
    if (!line) return null;
    if (!rows.length) return h("div", { class: "jfo-lim" }, icon("right", "s"), line);
    return h("details", { class: "jfo-lim" }, h("summary", {}, icon("right", "s"), line), keyValues(rows.map((r) => ({ label: r.label, value: r.value }))));
  }

  /** A read-only job: the server's reason and rows in place of the fields. */
  function readOnlyEl() {
    const ro = answer.read_only;
    return h("div", { class: "jfo-ro" }, banner({ tone: "plain", icon: ro.icon ?? "info", title: ro.line }), ro.rows?.length ? keyValues(ro.rows) : null);
  }

  /** What the check gives beside the fields: the conflict or gone banner, the errors, the schedule's sentence, the folder hint, the secrets. */
  function drawLines() {
    const elsewhere = check?.changed_elsewhere ?? conflict;
    const notices = [];
    if (elsewhere) notices.push(banner({ tone: "warn", icon: "info", title: elsewhere.title, detail: elsewhere.body, actions: [button({ label: elsewhere.action ?? w.reload, size: "sm", onClick: () => void reloadAnswer(), attrs: { "data-k": "reload" } })] }));
    else if (check?.read_only) notices.push(banner({ tone: "failed", title: check.read_only.line }));
    slots.notice.replaceChildren(...notices);
    slots.guarantee.replaceChildren(...(check?.guarantee ? [callout({ tone: "accent", body: check.guarantee })] : []));
    slots.folder.replaceChildren(...(check?.folder_hint ? [h("span", { class: ["hint", "jfo-warn"] }, check.folder_hint)] : []));
    drawSecrets();
    drawErrors();
  }

  /** Each shown error under its field; one with no field of its own above the form. */
  function drawErrors() {
    const errors = check?.errors ?? {};
    for (const [key, s] of errSlots) {
      const text = errors[key];
      const id = `jfo-err-${key.replace(/\W/g, "-")}`;
      s.slot.replaceChildren(...(text ? [h("span", { class: "err", id }, icon("alert", "s"), text)] : []));
      if (text) s.control.setAttribute("aria-invalid", "true");
      else s.control.removeAttribute("aria-invalid");
      const ids = [text ? id : "", s.base].filter(Boolean).join(" ");
      if (ids) s.control.setAttribute("aria-describedby", ids);
      else s.control.removeAttribute("aria-describedby");
    }
    const loose = Object.entries(errors).filter(([k]) => !errSlots.has(k));
    slots.errors.replaceChildren(...(loose.length ? [callout({ tone: "failed", body: loose.map(([, t]) => h("div", {}, t)) })] : []));
  }

  /** The first field `next` names that has a place in the form takes the focus. */
  function focusFirstWrong(next) {
    const keys = [...(next.save_fields ?? []).map((f) => f.key), ...Object.keys(next.errors ?? {})];
    const key = keys.find((k) => errSlots.has(k));
    if (key) focusIn(errSlots.get(key).control);
  }

  /** Why Save is off, from the server's parts: text as text, each field's name a link that focuses that field. */
  function reasonLine(save) {
    const parts = save.reason_parts ?? [{ text: save.reason }];
    return h(
      "div",
      { class: "prev", id: REASON_ID },
      parts.map((p) => ("field" in p ? h("button", { type: "button", class: "jfo-lk", onclick: () => focusIn(errSlots.get(p.field)?.control) }, p.label) : p.text)),
    );
  }

  function firstRunLine(first) {
    if (!first.at) return h("div", { class: ["prev", first.tone === "warn" && "warn"] }, first.text);
    const chip = bandChip(first.band);
    return h("div", { class: "prev" }, h("b", {}, first.at), chip ? [" ", chip] : null, first.note ? h("small", { class: "jfo-note" }, first.note) : null);
  }

  function drawFooter() {
    if (!answer) return;
    if (answer.read_only) {
      const ro = answer.read_only;
      const remove = ro.remove && ro.remove_state && jobId ? [button({ label: w.removeJob, kind: "danger", size: "lg", onClick: () => void removeJob(ro.remove_state), attrs: { "data-k": "remove" } })] : [];
      slots.footer.replaceChildren(h("div", { class: "prev" }), ...remove, button({ label: w.close, size: "lg", onClick: () => ctx.go(leaveHash()), attrs: { "data-k": "close" } }));
      return;
    }
    const save = check?.save;
    const elsewhere = check?.changed_elsewhere ?? conflict;
    const off = Boolean(elsewhere || check?.read_only);
    const showChecking = checking && (saveWaiting || (!check?.first_run && !save));
    let line;
    if (checkFailed) line = h("div", { class: ["prev", "bad"] }, h("b", {}, w.checkFailed), " ", h("small", {}, w.checkFailedNote), " ", h("button", { type: "button", class: "jfo-lk", onclick: () => void runCheck() }, w.tryAgain));
    else if (showChecking) line = h("div", { class: "prev", "aria-busy": "true" }, spinner(), " ", h("b", {}, w.checking), " ", h("small", {}, w.checkingNote));
    else if (conflict && !check?.changed_elsewhere) line = h("div", { class: "prev" }, conflict.save_off);
    else if (save && !save.allowed && (save.reason_parts || save.reason)) line = reasonLine(save);
    else if (check?.first_run) line = firstRunLine(check.first_run);
    else if (checking) line = h("div", { class: "prev", "aria-busy": "true" }, spinner());
    else line = h("div", { class: "prev" });
    const blocked = saving || showChecking || checkFailed || off || (save && !save.allowed);
    // Off, Save stays focusable (aria-disabled) and is described by the line beside it; a click or Enter puts the focus on the first wrong field.
    const described = line.getAttribute("id") === REASON_ID;
    const saveButton = button({ label: saving ? w.saving : answer.save, kind: "primary", size: "lg", onClick: () => void onSave(), attrs: { "aria-disabled": blocked ? "true" : undefined, "aria-describedby": blocked && described ? REASON_ID : undefined, "data-k": "save" } });
    slots.footer.replaceChildren(
      line,
      button({ label: w.cancel, size: "lg", onClick: () => requestLeave(), attrs: { "data-k": "cancel" } }),
      checkFailed ? h("span", { class: "jfo-save" }, saveButton, h("small", {}, w.needsCheck)) : saveButton,
    );
  }

  // ── leaving ────────────────────────────────────────────────────────────
  function leaveHash() {
    return jobId ? jobHash(jobId) : routeHash({ view: "jobs" });
  }

  /** Leaves for the Jobs list or the job's pane; the app's router asks mayLeave first. */
  function requestLeave() {
    ctx.go(leaveHash());
  }

  /** The form differs from what the answer gave. */
  function unsaved() {
    return Boolean(answer && !answer.read_only && !done && !left && given && changedKeys().length > 0);
  }

  /**
   * The router's "may I leave?": true for an unchanged, read-only, saved or
   * left form; else the check's Discard question, answered by the person.
   */
  async function mayLeave() {
    if (leaving) return false;
    if (!unsaved()) return true;
    let question = check?.discard ?? null;
    if (edits !== checkedEdits) {
      leaving = true;
      const next = await runCheck();
      leaving = false;
      if (left) return true;
      if (next) question = next.discard ?? null;
    }
    if (!question) return true;
    leaving = true;
    const { go } = await confirmDialog({ title: question.title, body: question.body, keep: question.keep, go: question.discard }, { danger: true, root: doc.body });
    leaving = false;
    return go || left;
  }

  /** Remove job… of a read-only job: the job pane's question in place, then the Jobs list. */
  async function removeJob(state) {
    if ((await jobAct(ctx, { job_id: jobId }, "remove", state)) !== true) return;
    done = true;
    ctx.go(routeHash({ view: "jobs" }));
  }

  // ── saving ─────────────────────────────────────────────────────────────
  async function onSave() {
    if (saving || saveWaiting || !answer || conflict || check?.changed_elsewhere || check?.read_only) return;
    touched.add("*");
    saveWaiting = true;
    // The save sends what its check answered for: a check that a newer one took over, or a change typed meanwhile, asks again.
    let next;
    do {
      const seen = edits;
      next = await runCheck();
      if (next && edits !== seen) next = undefined;
    } while (next === undefined && !left);
    saveWaiting = false;
    if (left) return;
    if (!next) return drawFooter();
    if (!next.save?.allowed) return focusFirstWrong(next);
    // An unchanged edit saves nothing: an update would re-plan the job's waiting run for no change.
    if (jobId && changedKeys().length === 0) {
      done = true;
      return ctx.go(jobHash(jobId));
    }
    saving = true;
    drawFooter();
    try {
      const res = jobId ? await ctx.api.post(`/api/jobs/${encodeURIComponent(jobId)}/update`, payload()) : await ctx.api.post("/api/jobs", payload());
      if (left) return;
      ctx.toasts?.show({ text: next.first_run?.toast ?? w.saved });
      done = true;
      ctx.go(jobHash(jobId ?? res?.job_id ?? res?.id));
    } catch (err) {
      if (left) return;
      saving = false;
      // The job stayed in the ledger although its create failed: open it, so a second Save makes no second job.
      if (err instanceof ApiError && err.code === "job_left_in_ledger" && typeof err.body?.job_id === "string") {
        ctx.toasts?.show({ text: err.message, tone: "error" });
        done = true;
        return ctx.go(jobHash(err.body.job_id));
      }
      if (err instanceof ApiError && err.status === 409 && answer.conflict) {
        conflict = answer.conflict;
        drawLines();
        return drawFooter();
      }
      drawFooter();
      ctx.refused(answer.save, err);
    }
  }

  /** Reload after a conflict: the job as stored now, with the fields typed here kept. */
  async function reloadAnswer() {
    let next;
    try {
      next = await fetchAnswer();
    } catch (err) {
      if (!left) ctx.refused(w.reload, err);
      return;
    }
    if (left) return;
    const typed = changedKeys();
    const kept = Object.fromEntries(typed.filter((k) => k in values).map((k) => [k, values[k]]));
    const keep = { runner: typed.includes("runner") ? runner : null, summarize: typed.includes("prompt") ? summarize : null, untilKind: typed.includes("until") || typed.includes("count") ? untilKind : null };
    adopt(next);
    Object.assign(values, kept);
    if (keep.runner) runner = keep.runner;
    if (keep.summarize !== null) summarize = keep.summarize;
    if (keep.untilKind) untilKind = keep.untilKind;
    conflict = null;
    check = { ...check, changed_elsewhere: null, save: null, save_fields: [] };
    edits++;
    draw();
    void runCheck();
  }

  draw();
  void load();

  return {
    reload: () => {},
    actions: { close: () => requestLeave() },
    mayLeave,
    unsaved,
    leave() {
      left = true;
      clearTimeout(timer);
    },
  };
}
