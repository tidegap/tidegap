/**
 * The new page's Settings frame and its General section (ui/settings.js):
 * the sections, their order and their state come from the settings answer;
 * the section is in the route; a section not built yet shows the frame's
 * "not built" state under the server's label; the theme saves on click with
 * one request at a time, repaints at once and follows the server's answer
 * (docs/spec/ui-client-api.md "Settings"). Grid region (ui/region.js):
 * the answer, its notes and Details as the server words them; the search is
 * the server's (debounced, the older request cancelled, a stale answer
 * dropped); a pick posts once; locked stays visible with its reason. Run
 * limits (ui/limits.js): the server's table; a cell opens its editor;
 * Save sends what was typed once; a refusal shows the server's sentence at
 * the field; No limit warns first; Use default sends null.
 */

import { describe, expect, it } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { doc, FakeEl, installNextDom, texts } from "./fixtures/page-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const settings = (await import("../ui/settings.js")) as Any;
const { BOOT_WORDS } = (await import("../ui/boot-words.js")) as Any;
const { ApiError } = (await import("../ui/api.js")) as Any;
const { SEARCH_WAIT_MS } = (await import("../ui/region.js")) as Any;
await import("../ui/limits.js");

const flush = async (n = 10) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const VIEW_WORDS = { ...WORDS, not_built: BOOT_WORDS.not_built };

function appearance(theme = "system"): Any {
  return {
    theme,
    choices: [
      { value: "system", label: "System" },
      { value: "light", label: "Light" },
      { value: "dark", label: "Dark" },
    ],
    note: "Saved in Tidegap, so the Mac window and every browser use it.",
    system_now: { light: "System follows the Mac: now light.", dark: "System follows the Mac: now dark." },
  };
}

function answer(extra: Any = {}): Any {
  return {
    title: "Settings",
    nav: [
      { id: "general", label: "General", hint: "System theme", tone: null, aria: "Theme follows the system" },
      { id: "region", label: "Grid region", hint: "FR", tone: null, aria: "Region France" },
      { id: "limits", label: "Run limits", hint: "defaults", tone: null, aria: "Every limit uses its default" },
      { id: "notifications", label: "Notifications", hint: "1", tone: "danger", aria: "1 channel needs you" },
      { id: "extension", label: "Browser extension", hint: "1", tone: null, aria: "1 browser extension connected" },
    ],
    general: {
      title: "General",
      intro: "How the page looks and what this Tidegap is.",
      appearance: { label: "Appearance", ...appearance() },
      version: { label: "Version", value: "tidegap 0.31.0" },
      this_page: { label: "This page", text: "Served by this Mac only. Its link works until Tidegap's page restarts." },
      help: { label: "Help", links: [{ label: "Docs", href: "https://www.tidegap.com/docs" }, { label: "Keyboard shortcuts", action: "shortcuts" }] },
      what_is_where: { label: "What is where", text: "Grid region: which grid's forecast picks the hours." },
    },
    region: null,
    limits: null,
    ...extra,
  };
}

function setup({ answers = [answer()], post = async () => appearance(), section = null, offline = false, search = async () => ({}) }: Any = {}) {
  const root = new FakeEl("div");
  doc.body.append(root);
  const queue = [...answers];
  const views: Any[] = [];
  const posts: Any[] = [];
  const toasts: Any[] = [];
  const refused: Any[] = [];
  let shortcuts = 0;
  const state = { offline };
  const ctx: Any = {
    words: VIEW_WORDS,
    route: { view: "settings", section, pane: null, query: "" },
    offline: () => state.offline,
    refused: (label: string, err: Error) => refused.push([label, err.message]),
    toasts: { show: (t: Any) => (toasts.push(t), { dismiss: () => {} }) },
    setHeader: () => {},
    shortcuts: () => shortcuts++,
    api: {
      view: async (name: string, params?: Any, init?: Any) => {
        views.push(name);
        if (params?.q !== undefined || init?.signal) return search(params ?? {}, init ?? {});
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next instanceof Error) throw next;
        return next;
      },
      post: async (path: string, body: Any) => {
        posts.push([path, body]);
        return post(path, body);
      },
    },
  };
  const handle = settings.render(root, VIEW_WORDS, ctx);
  return { root, handle, ctx, views, posts, toasts, refused, state, shortcuts: () => shortcuts };
}

const navLinks = (root: FakeEl) => root.querySelectorAll(".snav a");
const radios = (root: FakeEl) => root.querySelectorAll("[role=radio]");
const checked = (root: FakeEl) => radios(root).find((b) => b.getAttribute("aria-checked") === "true")?.getAttribute("data-value");

