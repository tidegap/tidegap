// The options page's words for each answer. Pure: no DOM and no extension
// API, so it is tested directly (test/options-new-look.test.js).
//
// Test connection prints the server's counts line where the server answers
// (the summary's tooltip); the texts for no answer, a refused token and the
// form's own checks are held here (the PR11 state file lists them).

import { FORBIDDEN_MESSAGE, NO_TOKEN_MESSAGE, OFFLINE_MESSAGE, UNPAIRED_MESSAGE } from "../lib/api.js";
import { readinessLine } from "../lib/summary.js";

export const TEXT = Object.freeze({
  connected: "Connected.",
  testing: "Testing…",
  saved: "Saved.",
  badPort: "Port must be a number from 1 to 65535.",
  noAccess: "Saved, but access to 127.0.0.1 was not granted. Click Save again and allow it.",
  needsAccess: "Press Save first and allow access to 127.0.0.1.",
  noToken: "Paste an access token above, then press Test connection.",
  refusedToken: "It was revoked, or Tidegap is older than 0.19. Create a new one on the Tidegap page.",
  offline: "Start it in a terminal with tidegap ui, or open the Mac app. If it runs, check the port.",
  wrongAddress: (port) => `Something answers on port ${port}, but not as Tidegap. Check the port.`,
  noNotifications: "In Safari the Tidegap Mac app sends the notifications.",
  show: "Show",
  hide: "Hide",
  showName: "Show the access token",
  hideName: "Hide the access token",
});

/**
 * The counts line of the summary as the server wrote it: its named `queue`
 * line ("23 waiting tasks, 2 need you."), else the tooltip's line after the
 * window line ("2 need you · 23 waiting"). A server without either (0.32)
 * gets the active count in the client's words.
 */
export function countsLine(summary) {
  const queue = summary?.lines?.queue;
  if (typeof queue === "string" && queue) return queue;
  const lines = Array.isArray(summary?.tooltip) ? summary.tooltip : null;
  if (lines) {
    const line = lines[readinessLine(summary) ? 3 : 2];
    if (typeof line === "string" && line) return line;
  }
  const n = Number(summary?.active) || 0;
  return `${n} active ${n === 1 ? "task" : "tasks"}`;
}

/**
 * What Test connection shows for one answer: { tone: ok | bad, title, line,
 * field }. `field` names the input the answer is about ("port", "token"),
 * which then carries aria-invalid.
 */
export function testResult(result, port) {
  if (result.state === "ok") return { tone: "ok", title: TEXT.connected, line: countsLine(result.body), field: null };
  if (result.state === "unpaired" && result.message === NO_TOKEN_MESSAGE) return { tone: "bad", title: NO_TOKEN_MESSAGE, line: TEXT.noToken, field: "token" };
  if (result.state === "unpaired") return { tone: "bad", title: UNPAIRED_MESSAGE, line: TEXT.refusedToken, field: "token" };
  if (result.state === "offline") return { tone: "bad", title: OFFLINE_MESSAGE, line: TEXT.offline, field: null };
  if (result.status === 403) return { tone: "bad", title: FORBIDDEN_MESSAGE, line: "", field: "token" };
  // Another program on the port: no Tidegap route, or an answer that is not Tidegap's.
  if (result.status === 404 || (result.status >= 200 && result.status < 300)) return { tone: "bad", title: TEXT.wrongAddress(port), line: "", field: "port" };
  // 400/409/429 carry the server's sentence; anything else "Tidegap answered N.".
  return { tone: "bad", title: result.message, line: "", field: null };
}
