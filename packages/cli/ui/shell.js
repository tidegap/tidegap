// The window of the new page (design.md "Structure"): the sidebar (search,
// the views with their counts, the status, the Claude limit, Settings,
// Shortcuts), the main column (the view's header, the banner and the notices,
// the view), the pane, and the bottom bar of a narrow window. The widths are
// CSS (shell.css): 1,100 px and up the sidebar, the list and the pane; from
// 720 px with a pane open the sidebar folds to a 64 px rail; under 720 px one
// column with the bottom bar. This module draws; every word and count comes
// from the server's answers, the boot words cover the time before them.

import { BOOT_WORDS } from "./boot-words.js";
import { button, callout, copyChip, count, errorCard, h, icon, kbd, loadingBlock, navLink, searchField, spinner } from "./kit.js";

/** The views, in the sidebar's order; the keys 1 to 4 open the first four. */
export const VIEWS = ["agenda", "journal", "jobs", "timeline", "settings"];
/** The query key of the list a pane was opened from. */
const GROUP_KEY = "group";
const NAV_ICONS = { agenda: "agenda", journal: "journal", jobs: "jobs", timeline: "wave", settings: "gear" };

function decode(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/**
 * The old page's route forms (released Mac apps, the extension, bookmarks)
 * as this page's: `[pattern, replacement]` over the fragment without `#/`.
 * `#/jobs/<id>` (the old job form) needs no row: it opens the job's pane,
 * one click from Edit.
 */
export const OLD_ROUTES = [
  // The old task drawer opened over any view; its nearest is the Agenda's pane.
  [/^task\/([^/?]+)$/, "agenda/task/$1"],
  [/^jobs\/([^/?]+)\/history$/, "jobs/job/$1"],
  // The old Journal filters: Provider is Runner here, Unread is New only, Kind has no counterpart.
  [/^(journal\?(?:.*&)?)provider=none(&|$)/, "$1$2"],
  [/^(journal\?(?:.*&)?)provider=/, "$1runner="],
  [/^(journal\?(?:.*&)?)status=unread(&|$)/, "$1new=1$2"],
  [/^(journal\?(?:.*&)?)kind=[^&]*(&|$)/, "$1$2"],
];

/** `raw` (a fragment without `#/`) with every old route form rewritten. */
function fromOldRoute(raw) {
  return OLD_ROUTES.reduce((text, [pattern, to]) => text.replace(pattern, to), raw);
}

/**
 * The route of an address fragment: `#/<view>[/task|job/<id>][?query]`, plus
 * `#/jobs/new`, `#/jobs/edit/<id>` (the job form), a pane's `?group=<id>` (the
 * list it was opened from, kept on the pane), `#/jobs/<id>` (the Mac
 * app's link to a job) and `#/settings/<section>`, after the old page's forms
 * ({@link OLD_ROUTES}). Anything else is the Agenda.
 */
export function parseRoute(hash) {
  const raw = fromOldRoute(String(hash ?? "").replace(/^#\/?/, ""));
  const at = raw.indexOf("?");
  const path = at < 0 ? raw : raw.slice(0, at);
  const parts = path.split("/").filter(Boolean).map(decode);
  const known = VIEWS.includes(parts[0]);
  const view = known ? parts[0] : "agenda";
  const rest = known ? parts.slice(1) : [];
  // `group` names the list a pane was opened from; it belongs to the pane, not to the view's query.
  const pairs = (at < 0 ? "" : raw.slice(at + 1)).split("&").filter(Boolean);
  const groupPair = pairs.find((p) => p.startsWith(`${GROUP_KEY}=`));
  const group = groupPair ? decode(groupPair.slice(GROUP_KEY.length + 1)) : null;
  const route = { view, pane: null, form: null, section: null, query: pairs.filter((p) => p !== groupPair).join("&") };
  // An id of dots or slashes only would read another API path (`/api/view/task/..` is `/api/view/`): the view alone.
  if (rest.slice(0, 2).some((x) => /^[./\\]+$/.test(x))) return route;
  if ((rest[0] === "task" || rest[0] === "job") && rest[1]) route.pane = { kind: rest[0], id: rest[1], group };
  else if (view === "jobs" && rest[0] === "new") route.form = { id: null };
  else if (view === "jobs" && rest[0] === "edit" && rest[1]) route.form = { id: rest[1] };
  else if (view === "jobs" && rest[0]) route.pane = { kind: "job", id: rest[0] };
  else if (view === "settings" && rest[0]) route.section = rest[0];
  return route;
}

/** The fragment of a route: the inverse of parseRoute. */
export function routeHash({ view, pane, form, section, query }) {
  let path = `#/${view}`;
  if (form) path += form.id ? `/edit/${encodeURIComponent(form.id)}` : "/new";
  else if (pane) path += `/${pane.kind}/${encodeURIComponent(pane.id)}`;
  else if (section) path += `/${encodeURIComponent(section)}`;
  const text = [query, pane?.group ? `${GROUP_KEY}=${encodeURIComponent(pane.group)}` : ""].filter(Boolean).join("&");
  return text ? `${path}?${text}` : path;
}

/** The main column's part of a route (what the view draws); the pane is apart. */
export function mainKey(route) {
  return routeHash({ ...route, pane: null });
}

/**
 * The brand mark of index.html (the block scripts/build-brand.mjs writes),
 * drawn in one colour: its clip paths are left out, as two pages of ids
 * would clash. Without the template (a test), the line icon.
 */
function brandMark() {
  const svg = globalThis.document?.getElementById?.("brand-mark")?.content?.querySelector("svg");
  if (!svg) return icon("brand");
  const mark = svg.cloneNode(true);
  mark.querySelector("defs")?.remove();
  for (const path of mark.querySelectorAll("path")) path.removeAttribute("clip-path");
  return mark;
}

/**
 * What the page shows while it has no word list yet: the route's view title
 * (a name of the frame, not a server word), then grey rows, or the failure
 * card with Retry.
 */
export function bootFrame(root, { phase, failure, view, onRetry }) {
  root.dataset.state = phase;
  delete root.dataset.view;
  const failed = phase === "failed";
  const head = h("div", { class: "vh" }, h("h1", {}, BOOT_WORDS.views[view] ?? BOOT_WORDS.views.agenda), failed ? null : h("span", { class: "sub", "aria-hidden": "true" }, BOOT_WORDS.loading));
  const body = failed
    ? h(
        "div",
        { class: "bootc" },
        errorCard({
          title: BOOT_WORDS.load_failed,
          body: failure === "error" ? BOOT_WORDS.load_failed_body : BOOT_WORDS.load_unreachable_body,
          actions: [button({ label: BOOT_WORDS.retry, icon: "retry", onClick: onRetry })],
        }),
      )
    : loadingBlock({ label: BOOT_WORDS.loading, lines: [70, 45, 60, 52] });
  root.replaceChildren(h("div", { class: "boot" }, head, body));
}

/**
 * The expired page: in a browser, the link's end and the command for a new
 * one; in the Mac window, which fetches a new link by itself, "Reconnecting"
 * with Reload.
 */
export function expiredPage(root, { inApp, reload = () => globalThis.location.reload(), clipboard } = {}) {
  root.dataset.state = inApp ? "reconnecting" : "link-expired";
  delete root.dataset.view;
  const body = inApp
    ? h("div", { class: ["gone", "app"] }, spinner(), h("h1", {}, BOOT_WORDS.reconnecting), h("p", {}, BOOT_WORDS.reconnecting_body), button({ label: BOOT_WORDS.reload, onClick: reload }))
    : h(
        "main",
        { class: "gone" },
        h("span", { class: "gm" }, brandMark()),
        h("h1", { tabindex: "-1" }, BOOT_WORDS.link_expired),
        h("p", {}, BOOT_WORDS.link_expired_body),
        copyChip({ value: BOOT_WORDS.link_expired_command, label: BOOT_WORDS.copy, copied: BOOT_WORDS.copied, clipboard }),
        h("p", { class: "hint" }, BOOT_WORDS.link_expired_mac),
      );
  root.replaceChildren(body);
  // The page changed under the reader: its heading says what happened.
  body.querySelector("[tabindex]")?.focus({ preventScroll: true });
}

/**
 * The release check's callout above the view: the needs-you view's
 * `update_line` (a newer release or a restart), with Dismiss; null without a line or
 * once dismissed. The sentence is text, never markup.
 */
export function updateCallout(line, { words, dismissed, onDismiss }) {
  if (!line || line === dismissed) return null;
  const dismiss = button({ label: words.acts.dismiss, kind: "quiet", size: "sm", onClick: () => onDismiss(line), attrs: { "data-k": "dismiss-update" } });
  return callout({ tone: "accent", body: [h("span", {}, line), " ", dismiss] });
}

/**
 * Builds the window in `root` from the word list. Handlers: onSearch(text),
 * onShortcuts(). Returns the parts the app fills and the setters that redraw
 * them; nothing here fetches.
 */
export function buildShell(root, words, { onSearch, onShortcuts }) {
  const nav = words.nav;
  const links = {};
  const rail = {};
  const tabs = {};
  for (const name of VIEWS) {
    const href = `#/${name}`;
    if (name !== "settings") links[name] = navLink({ href, icon: NAV_ICONS[name], label: nav[name] });
    tabs[name] = h("a", { href, class: "tab" }, icon(NAV_ICONS[name]), h("span", {}, nav[name]));
  }
  for (const name of VIEWS) rail[name] = h("a", { href: `#/${name}` }, icon(NAV_ICONS[name]), h("span", {}, nav[name]));
  const settings = navLink({ href: "#/settings", icon: NAV_ICONS.settings, label: nav.settings });
  settings.hidden = true;
  tabs.settings.hidden = true;
  rail.settings.hidden = true;
  const shortcuts = h("button", { type: "button", class: "nav", "aria-keyshortcuts": "?", onclick: () => onShortcuts() }, icon("key"), h("span", { class: "nl" }, nav.shortcuts), kbd("?"));
  const statusSlot = h("div", { class: "slot" });
  const usageSlot = h("div", { class: "slot" });
  const search = () => searchField({ label: nav.search, key: "/", onSubmit: onSearch });
  const sideSearch = search();
  const topSearch = search();

  const title = h("h1", { id: "view-title", tabindex: "-1" });
  const sub = h("span", { class: "sub" });
  // While the link is lost: the time of the last answer, in place of the view's line.
  const asOf = h("span", { class: ["sub", "asof"] });
  const end = h("span", { class: "ve" });
  const content = h("div", { class: "content", id: "content", role: "region", tabindex: "-1", "aria-labelledby": "view-title" });
  // The banners and the "N new events" pill are read when they change; focus stays where it is.
  const notices = h("div", { class: "notices", "aria-live": "polite" });
  const pill = h("div", { class: "pillw", role: "status" });
  const topTitle = h("span", { class: "tt", "aria-hidden": "true" });
  /** The view open now, and the way back a view asked for (setHeader). */
  let view = null;
  let backFor = null;
  let backButton = null;
  const topStatus = h("span", { class: "tpill" });
  const topUsage = h("span", { class: "tpill" });
  const pane = h("section", { class: "pn", id: "pane", tabindex: "-1" });
  // Outside the frame, so a dialog that quiets the frame does not quiet its refusals.
  const toasts = h("div", { class: "toasts" });
  const skip = h(
    "a",
    {
      class: "skip",
      href: "#content",
      onclick: (e) => {
        e.preventDefault();
        content.focus();
      },
    },
    nav.skipToTasks,
  );

  const sidebar = h(
    "nav",
    { class: "sb", "aria-label": nav.app },
    h("div", { class: "brand" }, brandMark(), h("span", { class: "bw" }, nav.app)),
    sideSearch,
    VIEWS.slice(0, 4).map((n) => links[n]),
    h("div", { class: "sbf" }, statusSlot, usageSlot, settings, shortcuts),
  );
  // The rail (mockup `task-scheduled`): the brand mark, the views, then at its foot the status as a dot and Settings.
  const railStatus = h("span", { class: "rst" });
  const railEl = h("nav", { class: "rail", "aria-label": nav.app }, h("span", { class: "gm" }, brandMark()), VIEWS.slice(0, 4).map((n) => rail[n]), h("span", { class: "sp" }), railStatus, rail.settings);
  const main = h(
    "main",
    { class: "main" },
    h("div", { class: "ntop" }, h("span", { class: "gm" }, brandMark()), topTitle, h("span", { class: "sp" }), topStatus, topUsage),
    h("div", { class: "nsrch" }, topSearch),
    h("div", { class: "vh" }, title, sub, asOf, h("span", { class: "sp" }), end),
    notices,
    pill,
    content,
  );
  const tabbar = h("nav", { class: "tabbar", "aria-label": nav.app }, VIEWS.map((n) => tabs[n]));
  const app = h("div", { class: "app" }, sidebar, railEl, main, pane, tabbar);
  root.replaceChildren(skip, app);
  (root.ownerDocument?.body ?? root).append(toasts);

  /** A count after a view's name, named for a screen reader by the word list ("4 Needs you"). */
  const countNodes = (map, name, n, tone, label) => {
    const a = map[name];
    if (!a) return;
    a.querySelector(".n")?.remove();
    if (n) a.append(count([String(n), h("span", { class: "sr" }, " ", label)], tone));
  };

  return {
    app,
    content,
    pane,
    toasts,
    statusSlot,
    usageSlot,
    topStatus,
    topUsage,
    railStatus,
    notices,
    pill,
    searchInputs: [sideSearch, topSearch].map((l) => l.querySelector("input")),
    /** The sidebar's Shortcuts button: focus comes back to it when its dialog closes. */
    shortcutsButton: shortcuts,
    /** Marks the open view in every navigation and names it. */
    setRoute(route) {
      for (const map of [links, rail, tabs]) {
        for (const [name, a] of Object.entries(map)) {
          if (name === route.view) a.setAttribute("aria-current", "page");
          else a.removeAttribute("aria-current");
        }
      }
      if (route.view === "settings") settings.setAttribute("aria-current", "page");
      else settings.removeAttribute("aria-current");
      view = route.view;
      title.textContent = nav[route.view];
      topTitle.textContent = nav[route.view];
      if (route.pane) app.dataset.pane = route.pane.kind;
      else delete app.dataset.pane;
    },
    /**
     * The view's line under its title and what sits at the header's end (a view fills them).
     * `title` names the view in the heading and the narrow top bar (none: the view's name);
     * `back` ({ label, onClick }) is a way back before the heading, shown at every width.
     */
    setHeader({ sub: subNodes, end: endNodes, title: text, back } = {}) {
      const name = text ?? nav[view];
      if (name !== undefined && title.textContent !== name) {
        title.textContent = name;
        topTitle.textContent = name;
      }
      if (back !== backFor) {
        backFor = back ?? null;
        backButton?.remove();
        backButton = back ? button({ label: back.label, kind: "quiet", icon: "left", onClick: back.onClick, attrs: { class: ["btn", "qt", "vbk"] } }) : null;
        if (backButton) title.before(backButton);
      }
      // The same nodes again (a refetch) stay in place: moving a node would take the focus out of the filter being typed in.
      const put = (slot, nodes) => {
        const list = [nodes ?? []].flat();
        const same = list.length === slot.childNodes.length && list.every((n, i) => (typeof n === "string" ? slot.childNodes[i]?.nodeType === 3 && slot.childNodes[i].data === n : slot.childNodes[i] === n));
        if (!same) slot.replaceChildren(...list);
      };
      put(sub, subNodes);
      put(end, endNodes);
    },
    /** "As of 14:31" while the link is lost, or nothing. */
    setAsOf(text) {
      if ((asOf.textContent || null) === (text || null)) return;
      asOf.replaceChildren(...(text ? [text] : []));
      sub.hidden = Boolean(text);
    },
    /** The counts beside Agenda (what needs you), Journal (new results) and Jobs (jobs that need you), from the needs-you view. */
    setCounts(needsYou) {
      for (const map of [links, rail, tabs]) {
        countNodes(map, "agenda", needsYou?.count, "accent", words.agenda.needsYou);
        countNodes(map, "journal", needsYou?.new_results, undefined, words.agenda.newResults);
        countNodes(map, "jobs", needsYou?.jobs_need_you, "danger", words.jobs.needsYou);
      }
    },
    /** The Timeline's word in the sidebar ("clean now"), from the status view's `timeline_hint`. */
    setTimelineHint(text) {
      const a = links.timeline;
      if (!a || (a.querySelector("small")?.textContent ?? null) === (text || null)) return;
      a.querySelector("small")?.remove();
      if (text) a.append(h("small", {}, text));
    },
    /** Settings shows to a caller the status view says may open it (`can_open_settings`). */
    setSettings(visible) {
      settings.hidden = !visible;
      tabs.settings.hidden = !visible;
      rail.settings.hidden = !visible;
    },
  };
}