describe("Settings: the frame", () => {
  it("draws the server's sections in its order, with their hints, and names the current one", async () => {
    const { root, views } = setup();
    await flush();
    expect(views).toEqual(["settings"]);
    const links = navLinks(root);
    expect(links.map((a) => a.querySelector(".nl")!.textContent)).toEqual(["General", "Grid region", "Run limits", "Notifications", "Browser extension"]);
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["#/settings/general", "#/settings/region", "#/settings/limits", "#/settings/notifications", "#/settings/extension"]);
    expect(links.map((a) => a.getAttribute("aria-current"))).toEqual(["page", null, null, null, null]);
    // The state of a section: its hint on screen, the server's sentence for a screen reader.
    expect(texts(links[3]!)).toEqual(["Notifications", "1", "1 channel needs you"]);
    expect(links[3]!.querySelector(".sdot.f")).not.toBeNull();
    expect(root.querySelector(".snav")!.getAttribute("aria-label")).toBe("Settings");
  });

  it("a section the page does not know yet shows the frame's not-built state under the server's label", async () => {
    // Every section the server names today is built: a later one stands in.
    const later = answer();
    later.nav.push({ id: "later", label: "Later", hint: null, tone: null, aria: "" });
    const { root } = setup({ answers: [later], section: "later" });
    await flush();
    const at = navLinks(root).find((a) => a.getAttribute("aria-current") === "page")!;
    expect(at.getAttribute("data-id")).toBe("later");
    expect(texts(root.querySelector(".sbody")!)).toEqual(["Later", BOOT_WORDS.not_built]);
  });

  it("no section or an unknown one in the route is the first section", async () => {
    for (const section of [null, "nope"]) {
      doc.body.replaceChildren();
      const { root } = setup({ section });
      await flush();
      expect(root.querySelector(".sbody h2")!.textContent).toBe("General");
    }
  });

  it("a section a built module registers draws in place of the not-built state", async () => {
    settings.registerSection("probe", (body: Any, { section, item }: Any) => {
      body.append(doc.createTextNode(`${item.label}:${section.n}`));
      return null;
    });
    const probe = answer({ probe: { n: 3 } });
    probe.nav.push({ id: "probe", label: "Probe", hint: null, tone: null, aria: null });
    const { root } = setup({ section: "probe", answers: [probe] });
    await flush();
    expect(texts(root.querySelector(".sbody")!)).toEqual(["Probe:3"]);
  });

  it("a failed load shows the error card with Retry, which asks again", async () => {
    const { root, views } = setup({ answers: [new ApiError(403, "forbidden"), answer()] });
    await flush();
    expect(texts(root)).toEqual([WORDS.loading.failed.settings, WORDS.loading.answeredError, WORDS.loading.retry]);
    expect(root.querySelector(".snav")).toBeNull();
    root.querySelector("button")!.fire("click");
    await flush();
    expect(views).toEqual(["settings", "settings"]);
    expect(root.querySelector(".snav")).not.toBeNull();
  });

  it("an extension token: the server's sentence in place of the load-failed card, with no Retry", async () => {
    const line = "Settings open on the page that tidegap ui opens and in the Mac app.";
    const { root } = setup({ answers: [new ApiError(403, "forbidden", { code: "forbidden", body: { error: "forbidden", code: "forbidden", line } })] });
    await flush();
    expect(texts(root)).toEqual([line]);
    expect(root.querySelector("button")).toBeNull();
    expect(root.querySelector(".snav")).toBeNull();
  });

  it("a redraw gives the focus back to the same control; a section that moved the focus itself keeps it", async () => {
    const { root, handle } = setup();
    await flush();
    const theme = () => root.querySelector("[data-k=theme] [tabindex=\"0\"]")!;
    theme().focus();
    const before = theme();
    handle.setting("settings", {});
    await flush();
    // A new control (the old one is gone), and the focus is on it.
    expect(theme()).not.toBe(before);
    expect(doc.activeElement).toBe(theme());
    // A focus outside the view is left where it is.
    const outside = new FakeEl("button");
    doc.body.append(outside);
    outside.focus();
    handle.setting("settings", {});
    await flush();
    expect(doc.activeElement).toBe(outside);
    // A section that moves the focus while it draws keeps it there.
    settings.registerSection("mover", (body: Any) => {
      const a = new FakeEl("input");
      a.setAttribute("data-k", "keep");
      const b = new FakeEl("input");
      b.setAttribute("data-k", "moved");
      body.append(a, b);
      if (body.ownerDocument?.activeElement?.getAttribute?.("data-k") === "keep" || doc.activeElement?.getAttribute?.("data-k") === "keep") b.focus();
      return null;
    });
    doc.body.replaceChildren();
    const mover = answer({ mover: {} });
    mover.nav.push({ id: "mover", label: "Mover", hint: null, tone: null, aria: null });
    const m = setup({ section: "mover", answers: [mover] });
    await flush();
    m.root.querySelector("[data-k=keep]")!.focus();
    m.handle.setting("settings", {});
    await flush();
    expect(doc.activeElement?.getAttribute("data-k")).toBe("moved");
  });

  it("a network failure says the server did not answer", async () => {
    const { root } = setup({ answers: [new TypeError("fetch failed")] });
    await flush();
    expect(texts(root)).toContain(WORDS.loading.noAnswer);
  });

  it("an appearance or settings event reads the answer again; a task event counts nothing", async () => {
    const { handle, views } = setup();
    await flush();
    handle.setting("settings", { section: "region" });
    await flush();
    handle.setting("appearance", { theme: "dark" });
    await flush();
    expect(views).toEqual(["settings", "settings", "settings"]);
    expect(typeof handle.changed).toBe("function");
    // General holds no unsaved change: no leave-guard.
    expect(handle.mayLeave).toBeUndefined();
    expect(handle.unsaved()).toBe(false);
  });

  it("puts untrusted text in as text", async () => {
    const odd = answer();
    odd.nav[1].hint = "<img src=x onerror=alert(1)>";
    const { root } = setup({ answers: [odd] });
    await flush();
    expect(root.querySelectorAll("img")).toEqual([]);
    expect(texts(navLinks(root)[1]!)).toContain("<img src=x onerror=alert(1)>");
  });
});

