// "Will tasks run?" and the Claude limit: the sidebar foot's two blocks, the
// banner, the readiness dialog, the usage panel, and the two pills of a
// narrow window. Everything drawn comes from the status view and the usage
// view as the server words it (docs/spec/ui-client-api.md, "Views for the
// page"); the boot words cover a lost connection.

import { BOOT_WORDS, fill } from "./boot-words.js";
import { actionButton, banner, button, callout, copyChip, dataTable, disclosure, h, keyValues, meter, spinner, statusBlock, statusDot, tag, uid } from "./kit.js";

/** The status view's tone as the kit draws it. */
const BLOCK_TONES = { ok: "plain", checking: "plain", attention: "attention", warn: "warn" };
const CALLOUT_TONES = { attention: "warn", warn: "failed" };
const BANNER_TONES = { attention: "warn", warn: "failed" };
/** A readiness problem's own tone: `danger` when nothing starts until it is fixed, `warn` when some tasks stop or may. */
const PROBLEM_TONES = { danger: "failed", warn: "warn" };
const DOT_TONES = { ok: "ok", checking: "off", attention: "warn", warn: "failed" };
/** Fixes the page carries out itself: a POST, or a route. */
export const FIX_POSTS = { start: "/api/dispatcher/start", install: "/api/service/install" };

/** A fix button's state: the server's, or off with the offline reason while the page has no connection. */
function fixState(fix, offline) {
  if (offline) return { allowed: false, reason: BOOT_WORDS.offline_reason };
  return fix.state ?? { allowed: true };
}

/** The buttons of a problem's fixes (copy chips are drawn apart). */
function fixButtons(fixes, { offline, onFix, size, primary }) {
  return fixes
    .filter((f) => f.kind !== "copy")
    .map((f, i) =>
      actionButton(fixState(f, offline && f.kind in FIX_POSTS), {
        label: f.label,
        size,
        kind: f.kind === "cancel_task" ? "danger" : primary && i === 0 ? "primary" : "secondary",
        onClick: (_state, e) => onFix(f, e?.currentTarget),
      }),
    );
}

/** A copy fix: its lead line and the chip. */
function copyLine(fix) {
  return h("div", { class: "why" }, fix.lead ? [fix.lead, " "] : null, copyChip({ value: fix.value, label: fix.label, copied: BOOT_WORDS.copied }));
}

/**
 * The sidebar's status block. `connection` down draws the lost connection
 * with its countdown (`retryIn`, seconds); else the status view's state, with
 * its Start it as a link when the server offers it now.
 */
export function statusSidebar(status, { connection, retryIn, words, onOpen, onFix }) {
  if (connection === "down") {
    return statusBlock({
      lead: { icon: "off" },
      tone: "attention",
      title: words.status.disconnected,
      line: retryIn > 0 ? fill(BOOT_WORDS.retrying_in, { n: retryIn }) : BOOT_WORDS.retrying_now,
    });
  }
  if (!status) return null;
  const start = status.banner?.fixes?.find((f) => f.kind === "start" && (f.state?.allowed ?? true));
  return statusBlock({
    // `checking`: the server has not heard from a check yet; no OK dot and no alert.
    lead: status.tone === "ok" ? { dot: true } : status.tone === "checking" ? null : { icon: "alert" },
    tone: BLOCK_TONES[status.tone],
    title: status.title,
    line: status.line,
    action: start ? h("button", { type: "button", onclick: (e) => onFix(start, e.currentTarget) }, start.label) : null,
    onClick: onOpen,
    attrs: { "data-tone": status.tone },
  });
}

/** The banner while tasks may not or will not run, with its fixes and Why?; null while they run. */
export function statusBanner(status, { offline, onFix, onWhy }) {
  const b = status?.banner;
  if (!b) return null;
  return banner({
    // The banner says the first problem's sentence, in that problem's tone.
    tone: PROBLEM_TONES[status.dialog?.problems?.[0]?.tone] ?? BANNER_TONES[status.tone] ?? "warn",
    title: b.title,
    detail: b.body,
    actions: [...fixButtons(b.fixes ?? [], { offline, onFix, size: "sm", primary: true }), button({ label: b.why, kind: "quiet", size: "sm", onClick: onWhy })],
  });
}

