/**
 * The new page's Settings frame and its General section (ui/next/settings.js):
 * the sections, their order and their state come from the settings answer;
 * the section is in the route; a section not built yet shows the frame's
 * "not built" state under the server's label; the theme saves on click with
 * one request at a time, repaints at once and follows the server's answer
 * (docs/spec/ui-client-api.md "Settings"). Grid region (ui/next/region.js):
 * the answer, its notes and Details as the server words them; the search is
 * the server's (debounced, the older request cancelled, a stale answer
 * dropped); a pick posts once; locked stays visible with its reason.
 */

import { describe, expect, it } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { doc, FakeEl, installNextDom, texts } from "./fixtures/next-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const settings = (await import("../ui/next/settings.js")) as Any;
const { BOOT_WORDS } = (await import("../ui/next/boot-words.js")) as Any;
const { ApiError } = (await import("../ui/next/api.js")) as Any;
const { SEARCH_WAIT_MS } = (await import("../ui/next/region.js")) as Any;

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

  it("each section route marks its section; one not built yet shows the frame's not-built state under the server's label", async () => {
    for (const id of ["limits", "notifications", "extension"]) {
      doc.body.replaceChildren();
      const { root } = setup({ section: id });
      await flush();
      const at = navLinks(root).find((a) => a.getAttribute("aria-current") === "page")!;
      expect(at.getAttribute("data-id")).toBe(id);
      const label = at.querySelector(".nl")!.textContent;
      expect(texts(root.querySelector(".sbody")!)).toEqual([label, BOOT_WORDS.not_built]);
    }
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
    settings.registerSection("limits", (body: Any, { section, item }: Any) => {
      body.append(doc.createTextNode(`${item.label}:${section.n}`));
      return null;
    });
    const { root } = setup({ section: "limits", answers: [answer({ limits: { n: 3 } })] });
    await flush();
    expect(texts(root.querySelector(".sbody")!)).toEqual(["Run limits:3"]);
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

const SAMPLE_NOTE = { text: "The hours come from a sample curve: synthetic, not a measurement. Live data needs a free ENTSO-E key.", tone: "warn", link: { label: "How to add the key", href: "https://www.tidegap.com/docs#region" } };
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
    details: { label: "Details", value: "TIDEGAP_ENTSOE_SECURITY_TOKEN" },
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
  pills: [{ text: "Set here", tone: "info" }],
  line: "Sample curve",
  change: { label: "Change…", state: { allowed: true } },
  use_auto: { label: "Use automatic", value: "auto", state: { allowed: true }, done: "Region set to automatic: France (FR)." },
};
const LOCKED = {
  state: "set_at_start",
  zone: "PL",
  answer: "Poland (PL)",
  pills: [{ text: "Set at start", tone: "info" }],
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
    expect(body.querySelector(".rg-l")!.textContent).toBe("From your time zone, Europe/Paris · sample curve");
    const link = body.querySelector(".call a")!;
    expect(link.textContent).toBe("How to add the key");
    expect(link.getAttribute("href")).toBe("https://www.tidegap.com/docs#region");
    expect(link.getAttribute("rel")).toBe("noopener");
    expect(texts(body.querySelector(".rg-d")!)).toEqual(["Details", " · ", "TIDEGAP_ENTSOE_SECURITY_TOKEN"]);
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
      search: async (params: Any) => (asked.push(params.q), { region: region({ search: searchPart({ query: params.q, auto: null, items: [PL_ITEM, DE_ITEM] }) }) }),
    });
    await flush();
    await typed(root, "p");
    await typed(root, "po");
    await typed(root, "pol");
    expect(asked).toEqual([]);
    await waitSearch();
    await flush();
    expect(asked).toEqual(["pol"]);
    // The server's order; the page neither filters nor sorts.
    expect(options(root).map((o) => o.getAttribute("data-value"))).toEqual(["PL", "DE"]);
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
