// Components of the new page (components.css draws them). Every component
// takes ready values and ready texts: words come from the server's word list
// or a view answer, action states from `action_states`. Nothing here sorts,
// counts, decides a state or writes a sentence. Task strings are untrusted:
// they only reach the page as text nodes or attribute values, never as markup.

const THEMES = ["system", "light", "dark"];
const TAG_TONES = { failed: "f", warn: "w", accent: "a", ok: "o", line: "ln" };
const COUNT_TONES = { accent: "a", danger: "r" };
const DOT_TONES = { ok: "o", failed: "f", warn: "w", off: "off" };
const CALLOUT_TONES = { failed: "f", warn: "w", accent: "a" };
const LEAD_TONES = { failed: "f", warn: "w", plain: "r", off: "d" };
const BUTTON_KINDS = { primary: "pri", secondary: "", quiet: "qt", danger: "dng", "confirm-danger": "dngf" };
const METER_TONES = { amber: "h", red: "x", old: "o" };
const STAT_TONES = { attention: "w", warn: "d" };
const FOCUSABLE = new Set(["a", "button", "input", "select", "textarea"]);

let seq = 0;
/** A page-unique id for ARIA links. */
export function uid(prefix = "k") {
  seq += 1;
  return `${prefix}-${seq}`;
}

/** Sets the theme on <html>: "light", "dark" or "system" (anything else is "system"). Returns the value set. */
export function applyTheme(choice, root = document.documentElement) {
  const theme = THEMES.includes(choice) ? choice : "system";
  root.setAttribute("data-theme", theme);
  return theme;
}

/** Element builder: h("p", { class: "x", onclick: fn }, "text", child). */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.setAttribute("class", Array.isArray(v) ? v.filter(Boolean).join(" ") : v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === undefined || c === null || c === false) continue;
    el.append(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
  return el;
}

/** One of the design's line icons, by name ("agenda", "retry"…); size "s" (14) or "l" (20), else 16. */
export function icon(name, size) {
  return h("span", { class: ["i", `i-${name}`, size], "aria-hidden": "true" });
}

/** A button. kind: primary, secondary, quiet, danger, confirm-danger; size: sm or lg. */
export function button({ label, kind = "secondary", size, icon: iconName, onClick, attrs = {} }) {
  return h(
    "button",
    { type: "button", class: ["btn", BUTTON_KINDS[kind], size], onclick: onClick, ...attrs },
    iconName ? icon(iconName, size === "sm" ? "s" : undefined) : null,
    label,
  );
}

/**
 * The button of one action state: allowed, a button; not allowed, the grey
 * button with its reason as visible text under it (or beside it,
 * `reasonAt: "beside"`); no state, nothing (an action the caller can never
 * have is not drawn). The grey button stays focusable, names its reason as
 * its description, and does nothing when pressed.
 */
export function actionButton(state, { label, kind, size, icon: iconName, onClick, reasonAt = "under" }) {
  if (!state) return null;
  if (state.allowed) return button({ label, kind, size, icon: iconName, onClick: (e) => onClick?.(state, e) });
  const id = uid("why");
  const btn = button({ label, kind, size, icon: iconName, attrs: { "aria-disabled": "true", "aria-describedby": id } });
  return h("span", { class: ["dw", reasonAt === "beside" && "bs"] }, btn, h("span", { class: "why", id, title: state.reason }, state.reason));
}

let liveRegion = null;
/**
 * Says `text` to a screen reader through one polite live region. The words
 * go in a moment after the region is emptied, so a region made just now
 * reads them and the same words twice are read twice.
 */
export function announce(text) {
  if (!liveRegion || !liveRegion.parentNode) {
    liveRegion = h("div", { class: "sr", role: "status", "aria-live": "polite" });
    document.body.append(liveRegion);
  }
  const region = liveRegion;
  region.replaceChildren();
  setTimeout(() => region.replaceChildren(document.createTextNode(text)), 50);
}

/** A value with its copy button; announces `copied` once the value is on the clipboard. */
export function copyChip({ value, label, copied, clipboard = globalThis.navigator?.clipboard }) {
  const copy = async () => {
    await clipboard.writeText(value);
    announce(copied);
  };
  return h("span", { class: "cpy" }, h("span", {}, value), h("button", { type: "button", onclick: copy }, icon("copy", "s"), label));
}

