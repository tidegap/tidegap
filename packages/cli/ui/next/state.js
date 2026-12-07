// The page's state: the word list, the last answer of each shell view with
// the ledger change count it was read at, the connection, and the live feed.
//
// - Load: the word list first (nothing is drawn with words before it), then
//   the status, needs-you and usage views. A failed first load is a state of
//   its own with Retry; a failed refresh keeps the last answers and says so.
// - Live feed: one event stream, read over fetch so the bearer header
//   applies. A `tasks` event refetches the sidebar's views (needs-you,
//   status) and, for the open view, only counts: the view shows "N new
//   events" and refetches once on Show, so no row moves under the reader
//   (R9); a view with `changed(event)` (the Jobs list) reads the event
//   itself instead. The open pane hears every `tasks` event with its ids
//   (and the event) and refetches itself. An event with no ids, and a reconnect's hello, reload
//   everything.
//   An `appearance` event sets the theme; it and a `settings` event reach the
//   open view's setting(name, data) (Settings reads its answer again).
// - A hidden page refetches nothing: it notes what it missed and catches up
//   once when shown (the old page's rule since #342). The status and usage
//   views are refetched every 60 s while shown, every view at local midnight.
// - A dropped stream reconnects with backoff (1 s doubling to 30 s, each
//   wait drawn from its upper half so open pages do not retry in step); the
//   wait starts over only after a stream stayed up a while. A stream that
//   sends nothing for 45 s (the server's keep-alive is every 15 s) counts as
//   dropped. `retryNow()` cuts the wait short, as does the page being shown.
// - An older answer never replaces a newer one (`version`).

import { SessionExpired, setToken } from "./api.js";

export const STATUS_POLL_MS = 60_000;
export const RETRY_FIRST_MS = 1_000;
export const RETRY_MAX_MS = 30_000;
/** A stream that stayed up this long was healthy: the next drop waits RETRY_FIRST_MS again. */
export const STREAM_HEALTHY_MS = 30_000;
/** No byte for this long (three of the server's 15 s keep-alives): the stream is dropped. */
export const STREAM_SILENT_MS = 45_000;
/** The views the shell itself draws: the sidebar counts, the status, the Claude limit. */
export const SHELL_VIEWS = ["needs-you", "status", "usage"];
/** What a ledger change can move in the shell (usage is not on the ledger). */
const ON_CHANGE = ["needs-you", "status"];
/** What ages without a ledger change ("Checked 2 min ago", an old limit reading): refetched every 60 s while shown. */
const POLLED = ["status", "usage"];
/** Without these the frame cannot be drawn; usage is optional. */
const NEEDED = ["needs-you", "status"];

/** One SSE message: its event name and its JSON data (null when it has none or is not JSON). */
export function parseEvent(text) {
  const name = /^event: (.+)$/m.exec(text)?.[1] ?? null;
  const raw = /^data: (.*)$/m.exec(text)?.[1];
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }
  return { name, data };
}

/** Milliseconds from `ms` to the next local midnight. */
export function untilMidnight(ms) {
  const next = new Date(ms);
  next.setHours(24, 0, 0, 0);
  return next.getTime() - ms;
}

/**
 * The page's state. `api`: { view(name, params), request(path) }; `doc`: the
 * document (`hidden`, `visibilitychange`); `timers`: setTimeout and friends;
 * `onTheme(theme)`: an appearance event.
 */
