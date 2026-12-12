// The attachments of a finished run (design.md "Task pane"; mockup
// `task-completed`): one row per file, its name, kind and size as the server
// gives them, and its acts by their server states (Open for an image, Save;
// in a Mac window that cannot save yet, Save grey with "Saving works in the
// browser"). A download is saved under the server's `save_name`, never a
// name with folder parts. A file that cannot be opened (expired, not attached) shows the
// server's line and no act. A file is read through its API route with the
// page token in the request's header, never in an address, and handed to the
// browser as a `blob:` address of this page.

import { errorOf, request } from "./api.js";
import { actionButton, h, icon } from "./kit.js";

/** How long a file's `blob:` address lives after it was handed to the browser. */
const BLOB_MS = 60_000;
/** The look of each act of a file, by its key. */
const LOOK = { save_file: { icon: "dl" } };

/** Reads the file at `path` with the page's bearer header; a refusal throws the server's sentence. */
async function fileOf(path) {
  const res = await request(path);
  if (res.ok) return res.blob();
  throw await errorOf(res);
}

/**
 * Opens a file in a new browser tab. The tab opens at the press (a tab opened
 * after a wait is blocked as a pop-up) and gets the file once it is read.
 */
async function openFile(path) {
  const tab = globalThis.open("about:blank");
  // The file's tab gets no handle on this page.
  if (tab) tab.opener = null;
  let url = null;
  try {
    url = URL.createObjectURL(await fileOf(path));
    if (tab) tab.location.href = url;
  } catch (err) {
    tab?.close();
    throw err;
  } finally {
    if (url) setTimeout(() => URL.revokeObjectURL(url), BLOB_MS);
  }
}

/** Saves a file under its name, as a download. */
async function saveFile(path, name) {
  const url = URL.createObjectURL(await fileOf(path));
  const a = h("a", { href: url, download: name, hidden: true });
  globalThis.document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), BLOB_MS);
}

/**
 * The Attachments section from the answer's `{title, items}`. ctx: {
 * refused(label, err), offline() }.
 */
export function attachmentsSection(section, { refused, offline }) {
  const run = async (item, act) => {
    if (!act.state.allowed) return;
    if (offline?.()) return;
    try {
      if (act.key === "save_file") await saveFile(item.path, item.save_name || item.name);
      else await openFile(item.path);
    } catch (err) {
      refused(act.label, err);
    }
  };
  const rows = section.items.map((item) =>
    h(
      "div",
      { class: ["att", !item.path && "nofile"] },
      h("span", { class: ["thumb", item.image && "img"], "aria-hidden": "true" }, icon(item.image ? "img" : "file")),
      h("div", { class: "nm" }, h("span", {}, item.name), item.line || item.size ? h("small", {}, item.line ?? item.size) : null),
      item.acts.map((act) => actionButton(act.state, { label: act.label, kind: LOOK[act.key]?.kind ?? "secondary", size: "sm", icon: LOOK[act.key]?.icon, reasonAt: "beside", onClick: () => void run(item, act) })),
    ),
  );
  return h("section", { class: "sec", "data-section": section.id }, h("h3", {}, section.title), rows);
}