/** The lost connection, across the main column: when it was lost (the last answer's time), what still works, and Retry now. */
export function offlineBanner(words, { asOf, onRetry }) {
  const detail = asOf ? fill(BOOT_WORDS.disconnected_body_at, { time: asOf }) : BOOT_WORDS.disconnected_body;
  return banner({ tone: "plain", lead: spinner(), title: BOOT_WORDS.disconnected, detail, actions: [button({ label: words.status.retryNow, onClick: onRetry })] });
}

/** The QA flows' fake service manager: the server's test-mode line, a callout (not a banner, so no banner wait matches it); null on a real server. */
export function testModeBanner(status) {
  return status?.test_mode ? callout({ tone: "accent", body: status.test_mode }) : null;
}

/** A refresh failed: the last answers stay, with Retry. */
export function refreshBanner({ onRetry }) {
  return banner({ tone: "plain", icon: "info", title: BOOT_WORDS.refresh_failed, actions: [button({ label: BOOT_WORDS.retry, size: "sm", onClick: onRetry })] });
}

/**
 * A problem's copy chips. A chip listed after "Start it with the Mac" is the
 * terminal way to do the same thing: one way to do one thing, so it shows
 * only while the server does not offer the button (design.md, open question
 * 2). When the page's install is refused, the outcome line under the
 * problems carries the command instead.
 */
function copyFixes(fixes) {
  const install = fixes.findIndex((f) => f.kind === "install");
  return fixes.filter((f, i) => f.kind === "copy" && (install < 0 || i < install));
}

/** The readiness dialog's content: the answer, each problem with its fixes, the last "Start it with the Mac", Details, Close. */
export function readinessContent(status, { words, offline, onFix, onClose, titleId = uid("dlg") }) {
  const d = status.dialog;
  const problems = d.problems.map((p) => {
    const tone = PROBLEM_TONES[p.tone] ?? CALLOUT_TONES[status.tone] ?? "plain";
    const buttons = fixButtons(p.fixes, { offline, onFix, size: "sm", primary: true });
    const copies = copyFixes(p.fixes).map((f) => copyLine(f));
    return callout({ tone, title: p.text, body: [p.hint, buttons.length ? h("div", { class: "acts" }, buttons) : null], why: copies.length ? copies : null });
  });
  const install = status.install;
  return [
    h("h3", { id: titleId }, d.title),
    h("p", {}, d.line),
    problems.length ? h("div", { class: "probs" }, problems) : null,
    d.notes.map((n) => h("p", { class: "hint" }, n)),
    install
      ? callout({ tone: install.state === "failed" ? "failed" : "plain", body: install.line, why: install.command ? copyLine({ kind: "copy", label: words.acts.copy, value: install.command }) : null })
      : null,
    disclosure({ label: d.details_title, content: keyValues(d.details.map((x) => ({ label: x.label, value: x.value, mono: x.copy }))) }),
    h("div", { class: "dft" }, button({ label: words.acts.close, size: "lg", onClick: onClose })),
  ];
}

/** The sidebar's Claude limit block, or null when limit reads are off (never applicable). */
export function usageSidebar(usage, { onOpen }) {
  const c = usage?.control;
  if (!c) return null;
  return statusBlock({
    lead: { icon: "gauge" },
    title: c.title,
    line: c.line,
    action: c.action ? h("button", { type: "button", onclick: (e) => onOpen(e.currentTarget) }, c.action) : null,
    meter: c.pct === null || c.pct === undefined ? null : { pct: c.pct, tone: c.tone },
    onClick: (e) => onOpen(e.currentTarget),
    attrs: { "data-tone": c.tone },
  });
}

/** One provider's windows: label, bar, percent, when it resets. */
function windowRows(windows) {
  if (!windows.length) return null;
  return h(
    "div",
    { class: "uw" },
    windows.map((w) => [h("span", {}, w.label), w.pct === null ? h("span") : meter(w.pct, w.tone), h("b", {}, w.text), h("span", { class: "hint" }, w.resets)]),
  );
}