describe("Settings: General", () => {
  it("draws the mockup's parts from the answer", async () => {
    const { root } = setup();
    await flush();
    const body = root.querySelector(".sbody")!;
    expect(texts(body)).toEqual([
      "General",
      "How the page looks and what this Tidegap is.",
      "Appearance",
      "System",
      "Light",
      "Dark",
      "Saved in Tidegap, so the Mac window and every browser use it.",
      "System follows the Mac: now light.",
      "System follows the Mac: now dark.",
      "Version",
      "tidegap 0.31.0",
      "This page",
      "Served by this Mac only. Its link works until Tidegap's page restarts.",
      "Help",
      "Docs",
      " · ",
      "Keyboard shortcuts",
      "What is where",
      "Grid region: which grid's forecast picks the hours.",
    ]);
    expect(checked(root)).toBe("system");
    const docs = body.querySelector("a")!;
    expect([docs.getAttribute("href"), docs.getAttribute("target"), docs.getAttribute("rel")]).toEqual(["https://www.tidegap.com/docs", "_blank", "noopener"]);
  });

  it("the Update row under Version: the server's sentence as text, never markup; no row without one", async () => {
    const line = "Tidegap 0.35.0 is out. Run tidegap update. <b>not bold</b>";
    const withUpdate = answer();
    withUpdate.general.update = { label: "Update", text: line };
    const { root } = setup({ answers: [withUpdate] });
    await flush();
    const t = texts(root.querySelector(".sbody")!);
    expect(t.slice(t.indexOf("Version"), t.indexOf("Version") + 4)).toEqual(["Version", "tidegap 0.31.0", "Update", line]);
    expect(root.querySelector(".sbody dd b")).toBeNull();
    const without = setup();
    await flush();
    expect(texts(without.root.querySelector(".sbody")!)).not.toContain("Update");
  });

  it("the Keyboard shortcuts link opens the shortcuts dialog", async () => {
    const { root, shortcuts } = setup();
    await flush();
    root.querySelector(".lnk")!.fire("click");
    expect(shortcuts()).toBe(1);
  });

  it("a theme change repaints at once, posts once and follows the answer", async () => {
    let release: (v: Any) => void = () => {};
    const { root, posts, views } = setup({ post: () => new Promise((r) => (release = r)) });
    await flush();
    radios(root)[2]!.fire("click");
    expect(doc.documentElement.getAttribute("data-theme")).toBe("dark");
    // A second press while the first is in flight sends nothing.
    radios(root)[1]!.fire("click");
    radios(root)[2]!.fire("click");
    expect(posts).toEqual([["/api/settings/appearance", { theme: "dark" }]]);
    expect(checked(root)).toBe("dark");
    release(appearance("dark"));
    await flush();
    expect(checked(root)).toBe("dark");
    expect(doc.documentElement.getAttribute("data-theme")).toBe("dark");
    // The nav's hint follows the server: the answer is read again.
    expect(views).toEqual(["settings", "settings"]);
  });

  it("pressing the theme in use sends nothing", async () => {
    const { root, posts } = setup();
    await flush();
    radios(root)[0]!.fire("click");
    expect(posts).toEqual([]);
  });

  it("a refused save shows the server's sentence at the field and puts the theme back", async () => {
    const { root } = setup({
      post: async () => {
        throw new ApiError(429, "Too many theme changes; try again in a minute.");
      },
    });
    await flush();
    doc.documentElement.setAttribute("data-theme", "system");
    radios(root)[1]!.fire("click");
    await flush();
    const err = root.querySelector(".fld .err")!;
    expect(texts(err)).toEqual(["Too many theme changes; try again in a minute."]);
    expect(doc.documentElement.getAttribute("data-theme")).toBe("system");
    expect(checked(root)).toBe("system");
    expect(root.querySelector(".seg")!.getAttribute("aria-invalid")).toBe("true");
    expect(root.querySelector(".seg")!.getAttribute("aria-describedby")).toContain(err.getAttribute("id"));
  });

  it("a value changed elsewhere follows the server's answer", async () => {
    const next = answer();
    next.general.appearance = { label: "Appearance", ...appearance("light") };
    const { root, handle } = setup({ answers: [answer(), next] });
    await flush();
    expect(checked(root)).toBe("system");
    handle.setting("appearance", { theme: "light" });
    await flush();
    expect(checked(root)).toBe("light");
  });

  it("offline: the theme stays visible, disabled, with the reason beside it", async () => {
    const { root, handle, state, posts } = setup();
    await flush();
    state.offline = true;
    handle.offline();
    expect(radios(root).every((b) => b.getAttribute("aria-disabled") === "true")).toBe(true);
    expect(texts(root.querySelector(".fld")!)).toContain(BOOT_WORDS.offline_reason);
    radios(root)[2]!.fire("click");
    expect(posts).toEqual([]);
  });

  it("a theme the server cannot read: disabled with the server's sentence", async () => {
    const blocked = answer();
    blocked.general.appearance = { label: "Appearance", blocked: "Tidegap cannot read the theme." };
    const { root } = setup({ answers: [blocked] });
    await flush();
    const fld = root.querySelector(".fld")!;
    expect(texts(fld)).toEqual(["Appearance", "Tidegap cannot read the theme."]);
  });

  it("no theme in the answer: the field is not drawn", async () => {
    const none = answer();
    none.general.appearance = null;
    const { root } = setup({ answers: [none] });
    await flush();
    expect(root.querySelector(".fld")).toBeNull();
    expect(root.querySelector(".kv")).not.toBeNull();
  });
});

// ---- Grid region ----

const SAMPLE_NOTE = { text: "The hours come from a sample curve: synthetic, not a measurement. Live data needs a free ENTSO-E key.", tone: "warn", link: null };
const HOW_TO_KEY = {
  label: "How to add the key",
  folded: true,
  text: "Add TIDEGAP_ENTSOE_SECURITY_TOKEN=<your key> to Tidegap's key file. The next read of the grid uses it; nothing restarts.",
  value: "TIDEGAP_ENTSOE_SECURITY_TOKEN",
  link: { label: "Where to get a key", href: "https://www.tidegap.com/docs#region" },
};
const AUTO_ITEM = { value: "auto", label: "Automatic: France (FR), from your time zone", detail: "", current: true, use: "Use automatic", done: "Region set to automatic: France (FR)." };
const PL_ITEM = { value: "PL", label: "Poland (PL)", detail: "PSE · Electricity Maps, sample curve", current: false, use: "Use Poland (PL)", done: "Region set to Poland (PL)." };
const DE_ITEM = { value: "DE", label: "Germany (DE)", detail: "ENTSO-E, sample curve", current: false, use: "Use Germany (DE)", done: "Region set to Germany (DE)." };

function searchPart(extra: Any = {}): Any {
  return { label: "Find a region", placeholder: "Country, zone code or grid operator", query: "", auto: AUTO_ITEM, items: [DE_ITEM, PL_ITEM], no_match: null, note: "Waiting tasks keep their hour; new hours use the new region.", ...extra };
}

