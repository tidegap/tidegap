// The component gallery (gallery.html): every component of the kit, drawn
// from a fixture of server words and action states, as the design system's
// mockups show them. One state per hash: #design-system (default),
// #confirmations, #toasts. Runs in the browser; the shot harness serves it
// with the kit (states/system.mjs). The fixture is invented data.

import {
  actionButton,
  applyTheme,
  banner,
  button,
  callout,
  checkbox,
  chip,
  dataTable,
  disclosure,
  keyValues,
  meter,
  navLink,
  searchField,
  statusBlock,
  copyChip,
  emptyBlock,
  errorCard,
  kbd,
  loadingBlock,
  menu,
  confirmBox,
  count,
  field,
  form,
  groupHeader,
  h,
  icon,
  input,
  pair,
  ribbon,
  row,
  segmented,
  select,
  spinner,
  statusDot,
  textarea,
  tag,
  toastHost,
  unreadDot,
} from "/kit.js";

/** What the server's word list and view answers would carry for these components. */
const FIXTURE = {
  swatches: {
    title: "Surfaces and text",
    rows: [
      ["bg", "bg · sidebar, page", "#f6f6f3 / #141416"],
      ["surface", "surface · lists, panes", "#ffffff / #1a1a1d"],
      ["surface-2", "surface-2 · hover, blocks", "#f2f2ee / #222226"],
      ["surface-3", "surface-3 · selected nav", "#e9e9e4 / #2b2b30"],
      ["line", "line", "#e6e5df / #2a2a30"],
      ["line-strong", "line-strong · fields", "#d3d2cb / #3b3b43"],
      ["fg", "fg · 17.0:1 / 14.9:1", "#1c1c1e / #ededf0"],
      ["fg-2", "fg-2 · 8.1:1 / 8.6:1", "#4f4f56 / #b6b6be"],
      ["fg-3", "fg-3 · 5.4:1 / 5.4:1", "#6a6a71 / #8f8f99"],
    ],
  },
  accents: {
    title: "Accent and status",
    rows: [
      ["accent", "accent · text, links, unread", "#4c42d9 / #aaa4ff"],
      ["accent-bg", "accent-bg · primary button", "#4c42d9 / #5a50e0"],
      ["accent-soft", "accent-soft · selected row", "#eeedfc / #262449"],
      ["danger", "danger · failed, destructive", "#b8322a / #ff8f86"],
      ["danger-soft", "danger-soft", "#fcecea / #3a1e1d"],
      ["warn", "warn · late, missing", "#8a5a00 / #f0c46a"],
      ["warn-soft", "warn-soft", "#fbf1dc / #312719"],
      ["ok", "ok · connected, signed", "#2a6b46 / #82d3a4"],
    ],
  },
  bands: {
    title: "The five bands (grid only; AA 4.5:1 at 12 px)",
    rows: [
      [1, "very clean", "#0e5a39 on #d9f1e3 / #86e0b0 on #12362a"],
      [2, "clean", "#3b6912 on #e8f2d4 / #bfe08f on #26341a"],
      [3, "average", "#755600 on #f5ecc9 / #ecca69 on #3a3116"],
      [4, "dirty", "#954612 on #f8e0cd / #f6ab72 on #41291a"],
      [5, "very dirty", "#981c1c on #f6d7d7 / #ff9e9e on #46201f"],
    ],
  },
  type: {
    title: "Type: system font, one family",
    rows: [
      ["--fs-view", 650, "fg", "View title 19 / 650"],
      ["--fs-pane", 650, "fg", "Pane title 17 / 650, wraps"],
      ["--fs-read", 400, "fg", "Reading 13.5 / 1.6"],
      ["--fs-row", 500, "fg", "Row title 13 / 500 (unread 650)"],
      ["--fs-label", 400, "fg-2", "Preview and labels 12.5"],
      ["--fs-meta", 400, "fg-3", "Meta 12"],
    ],
    mono: "Mono 12: commands, output, ids",
  },
  spacing: {
    title: "Spacing and radii",
    scale: "4 8 12 16 20 24 32",
    radii: "5 tag · 7 control, row · 10 card, popover · 12 dialog · pill",
    sizes: "Row 32 px (one line) / 46 px (with preview). Field 32 px. Touch target 44 px on narrow. Sidebar 208, rail 64, pane 440–520, form column 480.",
  },
  rows: {
    title: "Row states",
    runNow: "Run now",
    items: [
      { time: "15:00", title: "Default" },
      { time: "15:00", title: "Hover", hover: true },
      { time: "15:00", title: "Selected (open in the pane)", selected: true },
      { time: "15:00", title: "Focused: 2 px accent ring", focused: true },
      { time: "10:12", title: "Unread: dot and bold", unread: true },
      { time: "Sun 03:00", title: "Waiting", band: [1, "very clean"] },
      { time: "02:10", title: "Disabled or cancelled", dim: true },
    ],
  },
  buttons: {
    title: "Buttons",
    kinds: [
      ["primary", "Primary"],
      ["secondary", "Secondary"],
      ["quiet", "Quiet"],
      ["danger", "Destructive"],
      ["confirm-danger", "Confirm destructive"],
    ],
    runNow: { label: "Run now", state: { allowed: false, reason: "A run is running now" } },
    small: "Small",
    large: "Large",
    hint: "Disabled always carries its reason as visible text under or beside it; never a tooltip only.",
  },
  badges: {
    title: "Chips, tags, badges",
    tags: [
      ["Completed"],
      ["Failed", "failed"],
      ["Late 3 h", "warn"],
      ["New result", "accent"],
      ["ok", "ok"],
      ["Job run", "line"],
      ["Repeats daily", "line"],
    ],
    navs: [
      ["Agenda", "4", "accent"],
      ["Jobs", "3", "danger"],
    ],
    dots: [
      ["Connected", "ok"],
      ["Failing", "failed"],
      ["Off", "off"],
    ],
  },
  fields: {
    title: "Form fields: one width, one right edge",
    plain: { label: "Default", placeholder: "Placeholder" },
    focused: { label: "Focused", value: "Nightly report" },
    error: { label: "Error", value: "25:00", error: "Use a time from 00:00 to 23:59." },
    left: { label: "Pair, left", options: [{ value: "2026-12-06", label: "Sun 6 Dec" }] },
    right: { label: "Pair, right", options: [{ value: "07:30", label: "07:30" }] },
    readOnly: { label: "Read only", value: "No limit" },
    segments: { label: "Segments", options: [{ value: "on", label: "Segment on" }, { value: "off", label: "Off" }, { value: "dis", label: "Disabled", disabled: true }], value: "on" },
  },
  overlays: {
    title: "Toasts and dialog",
    moved: "Moved to Sun 6 Dec · runs 03:00.",
    undo: "Undo",
    refusal: "Pause failed: this job ended 30 Nov. Nothing changed.",
    confirm: { title: 'Remove the job "Backup check"?', body: "Finished runs stay in the Journal.", keep: "Keep", go: "Remove job" },
  },
  confirmations: [
    { title: "Stop this series?", body: '"Check the weekly limit list" will not repeat. Its waiting run at 16:00 is cancelled too. Earlier results stay in the Journal.', keep: "Keep", go: "Stop series" },
    { title: 'Remove the job "Inbox summary – work"?', body: "Its 2 waiting runs are cancelled. Its 214 finished runs stay in the Journal. This cannot be undone.", keep: "Keep", go: "Remove job" },
    { title: "Discard your changes?", body: 'You changed Repeats and Window in "Nightly report". Closing now loses them.', keep: "Keep editing", go: "Discard" },
    { title: 'Revoke "Chrome on this Mac"?', body: "Its access token stops working on its next request. To use the extension again, connect it again for a new token.", keep: "Keep", go: "Revoke" },
    {
      title: "Disconnect Telegram?",
      body: "Tidegap stops sending to @river_tidegap_bot and stops reading its commands.",
      option: { label: "Also delete the bot token", hint: "You will need a token from @BotFather to connect again." },
      keep: "Keep",
      go: "Disconnect",
    },
  ],
  more: {
    menu: {
      title: "Menu",
      label: "Actions",
      items: [
        { icon: "play", label: "Run now", end: "⏎" },
        { icon: "clock", label: "Move…", end: "m" },
        { icon: "retry", label: "Retry", disabled: true, reason: "Tasks cannot run now" },
        { separator: true },
        { heading: "Later" },
        { label: "One hour later", end: "16:40" },
        { icon: "x", label: "Cancel task", danger: true },
      ],
    },
    copy: { title: "Copy chip", value: "tidegap install", label: "Copy", copied: "Copied." },
    keys: { title: "Keys", keys: ["j", "k", "m", "⌘Z", "?"] },
    banner: { title: "Tasks will not run", detail: "Background service is off", start: "Start it", why: "Why?" },
    callouts: [
      { tone: "failed", title: "OpenAI refused the request", body: "Too many requests this minute. Tried 2 times.", why: "It usually passes within the hour. Retry, or let the job run again at its next time." },
      { tone: "warn", title: "Late 3 h", body: "The background service was off at its hour." },
    ],
    empty: { title: "Nothing waiting", body: "Agents and the command line add tasks; jobs add their runs.", steps: [{ title: "Connect Claude Code", body: "One click; Claude Code then queues tasks here." }, { title: "Make a job", body: "A prompt or a command on a schedule." }] },
    loading: "Loading…",
    error: { title: "The page could not load the Agenda.", body: "The server could not answer. Nothing changed.", retry: "Retry" },
    form: { reply: "Reply", placeholder: "Reply to continue…", option: { label: "Also delete the bot token", hint: "You will need a token from @BotFather to connect again." } },
    sidebar: {
      title: "Sidebar parts",
      search: "Search tasks",
      navs: [
        { href: "#agenda", icon: "agenda", label: "Agenda", count: "4", countTone: "accent", current: true },
        { href: "#timeline", icon: "wave", label: "Timeline", hint: "clean now" },
      ],
      states: [
        { lead: { dot: true }, title: "Tasks run", line: "Checked 2 min ago" },
        { lead: { icon: "alert" }, tone: "attention", title: "Tasks may not run", line: "Last check 42 min ago" },
        { lead: { icon: "alert" }, tone: "warn", title: "Tasks will not run", line: "Background service is off", act: "Start it" },
        { lead: { icon: "gauge" }, title: "Claude 5h · 91%", line: "Resets 16:30", meter: { pct: 91, tone: "amber" } },
      ],
    },
    details: {
      title: "Details",
      rows: [
        { label: "Last check", value: "3 h ago (11:28)" },
        { label: "Log file", value: "~/.tidegap/tick.log", mono: true },
      ],
      table: { header: [{ text: "in", title: "Input tokens" }, { text: "cost", title: "API list-price estimate" }], groups: [{ title: null, rows: [{ label: "Total", cells: [{ text: "1.2M" }, { text: "$4.10" }] }] }] },
    },
  },
  toasts: {
    brand: "Tidegap",
    nav: [
      ["agenda", "Agenda", "4", "accent", true],
      ["journal", "Journal", "2"],
      ["jobs", "Jobs", "4"],
    ],
    view: "Agenda",
    sub: "22 waiting",
    group: { title: "Tomorrow", count: "Sun 6 Dec · 7" },
    rows: [
      { time: "02:00", title: "Nightly report", tag: "Cancelling…", end: "Undo in 4 s", dim: true, struck: true },
      { time: "03:00", title: 'Summarize the support threads tagged "export"', band: [1, "very clean"], end: "by 08:00" },
      { time: "05:00", title: "News scan", band: [2, "clean"], end: "by 06:00" },
    ],
    shown: [
      { text: "Run now failed: a run of this job is already running. Nothing changed.", tone: "error" },
      { text: '"Summarize inbox – work" is set to run now, but tasks cannot run: the background service is off.', action: { label: "Start it" } },
      { text: 'Cancelled "Nightly report".', undo: { label: "Undo", left: "{n} s", leftMs: 3900 } },
    ],
  },
};

