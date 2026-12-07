/**
 * The new page's Settings frame and its General section (ui/next/settings.js):
 * the sections, their order and their state come from the settings answer;
 * the section is in the route; a section not built yet shows the frame's
 * "not built" state under the server's label; the theme saves on click with
 * one request at a time, repaints at once and follows the server's answer
 * (docs/spec/ui-client-api.md "Settings").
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

function setup({ answers = [answer()], post = async () => appearance(), section = null, offline = false }: Any = {}) {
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
      view: async (name: string) => {
        views.push(name);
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
    for (const id of ["region", "limits", "notifications", "extension"]) {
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