function region(extra: Any = {}): Any {
  return {
    title: "Grid region",
    state: "automatic",
    zone: "FR",
    answer: "France (FR)",
    pills: [{ text: "Automatic", tone: "info" }, { text: "Sample curve", tone: "warn" }],
    line: "From your time zone, Europe/Paris · sample curve",
    notes: [SAMPLE_NOTE],
    details: HOW_TO_KEY,
    change: { label: "Change region", state: { allowed: true } },
    use_auto: null,
    search: searchPart(),
    ...extra,
  };
}

const SET_HERE = {
  state: "set_here",
  zone: "PL",
  answer: "Poland (PL)",
  pills: [{ text: "Set here", tone: "accent" }],
  line: "Sample curve",
  change: { label: "Change…", state: { allowed: true } },
  use_auto: { label: "Use automatic", value: "auto", state: { allowed: true }, done: "Region set to automatic: France (FR)." },
};
const LOCKED = {
  state: "set_at_start",
  zone: "PL",
  answer: "Poland (PL)",
  pills: [{ text: "Set at start", tone: "warn" }],
  line: "Set when Tidegap's page started · sample curve",
  notes: [{ text: "Tidegap's page was started with a region, so this choice is locked until it restarts without one.", tone: "info", link: null }],
  details: { label: "Details", value: "tidegap ui --region PL" },
  change: { label: "Change…", state: { allowed: false, reason: "Locked by the start option" } },
};

const regionAnswer = (extra: Any = {}) => answer({ region: region(extra) });
const typed = async (root: FakeEl, text: string) => {
  const q = root.querySelector(".rg-q")!;
  q.value = text;
  q.fire("input");
};
const waitSearch = () => new Promise((r) => setTimeout(r, SEARCH_WAIT_MS + 30));
const options = (root: FakeEl) => root.querySelectorAll(".rg-list [role=option]");
const listShown = (root: FakeEl) => !root.querySelector(".rg-list")!.hasAttribute("hidden");