export function kbd(text) {
  return h("kbd", {}, text);
}

/** A grid band chip: band 1 (very clean) to 5 (very dirty), with its word. Grid only. */
export function chip(band, text) {
  return h("span", { class: ["chip", `b${band}`] }, text);
}

/** The bands of a run of hours, one cell each (1 to 5). */
export function ribbon(bands) {
  return h("div", { class: "ribbon", "aria-hidden": "true" }, bands.map((b) => h("i", { class: `r${b}` })));
}

/** A state in words. tone: failed, warn, accent, ok, line, or none. */
export function tag(text, tone) {
  return h("span", { class: ["tag", TAG_TONES[tone]] }, text);
}

/** A count beside a view name. tone: accent, danger, or none. */
export function count(text, tone) {
  return h("span", { class: ["n", COUNT_TONES[tone]] }, text);
}

/** A state dot with its word. tone: ok, failed, warn, off. */
export function statusDot(text, tone) {
  return h("span", { class: ["sdot", DOT_TONES[tone]] }, text);
}

export function unreadDot() {
  return h("span", { class: "ud", "aria-hidden": "true" });
}

export function spinner() {
  return h("span", { class: "spin", "aria-hidden": "true" });
}

/**
 * A field: label above, then the control, its hint and its error. Links the
 * label, the hint and the error to the control and marks it invalid when
 * there is an error.
 */
export function field({ label, note, hint, error, control }) {
  const id = control.getAttribute("id") || uid("f");
  control.setAttribute("id", id);
  const described = [];
  const hintEl = hint ? h("span", { class: "hint", id: uid("hint") }, hint) : null;
  const errEl = error ? h("span", { class: "err", id: uid("err") }, icon("alert", "s"), error) : null;
  if (errEl) {
    described.push(errEl.getAttribute("id"));
    control.setAttribute("aria-invalid", "true");
  } else control.removeAttribute("aria-invalid");
  if (hintEl) described.push(hintEl.getAttribute("id"));
  if (described.length) control.setAttribute("aria-describedby", described.join(" "));
  return h("div", { class: "fld" }, h("label", { for: id }, label, note ? [" ", h("small", {}, note)] : null), control, errEl, hintEl);
}

function textControl(tag, { value, mono, readOnly, attrs = {} } = {}) {
  const el = h(tag, { class: ["inp", mono && "mn"], readonly: readOnly, ...attrs });
  if (value !== undefined) el.value = value;
  return el;
}

/** A text field (native input); `mono` for commands and paths. */
export function input(opts) {
  return textControl("input", opts);
}

export function textarea(opts) {
  return textControl("textarea", opts);
}

/** A native select of `options` ({ value, label }); read-only, the chosen label in a read-only field. */
export function select({ options, value, readOnly, attrs = {} }) {
  if (readOnly) return input({ value: options.find((o) => o.value === value)?.label ?? "", readOnly: true, attrs });
  const el = h("select", { class: "inp", ...attrs }, options.map((o) => h("option", { value: o.value }, o.label)));
  if (value !== undefined) el.value = value;
  return el;
}

/** The form column: 480 px, every field one width and one right edge. */
export function form(...children) {
  return h("div", { class: "form" }, children);
}

/** A titled section of a form. */
export function formSection(title, ...children) {
  return h("div", { class: "fs" }, h("h4", {}, title), children);
}

/** Two fields that split the column evenly. */
export function pair(left, right) {
  return h("div", { class: "pair" }, left, right);
}

/**
 * A segmented control: one choice of a few. options: { value, label,
 * disabled, reason }. Arrow keys move the choice; a disabled option is
 * skipped, and its reason shows as text under the group.
 */
