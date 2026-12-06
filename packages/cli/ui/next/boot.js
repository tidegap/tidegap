// Entry of the new page. Reads the token from the link's fragment
// (`#token=<t>[&view=<route>]`), keeps it in memory only, and replaces the
// fragment with the route, so the token never stays in the address bar or
// the history. Without a token the link has expired: a browser says so with
// the command for a new link; the Mac window is told (`expired`) and fetches
// one itself. A new `#token=` link pasted into the page reloads it.

import { appChannel } from "./api.js";
import { start } from "./app.js";
import { expiredPage } from "./shell.js";

const root = document.getElementById("app");
const params = new URLSearchParams(location.hash.slice(1));
const token = params.get("token");

if (token) {
  history.replaceState(null, "", `#/${params.get("view") ?? "agenda"}`);
  void start(root, token);
} else {
  const channel = appChannel(window);
  channel.expired();
  expiredPage(root, { inApp: channel.inApp });
  addEventListener("hashchange", () => {
    if (/^#token=/.test(location.hash)) location.reload();
  });
}