describe("Settings: Grid region", () => {
  it("draws the answer, its pills, line, notes and Details from the server", async () => {
    const { root } = setup({ section: "region", answers: [regionAnswer()] });
    await flush();
    const body = root.querySelector(".sbody")!;
    expect(body.querySelector("h2")!.textContent).toBe("Grid region");
    expect(texts(body.querySelector(".rg-a")!)).toEqual(["France (FR)", "Automatic", "Sample curve"]);
    // Each pill in the server's tone: info is the plain tag.
    expect(body.querySelectorAll(".rg-a .tag").map((t) => t.getAttribute("class"))).toEqual(["tag", "tag w"]);
    expect(body.querySelector(".rg-l")!.textContent).toBe("From your time zone, Europe/Paris · sample curve");
    // Sample data: one way to the instructions, the folded How to add the key right under the warning; no link in the box, no Details row.
    const call = body.querySelector(".call")!;
    expect(call.querySelector("a")).toBeNull();
    const disc = body.querySelector("details.disc")!;
    const kids = disc.parentNode!.childNodes as FakeEl[];
    expect(kids[kids.indexOf(disc) - 1]).toBe(call);
    expect(disc.hasAttribute("open")).toBe(false);
    expect(disc.querySelector("summary")!.textContent).toBe("How to add the key");
    expect(texts(disc.querySelector(".dc")!)).toEqual([HOW_TO_KEY.text, "TIDEGAP_ENTSOE_SECURITY_TOKEN", "Where to get a key"]);
    const link = disc.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://www.tidegap.com/docs#region");
    expect(link.getAttribute("rel")).toBe("noopener");
    expect(body.querySelector(".rg-d")).toBeNull();
    // Automatic: the control is the search field itself, under the server's label; the list is closed until asked.
    expect(body.querySelector("[data-k=rchange]")).toBeNull();
    expect(body.querySelector(".rg-f label")!.textContent).toBe("Find a region");
    expect(body.querySelector(".rg-q")!.getAttribute("placeholder")).toBe("Country, zone code or grid operator");
    expect(body.querySelector(".rg-list")!.getAttribute("aria-label")).toBe("Find a region");
    expect(listShown(root)).toBe(false);
  });

  it("with nothing typed the list is the answer's own, in its order, the automatic choice first", async () => {
    const { root } = setup({ section: "region", answers: [regionAnswer()] });
    await flush();
    root.querySelector(".rg-q")!.fire("click");
    expect(listShown(root)).toBe(true);
    expect(options(root).map((o) => o.getAttribute("data-value"))).toEqual(["auto", "DE", "PL"]);
    expect(texts(options(root)[2]!)).toEqual(["Poland (PL)", "PSE · Electricity Maps, sample curve"]);
  });

  it("typing waits, asks the server once for the last text, and shows its list as given", async () => {
    const asked: Any[] = [];
    const { root } = setup({
      section: "region",
      answers: [regionAnswer()],
      search: async (params: Any) => (asked.push(params.q), { region: region({ search: searchPart({ query: params.q, items: [PL_ITEM, DE_ITEM], count: "2 grid zones match “pol”." }) }) }),
    });
    await flush();
    await typed(root, "p");
    await typed(root, "po");
    await typed(root, "pol");
    expect(asked).toEqual([]);
    await waitSearch();
    await flush();
    expect(asked).toEqual(["pol"]);
    // The server's order, its automatic choice still first; the page neither filters nor sorts.
    expect(options(root).map((o) => o.getAttribute("data-value"))).toEqual(["auto", "PL", "DE"]);
    // The count is the server's sentence, said to a screen reader.
    await flush(20);
    await new Promise((r) => setTimeout(r, 80));
    expect(doc.body.querySelector("[role=status]")!.textContent).toBe("2 grid zones match “pol”.");
  });

  it("leaving the route drops the waiting search: no request after the view left", async () => {
    const asked: Any[] = [];
    const { root, handle } = setup({ section: "region", answers: [regionAnswer()], search: async (params: Any) => (asked.push(params.q), {}) });
    await flush();
    await typed(root, "pol");
    handle.leave();
    await waitSearch();
    await flush();
    expect(asked).toEqual([]);
  });

  it("a newer request cancels the older one; a stale answer never replaces a newer one", async () => {
    const pending: Any[] = [];
    const { root } = setup({
      section: "region",
      answers: [regionAnswer()],
      search: (params: Any, init: Any) => new Promise((resolve) => pending.push({ q: params.q, signal: init.signal, resolve })),
    });
    await flush();
    await typed(root, "ger");
    await waitSearch();
    await typed(root, "pol");
    await waitSearch();
    expect(pending.map((p) => p.q)).toEqual(["ger", "pol"]);
    expect(pending[0].signal.aborted).toBe(true);
    pending[1].resolve({ region: region({ search: searchPart({ query: "pol", auto: null, items: [PL_ITEM] }) }) });
    await flush();
    pending[0].resolve({ region: region({ search: searchPart({ query: "ger", auto: null, items: [DE_ITEM] }) }) });
    await flush();
    expect(options(root).map((o) => o.getAttribute("data-value"))).toEqual(["PL"]);
  });

  it("no match: the server's sentence under the field, said to a screen reader", async () => {
    const sentence = 'No grid zone matches "Atlantis". Try a country, a zone code such as PL, or a grid operator such as PJM.';
    const { root } = setup({
      section: "region",
      answers: [regionAnswer()],
      search: async () => ({ region: region({ search: searchPart({ query: "Atlantis", auto: null, items: [], no_match: sentence }) }) }),
    });
    await flush();
    await typed(root, "Atlantis");
    await waitSearch();
    await flush(20);
    expect(root.querySelector(".rg-nm")!.textContent).toBe(sentence);
    expect(listShown(root)).toBe(false);
    // The live region speaks after its own 50 ms timer, set before this one.
    await new Promise((r) => setTimeout(r, 80));
    expect(doc.body.querySelector("[role=status]")!.textContent).toBe(sentence);
  });

  it("arrows and Enter pick; the item's Use button posts once, even on a double click", async () => {
    let release: (v: Any) => void = () => {};
    const { root, posts, views, toasts } = setup({ section: "region", answers: [regionAnswer(), answer({ region: region(SET_HERE) })], post: () => new Promise((r) => (release = r)) });
    await flush();
    const q = root.querySelector(".rg-q")!;
    q.focus();
    doc.key("ArrowDown");
    doc.key("ArrowDown");
    doc.key("ArrowDown");
    const active = root.querySelector(".rg-list .hl")!;
    expect(active.getAttribute("data-value")).toBe("PL");
    expect(q.getAttribute("aria-activedescendant")).toBe(active.getAttribute("id"));
    doc.key("Enter");
    expect(posts).toEqual([]);
    expect(options(root)[2]!.getAttribute("aria-selected")).toBe("true");
    const use = root.querySelector("[data-k=ruse]")!;
    expect(use.textContent).toBe("Use Poland (PL)");
    expect(texts(root.querySelector(".rg-use")!)).toContain("Waiting tasks keep their hour; new hours use the new region.");
    use.fire("click");
    use.fire("click");
    expect(posts).toEqual([["/api/settings/region", { zone: "PL" }]]);
    release({});
    await flush();
    expect(toasts.map((t) => t.text)).toEqual(["Region set to Poland (PL)."]);
    // The answer is read again: the nav hint and the section follow the server.
    expect(views).toEqual(["settings", "settings"]);
    expect(root.querySelector(".rg-a b")!.textContent).toBe("Poland (PL)");
  });

  it("a refused save shows the server's sentence at the field", async () => {
    const { root, toasts } = setup({
      section: "region",
      answers: [regionAnswer()],
      post: async () => {
        throw new ApiError(400, "Tidegap knows no grid zone PL.");
      },
    });
    await flush();
    root.querySelector(".rg-q")!.fire("click");
    options(root)[2]!.fire("click");
    root.querySelector("[data-k=ruse]")!.fire("click");
    await flush();
    const err = root.querySelector(".rg-f .err")!;
    expect(err.hasAttribute("hidden")).toBe(false);
    expect(texts(err)).toContain("Tidegap knows no grid zone PL.");
    expect(root.querySelector(".rg-q")!.getAttribute("aria-invalid")).toBe("true");
    expect(toasts).toEqual([]);
  });

  it("set here: Change… opens the search in place; Escape closes it and gives Change… the focus back", async () => {
    const { root } = setup({ section: "region", answers: [answer({ region: region(SET_HERE) })] });
    await flush();
    expect(root.querySelector(".rg-q")).toBeNull();
    const change = root.querySelector("[data-k=rchange]")!;
    expect(change.textContent).toBe("Change…");
    expect(change.getAttribute("aria-expanded")).toBe("false");
    change.fire("click");
    expect(root.querySelector("[data-k=rchange]")!.getAttribute("aria-expanded")).toBe("true");
    const q = root.querySelector(".rg-q")!;
    expect(doc.activeElement).toBe(q);
    doc.key("Escape");
    expect(root.querySelector(".rg-q")).toBeNull();
    expect(doc.activeElement).toBe(root.querySelector("[data-k=rchange]"));
  });

  it("set here: Use automatic posts the server's value once", async () => {
    const { root, posts, toasts } = setup({ section: "region", answers: [answer({ region: region(SET_HERE) }), regionAnswer()], post: async () => ({}) });
    await flush();
    const auto = root.querySelector("[data-k=rauto]")!;
    expect(auto.textContent).toBe("Use automatic");
    auto.fire("click");
    auto.fire("click");
    await flush();
    expect(posts).toEqual([["/api/settings/region", { zone: "auto" }]]);
    expect(toasts.map((t) => t.text)).toEqual(["Region set to automatic: France (FR)."]);
  });

  it("locked by start: Change… stays visible, disabled, with the server's reason beside it and Details", async () => {
    const { root, posts } = setup({ section: "region", answers: [answer({ region: region(LOCKED) })] });
    await flush();
    const change = root.querySelector("[data-k=rchange]")!;
    expect(change.getAttribute("aria-disabled")).toBe("true");
    expect(root.querySelector(".rg-acts .why")!.textContent).toBe("Locked by the start option");
    expect(root.querySelector(".rg-n")!.textContent).toBe("Tidegap's page was started with a region, so this choice is locked until it restarts without one.");
    expect(texts(root.querySelector(".rg-d")!)).toEqual(["Details", " · ", "tidegap ui --region PL"]);
    change.fire("click");
    expect(root.querySelector(".rg-q")).toBeNull();
    expect(posts).toEqual([]);
  });

  it("offline: the control stays visible, disabled, with the offline reason", async () => {
    const { root } = setup({ section: "region", answers: [answer({ region: region(SET_HERE) })], offline: true });
    await flush();
    expect(root.querySelector("[data-k=rchange]")!.getAttribute("aria-disabled")).toBe("true");
    expect(root.querySelector("[data-k=rauto]")!.getAttribute("aria-disabled")).toBe("true");
    expect(texts(root.querySelector(".rg-acts")!)).toContain(BOOT_WORDS.offline_reason);
  });

  it("automatic, offline or not allowed: the search field stays visible, disabled, with the reason", async () => {
    for (const [extra, offline, reason] of [
      [{}, true, BOOT_WORDS.offline_reason],
      [{ change: { label: "Change region", state: { allowed: false, reason: "The region cannot change now." } } }, false, "The region cannot change now."],
    ] as const) {
      const { root, posts } = setup({ section: "region", answers: [regionAnswer(extra)], offline });
      await flush();
      const q = root.querySelector(".rg-q")!;
      expect(q.hasAttribute("disabled")).toBe(true);
      const why = root.querySelector(".rg-f .why")!;
      expect(why.textContent).toBe(reason);
      expect(q.getAttribute("aria-describedby")).toBe(why.getAttribute("id"));
      expect(root.querySelector(".rg-f label")!.textContent).toBe("Find a region");
      expect(posts).toEqual([]);
    }
  });

  it("a blocked or missing answer draws the server's sentence under the label", async () => {
    const { root } = setup({ section: "region", answers: [answer({ region: { blocked: "The config is in a guarded folder." } })] });
    await flush();
    expect(texts(root.querySelector(".sbody")!)).toEqual(["Grid region", "The config is in a guarded folder."]);
    doc.body.replaceChildren();
    const other = setup({ section: "region", answers: [answer({ region: null })] });
    await flush();
    expect(texts(other.root.querySelector(".sbody")!)).toEqual(["Grid region", "Region France"]);
  });

  it("puts untrusted text in as text", async () => {
    const evil = "<img src=x onerror=alert(1)>";
    const { root } = setup({ section: "region", answers: [regionAnswer({ answer: evil, search: searchPart({ items: [{ ...PL_ITEM, label: evil, detail: evil }] }) })] });
    await flush();
    root.querySelector(".rg-q")!.fire("click");
    expect(root.querySelector(".rg-a b")!.textContent).toBe(evil);
    expect(root.querySelectorAll("img")).toEqual([]);
    expect(texts(options(root)[1]!)).toEqual([evil, evil]);
  });
});

