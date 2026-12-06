// The new page's app: loads the word list and the shell's views, draws the
// window, follows the route, keeps the live feed, and hands each view and
// pane module a context. A view module exports `render(root, words, ctx)`
// and may return a handle: { reload() (refetch its answer), pill(n) ({ text,
// show }: the words of its "N new events" pill), actions: { <key action>:
// fn }, leave() }. The stubs draw "not built yet" and return nothing.

import * as agenda from "./agenda.js";
import { ApiError, appChannel, get, post, request, SessionExpired, setToken, view as fetchView } from "./api.js";
import { BOOT_WORDS, fill } from "./boot-words.js";
import * as jobForm from "./job-form.js";
import * as jobPane from "./job-pane.js";
import * as jobs from "./jobs.js";
import * as journal from "./journal.js";
import { bindKeys, shortcutsContent } from "./keys.js";
import { applyTheme, button, h, openDialog, openPopover, toastHost, uid } from "./kit.js";
import * as settings from "./settings.js";
import { bootFrame, buildShell, expiredPage, mainKey, parseRoute, routeHash, VIEWS } from "./shell.js";
import { createState } from "./state.js";
import { FIX_POSTS, offlineBanner, readinessContent, refreshBanner, statusBanner, statusPill, statusSidebar, usagePanel, usagePill, usageSidebar } from "./status.js";
import * as taskPane from "./task-pane.js";
import * as timeline from "./timeline.js";

const MODULES = { agenda, journal, jobs, timeline, settings };
const PANES = { task: taskPane, job: jobPane };

