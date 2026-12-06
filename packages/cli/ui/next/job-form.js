// The job form (design.md "Job form"; mockups `job-new-prompt`,
// `job-new-command`, `job-cadences`): THE job editor, for a new prompt or
// command job, a template, and an existing job, drawn from
// `GET /api/view/job-form[?job=<id>|?template=<id>]`.
//
// - One 480 px column in three questions (What it does, When, Until) and
//   Tell me, the limits line under them, the footer with the first run,
//   Cancel and Save. Every label, hint, value and sentence is the answer's
//   or the word list's; a control whose words neither gives is not drawn.
// - What the person typed stays: switching Runs, Repeats or Until keeps
//   every value; only what the chosen kind uses is sent.
// - The schedule's sentence, the first run, the folder hint and the zone's
//   name come from `POST /api/view/job-form/check`, read after a short pause
//   in typing; it sends no touched field, so it names no error (errors,
//   the conflict and the read-only state are drawn by the next unit).
// - The heading takes the focus when the form opens; Tab runs top to
//   bottom. No key of its own: Escape follows the frame's rule.
// - Job names, prompts, commands, folders and secret names are untrusted:
//   text nodes and input values only.

import { ApiError, SessionExpired, zone } from "./api.js";
import { jobHash } from "./jobs.js";
import { button, callout, checkbox, field, form, formSection, h, icon, input, loadingBlock, segmented, select, spinner, textarea } from "./kit.js";
import { routeHash } from "./shell.js";