// ---- Run limits ----

const DURATION_HINT = "A duration such as 90s, 30m, 1.5h or 2d.";
const NO_LIMIT = { label: "No limit", warning: "A run with no time limit holds every other due task while it runs, for hours if it hangs.", save: "Save no limit", value: "none" };
const NOT_APPLY = { applies: false, value: "—", source: "does not apply" };

function limitCell(setting: string, value: string, source: string, title: string, extra: Any = {}): Any {
  const count = setting === "retries";
  const timeLimit = setting === "command_timeout" || setting === "llm_timeout";
  return {
    applies: true,
    setting,
    value,
    source,
    label: title,
    editable: true,
    editor: {
      title,
      hint: count ? "A whole number from 0 to 10; 0 turns retries off." : DURATION_HINT,
      draft: count ? value : "30m",
      no_limit: timeLimit ? NO_LIMIT : null,
      use_default: { label: count ? "Use default (1)" : "Use default (30 min)", state: { allowed: false, reason: "It uses the default now." } },
      cancel: "Cancel",
      save: "Save",
      write: { setting, runners: extra.runners ?? [] },
      done: "saved.",
    },
  };
}

function limits(extra: Any = {}): Any {
  return {
    title: "Run limits",
    runner_column: "Runner",
    intro: "What a run gets now. A task's or a job's own value wins over these. Click a value to change it.",
    columns: [
      { setting: "command_timeout", label: "Command time limit" },
      { setting: "llm_timeout", label: "Model time limit" },
      { setting: "retries", label: "Retries" },
    ],
    rows: [
      { key: "all", label: "All runners", cells: [limitCell("command_timeout", "30 min", "default", "All runners · command time limit"), limitCell("llm_timeout", "10 min", "default", "All runners · model time limit"), limitCell("retries", "1", "default", "All runners · retries")] },
      { key: "command", label: "Commands", cells: [limitCell("command_timeout", "30 min", "default", "Commands · command time limit"), NOT_APPLY, limitCell("retries", "1", "all runners", "Commands · retries", { runners: ["command"] })] },
      {
        key: "claude-code",
        label: "Claude Code",
        cells: [NOT_APPLY, limitCell("llm_timeout", "30 min", "default", "Claude Code · model time limit", { runners: ["claude-code"] }), limitCell("retries", "1", "all runners", "Claude Code · retries", { runners: ["claude-code"] })],
      },
    ],
    ignored: [],
    set_here: 0,
    ...extra,
  };
}

const limitsAnswer = (extra: Any = {}) => answer({ limits: limits(extra) });
const pop = () => doc.body.querySelector(".pop.lm-ed");
const cellAt = (root: FakeEl, ri: number, ci: number, view = "t") => root.querySelector(`[data-k=l${view}-${ri}-${ci}]`)!;
const popButton = (label: string) => pop()!.querySelectorAll("button").find((b) => b.textContent === label)!;
const typeIn = (text: string) => {
  const el = pop()!.querySelector("[data-k=lin]")!;
  el.value = text;
  el.fire("input");
};

