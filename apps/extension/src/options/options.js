// The options page in the page's look (design.html #extension-options). The
// token lives only in its own field's value and in storage.local under the
// key of 0.32; no text this page writes holds it.

import { api } from "../lib/api.js";
import { ext, needsHostGrant } from "../lib/browser.js";
import { connectionPatch, loadSettings, parsePort, saveSettings } from "../lib/settings.js";
import { TEXT, testResult } from "./model.js";

const HOST_ACCESS = { origins: ["http://127.0.0.1/*"] };
const HINTS = { port: "port-hint", token: "token-hint" };

const $ = (id) => document.getElementById(id);

/** The answer under the buttons: `tone` ok | warn | bad, a title and an optional second line. */
function show({ tone, title, line = "" }) {
  const box = $("status");
  box.className = `call${tone === "bad" ? " f" : tone === "warn" ? " w" : ""}`;
  const head = document.createElement("span");
  head.className = tone === "ok" ? "sdot o" : "ttl";
  head.textContent = title;
  box.replaceChildren(head);
  if (line) box.append(document.createTextNode(` ${line}`));
}

/** Marks `field` invalid, described by `errorId` before its hint; null clears every field. */
function invalid(field, errorId) {
  for (const [id, hint] of Object.entries(HINTS)) {
    if (id === field) {
      $(id).setAttribute("aria-invalid", "true");
      $(id).setAttribute("aria-describedby", `${errorId} ${hint}`);
    } else {
      $(id).removeAttribute("aria-invalid");
      $(id).setAttribute("aria-describedby", hint);
    }
  }
  $("port-err").hidden = field !== "port" || errorId !== "port-err";
}

function portError() {
  $("port-err").textContent = TEXT.badPort;
  invalid("port", "port-err");
  $("status").className = "call";
  $("status").replaceChildren();
}

function formValues() {
  return {
    port: parsePort($("port").value),
    token: $("token").value.trim(),
    notify: { finished: $("notify-finished").checked, cleanWindow: $("notify-window").checked },
  };
}

function setMasked(masked) {
  $("token").type = masked ? "password" : "text";
  const button = $("show");
  button.textContent = masked ? TEXT.show : TEXT.hide;
  button.setAttribute("aria-pressed", String(!masked));
  button.setAttribute("aria-label", masked ? TEXT.showName : TEXT.hideName);
}

/** Test connection is unavailable until the browser grants 127.0.0.1 (Firefox, Safari): disabled, with the reason beside it. */
async function refreshTest() {
  const blocked = needsHostGrant() && !(await ext.permissions.contains(HOST_ACCESS));
  const button = $("test");
  if (blocked) button.setAttribute("disabled", "");
  else button.removeAttribute("disabled");
  $("test-why").textContent = blocked ? TEXT.needsAccess : "";
  $("test-why").hidden = !blocked;
}

async function save(hostAccess) {
  const values = formValues();
  if (values.port === null) return portError();
  invalid(null);
  await saveSettings(connectionPatch(await loadSettings(), values));
  setMasked(true);
  let granted = true;
  try {
    granted = await hostAccess;
  } catch {
    granted = false;
  }
  show(granted ? { tone: "ok", title: TEXT.saved } : { tone: "warn", title: TEXT.noAccess });
  await refreshTest();
}

let testing = false;

/** One request per press: the button stays disabled until the answer. */
async function test() {
  if (testing) return;
  const values = formValues();
  if (values.port === null) return portError();
  invalid(null);
  testing = true;
  $("test").setAttribute("disabled", "");
  show({ tone: "", title: TEXT.testing });
  try {
    const shown = testResult(await api.summary(values), values.port);
    show(shown);
    if (shown.field) invalid(shown.field, "status");
  } finally {
    testing = false;
    await refreshTest();
  }
}

async function init() {
  const s = await loadSettings();
  $("port").value = String(s.port);
  $("token").value = s.token;
  setMasked(true);
  $("notify-finished").checked = s.notify.finished;
  $("notify-window").checked = s.notify.cleanWindow;
  // Safari has no notifications API; the Tidegap Mac app sends them there.
  if (!ext.notifications) {
    for (const id of ["notify-finished", "notify-window"]) $(id).setAttribute("disabled", "");
    $("notify-why").textContent = TEXT.noNotifications;
    $("notify-why").hidden = false;
  }
  $("show").addEventListener("click", () => setMasked($("token").type === "text"));
  $("form").addEventListener("submit", (e) => {
    e.preventDefault();
    // First, before any await: Firefox and Safari grant host access only from
    // a user gesture, not at install (KTD9). Chrome granted it at install, so
    // this resolves true there.
    const hostAccess = ext.permissions.request(HOST_ACCESS);
    save(hostAccess);
  });
  $("test").addEventListener("click", () => test());
  await refreshTest();
}

init();
