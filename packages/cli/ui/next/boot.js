// Entry of the new page. Reads the token from the link's fragment
// (`#token=<t>[&view=<route>]`), keeps it in memory only, and replaces the
// fragment with the route, so the token never stays in the address bar.

import { start } from "./app.js";
import { BOOT_WORDS } from "./boot-words.js";

const root = document.getElementById("app");
const params = new URLSearchParams(location.hash.slice(1));
const token = params.get("token");

if (token) {
  history.replaceState(null, "", `#/${params.get("view") ?? "agenda"}`);
  start(root, token);
} else {
  const title = document.createElement("h1");
  title.textContent = BOOT_WORDS.link_expired;
  const body = document.createElement("p");
  body.textContent = BOOT_WORDS.link_expired_body;
  const command = document.createElement("code");
  command.textContent = BOOT_WORDS.link_expired_command;
  root.dataset.state = "link-expired";
  root.replaceChildren(title, body, command);
}
