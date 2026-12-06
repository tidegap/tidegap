// Stub of the new page's app: checks the connection once, then draws the view
// the route names. Every view is a stub until its screen is built.

import * as agenda from "./agenda.js";
import { BOOT_WORDS } from "./boot-words.js";
import * as jobs from "./jobs.js";
import * as journal from "./journal.js";
import * as settings from "./settings.js";
import * as timeline from "./timeline.js";

const VIEWS = { agenda, journal, timeline, jobs, settings };

function show(root, state, ...nodes) {
  root.dataset.state = state;
  root.replaceChildren(...nodes);
}

function text(tag, words) {
  const el = document.createElement(tag);
  el.textContent = words;
  return el;
}

function route(root) {
  const name = location.hash.replace(/^#\/?/, "").split("/")[0];
  const view = Object.hasOwn(VIEWS, name) ? VIEWS[name] : agenda;
  root.dataset.state = "view";
  root.dataset.view = Object.hasOwn(VIEWS, name) ? name : "agenda";
  view.render(root, BOOT_WORDS);
}

export async function start(root, token) {
  show(root, "connecting", text("p", BOOT_WORDS.connecting));
  let ok = false;
  try {
    ok = (await fetch("/api/summary", { headers: { authorization: `Bearer ${token}` } })).ok;
  } catch {
    ok = false;
  }
  if (!ok) return show(root, "disconnected", text("h1", BOOT_WORDS.disconnected), text("p", BOOT_WORDS.disconnected_body));
  addEventListener("hashchange", () => route(root));
  route(root);
}