function partHead(title, sub) {
  return h("div", { class: "uh" }, h("b", {}, title), sub ? h("span", { class: "hint" }, sub) : null);
}

/**
 * The usage panel. `ui`: { spending (a spend scan runs), connect: null |
 * "working" | "done" | "failed" }; handlers onSpend(), onConnect().
 */
export function usagePanel(usage, { words, ui = {}, onSpend, onConnect }) {
  const p = usage?.panel;
  if (!p) return [h("div", { class: "upn" }, partHead(usage?.control?.title ?? "", null), usage?.control?.line ? h("p", { class: "hint" }, usage.control.line) : null)];
  const setup = p.setup;
  const spend = p.spend;
  const claude = p.claude;
  const connectArea = setup
    ? callout({
        title: ui.connect === "done" ? setup.connected : setup.text,
        body: [
          ui.connect === "done" ? null : setup.hint,
          ui.connect === "failed" ? h("div", { class: "why" }, setup.failed, " ", copyChip({ value: setup.command, label: words.acts.copy, copied: BOOT_WORDS.copied })) : null,
          setup.action && ui.connect !== "done" && ui.connect !== "failed"
            ? h("div", { class: "acts" }, button({ label: setup.action, kind: "primary", onClick: onConnect, attrs: { "aria-disabled": ui.connect === "working" ? "true" : undefined } }))
            : null,
          !setup.action && ui.connect !== "done" ? h("div", { class: "why" }, copyChip({ value: setup.command, label: words.acts.copy, copied: BOOT_WORDS.copied })) : null,
        ],
      })
    : null;
  return [
    h(
      "div",
      { class: "upn" },
      partHead(p.title, claude.sub),
      claude.windows.length ? h("p", { class: "hint" }, p.note) : null,
      connectArea,
      setup?.after && ui.connect !== "done" ? h("p", { class: "hint" }, setup.after) : null,
      claude.message ? h("p", { class: "hint" }, claude.message) : null,
      windowRows(claude.windows),
      p.codex ? [h("div", { class: "msep" }), partHead(p.codex.title, p.codex.sub), windowRows(p.codex.windows), p.codex.message ? h("p", { class: "hint" }, p.codex.message) : null] : null,
      spend
        ? [
            h("div", { class: "msep" }),
            partHead(spend.title, spend.sub),
            dataTable({ header: spend.header, groups: spend.groups.map((g) => ({ title: g.title, rows: g.rows.map((r) => ({ label: r.label, cells: [...r.counts, { text: r.cost ?? "" }] })) })) }),
            spend.note ? h("p", { class: "hint" }, spend.note) : null,
          ]
        : claude.windows.length
          ? h("div", { class: ["acts", "ua"] }, button({ label: ui.spending ? p.show_spend.scanning : p.show_spend.label, onClick: onSpend, attrs: { "aria-disabled": ui.spending ? "true" : undefined } }), h("span", { class: "why" }, p.show_spend.hint))
          : null,
      setup && ui.connect !== "done" ? h("p", { class: "hint" }, p.other_way) : null,
    ),
  ];
}

/** The two pills of a narrow window's top: the status and the Claude limit, each opening its own panel. */
export function statusPill(status, { onOpen }) {
  if (!status) return null;
  return h("button", { type: "button", class: "pl", onclick: onOpen }, statusDot(status.title, DOT_TONES[status.tone]));
}

/** The rail's status: the dot alone, named by the status title; it opens the same panel. */
export function statusRailDot(status, { onOpen }) {
  if (!status) return null;
  return h("button", { type: "button", class: "pl", title: status.title, "aria-label": status.title, onclick: onOpen }, statusDot("", DOT_TONES[status.tone]));
}

export function usagePill(usage, { onOpen }) {
  const c = usage?.control;
  if (!c) return null;
  return h("button", { type: "button", class: "pl", onclick: (e) => onOpen(e.currentTarget) }, tag(c.short ?? c.title, "line"));
}