const block = (title, ...children) => h("div", { class: "dsb" }, h("h4", {}, title), children);

function swatches({ title, rows }) {
  return block(
    title,
    rows.map(([token, label, values]) => {
      const sample = h("i");
      sample.style.background = `var(--${token})`;
      return h("div", { class: "sw" }, sample, label, h("code", {}, values));
    }),
  );
}

function bands({ title, rows }) {
  const strip = ribbon(rows.map(([b]) => b));
  strip.style.marginTop = "8px";
  return block(title, rows.map(([b, word, values]) => h("div", { class: "sw band" }, chip(b, word), h("code", {}, values))), strip);
}

function typeScale({ title, rows, mono }) {
  return block(
    title,
    rows.map(([size, weight, colour, text]) => {
      const line = h("div", {}, text);
      line.style.fontSize = `var(${size})`;
      line.style.fontWeight = String(weight);
      line.style.color = `var(--${colour})`;
      if (size === "--fs-read") line.style.lineHeight = "1.6";
      return line;
    }),
    h("div", { class: "mono" }, mono),
  );
}

function spacing({ title, scale, radii, sizes }) {
  const steps = [4, 8, 12, 16, 20, 24, 32].map((px) => {
    const s = h("span");
    s.style.width = s.style.height = `${px}px`;
    return s;
  });
  const shapes = ["var(--r-tag)", "var(--r-ctl)", "var(--r-card)", "var(--r-dlg)", "var(--r-pill)"].map((r, i) => {
    const s = h("span");
    s.style.borderRadius = r;
    if (i === 4) s.style.height = "20px";
    return s;
  });
  return block(title, h("div", { class: "scale" }, steps, h("span", { class: "hint" }, scale)), h("div", { class: "radii" }, shapes, h("span", { class: "hint" }, radii)), h("p", { class: "hint" }, sizes));
}

