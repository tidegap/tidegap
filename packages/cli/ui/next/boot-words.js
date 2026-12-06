// The only texts the page holds itself: what it shows before any server
// answer (an expired link, connecting, a lost connection). Every other word
// comes from the server's word list. `not_built` marks a view whose screen is
// not built yet; it goes when the last view is built.

export const BOOT_WORDS = Object.freeze({
  link_expired: "This link has expired.",
  link_expired_body: "Each link works for one run of Tidegap's page. Run this in a terminal for a new link; it opens by itself.",
  link_expired_command: "tidegap ui",
  connecting: "Connecting to Tidegap…",
  disconnected: "Disconnected, retrying…",
  disconnected_body: "The page lost its link to Tidegap. Tasks still run in the background. Changes are off until it is back.",
  not_built: "Not built yet.",
});