export function segmented({ label, options, value, onChange }) {
  const group = h("div", { class: "seg", role: "radiogroup", "aria-label": label });
  const reasons = [];
  const buttons = options.map((o) => {
    const why = o.disabled && o.reason ? h("span", { class: "why", id: uid("why") }, o.reason) : null;
    if (why) reasons.push(why);
    return h(
      "button",
      { type: "button", role: "radio", "aria-checked": String(o.value === value), "aria-disabled": o.disabled ? "true" : undefined, "aria-describedby": why?.getAttribute("id"), tabindex: o.value === value ? "0" : "-1", "data-value": o.value },
      o.label,
    );
  });
  const choose = (i) => {
    if (options[i].disabled) return;
    buttons.forEach((b, j) => {
      b.setAttribute("aria-checked", String(i === j));
      b.setAttribute("tabindex", i === j ? "0" : "-1");
    });
    buttons[i].focus();
    onChange?.(options[i].value);
  };
  buttons.forEach((b, i) => {
    b.addEventListener("click", () => choose(i));
    b.addEventListener("keydown", (e) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      for (let k = 1; k < options.length; k++) {
        const j = (i + step * k + options.length) % options.length;
        if (!options[j].disabled) return choose(j);
      }
    });
  });
  group.append(...buttons);
  return reasons.length ? h("div", { class: "segw" }, group, reasons) : group;
}

/**
 * A checkbox (native input) with its label and an optional hint under it.
 * Disabled, it stays reachable, does not change, and shows `reason` under it.
 */
export function checkbox({ label, hint, checked, disabled, reason, onChange }) {
  const name = h("span", { id: uid("cb") }, label);
  const hintEl = hint ? h("span", { class: "hint", id: uid("hint") }, hint) : null;
  const why = disabled && reason ? h("span", { class: "why", id: uid("why") }, reason) : null;
  const described = [why, hintEl].filter(Boolean).map((e) => e.getAttribute("id")).join(" ");
  const box = h("input", { type: "checkbox", checked, "aria-disabled": disabled ? "true" : undefined, "aria-labelledby": name.getAttribute("id"), "aria-describedby": described || undefined });
  box.addEventListener("click", (e) => {
    if (disabled) e.preventDefault();
  });
  box.addEventListener("change", (e) => onChange?.(e.target.checked));
  return h("label", { class: ["cb", disabled && "dis"] }, box, h("span", {}, name, hintEl, why));
}

/** A group header: title, its count, and what sits at its right edge. */
export function groupHeader({ title, count: n, end }) {
  return h("div", { class: "gh" }, title, n !== undefined ? h("span", { class: "c" }, n) : null, end ? h("span", { class: "m" }, end) : null);
}

/**
 * A row: lead ({ icon, tone: failed, warn, plain, off } or { node }: an unread dot, a spinner), time, title with what follows
 * it (tags, chips), an optional preview line, and its end (meta or actions).
 * States: unread, selected, dim (disabled or cancelled), projected, struck.
 */
export function row({ lead, time, title, after = [], preview, previewTone, end, unread, selected, dim, projected, struck, attrs = {} }) {
  const head = h("div", { class: "tt" }, h("span", { class: ["x", struck && "del"] }, title), after);
  const middle = preview ? h("div", { class: "mid" }, head, h("div", { class: ["pv", previewTone === "failed" && "er"] }, preview)) : head;
  return h(
    "div",
    { class: ["row", preview && "two", unread && "unr", selected && "sel", dim && "dim", projected && "prj"], ...attrs },
    h("span", { class: ["si", LEAD_TONES[lead?.tone]] }, lead?.node ?? (lead?.icon ? icon(lead.icon, "s") : null)),
    h("span", { class: "tm" }, time ?? ""),
    middle,
    end ?? h("span", {}),
  );
}

/**
 * A banner across the top of a view. tone: warn (default), failed, plain.
 * With a `detail` line the title is bold above it; alone it is one quiet
 * line. `lead` (a node, a spinner) replaces the icon.
 */
export function banner({ tone = "warn", icon: iconName = "alert", lead, title, detail, actions = [] }) {
  return h(
    "div",
    { class: ["ban", tone === "failed" && "d", tone === "plain" && "q"] },
    lead ?? icon(iconName),
    h("div", { class: "tx" }, detail ? [h("b", {}, title), h("small", {}, detail)] : title),
    actions,
  );
}

