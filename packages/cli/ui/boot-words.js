// The only texts the page holds itself: what it shows before any server
// answer, or when the server does not answer (an expired link, connecting,
// loading, a failed load, a lost connection). Every other word comes from the
// server's word list or a view answer. `not_built` marks a view whose screen
// is not built yet; it goes when the last view is built. `{n}` is a number
// the page fills in (a countdown); `{action}` and `{reason}` are the button's
// label and the server's sentence of a refusal; `{time}` the
// time of the last answer the server sent (its `as_of`), shown while the
// page has lost its link. `views` are the names of the
// frame's routes: the view's title shows before the word list has loaded.

export const BOOT_WORDS = Object.freeze({
  link_expired: "This link has expired.",
  link_expired_body: "Each link works for one run of Tidegap's page. Run this in a terminal for a new link; it opens by itself.",
  link_expired_command: "tidegap ui",
  link_expired_mac: "Using the Mac app? Open Tidegap from the menu bar instead.",
  reconnecting: "Reconnecting to Tidegap…",
  reconnecting_body: "If this stays, press Reload.",
  reload: "Reload",
  copy: "Copy",
  copied: "Copied.",
  connecting: "Connecting to Tidegap…",
  loading: "Loading…",
  load_failed: "Could not load this view.",
  load_failed_body: "Tidegap answered with an error. Nothing changed.",
  load_unreachable_body: "Tidegap did not answer. Nothing changed.",
  refresh_failed: "Could not refresh. Showing what was loaded before.",
  retry: "Retry",
  disconnected: "Disconnected, retrying…",
  disconnected_body: "The page lost its link to Tidegap. Tasks still run in the background. Changes are off until it is back.",
  disconnected_body_at: "The page lost its link to Tidegap at {time}. Tasks still run in the background. Changes are off until it is back.",
  as_of: "As of {time}",
  retrying_in: "Retrying in {n} s",
  retrying_now: "Retrying now…",
  offline_reason: "Offline: no change can be sent",
  refused: "{action} failed: {reason} Nothing changed.",
  network_error: "Network error; nothing changed.",
  not_built: "Not built yet.",
  views: Object.freeze({ agenda: "Agenda", journal: "Journal", jobs: "Jobs", timeline: "Timeline", settings: "Settings" }),
});

/** `template` with each `{key}` replaced by its value. */
export function fill(template, values) {
  return template.replace(/\{(\w+)\}/g, (all, key) => (Object.hasOwn(values, key) ? String(values[key]) : all));
}