describe("Settings: Run limits", () => {
  it("draws the server's table: columns, rows, value and source per cell, a dash that opens nothing", async () => {
    const { root } = setup({ section: "limits", answers: [limitsAnswer({ ignored: ["Ignored line in the settings file: “ollama.retries=ten”: not a number."] })] });
    await flush();
    const body = root.querySelector(".sbody")!;
    expect(body.querySelector("h2")!.textContent).toBe("Run limits");
    expect(body.querySelector(".hint")!.textContent).toMatch(/^What a run gets now/);
    const table = body.querySelector(".lm-t")!;
    expect(table.querySelectorAll("thead th").map((t) => t.textContent)).toEqual(["Runner", "Command time limit", "Model time limit", "Retries"]);
    expect(table.querySelectorAll("tbody th").map((t) => t.textContent)).toEqual(["All runners", "Commands", "Claude Code"]);
    expect(texts(cellAt(root, 0, 0))).toEqual(["30 min", "default"]);
    expect(cellAt(root, 0, 0).tagName).toBe("button");
    expect(cellAt(root, 0, 0).classList.contains("set")).toBe(false);
    // Commands' model time limit does not apply: the server's dash and words, no button.
    const na = table.querySelectorAll("tbody tr")[1]!.querySelectorAll("td")[1]!;
    expect(texts(na)).toEqual(["—", "does not apply"]);
    expect(na.querySelector("button")).toBeNull();
    expect(body.querySelector(".lm-ig")!.textContent).toBe("Ignored line in the settings file: “ollama.retries=ten”: not a number.");
  });

  it("the narrow cards hold one runner each, only the limits that apply, each value the button", async () => {
    const { root } = setup({ section: "limits", answers: [limitsAnswer()] });
    await flush();
    const cards = root.querySelectorAll(".lm-c .lm-k");
    expect(cards.map((c) => c.querySelector("b")!.textContent)).toEqual(["All runners", "Commands", "Claude Code"]);
    expect(texts(cards[2]!)).toEqual(["Claude Code", "Model time limit", "30 min", " · ", "default", "Retries", "1", " · ", "all runners"]);
    expect(cellAt(root, 2, 1, "c").tagName).toBe("button");
  });

  it("a cell opens its editor at the cell with the server's words; the field holds the draft and the focus", async () => {
    const { root } = setup({ section: "limits", answers: [limitsAnswer()] });
    await flush();
    cellAt(root, 2, 1).fire("click");
    const p = pop()!;
    expect(p.getAttribute("role")).toBe("dialog");
    expect(p.getAttribute("aria-label")).toBe("Claude Code · model time limit");
    expect(p.querySelector(".mh")!.textContent).toBe("Claude Code · model time limit");
    const field = p.querySelector("[data-k=lin]")!;
    expect(field.value).toBe("30m");
    expect(doc.activeElement).toBe(field);
    expect(p.querySelector(".hint")!.textContent).toBe(DURATION_HINT);
    expect(p.querySelectorAll("button").map((b) => b.textContent)).toEqual(["No limit", "Use default (30 min)", "Cancel", "Save"]);
    // Use default is off with the server's reason beside it.
    expect(texts(p.querySelector(".dw")!)).toEqual(["Use default (30 min)", "It uses the default now."]);
    expect(cellAt(root, 2, 1).classList.contains("on")).toBe(true);
  });

  it("Save sends what was typed once, even on a double press; the answer's section is drawn and the focus goes back to the cell", async () => {
    let release: Any;
    const next = limits();
    next.rows[2].cells[1] = limitCell("llm_timeout", "45 min", "set here", "Claude Code · model time limit", { runners: ["claude-code"] });
    const { root, posts, toasts, views } = setup({ section: "limits", answers: [limitsAnswer(), answer({ limits: next })], post: () => new Promise((r) => (release = r)) });
    await flush();
    cellAt(root, 2, 1).fire("click");
    typeIn("45m");
    popButton("Save").fire("click");
    popButton("Save").fire("click");
    doc.key("Enter");
    expect(posts).toEqual([["/api/view/limits", { setting: "llm_timeout", runners: ["claude-code"], value: "45m" }]]);
    expect(popButton("Save").getAttribute("aria-busy")).toBe("true");
    release({ limits: next, done: "Model time limit for Claude Code is now 45 min. Runs that start from now get it; running tasks keep theirs." });
    await flush();
    expect(pop()).toBeNull();
    expect(toasts.map((t) => t.text)).toEqual(["Model time limit for Claude Code is now 45 min. Runs that start from now get it; running tasks keep theirs."]);
    expect(texts(cellAt(root, 2, 1))).toEqual(["45 min", "set here"]);
    expect(doc.activeElement).toBe(cellAt(root, 2, 1));
    // The view is read again: the nav hint follows.
    expect(views).toEqual(["settings", "settings"]);
  });

  it("a refused value shows the server's sentence under the field, keeps what was typed, and holds the focus there", async () => {
    const { root, toasts, posts } = setup({
      section: "limits",
      answers: [limitsAnswer()],
      post: async () => {
        throw new ApiError(400, "0 is not a time limit; use No limit instead.", { code: "invalid", field: "value" });
      },
    });
    await flush();
    cellAt(root, 2, 1).fire("click");
    typeIn("0");
    popButton("Save").fire("click");
    await flush();
    const p = pop()!;
    const field = p.querySelector("[data-k=lin]")!;
    const err = p.querySelector(".err")!;
    expect(err.textContent).toBe("0 is not a time limit; use No limit instead.");
    expect(field.value).toBe("0");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.getAttribute("aria-describedby")!.split(" ")).toContain(err.getAttribute("id"));
    expect(doc.activeElement).toBe(field);
    expect(popButton("Save").hasAttribute("disabled")).toBe(true);
    expect(toasts).toEqual([]);
    // Enter sends the refused value no more than the disabled Save does.
    doc.key("Enter");
    await flush();
    expect(posts).toHaveLength(1);
    // Typing again clears the refusal and turns Save on.
    typeIn("45m");
    expect(pop()!.querySelector(".err")).toBeNull();
    expect(pop()!.querySelector("[data-k=lin]")!.hasAttribute("aria-invalid")).toBe(false);
    expect(popButton("Save").hasAttribute("disabled")).toBe(false);
  });

  it("a cell the server marks set here is drawn in the accent tone", async () => {
    const set = limits();
    set.rows[0].cells[2] = { ...limitCell("retries", "3", "set here", "All runners · retries"), tone: "accent" };
    const { root } = setup({ section: "limits", answers: [answer({ limits: set })] });
    await flush();
    expect(cellAt(root, 0, 2).classList.contains("set")).toBe(true);
    expect(cellAt(root, 0, 2, "c").classList.contains("set")).toBe(true);
    expect(cellAt(root, 0, 1).classList.contains("set")).toBe(false);
  });

  it("No limit shows the server's warning first and saves only on its own button; Cancel goes back to the field", async () => {
    // The value sent is the server's: the page invents none.
    const given = limits();
    given.rows[1].cells[0].editor.no_limit = { ...NO_LIMIT, value: "server-word" };
    const { root, posts } = setup({ section: "limits", answers: [answer({ limits: given })], post: async () => ({ limits: limits(), done: "ok" }) });
    await flush();
    cellAt(root, 1, 0).fire("click");
    popButton("No limit").fire("click");
    expect(posts).toEqual([]);
    const p = pop()!;
    expect(p.querySelector(".inp")!.value).toBe("No limit");
    expect(p.querySelector(".inp")!.hasAttribute("readonly")).toBe(true);
    expect(p.querySelector(".call")!.textContent).toBe(NO_LIMIT.warning);
    expect(p.querySelectorAll("button").map((b) => b.textContent)).toEqual(["Cancel", "Save no limit"]);
    expect(doc.activeElement).toBe(popButton("Save no limit"));
    popButton("Cancel").fire("click");
    expect(pop()!.querySelector("[data-k=lin]")).not.toBeNull();
    popButton("No limit").fire("click");
    popButton("Save no limit").fire("click");
    await flush();
    expect(posts).toEqual([["/api/view/limits", { setting: "command_timeout", runners: [], value: "server-word" }]]);
    expect(pop()).toBeNull();
  });

  it("a count has no No limit; Use default sends null when the server allows it", async () => {
    const set = limits();
    set.rows[0].cells[2] = limitCell("retries", "3", "set here", "All runners · retries");
    set.rows[0].cells[2].editor.use_default.state = { allowed: true };
    const { root, posts } = setup({ section: "limits", answers: [answer({ limits: set })], post: async () => ({ limits: limits(), done: "Retries for every runner uses the default again." }) });
    await flush();
    cellAt(root, 0, 2).fire("click");
    expect(pop()!.querySelectorAll("button").map((b) => b.textContent)).toEqual(["Use default (1)", "Cancel", "Save"]);
    popButton("Use default (1)").fire("click");
    await flush();
    expect(posts).toEqual([["/api/view/limits", { setting: "retries", runners: [], value: null }]]);
  });

  it("Escape or Cancel closes the editor without a request and gives the cell the focus back", async () => {
    const { root, posts } = setup({ section: "limits", answers: [limitsAnswer()] });
    await flush();
    cellAt(root, 0, 0).fire("click");
    typeIn("2h");
    doc.key("Escape");
    expect(pop()).toBeNull();
    expect(doc.activeElement).toBe(cellAt(root, 0, 0));
    expect(cellAt(root, 0, 0).classList.contains("on")).toBe(false);
    cellAt(root, 0, 0).fire("click");
    // A new opening starts from the server's draft again.
    expect(pop()!.querySelector("[data-k=lin]")!.value).toBe("30m");
    popButton("Cancel").fire("click");
    expect(pop()).toBeNull();
    expect(doc.activeElement).toBe(cellAt(root, 0, 0));
    expect(posts).toEqual([]);
  });

  it("the answer read again (a settings event) keeps the editor open at its cell with what was typed", async () => {
    const { root, handle } = setup({ section: "limits", answers: [limitsAnswer()] });
    await flush();
    cellAt(root, 2, 1).fire("click");
    typeIn("2h");
    handle.setting("settings", { section: "limits" });
    await flush();
    expect(doc.body.querySelectorAll(".pop.lm-ed").length).toBe(1);
    expect(pop()!.querySelector("[data-k=lin]")!.value).toBe("2h");
    expect(cellAt(root, 2, 1).classList.contains("on")).toBe(true);
  });

  it("offline: the editor's actions stay visible, disabled, with the offline reason", async () => {
    const { root, posts, state } = setup({ section: "limits", answers: [limitsAnswer()] });
    await flush();
    state.offline = true;
    cellAt(root, 1, 0).fire("click");
    const p = pop()!;
    const reasons = p.querySelectorAll(".dw .why").map((w) => w.textContent);
    expect(reasons).toEqual([BOOT_WORDS.offline_reason, BOOT_WORDS.offline_reason, BOOT_WORDS.offline_reason]);
    popButton("Save").fire("click");
    doc.key("Enter");
    await flush();
    expect(posts).toEqual([]);
  });

  it("a blocked answer draws the server's sentence under the label", async () => {
    const { root } = setup({ section: "limits", answers: [answer({ limits: { blocked: "macOS keeps Tidegap out of this folder." } })] });
    await flush();
    expect(texts(root.querySelector(".sbody")!)).toEqual(["Run limits", "macOS keeps Tidegap out of this folder."]);
  });

  it("puts untrusted text in as text", async () => {
    const odd = limits();
    odd.rows[1].label = "<img src=x onerror=alert(1)>";
    const { root } = setup({ section: "limits", answers: [answer({ limits: odd })] });
    await flush();
    expect(root.querySelector(".lm-t tbody")!.querySelectorAll("th")[1]!.textContent).toBe("<img src=x onerror=alert(1)>");
    expect(root.querySelector("img")).toBeNull();
  });
});