/** A callout block. tone: failed, warn, accent, or plain. */
export function callout({ tone, title, body, why }) {
  return h("div", { class: ["call", CALLOUT_TONES[tone]] }, title ? h("b", {}, title) : null, body, why ? h("div", { class: "why" }, why) : null);
}

/** An empty block: what is missing, what to do, and optional numbered steps ({ title, body }). */
export function emptyBlock({ title, body, actions = [], steps = [] }) {
  return h(
    "div",
    { class: "empty" },
    h("h2", {}, title),
    body ? h("p", {}, body) : null,
    actions.length ? h("div", { class: "acts" }, actions) : null,
    steps.length ? h("div", { class: "steps" }, steps.map((s, i) => h("div", { class: "step" }, h("span", { class: "no", "aria-hidden": "true" }, i + 1), h("div", {}, h("b", {}, s.title), s.body)))) : null,
  );
}

/** A loading block: grey lines in the shape of rows, with `label` for screen readers. */
export function loadingBlock({ label, lines = [70, 45, 60] }) {
  const bars = lines.map((w) => {
    const bar = h("div", { class: "sk" });
    bar.style.width = `${w}%`;
    return bar;
  });
  return h("div", { class: "skel", role: "status", "aria-busy": "true" }, h("span", { class: "sr" }, label), bars);
}

/** The card of a load that failed: what failed in bold, what that means, and one way on (Retry). */
export function errorCard({ title, body, actions = [] }) {
  return h("div", { class: ["call", "f", "ec"], role: "alert" }, h("b", {}, title), body, actions.length ? h("div", { class: "acts" }, actions) : null);
}

/** A bar of `pct` percent (0 to 100). tone: ok, amber, red, old (the reading is old), none. */
export function meter(pct, tone) {
  const fill = h("i");
  fill.style.width = `${Math.max(0, Math.min(100, Number(pct) || 0))}%`;
  return h("span", { class: ["meter", METER_TONES[tone]], "aria-hidden": "true" }, fill);
}

/**
 * A state block of the sidebar foot: a lead (a dot, or an icon), the state in
 * bold, its line with an optional act at its end ("Background service is off
 * · Start it"), and an optional bar. tone: ok, attention, warn, plain. `meter`
 * ({ pct, tone }) adds the bar under the line. Given `onClick`, the state is
 * a button whose hit area covers the block (the act stays its own button);
 * the line is its description.
 */
export function statusBlock({ lead, tone = "plain", title, line, action, meter: bar, onClick, attrs = {} }) {
  const leadEl = lead?.dot ? h("span", { class: ["okd", STAT_TONES[tone]], "aria-hidden": "true" }) : lead?.icon ? icon(lead.icon, "s") : null;
  const lineId = line && onClick ? uid("stl") : undefined;
  const main = onClick ? h("button", { type: "button", class: "stb", onclick: onClick, "aria-describedby": lineId }, title) : h("b", { class: "stb" }, title);
  const lineEl = line || action ? h("span", { class: "stl" }, line ? h("span", { id: lineId }, line) : null, action ? h("span", { class: "sta" }, action) : null) : null;
  return h("div", { class: ["stat", STAT_TONES[tone]], ...attrs }, leadEl, h("span", { class: "sx" }, main, lineEl, bar ? meter(bar.pct, bar.tone) : null));
}

/** A link of the sidebar: icon, label, then a count or a quiet hint at its end. `current` marks the open view. */
export function navLink({ href, icon: iconName, label, count: n, countTone, hint, current, attrs = {} }) {
  return h(
    "a",
    { class: "nav", href, "aria-current": current ? "page" : undefined, ...attrs },
    icon(iconName),
    h("span", { class: "nl" }, label),
    n !== undefined && n !== null ? count(n, countTone) : null,
    hint ? h("small", {}, hint) : null,
  );
}

/** The search field of the sidebar: a native search input with its key. `onSubmit(text)` on Enter. */
export function searchField({ label, key, onSubmit }) {
  const field = h("input", { type: "search", class: "si", placeholder: label, "aria-label": label, "aria-keyshortcuts": key });
  field.addEventListener("keydown", (e) => {
    if (e.key === "Enter") onSubmit?.(field.value);
  });
  return h("label", { class: "srch" }, icon("search", "s"), field, key ? kbd(key) : null);
}

