// The new page's app: loads the word list and the shell's views, draws the
// window, follows the route, keeps the live feed, and hands each view and
// pane module a context. A view module exports `render(root, words, ctx)`
// and may return a handle: { reload() (refetch its answer), pill(n) ({ text,
// show }: the words of its "N new events" pill), offline() (the link was
// lost or is back), actions: { <key action>: fn }, leave() }; a list view
// may add paneShown(pane) (the pane moved to another of its rows),
// focusSelected() (the pane closed), wrote() (the pane changed a task) and
// opened() (opening a task marked it read: one change of its own, no reread)
// and changed(event) (it reads a feed event itself: no pill). A view that
// can lose typed work (the job form) adds mayLeave(to) (true, or a promise
// of the person's answer) and unsaved(): the router asks mayLeave before
// any other view opens (a link, a key, the way back, browser Back/Forward),
// and the tab's own close or reload prompt is kept while unsaved() is true.
// A pane module's handle may add changed(ids, event) (a task change from the
// feed). The stubs draw "not built yet" and return nothing.

import * as agenda from "./agenda.js";
import { ApiError, appChannel, get, post, request, SessionExpired, setToken, view as fetchView } from "./api.js";
import { BOOT_WORDS, fill } from "./boot-words.js";
import * as jobForm from "./job-form.js";
import * as jobPane from "./job-pane.js";
import * as jobs from "./jobs.js";
import * as journal from "./journal.js";
import { bindKeys, shortcutsContent } from "./keys.js";
import { applyTheme, button, confirmDialog, focusables, h, openDialog, openPopover, toastHost, uid } from "./kit.js";
import * as settings from "./settings.js";
import { bootFrame, buildShell, expiredPage, mainKey, parseRoute, routeHash, updateCallout, VIEWS } from "./shell.js";
import { createState } from "./state.js";
import { FIX_POSTS, offlineBanner, readinessContent, refreshBanner, statusBanner, statusPill, statusRailDot, statusSidebar, testModeBanner, usagePanel, usagePill, usageSidebar } from "./status.js";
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
  /** The link state the open view last heard of. */
  let wasOffline = false;
  // The update callout's sentence the person dismissed: it stays away until the sentence changes.
  let dismissedUpdate = null;
  /** What each part of the frame was last drawn from: a part redraws only when it changed. */
  const drawn = new Map();
  /** The control that opened the pane: focus goes back to it when the pane closes. */
  let paneOpener = null;

  const offline = () => s.connection === "down";
  /** A dialog, a popover or a confirmation is open: the page's keys wait. */
  const modal = () => Boolean(dialog || usagePop || doc.querySelector?.(".scrim, .pop"));

  /**
   * Replaces `slot`'s children with `nodes` when `key` (what they are drawn
   * from) changed since the last time; the focus stays on the same control
   * (by its text, else its place) and open folds stay open.
   */
  function swap(slot, nodes, key) {
    if (key !== undefined) {
      if (drawn.get(slot) === key) return;
      drawn.set(slot, key);
    }
    const active = doc.activeElement;
    const inside = Boolean(active) && active !== slot && slot.contains(active);
    const at = inside ? focusables(slot).indexOf(active) : -1;
    const text = inside ? active.textContent : null;
    const folds = [...slot.querySelectorAll("details")].map((d) => d.open);
    slot.replaceChildren(...nodes.flat().filter(Boolean));
    [...slot.querySelectorAll("details")].forEach((d, i) => {
      if (folds[i]) d.open = true;
    });
    if (!inside) return;
    const list = focusables(slot);
    (list.find((el) => el.textContent === text) ?? list[at] ?? list[0])?.focus({ preventScroll: true });
  }

  /** After a dialog or panel closed: when its opener was redrawn meanwhile (focus fell to the page), focus `el`, or the first button in it. */
  function refocus(el) {
    if (!el || (doc.activeElement && doc.activeElement !== doc.body)) return;
    (el.tagName?.toLowerCase() === "button" ? el : el.querySelector("button"))?.focus({ preventScroll: true });
  }
  /** The router's one guard: another view opens only when the open one says it may leave. */
  let asking = false;
  /** The hash the router let through without asking (it asked already). */
  let passing = null;
  /** Leaving the open view for `hash` needs its word: it has a guard and `hash` opens another view. */
  const guarded = (hash) => Boolean(mounted.handle?.mayLeave) && mainKey(parseRoute(hash)) !== mounted.key;
  /** Asks the open view, then goes to `hash` when it may leave; a second way out while it asks is ignored. */
  async function leaveFor(hash) {
    if (asking) return;
    asking = true;
    let ok = false;
    try {
      ok = await mounted.handle.mayLeave(hash);
    } finally {
      asking = false;
    }
    if (ok) setHash(hash);
  }
  function setHash(hash) {
    if (win.location.hash === hash) return;
    passing = hash;
    win.location.hash = hash;
  }
  const go = (hash) => {
    if (win.location.hash === hash) return;
    if (guarded(hash)) return void leaveFor(hash);
    setHash(hash);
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
    runFix: (fix) => runFix(fix),
    /** Opens the shortcuts dialog (Settings' Help link). */
    shortcuts: () => openShortcuts(),
    /**
     * The open view's query changed in place (a filter, a search): the
     * address follows without drawing the view again. `push`: a new history
     * entry, so Back restores the query before it; else it replaces the entry.
     */
    setQuery(query, { push = false } = {}) {
      const hash = routeHash({ ...route, query });
      if (win.location.hash === hash) return;
      const hist = win.history;
      if (!hist?.replaceState) return go(hash);
      if (push) hist.pushState(null, "", hash);
      else hist.replaceState(null, "", hash);
      route = parseRoute(hash);
      mounted.key = mainKey(route);
      // The pane's place is read with the list's query: it reads again with the new one.
      if (route.pane?.group === "journal") paneMounted.handle?.changed?.(null);
    },
  };

  // ── fixes from the status ──────────────────────────────────────────────
  async function runFix(fix) {
    if (fix.kind === "open_task") {
      dialog?.close();
      return go(routeHash({ view: "agenda", pane: { kind: "task", id: fix.task_id } }));
    }
    if (fix.kind === "cancel_task") return cancelTask(fix);
    const path = FIX_POSTS[fix.kind];
    if (!path) return;
    try {
      await post(path);
    } catch (err) {
      refused(fix.label, err);
    }
    await store.refetch(["status"]);
  }

  /**
   * "Cancel it…": the held task's Cancel as the fix carries it: not allowed,
   * its reason; with the server's question, the kit's confirmation in its
   * words first; then the cancel. No question is asked that the server did
   * not send.
   */
  async function cancelTask(fix) {
    dialog?.close();
    const state = fix.state ?? { allowed: true };
    if (!state.allowed) return toasts?.show({ text: fill(BOOT_WORDS.refused, { action: fix.label, reason: state.reason }), tone: "error" });
    if (fix.confirm && !(await confirmDialog(fix.confirm)).go) return;
    try {
      await post(`/api/tasks/${encodeURIComponent(fix.task_id)}/cancel`, {});
    } catch (err) {
      refused(fix.label, err);
    }
    await store.refetch(["status", "needs-you"]);
  }

  function openReadiness() {
    if (!s.answers.status) return;
    const titleId = uid("dlg");
    const draw = () =>
      readinessContent(s.answers.status, { words, offline: offline(), onFix: runFix, onClose: () => dialog?.close(), titleId });
    dialog?.close();
    const key = () => JSON.stringify([s.answers.status?.dialog, s.answers.status?.install, offline()]);
    dialog = openDialog(draw(), {
      labelledBy: titleId,
      onClose: () => {
        dialog = null;
        refocus(shell?.statusSlot);
      },
    });
    dialog.element.classList.add("rd");
    drawn.set(dialog.element, key());
    const box = dialog.element;
    dialog.redraw = () => swap(box, draw(), key());
  }

  function openShortcuts() {
    if (dialog?.shortcuts) return dialog.close();
    dialog?.close();
    const titleId = uid("dlg");
    dialog = openDialog(shortcutsContent(words, { titleId, onClose: () => dialog?.close() }), {
      labelledBy: titleId,
      wide: true,
      onClose: () => {
        dialog = null;
        refocus(shell?.shortcutsButton);
      },
    });
    dialog.shortcuts = true;
  }

  // ── the usage panel ────────────────────────────────────────────────────
  function drawUsagePanel() {
    if (!usagePop) return;
    swap(
      usagePop.element,
      usagePanel(usageAnswer, {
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
    // The panel grows when the setup or the spend arrives: placed again, it stays inside the window.
    usagePop.place();
  }

  async function openUsage(anchor) {
    const held = s.answers.usage;
    if (!held?.control) return;
    usageAnswer = held;
    usageUi = { spending: false, connect: null };
    usagePop = openPopover(anchor, h("div"), {
      label: held.control.title,
      onClose: () => {
        usagePop = null;
        refocus(shell?.usageSlot);
      },
    });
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

  /**
   * A mounted module's context: reads carry an abort signal that fires when
   * the module leaves, so an answer for a view no longer shown is never drawn.
   */
  function mountCtx(extra = {}) {
    const ctrl = new AbortController();
    const signal = ctrl.signal;
    // The route, the words and the toasts stay read when asked (a spread would keep their values at mount): a list asks whether the pane is open now.
    const live = Object.create(ctx, Object.getOwnPropertyDescriptors({ ...extra, signal, api: { view: (name, params, init) => fetchView(name, params, { ...init, signal: init?.signal && AbortSignal.any ? AbortSignal.any([init.signal, signal]) : signal }), get: (path, init) => get(path, { ...init, signal }), post } }));
    return { abort: () => ctrl.abort(), ctx: live };
  }

  function leave(m) {
    m.abort?.();
    m.handle?.leave?.();
  }

  function mountMain() {
    const key = mainKey(route);
    if (mounted.key === key) return;
    leave(mounted);
    const mod = route.form ? jobForm : MODULES[route.view];
    shell.content.replaceChildren();
    shell.setRoute(route);
    shell.setHeader();
    root.dataset.state = "view";
    root.dataset.view = route.view;
    const { abort, ctx: viewCtx } = mountCtx();
    mounted = { key, handle: null, abort };
    store.setView(null);
    const handle = mod.render(shell.content, viewWords(), viewCtx) ?? null;
    mounted.handle = handle;
    store.setView(handle);
  }

  /** The pane of the route: a new task or job is a new pane; the earlier one's request is aborted, so its answer is never drawn. */
  function mountPane() {
    const key = route.pane ? `${route.pane.kind}/${route.pane.id}` : null;
    if (paneMounted.key === key) return;
    leave(paneMounted);
    store.setPane(null);
    shell.setRoute(route);
    shell.pane.replaceChildren();
    paneMounted = { key, handle: null };
    if (!route.pane) return;
    const { abort, ctx: paneCtx } = mountCtx({ id: route.pane.id, group: route.pane.group ?? null, wrote: () => mounted.handle?.wrote?.(), opened: () => mounted.handle?.opened?.() });
    paneMounted.abort = abort;
    paneMounted.handle = PANES[route.pane.kind].render(shell.pane, viewWords(), paneCtx) ?? null;
    store.setPane(paneMounted.handle);
  }

  function follow() {
    if (/^#token=/.test(win.location.hash)) return win.location.reload();
    const hash = win.location.hash;
    const through = passing === hash;
    passing = null;
    // Browser Back/Forward or a typed address left a guarded view: its route comes back as a new entry (the one left keeps its
    // address, so a second Back reaches it), then the view is asked.
    if (shell && !through && guarded(hash)) {
      const kept = routeHash(route);
      if (win.history?.pushState) win.history.pushState(null, "", kept);
      else {
        passing = kept;
        win.location.hash = kept;
      }
      void leaveFor(hash);
      return;
    }
    const before = route;
    const active = doc.activeElement;
    route = parseRoute(win.location.hash);
    if (!shell) return;
    mountMain();
    mountPane();
    if (before.view !== route.view) return void shell.app.querySelector("#view-title")?.focus({ preventScroll: true });
    if (route.pane) mounted.handle?.paneShown?.(route.pane);
    // The pane opened: focus moves into it (the pane gives it to its heading). It closed: back to the list's selected row, else what opened it, else the list.
    if (route.pane && !before.pane) {
      paneOpener = active && active !== doc.body ? active : null;
      shell.pane.focus({ preventScroll: true });
    } else if (!route.pane && before.pane) {
      const back = paneOpener?.isConnected ? paneOpener : shell.content;
      paneOpener = null;
      if (!mounted.handle?.focusSelected?.()) back.focus({ preventScroll: true });
    }
  }

  // ── keys ───────────────────────────────────────────────────────────────
  function shellKey(action) {
    if (action.startsWith("view-")) {
      go(`#/${VIEWS[Number(action.slice(5)) - 1]}`);
      return true;
    }
    if (action === "search") {
      // The search shown at this width; none (the rail beside a pane) leaves the key alone.
      const input = shell.searchInputs.find((i) => i.offsetParent !== null);
      if (!input) return false;
      input.focus();
      return true;
    }
    if (action === "shortcuts") {
      openShortcuts();
      return true;
    }
    if (action === "close" && !dialog && route.pane && !paneMounted.handle?.actions?.close) {
      go(routeHash({ ...route, pane: null }));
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
  // The page's one clock: the seconds to the next reconnect try, for "Retrying in {n} s".
  function retryIn() {
    return s.retryAt ? Math.max(0, Math.ceil((s.retryAt - Date.now()) / 1000)) : 0;
  }

  function drawStatus() {
    if (!shell || doc.hidden) return;
    const status = s.answers.status;
    const n = s.connection === "down" ? retryIn() : null;
    const key = JSON.stringify([s.connection, n, status?.title, status?.line, status?.tone, status?.banner?.fixes]);
    swap(shell.statusSlot, [statusSidebar(status, { connection: s.connection, retryIn: n, words, onOpen: openReadiness, onFix: runFix })], key);
  }

  function drawShell() {
    const status = s.answers.status;
    const usage = s.answers.usage;
    shell.setCounts(s.answers["needs-you"]);
    shell.setSettings(status?.can_open_settings === true);
    shell.setTimelineHint(status?.timeline_hint ?? null);
    shell.setAsOf(offline() && s.asOf ? fill(BOOT_WORDS.as_of, { time: s.asOf }) : null);
    drawStatus();
    const usageKey = JSON.stringify(usage?.control ?? null);
    swap(shell.usageSlot, [usageSidebar(usage, { onOpen: openUsage })], usageKey);
    swap(shell.topStatus, [statusPill(status, { onOpen: openReadiness })], JSON.stringify([status?.title, status?.tone]));
    swap(shell.railStatus, [statusRailDot(status, { onOpen: openReadiness })], JSON.stringify([status?.title, status?.tone]));
    swap(shell.topUsage, [usagePill(usage, { onOpen: openUsage })], JSON.stringify([usageKey, usage?.control?.short]));
    const updateLine = s.answers["needs-you"]?.update_line ?? null;
    swap(
      shell.notices,
      [
        testModeBanner(status),
        offline() ? offlineBanner(words, { asOf: s.asOf, onRetry: () => store.retryNow() }) : s.refreshFailed ? refreshBanner({ onRetry: () => store.reloadAll() }) : null,
        statusBanner(status, { offline: offline(), onFix: runFix, onWhy: openReadiness }),
        updateCallout(updateLine, { words, dismissed: dismissedUpdate, onDismiss: (line) => ((dismissedUpdate = line), drawShell()) }),
      ],
      JSON.stringify([status?.test_mode, offline(), s.asOf, s.refreshFailed, status?.tone, status?.banner, status?.dialog?.problems?.[0]?.tone, updateLine === dismissedUpdate ? null : updateLine]),
    );
    const pill = s.pending > 0 ? mounted.handle?.pill?.(s.pending) : null;
    swap(shell.pill, pill ? [h("div", { class: "livep" }, pill.text, button({ label: pill.show, kind: "quiet", size: "sm", onClick: () => store.showPending() }))] : [], JSON.stringify(pill ? [pill.text, pill.show] : null));
    if (dialog?.redraw) dialog.redraw();
    // The link was lost or is back: the view draws its acts grey with the reason, or as sent.
    if (offline() !== wasOffline) {
      wasOffline = offline();
      mounted.handle?.offline?.();
      paneMounted.handle?.offline?.();
    }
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
      countdown = null;
      dialog?.close();
      usagePop?.close(false);
      leave(mounted);
      leave(paneMounted);
      store.setPane(null);
      mounted = { key: null, handle: null };
      paneMounted = { key: null, handle: null };
      shell?.toasts.remove();
      channel.expired();
      shell = null;
      return expiredPage(root, { inApp: channel.inApp });
    }
    if (!shell) {
      if (s.phase !== "ready") return bootFrame(root, { phase: s.phase, failure: s.failure, view: route.view, onRetry: () => void boot() });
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
  // A link to another view while the open one guards: the router asks first.
  doc.addEventListener?.(
    "click",
    (e) => {
      if (e.defaultPrevented || e.button > 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      let a = e.target;
      while (a && a.tagName?.toLowerCase() !== "a") a = a.parentNode;
      const href = a?.getAttribute?.("href");
      if (!href?.startsWith("#/") || !guarded(href)) return;
      e.preventDefault();
      go(href);
    },
    true,
  );
  // Closing or reloading the tab: the browser's own prompt, only while the open view holds unsaved work.
  win.addEventListener("beforeunload", (e) => {
    if (!mounted.handle?.unsaved?.()) return;
    e.preventDefault();
    e.returnValue = "";
  });
  bindKeys(doc, {
    // While a dialog or a panel is open only "?" (to close the shortcuts dialog) reaches the page.
    shell: (a) => Boolean(shell) && (!modal() || (a === "shortcuts" && dialog?.shortcuts)) && shellKey(a),
    view: (a) => Boolean(shell) && !modal() && viewKey(a),
  });
  doc.addEventListener?.("visibilitychange", () => drawStatus());
  draw();
  await boot();

  /** Stops the page: the stream and its timers, and the open view and pane, so no timer of theirs fires later. */
  function stop() {
    store.stop();
    if (countdown) clearInterval(countdown);
    countdown = null;
    leave(mounted);
    leave(paneMounted);
    mounted = { key: null, handle: null };
    paneMounted = { key: null, handle: null };
  }

  return { store, ctx, stop };
}