function rowStates({ title, runNow, items }) {
  return block(
    title,
    items.map((it) => {
      const el = row({
        lead: it.unread ? { node: unreadDot() } : it.dim ? { icon: "x", tone: "off" } : undefined,
        time: it.time,
        title: it.title,
        after: it.band ? [chip(it.band[0], it.band[1])] : [],
        end: it.hover ? h("span", { class: "ac" }, button({ label: runNow, size: "sm" })) : undefined,
        unread: it.unread,
        selected: it.selected,
        dim: it.dim,
      });
      // Pointer and keyboard states, drawn still.
      if (it.hover) el.classList.add("hov");
      if (it.focused) el.classList.add("foc");
      return el;
    }),
  );
}

function buttons({ title, kinds, runNow, small, large, hint }) {
  return block(
    title,
    h("div", { class: "acts" }, kinds.map(([kind, label]) => button({ label, kind }))),
    h("div", { class: "acts" }, actionButton(runNow.state, { label: runNow.label }), button({ label: small, size: "sm" }), button({ label: large, kind: "primary", size: "lg" })),
    h("p", { class: "hint" }, hint),
  );
}

function badges({ title, tags, navs, dots }) {
  return block(
    title,
    h("div", { class: "acts" }, tags.map(([text, tone]) => tag(text, tone))),
    h(
      "div",
      { class: "acts" },
      navs.map(([name, n, tone]) => h("span", { class: "nav demo" }, name, count(n, tone))),
      dots.map(([text, tone]) => statusDot(text, tone)),
    ),
  );
}