/** A part that folds: native details with its label; `open` starts it open. */
export function disclosure({ label, open, content }) {
  return h("details", { class: "disc", open }, h("summary", {}, icon("right", "s"), label), h("div", { class: "dc" }, content));
}

/** Labels and their values, two columns; a `mono` value is a path or a command. */
export function keyValues(rows) {
  return h(
    "dl",
    { class: "kv" },
    rows.map((r) => [h("dt", {}, r.label), h("dd", { class: r.mono && "mono" }, r.value)]),
  );
}

/**
 * A small table of figures: `header` ({ text, title }) over the value columns,
 * then groups ({ title, rows: [{ label, cells: [{ text, title }] }] }).
 */
export function dataTable({ header, groups }) {
  const head = h("tr", {}, h("th", {}), header.map((c) => h("th", { title: c.title }, c.text)));
  const body = groups.flatMap((g) => [
    g.title ? h("tr", { class: "tg" }, h("th", { colspan: String(header.length + 1) }, g.title)) : null,
    ...g.rows.map((r) => h("tr", {}, h("th", { class: "tl" }, r.label), r.cells.map((c) => h("td", { title: c.title }, c.text)))),
  ]);
  return h("table", { class: "dt" }, h("thead", {}, head), h("tbody", {}, body));
}

/** The keyboard-reachable elements under `root`, in order. */
export function focusables(root, out = []) {
  for (const el of root.children ?? []) {
    const tag = el.tagName.toLowerCase();
    const tabindex = el.getAttribute("tabindex");
    const reachable = tabindex !== null ? Number(tabindex) >= 0 : FOCUSABLE.has(tag) && !el.hasAttribute("disabled") && (tag !== "a" || el.hasAttribute("href"));
    if (reachable && el.getAttribute("type") !== "hidden") out.push(el);
    focusables(el, out);
  }
  return out;
}

/** Keeps Tab and Shift-Tab inside `root`. */
function trapTab(root, e) {
  const list = focusables(root);
  if (!list.length) return;
  const first = list[0];
  const last = list[list.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === first || !list.includes(active))) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (active === last || !list.includes(active))) {
    e.preventDefault();
    first.focus();
  }
}

/**
 * Where a popover of `size` goes next to `anchor` (both rects) inside
 * `viewport`: under the anchor, left edges aligned; above it when it does not
 * fit under; right edges aligned when it does not fit to the right. When it
 * fits neither under nor above, it is moved up until its foot is inside the
 * viewport (`side` "over": it covers the anchor); a popover taller than the
 * viewport starts at its top and scrolls inside (the CSS caps its height).
 */
export function placePopover(anchor, size, viewport, gap = 4, margin = 8) {
  let left = anchor.left;
  if (left + size.width > viewport.width - margin) left = anchor.right - size.width;
  left = Math.max(margin, Math.min(left, viewport.width - margin - size.width));
  let top = anchor.bottom + gap;
  let side = "below";
  if (top + size.height > viewport.height - margin) {
    if (anchor.top - gap - size.height >= margin) {
      top = anchor.top - gap - size.height;
      side = "above";
    } else {
      top = viewport.height - margin - size.height;
      side = "over";
    }
  }
  return { top: Math.max(margin, top), left, side };
}

let openPop = null;

/**
 * Opens `content` in a popover anchored at `anchor`. One popover at a time:
 * opening one closes the one before, so a menu never covers another. Focus
 * moves into it and stays there; Escape closes it and gives focus back to
 * the anchor, as does `close(true)`; a press outside closes it.
 */