/** Starts the page in `root` with `token`. */
export async function start(root, token, { win = globalThis, doc = globalThis.document } = {}) {
  setToken(token);
  const channel = appChannel(win);
  const store = createState({ api: { view: fetchView, request }, doc, onTheme: (theme) => applyTheme(theme) });
  const s = store.state;
  let shell = null;
  let toasts = null;
  let words = null;
  let route = parseRoute(win.location.hash);
  let mounted = { key: null, handle: null };
  let paneMounted = { key: null, handle: null };
  let dialog = null;
  let usageUi = { spending: false, connect: null };
  let usageAnswer = null;
  let usagePop = null;
  let countdown = null;

  const offline = () => s.connection === "down";
  const go = (hash) => {
    if (win.location.hash === hash) return;
    win.location.hash = hash;
  };

  /** A refused or failed write as one toast: the server's sentence, or the network's. */
  function refused(label, err) {
    if (err instanceof SessionExpired) return store.expire();
    const text = err instanceof ApiError && err.message ? fill(BOOT_WORDS.refused, { action: label, reason: err.message }) : BOOT_WORDS.network_error;
    toasts?.show({ text, tone: "error" });
  }

  const ctx = {
    get words() {
      return words;
    },
    get route() {
      return route;
    },
    api: { view: fetchView, get, post },
    go,
    refused,
    offline,
    get toasts() {
      return toasts;
    },
    setHeader: (parts) => shell?.setHeader(parts),
    refetch: (names) => store.refetch(names),
  };

  // ── fixes from the status ──────────────────────────────────────────────
  async function runFix(fix) {
    if (fix.kind === "open_task" || fix.kind === "cancel_task") {
      // Cancel lives in the task's pane, with its undo.
      dialog?.close();
      return go(routeHash({ view: "agenda", pane: { kind: "task", id: fix.task_id } }));
    }
    const path = FIX_POSTS[fix.kind];
    if (!path) return;
    try {
      await post(path);
    } catch (err) {
      refused(fix.label, err);
    }
    await store.refetch(["status"]);
  }

  function openReadiness() {
    if (!s.answers.status) return;
    const titleId = uid("dlg");
    const draw = () =>
      readinessContent(s.answers.status, { words, offline: offline(), onFix: runFix, onClose: () => dialog?.close(), titleId });
    dialog?.close();
    dialog = openDialog(draw(), { labelledBy: titleId, onClose: () => (dialog = null) });
    dialog.element.classList.add("rd");
    dialog.redraw = () => dialog.element.replaceChildren(...draw().flat().filter(Boolean));
  }

  function openShortcuts() {
    if (dialog?.shortcuts) return dialog.close();
    dialog?.close();
    const titleId = uid("dlg");
    dialog = openDialog(shortcutsContent(words, { titleId, onClose: () => dialog?.close() }), { labelledBy: titleId, wide: true, onClose: () => (dialog = null) });
    dialog.shortcuts = true;
  }

  // ── the usage panel ────────────────────────────────────────────────────
  function drawUsagePanel() {
    if (!usagePop) return;
    usagePop.element.replaceChildren(
      ...usagePanel(usageAnswer, {
        words,
        ui: usageUi,
        onSpend: async () => {
          if (usageUi.spending) return;
          usageUi.spending = true;
          drawUsagePanel();
          try {
            usageAnswer = await fetchView("usage", { spend: "1" });
          } catch (err) {
            refused(usageAnswer?.panel?.show_spend?.label ?? "", err);
          }
          usageUi.spending = false;
          drawUsagePanel();
        },
        onConnect: async () => {
          if (usageUi.connect === "working") return;
          usageUi.connect = "working";
          drawUsagePanel();
          try {
            await post("/api/usage/statusline");
            usageUi.connect = "done";
          } catch (err) {
            if (err instanceof SessionExpired) return store.expire();
            usageUi.connect = "failed";
          }
          drawUsagePanel();
          void store.refetch(["usage"]);
        },
      }),
    );
  }

  async function openUsage(anchor) {
    const held = s.answers.usage;
    if (!held?.control) return;
    usageAnswer = held;
    usageUi = { spending: false, connect: null };
    usagePop = openPopover(anchor, h("div"), { label: held.control.title, onClose: () => (usagePop = null) });
    drawUsagePanel();
    // Claude Code's settings are read only when the reading is missing or old.
    if (held.control.state === "setup" || held.control.state === "old") {
      try {
        usageAnswer = await fetchView("usage", { setup: "1" });
        drawUsagePanel();
      } catch (err) {
        if (err instanceof SessionExpired) store.expire();
      }
    }
  }

  // ── views and the pane ─────────────────────────────────────────────────
  const viewWords = () => ({ ...words, not_built: BOOT_WORDS.not_built });

  function mountMain() {
    const key = mainKey(route);
    if (mounted.key === key) return;
    mounted.handle?.leave?.();
    const mod = route.form ? jobForm : MODULES[route.view];
    shell.content.replaceChildren();
    shell.setRoute(route);
    shell.setHeader();
    root.dataset.state = "view";
    root.dataset.view = route.view;
    const handle = mod.render(shell.content, viewWords(), ctx) ?? null;
    mounted = { key, handle };
    store.setView(handle);
  }

  function mountPane() {
    const key = route.pane ? `${route.pane.kind}/${route.pane.id}` : null;
    if (paneMounted.key === key) return;
    paneMounted.handle?.leave?.();
    shell.setRoute(route);
    shell.pane.replaceChildren();
    paneMounted = { key, handle: null };
    if (!route.pane) return;
    paneMounted.handle = PANES[route.pane.kind].render(shell.pane, viewWords(), { ...ctx, id: route.pane.id }) ?? null;
  }

  function follow() {
    if (/^#token=/.test(win.location.hash)) return win.location.reload();
    const before = route;
    route = parseRoute(win.location.hash);
    if (!shell) return;
    mountMain();
    mountPane();
    if (before.view !== route.view) shell.app.querySelector("#view-title")?.focus({ preventScroll: true });
  }

  // ── keys ───────────────────────────────────────────────────────────────
  function shellKey(action) {
    if (action.startsWith("view-")) {
      go(`#/${VIEWS[Number(action.slice(5)) - 1]}`);
      return true;
    }
    if (action === "search") {
      const input = shell.searchInputs.find((i) => i.offsetParent !== null) ?? shell.searchInputs[0];
      input.focus();
      return true;
    }
    if (action === "shortcuts") {
      openShortcuts();
      return true;
    }
    if (action === "close" && !dialog && route.pane && !paneMounted.handle?.actions?.close) {
      go(routeHash({ ...route, pane: null }));
      shell.content.focus({ preventScroll: true });
      return true;
    }
    return false;
  }

  function viewKey(action) {
    const fn = paneMounted.handle?.actions?.[action] ?? mounted.handle?.actions?.[action];
    if (!fn) return false;
    fn();
    return true;
  }

  // ── drawing ────────────────────────────────────────────────────────────
  function retryIn() {
    return s.retryAt ? Math.max(0, Math.ceil((s.retryAt - Date.now()) / 1000)) : 0;
  }

  function drawStatus() {
    const status = s.answers.status;
    shell.statusSlot.replaceChildren(
      ...[statusSidebar(status, { connection: s.connection, retryIn: retryIn(), words, onOpen: openReadiness, onFix: runFix })].filter(Boolean),
    );
  }

  function drawShell() {
    const status = s.answers.status;
    const usage = s.answers.usage;
    shell.setCounts(s.answers["needs-you"]);
    shell.setSettings(Boolean(status));
    drawStatus();
    shell.usageSlot.replaceChildren(...[usageSidebar(usage, { onOpen: openUsage })].filter(Boolean));
    shell.topStatus.replaceChildren(...[statusPill(status, { onOpen: openReadiness })].filter(Boolean));
    shell.topUsage.replaceChildren(...[usagePill(usage, { onOpen: openUsage })].filter(Boolean));
    const notices = [];
    if (offline()) notices.push(offlineBanner(words, { onRetry: () => store.retryNow() }));
    else if (s.refreshFailed) notices.push(refreshBanner({ onRetry: () => store.reloadAll() }));
    const b = statusBanner(status, { offline: offline(), onFix: runFix, onWhy: openReadiness });
    if (b) notices.push(b);
    shell.notices.replaceChildren(...notices);
    const pill = s.pending > 0 ? mounted.handle?.pill?.(s.pending) : null;
    shell.pill.replaceChildren(...(pill ? [h("div", { class: "livep", role: "status" }, pill.text, button({ label: pill.show, kind: "quiet", size: "sm", onClick: () => store.showPending() }))] : []));
    if (dialog?.redraw) dialog.redraw();
    if (offline() && !countdown) countdown = setInterval(drawStatus, 1000);
    if (!offline() && countdown) {
      clearInterval(countdown);
      countdown = null;
    }
  }

  function draw() {
    if (s.phase === "expired") {
      store.stop();
      if (countdown) clearInterval(countdown);
      dialog?.close();
      channel.expired();
      shell = null;
      return expiredPage(root, { inApp: channel.inApp });
    }
    if (!shell) {
      if (s.phase !== "ready") return bootFrame(root, { phase: s.phase, failure: s.failure, onRetry: () => void boot() });
      words = s.words;
      shell = buildShell(root, words, { onSearch: (text) => go(`#/journal?q=${encodeURIComponent(text)}`), onShortcuts: openShortcuts });
      toasts = toastHost(shell.toasts);
      mounted = { key: null, handle: null };
      paneMounted = { key: null, handle: null };
      mountMain();
      mountPane();
    }
    drawShell();
  }

  async function boot() {
    await store.load();
    if (s.phase === "ready") store.start();
  }

  store.subscribe(draw);
  win.addEventListener("hashchange", follow);
  bindKeys(doc, { shell: (a) => Boolean(shell) && shellKey(a), view: (a) => Boolean(shell) && viewKey(a) });
  draw();
  await boot();
  return { store, ctx };
}