/** The word of each Runs value, in the form's order. */
export const RUNS = [
  ["prompt", "aPrompt"],
  ["command", "aCommand"],
];
/** The word of each Tools value. */
export const TOOLS = [
  ["none", "toolsNone"],
  ["files", "toolsFiles"],
  ["web", "toolsWeb"],
];
/** The word of each Repeats kind (the cadence's `kind`). */
export const REPEATS = [
  ["daily", "everyDay"],
  ["weekdays", "weekdays"],
  ["weekly", "someDays"],
  ["hours", "everyFewHours"],
];
/** The word of each Until choice. */
export const UNTIL = [
  ["none", "noEnd"],
  ["date", "aDate"],
  ["count", "aNumberOfRuns"],
];
/** The word of each Tell me value. */
export const NOTIFY = [
  ["every_run", "everyRun"],
  ["failures", "onlyFailures"],
  ["summary", "onlySummary"],
];
/** The fields whose change asks the check again: the schedule, the zone and the folder. */
const CHECKED = new Set(["cadence", "time_zone", "until", "count", "cwd"]);
/** The pause after the last change before the check is asked. */
export const CHECK_PAUSE_MS = 400;
const CHECK_PATH = "/api/view/job-form/check";
/** What takes the focus back after a redraw, inside the element that held it. */
const CONTROLS = ["input", "textarea", "select", "button"].join();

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
  /** The fields as the answer gave them: an edit sends only what differs. */
  let given = null;
  let runner = "prompt";
  let summarize = false;
  let untilKind = "none";
  /** The cadence of each kind as last set, so switching back keeps its days or hours. */
  const cadences = {};
  let check = null;
  let checking = false;
  let checkFailed = false;
  let checkSeq = 0;
  let timer = null;
  let saving = false;
  let newSecret = "";

  // The frame's title is the view's ("Jobs"): the form names itself and adds its way back.
  const heading = doc.getElementById?.("view-title") ?? null;
  const frameTitle = heading?.textContent ?? "";
  const back = button({ label: w.back, kind: "quiet", icon: "left", onClick: leaveForm, attrs: { class: ["btn", "qt", "jfo-back"] } });
  heading?.before(back);

  const body = h("div", { class: "jfo" });
  root.replaceChildren(body);

  // ── loading ────────────────────────────────────────────────────────────
  async function load() {
    let next;
    try {
      next = await ctx.api.view("job-form", jobId ? { job: jobId } : template ? { template } : {});
    } catch (err) {
      if (left) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      if (err instanceof ApiError && err.status === 404) missing = err.body?.text ?? err.message;
      else failure = err instanceof ApiError ? "error" : "unreachable";
      return draw(true);
    }
    if (left) return;
    answer = next;
    failure = null;
    missing = null;
    values = structuredClone(next.values ?? {});
    runner = values.runner === "command" ? "command" : "prompt";
    summarize = runner === "command" && typeof values.prompt === "string" && values.prompt.length > 0;
    untilKind = values.until ? "date" : values.count ? "count" : "none";
    if (values.cadence) cadences[values.cadence.kind] = values.cadence;
    given = fields();
    check = jobId ? { guarantee: next.guarantee ?? null, zone: next.zone ?? null } : { zone: next.zone ?? null };
    if (heading) heading.textContent = next.title;
    draw(true);
    askCheck(0);
  }

  // ── what is sent ───────────────────────────────────────────────────────
  /** The fields of the form as typed, with only what the chosen kinds use. */
  function fields() {
    const v = values;
    const out = { title: v.title ?? "", runner, notify: v.notify, cadence: v.cadence, window: v.window ?? null, time_zone: v.time_zone, cwd: v.cwd ?? null, provider: v.provider, model: v.model ?? null };
    if (runner === "prompt") Object.assign(out, { prompt: v.prompt ?? "", tools: v.tools });
    else {
      Object.assign(out, { command: v.command ?? "", secrets: v.secrets ?? [] });
      if (summarize) out.prompt = v.prompt ?? "";
    }
    out.until = untilKind === "date" ? (v.until ?? "") : null;
    out.count = untilKind === "count" ? (v.count ?? null) : null;
    if (v.caps !== undefined) out.caps = v.caps;
    return out;
  }

  /** What a save sends: every set field for a new job; for an edit, what differs from the answer and the revision. */
  function payload() {
    const now = fields();
    if (!jobId) return Object.fromEntries(Object.entries(now).filter(([, x]) => x !== null && x !== undefined));
    const changed = Object.fromEntries(Object.entries(now).filter(([k, x]) => JSON.stringify(x ?? null) !== JSON.stringify(given[k] ?? null)));
    for (const k of Object.keys(given)) if (!(k in now)) changed[k] = null;
    return { ...changed, revision: answer.revision };
  }

  // ── the check ──────────────────────────────────────────────────────────
  function askCheck(pause = CHECK_PAUSE_MS) {
    clearTimeout(timer);
    timer = setTimeout(runCheck, pause);
  }

  async function runCheck() {
    if (left || !answer) return;
    const mine = ++checkSeq;
    checking = true;
    checkFailed = false;
    drawFooter();
    const tz = zone();
    let next;
    try {
      next = await ctx.api.post(`${CHECK_PATH}${tz ? `?${new URLSearchParams({ tz })}` : ""}`, { fields: { ...fields(), revision: answer.revision ?? undefined }, touched: [] });
    } catch (err) {
      if (left || mine !== checkSeq) return;
      if (err instanceof SessionExpired) return ctx.refused("", err);
      checking = false;
      checkFailed = true;
      return drawFooter();
    }
    if (left || mine !== checkSeq) return;
    checking = false;
    check = next;
    drawLines();
    drawFooter();
  }

  // ── changes ────────────────────────────────────────────────────────────
  function set(key, value, redraw = false) {
    values[key] = value;
    if (redraw) draw();
    if (CHECKED.has(key)) askCheck();
  }

  function setCadence(kind) {
    const prev = values.cadence;
    if (prev) cadences[prev.kind] = prev;
    set("cadence", cadences[kind] ?? { kind }, true);
  }

  // ── drawing ────────────────────────────────────────────────────────────
  const slots = { guarantee: h("div"), folder: h("div"), footer: h("div", { class: "ftr" }) };

  function draw(focusHeading = false) {
    if (left) return;
    const active = doc.activeElement;
    const key = active && body.contains(active) ? active.closest?.("[data-k]")?.getAttribute("data-k") : null;
    if (missing) body.replaceChildren(h("div", { class: "jfo-gone" }, h("p", { class: "hint" }, missing)));
    else if (failure) body.replaceChildren(failedEl());
    else if (!answer) body.replaceChildren(loadingBlock({ label: words.loading.loading, lines: [60, 40, 80, 50] }));
    else {
      body.replaceChildren(formEl(), slots.footer);
      drawLines();
      drawFooter();
    }
    if (focusHeading && (answer || failure || missing)) heading?.focus({ preventScroll: true });
    else if (key) {
      const el = body.querySelector(`[data-k="${key}"]`);
      (el?.querySelector('[role="radio"][aria-checked="true"]') ?? (el?.matches?.(CONTROLS) ? el : el?.querySelector(CONTROLS)))?.focus({ preventScroll: true });
    }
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

  /** A segmented choice of `pairs` ([value, word key]) with its label above; `k` keeps the focus across a redraw. */
  function choice(k, label, pairs, value, onChange, { shown = true } = {}) {
    const seg = segmented({ label, options: pairs.map(([v, word]) => ({ value: v, label: w[word] })), value, onChange });
    seg.setAttribute("data-k", k);
    return h("div", { class: "fld" }, shown ? h("span", { class: "lab" }, label) : null, seg);
  }

  /** A text field bound to `values[key]`. */
  function textField(key, label, { area, mono, hint, type, placeholder } = {}) {
    const attrs = { "data-k": key, type: area ? undefined : (type ?? "text"), placeholder, spellcheck: mono ? "false" : undefined };
    const value = values[key] ?? "";
    const control = area ? textarea({ value: String(value), mono, attrs }) : input({ value: String(value), mono, attrs });
    control.addEventListener("input", () => set(key, type === "number" ? (control.value === "" ? null : Number(control.value)) : control.value));
    return field({ label, hint, control });
  }

  function formEl() {
    const hints = answer.hints ?? {};
    const prompt = runner === "prompt";
    return form(
      formSection(
        w.whatItDoes,
        textField("title", w.title),
        h(
          "div",
          { class: "fld" },
          h("span", { class: "lab" }, w.runs),
          (() => {
            const seg = segmented({
              label: w.runs,
              options: RUNS.map(([v, word]) => ({ value: v, label: w[word] })),
              value: runner,
              onChange: (v) => {
                runner = v;
                draw();
                askCheck();
              },
            });
            seg.setAttribute("data-k", "runner");
            return seg;
          })(),
          prompt && hints.prompt ? h("span", { class: "hint" }, hints.prompt) : null,
        ),
        prompt ? promptPart() : commandPart(hints),
        folderField(),
        prompt ? null : summaryPart(hints),
      ),
      formSection(w.when, whenPart()),
      formSection(w.until, untilPart()),
      formSection(w.tellMe, choice("notify", w.tellMe, NOTIFY, values.notify, (v) => set("notify", v), { shown: false }), hints.notify ? h("span", { class: ["hint", "jfo-under"] }, hints.notify) : null),
      answer.limits_line ? h("div", { class: "jfo-lim" }, icon("right", "s"), answer.limits_line) : null,
    );
  }

  function promptPart() {
    const tools = select({ options: TOOLS.map(([v, word]) => ({ value: v, label: w[word] })), value: values.tools, attrs: { "data-k": "tools" } });
    tools.addEventListener("change", () => set("tools", tools.value));
    return [textField("prompt", w.prompt, { area: true }), field({ label: w.tools, control: tools })];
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
    const label = hints.secrets ?? w.secrets;
    return h(
      "div",
      { class: "fld", role: "group", "aria-label": label },
      h("span", { class: "lab" }, label),
      h(
        "div",
        { class: "jfo-secrets" },
        names.map((n) => h("div", { class: ["inp", "jfo-secret"] }, h("span", { class: "mono" }, n))),
        names.length && hints.secretValue ? h("span", { class: "hint" }, hints.secretValue) : null,
        h("div", { class: "pair" }, entry, h("span", {}, button({ label: w.add, onClick: add, attrs: { "data-k": "secret-add" } }))),
      ),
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
        draw();
        askCheck();
      },
    });
    box.querySelector("input")?.setAttribute("data-k", "summarize");
    const area = textarea({ value: String(values.prompt ?? ""), attrs: { "data-k": "prompt", "aria-label": w.prompt } });
    area.addEventListener("input", () => set("prompt", area.value));
    return h("div", { class: "fld" }, box, summarize ? area : null, summarize && hints.summary ? h("span", { class: "hint" }, hints.summary) : null);
  }

  function whenPart() {
    const cadence = values.cadence ?? { kind: "daily" };
    const parts = [choice("cadence", words.jobs.repeats, REPEATS, cadence.kind, setCadence)];
    if (cadence.kind === "hours") {
      const every = input({ value: cadence.every === undefined ? "" : String(cadence.every), attrs: { "data-k": "every", type: "number", inputmode: "numeric", "aria-label": w.everyFewHours } });
      every.addEventListener("input", () => set("cadence", { kind: "hours", ...(every.value === "" ? {} : { every: Number(every.value) }) }));
      parts.push(h("div", { class: "fld" }, every));
    }
    const z = check?.zone ?? answer.zone;
    if (z) {
      const tz = select({ options: [{ value: z.value, label: z.label }], value: z.value, attrs: { "data-k": "time_zone" } });
      parts.push(field({ label: w.timeZone, control: tz }));
    }
    parts.push(slots.guarantee);
    return parts;
  }

  function untilPart() {
    const parts = [
      choice("until-kind", w.until, UNTIL, untilKind, (v) => {
        untilKind = v;
        draw();
        askCheck();
      }, { shown: false }),
    ];
    if (untilKind === "date") parts.push(h("div", { class: "fld" }, boundInput("until", "date", w.aDate)));
    if (untilKind === "count") parts.push(h("div", { class: "fld" }, boundInput("count", "number", w.aNumberOfRuns)));
    return parts;
  }

  /** A native date or number input bound to `values[key]`, named by its choice's word. */
  function boundInput(key, type, name) {
    const el = input({ value: values[key] === undefined || values[key] === null ? "" : String(values[key]), attrs: { "data-k": key, type, "aria-label": name, min: type === "number" ? "1" : undefined } });
    el.addEventListener("input", () => set(key, type === "number" ? (el.value === "" ? null : Number(el.value)) : el.value));
    return el;
  }

  /** The lines the check gives: the schedule's sentence and the folder hint. */
  function drawLines() {
    slots.guarantee.replaceChildren(...(check?.guarantee ? [callout({ tone: "accent", body: check.guarantee })] : []));
    slots.folder.replaceChildren(...(check?.folder_hint ? [h("span", { class: ["hint", "jfo-warn"] }, check.folder_hint)] : []));
  }

  function drawFooter() {
    if (!answer) return;
    const first = check?.first_run;
    let line = null;
    if (checking && !first) line = h("div", { class: "prev", "aria-busy": "true" }, spinner());
    else if (first) line = h("div", { class: ["prev", first.tone === "warn" && "warn"] }, first.text);
    else line = h("div", { class: "prev" });
    if (checkFailed) line.append(" ", button({ label: words.loading.retry, kind: "quiet", size: "sm", onClick: () => askCheck(0) }));
    const save = button({ label: saving ? w.saving : answer.save, kind: "primary", size: "lg", onClick: onSave, attrs: { "aria-disabled": saving ? "true" : undefined, "data-k": "save" } });
    slots.footer.replaceChildren(line, button({ label: w.cancel, size: "lg", onClick: leaveForm, attrs: { "data-k": "cancel" } }), save);
  }

  // ── leaving and saving ─────────────────────────────────────────────────
  function leaveForm() {
    ctx.go(jobId ? jobHash(jobId) : routeHash({ view: "jobs" }));
  }

  async function onSave() {
    if (saving || !answer) return;
    saving = true;
    drawFooter();
    try {
      const res = jobId ? await ctx.api.post(`/api/jobs/${encodeURIComponent(jobId)}/update`, payload()) : await ctx.api.post("/api/jobs", payload());
      if (left) return;
      ctx.go(jobHash(jobId ?? res?.job_id ?? res?.id));
    } catch (err) {
      if (left) return;
      saving = false;
      drawFooter();
      ctx.refused(answer.save, err);
    }
  }

  draw();
  void load();

  return {
    reload: () => {},
    leave() {
      left = true;
      clearTimeout(timer);
      back.remove();
      if (heading) heading.textContent = frameTitle;
    },
  };
}