export function openPopover(anchor, content, { label, role = "dialog", onClose } = {}) {
  openPop?.close(false);
  const pop = h("div", { class: "pop", role, "aria-label": role === "dialog" ? label : undefined, tabindex: "-1" }, content);
  const doc = document;
  const onOutside = (e) => {
    if (!pop.contains(e.target) && !anchor.contains(e.target)) handle.close(false);
  };
  const view = doc.defaultView ?? globalThis;
  const handle = {
    element: pop,
    /** Places it again at its anchor: after its content changed size (a loaded menu, the next face of Move). */
    place() {
      const at = placePopover(anchor.getBoundingClientRect(), { width: pop.offsetWidth, height: pop.offsetHeight }, { width: view.innerWidth, height: view.innerHeight });
      pop.style.top = `${at.top}px`;
      pop.style.left = `${at.left}px`;
      pop.setAttribute("data-side", at.side);
    },
    /** True until it closes. */
    get open() {
      return openPop === handle;
    },
    close(returnFocus = true) {
      if (openPop !== handle) return;
      openPop = null;
      pop.remove();
      doc.removeEventListener("pointerdown", onOutside, true);
      anchor.setAttribute("aria-expanded", "false");
      if (returnFocus) anchor.focus();
      onClose?.();
    },
  };
  pop.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      handle.close(true);
    } else if (e.key === "Tab") trapTab(pop, e);
  });
  doc.body.append(pop);
  handle.place();
  anchor.setAttribute("aria-haspopup", role === "dialog" ? "dialog" : "menu");
  anchor.setAttribute("aria-expanded", "true");
  doc.addEventListener("pointerdown", onOutside, true);
  openPop = handle;
  (focusables(pop)[0] ?? pop).focus();
  return handle;
}

/**
 * A menu: items { icon, label, end (time or key), state, danger, onSelect },
 * { separator: true } or { heading }. `state` is the item's action state, as
 * for actionButton: allowed, an item; not allowed, a grey item that stays
 * reachable with its reason under its label; absent (the key given, the
 * value not), no item. An item that is no action may give `disabled` and
 * `reason` instead. Arrow keys, Home and End move between items. Choosing an
 * item runs `done` (which closes the menu and gives focus back) and then its
 * `onSelect`, so a confirmation it opens starts from the anchor.
 */
export function menu({ label, items, done }) {
  const list = h("div", { role: "menu", "aria-label": label });
  const entries = [];
  for (const item of items) {
    if (item.separator) {
      list.append(h("div", { class: "msep", role: "separator" }));
      continue;
    }
    if (item.heading) {
      list.append(h("div", { class: "mh", role: "presentation" }, item.heading));
      continue;
    }
    if ("state" in item && !item.state) continue;
    const disabled = item.state ? !item.state.allowed : Boolean(item.disabled);
    const reason = item.state ? item.state.reason : item.reason;
    const name = h("span", { id: uid("mi") }, item.label);
    const end = item.end ? h("span", { class: "k", id: uid("mi") }, item.end) : h("span", {});
    const why = disabled && reason ? h("span", { class: "r", id: uid("why") }, reason) : null;
    const el = h(
      "button",
      {
        type: "button",
        class: ["mi", item.danger && "dg"],
        role: "menuitem",
        tabindex: "-1",
        "aria-disabled": disabled ? "true" : undefined,
        "aria-labelledby": [name, item.end ? end : null].filter(Boolean).map((e) => e.getAttribute("id")).join(" "),
        "aria-describedby": why?.getAttribute("id"),
      },
      item.icon ? icon(item.icon) : h("span", {}),
      name,
      end,
      why,
    );
    el.addEventListener("click", () => {
      if (disabled) return;
      done?.();
      item.onSelect?.();
    });
    entries.push(el);
    list.append(el);
  }
  if (entries[0]) entries[0].setAttribute("tabindex", "0");
  list.addEventListener("keydown", (e) => {
    const i = entries.indexOf(document.activeElement);
    const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: entries.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const to = entries[(next + entries.length) % entries.length];
    for (const x of entries) x.setAttribute("tabindex", x === to ? "0" : "-1");
    to.focus();
  });
  return list;
}

/** Opens a menu in a popover at `anchor`; choosing an item closes it and gives focus back. */
export function openMenu(anchor, { label, items, onClose }) {
  const handle = openPopover(anchor, menu({ label, items, done: () => handle.close(true) }), { role: "presentation", onClose });
  return handle;
}

/** What a dialog makes inert under it: not what is inert already, and not a live region (toasts, announcements), which must still be read. */
function quietable(el) {
  return !el.hasAttribute("inert") && !el.hasAttribute("aria-live");
}