function fields({ title, plain, focused, error, left, right, readOnly, segments }) {
  const focus = input({ value: focused.value });
  focus.classList.add("fo");
  return block(
    title,
    form(
      field({ label: plain.label, control: input({ attrs: { placeholder: plain.placeholder } }) }),
      field({ label: focused.label, control: focus }),
      field({ label: error.label, error: error.error, control: input({ value: error.value }) }),
      pair(field({ label: left.label, control: select(left) }), field({ label: right.label, control: select(right) })),
      field({ label: readOnly.label, control: input({ value: readOnly.value, readOnly: true }) }),
      segmented(segments),
    ),
  );
}

function overlays({ title, moved, undo, refusal, confirm }) {
  const host = h("div");
  const toasts = toastHost(host);
  toasts.show({ text: refusal, tone: "error" });
  toasts.show({ text: moved, undo: { label: undo, deadline: Date.now() + 2000, total: 5000 } });
  host.classList.add("inline");
  // The sample's buttons are the regular size, as the mockup draws them; a dialog's are large.
  const dialog = confirmBox(confirm, { size: null });
  dialog.classList.add("flat");
  dialog.removeAttribute("aria-modal");
  return block(title, host, dialog);
}

function designSystem(root) {
  const f = FIXTURE;
  root.append(
    h(
      "div",
      { class: "gal ds" },
      swatches(f.swatches),
      swatches(f.accents),
      bands(f.bands),
      typeScale(f.type),
      spacing(f.spacing),
      rowStates(f.rows),
      buttons(f.buttons),
      badges(f.badges),
      fields(f.fields),
      overlays(f.overlays),
    ),
  );
}