export function createState({ api, doc = globalThis.document, timers = globalThis, now = () => Date.now(), random = Math.random, onTheme = () => {} }) {
  const s = {
    words: null,
    answers: Object.fromEntries(SHELL_VIEWS.map((n) => [n, null])),
    /** loading, ready, failed (the first load), expired. */
    phase: "loading",
    /** Why the first load failed: `error` (the server answered with one) or `unreachable`. */
    failure: null,
    /** A refetch after the first load failed; the last answers stay. */
    refreshFailed: false,
    /** connecting, live, down. */
    connection: "connecting",
    /** While down: when the next try starts (ms). */
    retryAt: null,
    /** Changes the open view has not shown yet (its "N new events" pill). */
    pending: 0,
    /** The time of the last answer the server sent (`as_of`, "14:31"): shown while the link is lost. */
    asOf: null,
  };
  const listeners = new Set();
  const inflight = new Map();
  const queued = new Set();
  /** The views whose last refetch failed. */
  const failed = new Set();
  const missed = { names: new Set(), view: false, pane: false };
  let view = null;
  /** The open pane: `changed(ids)` on each task change (null: anything may have changed). */
  let pane = null;
  let wake = null;
  let pollTimer = null;
  let midnightTimer = null;
  let stopped = false;
  /** The open stream's abort: stop() and a silent stream end it. */
  let abortStream = null;

  const notify = () => {
    for (const fn of listeners) fn(s);
  };
  const hidden = () => doc?.hidden === true;

  function expire() {
    if (s.phase === "expired") return;
    // A refused token is never sent again: every later request stops before the network.
    setToken(null);
    s.phase = "expired";
    stop();
    notify();
  }

  /** Keeps `next` unless the answer held is newer. */
  function keep(name, next) {
    const held = s.answers[name];
    if (typeof next?.as_of === "string") s.asOf = next.as_of;
    if (held && typeof held.version === "number" && typeof next?.version === "number" && next.version < held.version) return;
    s.answers[name] = next;
  }

  async function fetchOne(name) {
    try {
      keep(name, await api.view(name));
      return true;
    } catch (err) {
      if (err instanceof SessionExpired) expire();
      return false;
    }
  }

  /** Refetches `names`; a name already on its way is fetched once more after it lands. */
  function refetch(names) {
    if (s.phase !== "ready") return Promise.resolve();
    const runs = [];
    for (const name of new Set(names)) {
      if (inflight.has(name)) {
        queued.add(name);
        runs.push(inflight.get(name));
        continue;
      }
      const run = fetchOne(name).then((ok) => {
        inflight.delete(name);
        if (s.phase === "expired") return;
        if (ok) failed.delete(name);
        else if (name !== "usage") failed.add(name);
        s.refreshFailed = failed.size > 0;
        notify();
        if (queued.delete(name)) return refetch([name]);
      });
      inflight.set(name, run);
      runs.push(run);
    }
    return Promise.all(runs).then(() => undefined);
  }

  /** The first load: the word list, then the shell's views. */
  async function load() {
    s.phase = "loading";
    s.failure = null;
    notify();
    try {
      const words = await api.view("words");
      s.words = words.words;
      const answers = await Promise.allSettled(SHELL_VIEWS.map((n) => api.view(n)));
      const expired = answers.find((a) => a.status === "rejected" && a.reason instanceof SessionExpired);
      if (expired) throw expired.reason;
      answers.forEach((a, i) => {
        if (a.status === "fulfilled") keep(SHELL_VIEWS[i], a.value);
      });
      const missing = answers.find((a, i) => a.status === "rejected" && NEEDED.includes(SHELL_VIEWS[i]));
      if (missing) throw missing.reason;
      s.phase = "ready";
      failed.clear();
      s.refreshFailed = false;
    } catch (err) {
      if (err instanceof SessionExpired) return expire();
      s.phase = "failed";
      s.failure = err?.status ? "error" : "unreachable";
    }
    notify();
  }

  /** The open view: `reload()` refetches its answer. Changes before it opened are not its. */
  function setView(handle) {
    view = handle ?? null;
    s.pending = 0;
    notify();
  }

  function reloadView() {
    s.pending = 0;
    notify();
    view?.reload?.();
  }

  /** Show on the pill: the open view refetches once. */
  function showPending() {
    reloadView();
  }

  /** The open pane, or null: it hears the task changes (`changed(ids)`). */
  function setPane(handle) {
    pane = handle ?? null;
    missed.pane = false;
  }

  /** Everything the shell, the open view and the pane hold, once (a reconnect, an unnamed change, midnight). */
  function reloadAll() {
    if (hidden()) {
      for (const n of SHELL_VIEWS) missed.names.add(n);
      missed.view = true;
      missed.pane = true;
      return;
    }
    void refetch(SHELL_VIEWS);
    reloadView();
    pane?.changed?.(null);
  }

  function onTasks(data) {
    const ids = Array.isArray(data?.ids) ? data.ids : [];
    if (ids.length === 0) return reloadAll();
    if (hidden()) {
      for (const n of ON_CHANGE) missed.names.add(n);
      missed.view = true;
      missed.pane = true;
      return;
    }
    void refetch(ON_CHANGE);
    pane?.changed?.(ids, data);
    // A view that reads the event itself (the Jobs list refetches on a job change) counts no pill.
    if (view?.changed) view.changed(data);
    else if (view?.reload) {
      s.pending += 1;
      notify();
    }
  }

  function handle(text, reconnect) {
    const { name, data } = parseEvent(text);
    if (name === "hello") {
      // Changes made while the stream was down sent no event of their own.
      if (reconnect) reloadAll();
    } else if (name === "tasks") onTasks(data);
    else if (name === "appearance" && typeof data?.theme === "string") {
      onTheme(data.theme);
      view?.setting?.(name, data);
    } else if (name === "settings") view?.setting?.(name, data);
  }

  /** One event, apart from the stream: a failing handler is not a dropped stream. */
  function handleSafely(text, reconnect) {
    try {
      handle(text, reconnect);
    } catch (err) {
      globalThis.reportError?.(err);
    }
  }

  /** Waits `ms`, or less when retryNow() is called. */
  function pause(ms) {
    return new Promise((ok) => {
      const timer = timers.setTimeout(() => {
        wake = null;
        ok();
      }, ms);
      wake = () => {
        timers.clearTimeout(timer);
        wake = null;
        ok();
      };
    });
  }

  /** One stream: opens it, reads it until it ends, is aborted, or stays silent too long. Resolves how long it was up (ms, 0 when it never opened). */
  async function readStream(reconnect) {
    const ctrl = new AbortController();
    abortStream = () => ctrl.abort();
    let silence = null;
    const arm = () => {
      timers.clearTimeout(silence);
      silence = timers.setTimeout(() => ctrl.abort(), STREAM_SILENT_MS);
    };
    let opened = null;
    let reader = null;
    try {
      arm();
      const res = await api.request("/api/events", { signal: ctrl.signal });
      if (!res.ok || !res.body) return 0;
      opened = now();
      s.connection = "live";
      s.retryAt = null;
      notify();
      reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        arm();
        const { value, done } = await reader.read();
        if (done || stopped) break;
        buf += decoder.decode(value, { stream: true });
        let at;
        while ((at = buf.indexOf("\n\n")) >= 0) {
          handleSafely(buf.slice(0, at), reconnect);
          buf = buf.slice(at + 2);
        }
      }
    } finally {
      timers.clearTimeout(silence);
      abortStream = null;
      reader?.cancel().catch(() => {});
      ctrl.abort();
    }
    return opened === null ? 0 : now() - opened;
  }

  /** Reads the event stream until the page stops or the token expires; reconnects with backoff. */
  async function connect() {
    let delay = RETRY_FIRST_MS;
    let reconnect = false;
    while (!stopped && s.phase !== "expired") {
      let up = 0;
      try {
        up = await readStream(reconnect);
      } catch (err) {
        if (err instanceof SessionExpired) return expire();
      }
      if (stopped || s.phase === "expired") return;
      if (up >= STREAM_HEALTHY_MS) delay = RETRY_FIRST_MS;
      reconnect = true;
      // The upper half of the step, so pages that lost the server together come back apart.
      const wait = Math.round(delay / 2 + (random() * delay) / 2);
      s.connection = "down";
      s.retryAt = now() + wait;
      notify();
      await pause(wait);
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
  }

  /** Cuts the reconnect wait short. */
  function retryNow() {
    if (s.connection !== "down" || !wake) return;
    s.retryAt = now();
    notify();
    wake();
  }

  function onVisible() {
    if (hidden()) return;
    retryNow();
    if (!missed.names.size && !missed.view && !missed.pane) return;
    const names = [...missed.names];
    const reload = missed.view;
    const paneToo = missed.pane;
    missed.names.clear();
    missed.view = false;
    missed.pane = false;
    void refetch(names);
    if (reload) reloadView();
    if (paneToo) pane?.changed?.(null);
  }

  function poll() {
    if (hidden()) {
      for (const n of POLLED) missed.names.add(n);
      return;
    }
    void refetch(POLLED);
  }

  function armMidnight() {
    midnightTimer = timers.setTimeout(() => {
      reloadAll();
      armMidnight();
    }, untilMidnight(now()) + 1_000);
  }

  /** Starts the stream and the timers. */
  function start() {
    stopped = false;
    doc?.addEventListener?.("visibilitychange", onVisible);
    doc?.defaultView?.addEventListener?.("online", retryNow);
    pollTimer = timers.setInterval(poll, STATUS_POLL_MS);
    armMidnight();
    void connect();
  }

  function stop() {
    stopped = true;
    doc?.removeEventListener?.("visibilitychange", onVisible);
    doc?.defaultView?.removeEventListener?.("online", retryNow);
    if (pollTimer) timers.clearInterval(pollTimer);
    if (midnightTimer) timers.clearTimeout(midnightTimer);
    pollTimer = null;
    midnightTimer = null;
    abortStream?.();
    wake?.();
  }

  return {
    state: s,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    load,
    refetch,
    reloadAll,
    setView,
    setPane,
    showPending,
    retryNow,
    expire,
    start,
    stop,
    /** For tests: one SSE message as the stream would hand it over. */
    handle,
  };
}