/**
 * The box of a confirmation, from the server's `confirm` payload: { title,
 * body, keep, go, command, folder, option: { label, hint } }. `danger`
 * draws the act red (Stop series, Remove job); otherwise it is the primary
 * button (Run again). `size`: the buttons' size, "lg" (a dialog) or null.
 */
export function confirmBox(confirm, { danger = true, size = "lg", onKeep, onGo } = {}) {
  const titleId = uid("dlg");
  const bodyId = uid("dlg");
  const codeId = confirm.command ? uid("dlg") : undefined;
  const option = confirm.option ? checkbox({ label: confirm.option.label, hint: confirm.option.hint, checked: Boolean(confirm.option.checked) }) : null;
  const keep = button({ label: confirm.keep, size, onClick: () => onKeep?.() });
  const go = button({ label: confirm.go, kind: danger ? "confirm-danger" : "primary", size, onClick: () => onGo?.(option ? option.firstElementChild.checked : false) });
  return h(
    "div",
    { class: "dlg", role: "alertdialog", "aria-modal": "true", "aria-labelledby": titleId, "aria-describedby": [bodyId, codeId].filter(Boolean).join(" ") },
    h("h3", { id: titleId }, confirm.title),
    h("p", { id: bodyId }, confirm.body),
    codeId ? h("div", { class: "code", id: codeId }, confirm.command, confirm.folder ? [h("br"), h("span", { class: "d" }, confirm.folder)] : null) : null,
    option,
    h("div", { class: "dft" }, keep, go),
  );
}

/**
 * Asks the confirmation over a dimmed page. Focus starts on Keep and stays in
 * the dialog, the page under it inert; Escape and a press on the dimmed page
 * are Keep; focus goes back to where it was. Resolves { go, option }
 * (option: the box's checkbox, if it has one).
 */
export function confirmDialog(confirm, { danger = true, root = document.body } = {}) {
  const returnTo = document.activeElement;
  return new Promise((resolve) => {
    let box;
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      } else if (e.key === "Tab") trapTab(box, e);
    };
    const quieted = [...root.children].filter(quietable);
    const finish = (go, option = false) => {
      document.removeEventListener("keydown", onKey, true);
      for (const el of quieted) el.removeAttribute("inert");
      scrim.remove();
      returnTo?.focus?.();
      resolve({ go, option });
    };
    box = confirmBox(confirm, { danger, onKeep: () => finish(false), onGo: (option) => finish(true, option) });
    const scrim = h("div", { class: "scrim" }, box);
    scrim.addEventListener("click", (e) => {
      if (e.target === scrim) finish(false);
    });
    for (const el of quieted) el.setAttribute("inert", "");
    document.addEventListener("keydown", onKey, true);
    root.append(scrim);
    focusables(box).find((el) => el.classList.contains("btn"))?.focus();
  });
}

/**
 * A dialog over a dimmed page (readiness, shortcuts): `content` in a box
 * named by its heading (`labelledBy`, an id inside it). Focus moves to the
 * box and stays in it, the page under it inert; Escape and a press on the dimmed
 * page close it, and focus goes back to where it was. `wide` for a two-column
 * box. Returns { element, close() }.
 */
export function openDialog(content, { labelledBy, wide, onClose, root = document.body } = {}) {
  const returnTo = document.activeElement;
  const box = h("div", { class: ["dlg", wide && "wd"], role: "dialog", "aria-modal": "true", "aria-labelledby": labelledBy, tabindex: "-1" }, content);
  const scrim = h("div", { class: "scrim" }, box);
  const quieted = [...root.children].filter(quietable);
  let open = true;
  const onKey = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      handle.close();
    } else if (e.key === "Tab") trapTab(box, e);
  };
  const handle = {
    element: box,
    close() {
      if (!open) return;
      open = false;
      document.removeEventListener("keydown", onKey, true);
      for (const el of quieted) el.removeAttribute("inert");
      scrim.remove();
      returnTo?.focus?.();
      onClose?.();
    },
  };
  scrim.addEventListener("click", (e) => {
    if (e.target === scrim) handle.close();
  });
  for (const el of quieted) el.setAttribute("inert", "");
  document.addEventListener("keydown", onKey, true);
  root.append(scrim);
  // The box itself takes focus, so Enter presses nothing by accident; Tab goes to its first control.
  box.focus();
  return handle;
}