function confirmations(root) {
  const stage = h("div", { class: "stage" });
  for (const c of FIXTURE.confirmations) {
    const box = confirmBox(c);
    box.removeAttribute("aria-modal");
    stage.append(box);
  }
  root.append(stage);
}

function toasts(root) {
  const t = FIXTURE.toasts;
  const host = h("div");
  const sidebar = h(
    "aside",
    { class: "sb" },
    h("div", { class: "brand" }, icon("brand"), t.brand),
    t.nav.map(([name, label, n, tone, on]) => h("a", { class: ["nav", on && "on"], href: `#${name}`, "aria-current": on ? "page" : undefined }, icon(name), label, count(n, tone))),
    host,
  );
  const list = h(
    "div",
    { class: "lst" },
    groupHeader(t.group),
    t.rows.map((r) =>
      row({
        time: r.time,
        title: r.title,
        after: [r.tag ? tag(r.tag) : null, r.band ? chip(r.band[0], r.band[1]) : null].filter(Boolean),
        end: h("span", { class: "rm" }, r.end),
        dim: r.dim,
        struck: r.struck,
      }),
    ),
  );
  root.append(h("div", { class: "app frame" }, sidebar, h("div", { class: "main" }, h("div", { class: "vh" }, h("h1", {}, t.view), h("span", { class: "sub" }, t.sub)), list)));
  const shown = toastHost(host);
  for (const s of t.shown) shown.show({ ...s, undo: s.undo && { ...s.undo, deadline: Date.now() + s.undo.leftMs, total: 5000 } });
}

/** The components no mockup id shows on its own: menus, copy chips, banners, blocks. */
function more(root) {
  const m = FIXTURE.more;
  root.append(
    h(
      "div",
      { class: "gal ds" },
      block(m.menu.title, h("div", { class: "pop" }, menu(m.menu))),
      block(m.copy.title, copyChip(m.copy), h("div", { class: "acts" }, m.keys.keys.map((k) => kbd(k)), spinner())),
      block(m.banner.title, banner({ title: m.banner.title, detail: m.banner.detail, actions: [button({ label: m.banner.start, kind: "primary", size: "sm" }), button({ label: m.banner.why, kind: "quiet", size: "sm" })] })),
      block(m.callouts[0].title, m.callouts.map((c) => callout(c))),
      block(m.empty.title, emptyBlock(m.empty)),
      block(m.loading, loadingBlock({ label: m.loading })),
      block(m.error.title, errorCard({ title: m.error.title, body: m.error.body, actions: [button({ label: m.error.retry, icon: "retry" })] })),
      block(m.form.reply, form(field({ label: m.form.reply, control: textarea({ attrs: { placeholder: m.form.placeholder } }) }), checkbox(m.form.option))),
      block(
        m.sidebar.title,
        h(
          "div",
          { class: "sb demo" },
          searchField({ label: m.sidebar.search, key: "/" }),
          m.sidebar.navs.map((n) => navLink(n)),
          m.sidebar.states.map((x) => statusBlock({ ...x, action: x.act ? h("button", { type: "button" }, x.act) : null })),
          meter(72, "ok"),
        ),
      ),
      block(m.details.title, disclosure({ label: m.details.title, open: true, content: keyValues(m.details.rows) }), dataTable(m.details.table)),
    ),
  );
  for (const pop of root.querySelectorAll(".pop")) pop.style.position = "static";
}

const params = new URLSearchParams(location.search);
applyTheme(params.get("theme") ?? "system");
// One state per hash; anything else is the design system. A fixed choice, not a lookup by the hash.
const hash = location.hash.slice(1);
const state = ["confirmations", "toasts", "more"].includes(hash) ? hash : "design-system";
const root = document.getElementById("gallery");
document.body.dataset.state = state;
if (state === "confirmations") confirmations(root);
else if (state === "toasts") toasts(root);
else if (state === "more") more(root);
else designSystem(root);
