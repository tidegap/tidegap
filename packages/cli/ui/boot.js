// Entry of the new page. Reads the token from the link's fragment
// (`#token=<t>[&view=<route>]`), keeps it in memory only, and replaces the
// fragment with the route, so the token never stays in the address bar or
// the history. Without a token the link has expired: a browser says so with
// the command for a new link; the Mac window is told (`expired`) and fetches
// one itself. A new `#token=` link pasted into the page reloads it.

import { appChannel } from "./api.js";
import { start } from "./app.js";
import { expiredPage, parseRoute, routeHash } from "./shell.js";

const root = document.getElementById("app");
const params = new URLSearchParams(location.hash.slice(1));
const raw = params.get("token");
// The server's tokens are URL-safe base64; anything else is no token (the link is broken, as an expired one).
const token = raw && /^[A-Za-z0-9_-]+$/.test(raw) ? raw : null;

if (token) {
  // The Mac app's "Integrations…" asks for `view=settings`; the channels are Settings → Notifications.
  const view = params.get("view") === "settings" ? "settings/notifications" : (params.get("view") ?? "agenda");
  history.replaceState(null, "", routeHash(parseRoute(`#/${view}`)));
  void start(root, token);
} else {
  // A refused or empty token leaves the address bar too.
  if (raw !== null) history.replaceState(null, "", "#/agenda");
  const channel = appChannel(window);
  channel.expired();
  expiredPage(root, { inApp: channel.inApp });
  addEventListener("hashchange", () => {
    if (/^#token=/.test(location.hash)) location.reload();
  });
}