/**
 * The toasts at the sidebar's foot, in `host`, which reads each new toast
 * politely. `show` takes { text, tone ("error": a refusal, red edge, read out
 * at once), action: { label, onClick }, undo: { label, left (optional,
 * "{n} s"), deadline (ms), total (ms), onUndo, onExpire }, ms (time shown,
 * paused while the pointer or focus is on the toast; a refusal stays) }. A
 * toast that stays is in the tab order, and Escape or a press on it
 * dismisses it. The newest toast is on top; at most `max` show, Undo toasts
 * always.
 */
export function toastHost(host, { max = 3, now = () => Date.now() } = {}) {
  host.classList.add("toasts");
  host.setAttribute("aria-live", "polite");
  const live = [];
  const show = ({ text, tone, action, undo, ms = tone === "error" ? undefined : 6000 }) => {
    let ticker;
    let timer;
    const stays = !undo && ms === undefined;
    const el = h("div", { class: ["toast", tone === "error" && "er"], role: tone === "error" ? "alert" : undefined, tabindex: stays ? "0" : undefined }, text);
    const handle = {
      element: el,
      undo: Boolean(undo),
      dismiss() {
        clearTimeout(ticker);
        clearTimeout(timer);
        el.remove();
        if (live.includes(handle)) live.splice(live.indexOf(handle), 1);
      },
    };
    const acts = h("div", { class: "ta" });
    if (undo) {
      const total = undo.total ?? 5000;
      const deadline = undo.deadline ?? now() + total;
      const rest = Math.max(0, deadline - now());
      // The count and the line are for the eye; the toast's words say it once.
      const left = h("span", { class: "left", "aria-hidden": "true" });
      // The bar runs down in one CSS animation from where it stands now; no timer draws it.
      const bar = h("i", { class: "bar", "aria-hidden": "true" });
      bar.style.width = `${(rest / total) * 100}%`;
      bar.style.animationDuration = `${rest}ms`;
      const count = () => {
        const ms = Math.max(0, deadline - now());
        left.replaceChildren(document.createTextNode(undo.left.replace("{n}", String(Math.ceil(ms / 1000)))));
        // The next whole second, once a second: the count changes no more often than that.
        if (ms > 0) ticker = setTimeout(count, ms % 1000 || 1000);
      };
      acts.append(h("button", { type: "button", onclick: () => (handle.dismiss(), undo.onUndo?.()) }, undo.label));
      if (undo.left) {
        acts.append(left);
        count();
      }
      el.append(acts, bar);
      timer = setTimeout(() => {
        handle.dismiss();
        undo.onExpire?.();
      }, rest);
    } else if (action) {
      acts.append(h("button", { type: "button", onclick: () => (handle.dismiss(), action.onClick?.()) }, action.label));
      el.append(acts);
    }
    if (!undo && ms !== undefined) {
      // Hover and focus hold the time left; leaving both starts it again.
      let rest = ms;
      let since = now();
      const holds = new Set();
      const run = () => {
        since = now();
        timer = setTimeout(() => handle.dismiss(), rest);
      };
      const hold = (why) => {
        if (!holds.size) {
          clearTimeout(timer);
          rest = Math.max(0, rest - (now() - since));
        }
        holds.add(why);
      };
      const free = (why) => {
        if (holds.delete(why) && !holds.size) run();
      };
      el.addEventListener("pointerenter", () => hold("pointer"));
      el.addEventListener("pointerleave", () => free("pointer"));
      el.addEventListener("focusin", () => hold("focus"));
      el.addEventListener("focusout", () => free("focus"));
      run();
    }
    if (stays) {
      el.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && e.target === el) {
          e.preventDefault();
          handle.dismiss();
        }
      });
      el.addEventListener("click", (e) => {
        if (e.target === el) handle.dismiss();
      });
    }
    host.prepend(el);
    live.unshift(handle);
    // Past `max`, the oldest toast without Undo goes; an Undo toast stays until it runs out.
    for (let i = live.length - 1; live.length > max && i >= 0; i--) if (!live[i].undo) live[i].dismiss();
    return handle;
  };
  return { show };
}
