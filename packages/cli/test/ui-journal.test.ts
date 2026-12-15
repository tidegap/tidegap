/**
 * The new page's Journal (ui/journal.js): it draws the server's answer
 * as it comes (day heads, rows, marks, filters, the end line, the empty and
 * no-match states), keeps the search and the filters in the route, never
 * draws an older answer over a newer one, pages with the server's cursor,
 * posts Mark all read as the answer gives it and reads the feed once at the
 * top of the list (docs/spec/ui-client-api.md "Views for the page").
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { doc, FakeEl, installNextDom } from "./fixtures/page-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const journal = (await import("../ui/journal.js")) as Any;
const { routeHash } = (await import("../ui/shell.js")) as Any;
const { BOOT_WORDS } = (await import("../ui/boot-words.js")) as Any;

const flush = async (n = 10) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function item(id: string, title: string, extra: Any = {}): Any {
  return {
    kind: "task",
    task_id: id,
    status: "completed",
    state: "Completed",
    time: "09:40",
    title,
    line: "Three subject lines, short to long.",
    tags: [],
    band: { band: "very_clean", word: "very clean" },
    meta: "0.5 g",
    unread: false,
    job_id: null,
    ...extra,
  };
}

const UNREAD = item("t-notes", "Release notes draft", { unread: true, time: "10:12" });
const DONE = item("t-subj", "Draft three subject lines");
const FAILED = item("t-fail", "Summarize the review comments", { status: "failed", state: "Failed", line: "OpenAI refused the request.", tags: [{ kind: "failed", text: "Failed" }], band: null, meta: "OpenAI" });
const CANCELLED = item("t-back", "Backup check", { status: "cancelled", state: "Cancelled", line: null, tags: [{ kind: "cancelled", text: "Cancelled by you" }], band: null, meta: "nothing ran" });
const OLD = item("t-old", "Classify the open issues", { time: "23:10" });

function filters(on: Any = {}): Any[] {
  const opts = (key: string, list: string[][]) => list.map(([value, label]) => ({ value, label, selected: on[key] === value }));
  return [
    { key: "status", label: on.status ? "Status: Failed" : "Status: All", value: on.status ?? null, on: Boolean(on.status), options: opts("status", [["completed", "Completed"], ["failed", "Failed"], ["cancelled", "Cancelled"]]) },
    { key: "job", label: on.job ? "Job: Inbox summary" : "Job: Any", value: on.job ?? null, on: Boolean(on.job), options: opts("job", [["job-inbox", "Inbox summary"]]) },
    { key: "date", label: "Date: Any", value: null, on: false, options: opts("date", [["today", "Today"], ["7d", "Last 7 days"]]), heading: "Date", between: { label: "Or between", from: "2026-11-28", to: "2026-12-05", from_label: "Sat 28 Nov", to_label: "Sat 5 Dec", from_name: "From", to_name: "To" } },
    { key: "runner", label: "Runner: Any", value: null, on: false, options: opts("runner", [["claude", "Claude Code"]]) },
    { key: "new", label: "New only", value: on.new ?? null, on: Boolean(on.new), options: [] },
  ];
}

function answer(extra: Any = {}): Any {
  return {
    version: 7,
    tz: "Europe/Paris",
    generated_at: "2026-12-05T10:20:00Z",
    title: "Journal",
    sub: "20,412 finished · 11 new",
    total: 20412,
    new_results: 11,
    matches: null,
    acts: [{ key: "bulk", label: "Mark all read", state: { allowed: true }, bulk: { act: "read", group: "results", ids: ["t-notes"] } }],
    search: { query: "", placeholder: "Search titles, prompts, jobs and results", clear: "Clear the search", line: null },
    filters: filters(),
    clear: null,
    groups: [
      { id: "day:2026-12-05", title: "Today", sub: "Sat 5 Dec · 14", count: 14, items: [UNREAD, DONE, FAILED, CANCELLED] },
      { id: "day:2026-12-04", title: "Yesterday", sub: "Fri 4 Dec · 41", count: 41, items: [OLD] },
    ],
    end: { line: "Showing the newest 5 of 20,412 finished tasks.", more: { label: "Load 1,000 older", cursor: "c1" }, jump: { label: "Jump to a date…" } },
    jump: null,
    empty: null,
    no_match: null,
    ...extra,
  };
}

const OLDER = {
  ...answer(),
  groups: [
    { id: "day:2026-12-04", title: "Yesterday", sub: "Fri 4 Dec · 41", count: 41, items: [item("t-old2", "Translate the release email", { time: "22:40" })] },
    { id: "day:2026-12-03", title: "Thu 3 Dec", sub: "", count: 9, items: [item("t-old3", "Nightly report", { time: "03:00" })] },
  ],
  end: { line: "That is all 7 finished tasks.", more: null, jump: null },
};

function setup({ answers = [answer()], view, gets = {}, post = async () => ({ done: 1, line: "Marked 1 result read." }), route = { view: "journal", pane: null, query: "" } }: Any = {}) {
  const root = new FakeEl("div");
  doc.body.append(root);
  const views: Any[] = [];
  const queue = [...answers];
  const header: Any = {};
  const toasts: Any[] = [];
  const refused: Any[] = [];
  const posts: Any[] = [];
  const queries: Any[] = [];
  const gone: string[] = [];
  const refetched: Any[] = [];
  const ctx: Any = {
    words: WORDS,
    route,
    go: (hash: string) => gone.push(hash),
    setQuery: (query: string, opts: Any) => {
      queries.push([query, opts?.push ?? false]);
      ctx.route = { ...ctx.route, query };
    },
    offline: () => false,
    refused: (label: string, err: Error) => refused.push([label, err.message]),
    toasts: { show: (t: Any) => (toasts.push(t), { dismiss: () => {} }) },
    setHeader: (parts: Any) => Object.assign(header, parts),
    refetch: async (keys: Any) => refetched.push(keys),
    api: {
      view:
        view ??
        (async (name: string, params: Any = {}) => {
          views.push({ name, ...params });
          if (params.cursor === "c1") return OLDER;
          const next = queue.length > 1 ? queue.shift() : queue[0];
          if (next instanceof Error) throw next;
          return next;
        }),
      get: async (path: string) => {
        const hit = gets[path.replace(/\?.*$/, "")];
        if (!hit) throw new Error(`no get ${path}`);
        return hit;
      },
      post: async (path: string, body: Any) => {
        posts.push([path, body]);
        return post(path, body);
      },
    },
  };
  const handle = journal.render(root, { ...WORDS }, ctx);
  return { root, handle, ctx, views, header, toasts, refused, posts, queries, gone, refetched };
}

const texts = (els: FakeEl[]) => els.map((e) => e.textContent);

afterEach(() => {
  vi.unstubAllGlobals();
});
const rowIds = (root: FakeEl) => root.querySelectorAll(".row").map((r) => r.getAttribute("data-id"));
const filterButton = (root: FakeEl, key: string) => root.querySelector(`[data-filter=${key}]`)!;

describe("the Journal: the server's answer as it comes", () => {
  it("draws the day heads, the rows in order, the leads, the tags and the end", async () => {
    const { root, header } = setup();
    await flush();
    expect(texts(root.querySelectorAll(".gh"))).toEqual(["Today Sat 5 Dec · 14", "Yesterday Fri 4 Dec · 41"]);
    expect(rowIds(root)).toEqual(["t-notes", "t-subj", "t-fail", "t-back", "t-old"]);
    const [unread, done, failed, cancelled] = root.querySelectorAll(".row");
    expect(unread!.classList.contains("unr")).toBe(true);
    expect(unread!.querySelector(".ud")).not.toBeNull();
    expect(done!.querySelector(".i-check")).not.toBeNull();
    expect(failed!.querySelector(".i-xc")).not.toBeNull();
    expect(failed!.querySelector(".pv")!.classList.contains("er")).toBe(true);
    expect(cancelled!.classList.contains("dim")).toBe(true);
    expect(texts(cancelled!.querySelectorAll(".tag"))).toEqual(["Cancelled by you"]);
    expect(done!.querySelector(".rm")!.textContent).toContain("very clean");
    expect(done!.querySelector(".rm")!.textContent).toContain("0.5 g");
    expect(header.sub).toBe("20,412 finished · 11 new");
    expect(texts(header.end)).toContain("Mark all read");
    expect(texts(root.querySelectorAll("[data-filter]"))).toEqual(["Status: All", "Job: Any", "Date: Any", "Runner: Any", "New only"]);
    expect(root.querySelector(".jr-end")!.textContent).toContain("Showing the newest 5 of 20,412 finished tasks.");
    expect(texts(root.querySelectorAll(".jr-end button"))).toEqual(["Load 1,000 older", "Jump to a date…"]);
  });

  it("marks the server's ranges, as text", async () => {
    const hit = item("t-hit", "Inbox summary – work", { marks: { title: [[0, 13]], line: [[4, 9]] }, line: "The inbox said <b>hi</b>" });
    const { root } = setup({ answers: [answer({ groups: [{ id: "day:2026-12-01", title: "Tue 1 Dec", sub: "", count: 1, items: [hit] }] })] });
    await flush();
    expect(texts(root.querySelectorAll(".mark"))).toEqual(["Inbox summary", "inbox"]);
    expect(root.querySelector(".pv")!.textContent).toBe("The inbox said <b>hi</b>");
    expect(root.querySelector(".pv b")).toBeNull();
    expect(texts(root.querySelectorAll(".gh"))).toEqual(["Tue 1 Dec 1"]);
  });

  it("draws the empty state with its way to the Agenda, and no filters", async () => {
    const empty = answer({ total: 0, acts: [], filters: [], groups: [], end: null, empty: { title: "Nothing finished yet.", body: "Each task lands here when it ends.", action: { key: "agenda", label: "3 tasks wait in the Agenda" } } });
    const { root, gone } = setup({ answers: [empty] });
    await flush();
    expect(root.querySelector("[data-filter]")).toBeNull();
    expect(root.textContent).toContain("Nothing finished yet.");
    const go = root.querySelectorAll("button").find((b) => b.textContent === "3 tasks wait in the Agenda")!;
    expect(go.querySelector(".i-right")).not.toBeNull();
    go.click();
    expect(gone).toEqual(["#/agenda"]);
  });

  it("draws no match under the filters, and Clear filters empties the route", async () => {
    const none = answer({ filters: filters({ status: "failed" }), clear: { label: "Clear filters" }, groups: [], end: null, no_match: { title: "No task matches these filters.", body: "Nothing failed.", action: { key: "clear", label: "Clear filters" } } });
    const { root, queries, views } = setup({ answers: [none, answer()], route: { view: "journal", pane: null, query: "q=invoice&status=failed" } });
    await flush();
    expect(views[0]).toMatchObject({ q: "invoice", status: "failed" });
    expect(filterButton(root, "status").classList.contains("on")).toBe(true);
    expect(root.textContent).toContain("No task matches these filters.");
    const clear = root.querySelectorAll(".empty button")[0]!;
    clear.click();
    await flush();
    expect(queries).toEqual([["", true]]);
    expect(views.at(-1)).toEqual({ name: "journal" });
    expect(rowIds(root)).toHaveLength(5);
  });
});

describe("the Journal: search and filters live in the route", () => {
  it("reads the route's query, in a fixed order, dropping unknown keys", () => {
    expect(journal.readQuery("status=failed&q=inbox&x=1")).toEqual({ q: "inbox", status: "failed" });
    expect(journal.writeQuery({ status: "failed", q: "inbox", new: "1" })).toBe("q=inbox&status=failed&new=1");
  });

  it("waits for the typing to stop, then writes the route and reads once", async () => {
    const { root, views, queries } = setup();
    await flush();
    const input = root.querySelector("input")!;
    input.value = "inb";
    input.fire("input");
    input.value = "inbox";
    input.fire("input");
    await wait(journal.FILTER_WAIT_MS + 50);
    await flush();
    expect(queries).toEqual([["q=inbox", false]]);
    expect(views.filter((v) => v.q === "inbox")).toHaveLength(1);
    expect(views.some((v) => v.q === "inb")).toBe(false);
  });

  it("New only toggles in the route, and Back gets the step (push)", async () => {
    const { root, queries, views } = setup({ answers: [answer(), answer({ filters: filters({ new: "1" }) })] });
    await flush();
    filterButton(root, "new").click();
    await flush();
    expect(queries).toEqual([["new=1", true]]);
    expect(views.at(-1)).toMatchObject({ new: "1" });
    expect(filterButton(root, "new").getAttribute("aria-pressed")).toBe("true");
  });

  it("the × of an active filter clears it", async () => {
    const { root, queries } = setup({ answers: [answer({ filters: filters({ job: "job-inbox" }) })], route: { view: "journal", pane: null, query: "job=job-inbox" } });
    await flush();
    const b = filterButton(root, "job");
    b.querySelector(".i-x")!.click();
    await flush();
    expect(queries).toEqual([["", true]]);
  });

  it("the date popover: the server's heading, then each day picker with its words and name over the native input", async () => {
    const { root, queries } = setup();
    await flush();
    filterButton(root, "date").click();
    const pop = doc.body.querySelector(".jr-dm")!;
    expect(texts(pop.querySelectorAll(".mh"))).toEqual(["Date", "Or between"]);
    const days = pop.querySelectorAll(".jr-day");
    expect(texts(days)).toEqual(["Sat 28 Nov", "Sat 5 Dec"]);
    expect(days.map((d) => !!d.querySelector(".i-cal"))).toEqual([true, true]);
    const inputs = pop.querySelectorAll("input");
    expect(inputs.map((i) => [i.getAttribute("type"), i.value, i.getAttribute("aria-label")])).toEqual([
      ["date", "2026-11-28", "From: Sat 28 Nov"],
      ["date", "2026-12-05", "To: Sat 5 Dec"],
    ]);
    inputs[0]!.value = "2026-11-30";
    inputs[0]!.fire("change");
    await flush();
    expect(queries).toEqual([["from=2026-11-30&to=2026-12-05", true]]);
  });

  it("the search's ×, named by the server, shows with words and empties the search", async () => {
    const searched = answer({ search: { query: "inbox", placeholder: "Search titles, prompts, jobs and results", clear: "Clear the search", line: "“inbox” as written." } });
    const { root, queries } = setup({ answers: [searched, answer()], route: { view: "journal", pane: null, query: "q=inbox" } });
    await flush();
    const x = root.querySelector(".jr-sx")!;
    expect([x.getAttribute("aria-label"), x.hidden]).toEqual(["Clear the search", false]);
    x.click();
    await flush();
    expect(queries).toEqual([["", false]]);
    expect([root.querySelector("input")!.value, x.hidden]).toEqual(["", true]);
  });

  it("an option of a filter writes the route; the chosen one again clears it", async () => {
    const { root, queries } = setup();
    await flush();
    filterButton(root, "status").click();
    const failed = doc.body.querySelectorAll(".mi").find((m) => m.textContent.includes("Failed"))!;
    failed.click();
    await flush();
    expect(queries).toEqual([["status=failed", true]]);
  });

  it("never draws an older answer over a newer one", async () => {
    const pending: Any[] = [];
    const { root, handle } = setup({ view: () => new Promise((resolve) => pending.push(resolve)) });
    void handle.reload();
    await flush();
    expect(pending).toHaveLength(2);
    pending[1](answer({ groups: [{ id: "day:2026-12-05", title: "Today", sub: "", count: 1, items: [DONE] }], end: null }));
    await flush();
    pending[0](answer());
    await flush();
    expect(rowIds(root)).toEqual(["t-subj"]);
  });
});

describe("the Journal: pages, rows and acts", () => {
  it("Load older appends the next page into the same day, keeps the scroll and focuses its first row", async () => {
    const { root, views } = setup();
    await flush();
    root.scrollTop = 300;
    root.querySelectorAll(".jr-end button")[0]!.click();
    await flush();
    expect(views.at(-1)).toMatchObject({ cursor: "c1" });
    expect(rowIds(root)).toEqual(["t-notes", "t-subj", "t-fail", "t-back", "t-old", "t-old2", "t-old3"]);
    expect(texts(root.querySelectorAll(".gh"))).toEqual(["Today Sat 5 Dec · 14", "Yesterday Fri 4 Dec · 41", "Thu 3 Dec 9"]);
    expect(root.scrollTop).toBe(300);
    expect(doc.activeElement?.getAttribute("data-id")).toBe("t-old2");
    expect(root.querySelector(".jr-end")!.textContent).toBe("That is all 7 finished tasks.");
  });

  it("bounded: past the server's rows the newest pages leave the DOM, reads start at the first kept page, Back to newest reads the top", async () => {
    // Two rows a page, the server keeps four: the third page takes the first out.
    const page = (n: number, next: string | null): Any =>
      answer({
        groups: [{ id: `day:2026-12-0${n}`, title: `Day ${n}`, sub: "", count: 2, items: [item(`p${n}a`, `Task ${n}a`), item(`p${n}b`, `Task ${n}b`)] }],
        end: { line: `Page ${n}.`, more: next ? { label: "Load 2 older", cursor: next } : null, jump: null },
        bound: { rows: 4, line: "Newer tasks left the list: it keeps 4 rows at most.", newest: { label: "Back to newest" } },
      });
    const byCursor: Any = { undefined: page(1, "c1"), c1: page(2, "c2"), c2: page(3, "c3"), c3: page(4, null) };
    const views: Any[] = [];
    const { root, handle } = setup({ route: { view: "journal", pane: null, query: "jump=2026-12-09" }, view: async (_name: string, params: Any = {}) => (views.push(params), byCursor[params.cursor]) });
    await flush();
    const older = () => root.querySelectorAll(".jr-end button").find((b) => b.textContent === "Load 2 older")!.click();
    older();
    await flush();
    expect(rowIds(root)).toEqual(["p1a", "p1b", "p2a", "p2b"]);
    expect(root.querySelector(".jr-top")!.hidden).toBe(true);
    // A cursor carries its jump day: the page after it is read without the jump.
    expect(views.at(-1)).toEqual({ cursor: "c1" });
    older();
    await flush();
    expect(rowIds(root)).toEqual(["p2a", "p2b", "p3a", "p3b"]);
    expect(texts(root.querySelectorAll(".gh"))).toEqual(["Day 2 2", "Day 3 2"]);
    expect(root.querySelector(".jr-top")!.hidden).toBe(false);
    expect(root.querySelector(".jr-top .hint")!.textContent).toBe("Newer tasks left the list: it keeps 4 rows at most.");
    expect(doc.activeElement?.getAttribute("data-id")).toBe("p3a");
    // A write reads the pages drawn again, from the first one kept.
    handle.wrote();
    await flush();
    expect(views.slice(-2).map((v) => v.cursor)).toEqual(["c1", "c2"]);
    expect(rowIds(root)).toEqual(["p2a", "p2b", "p3a", "p3b"]);
    expect(root.querySelector(".jr-top")!.hidden).toBe(false);
    root.querySelector(".jr-top button")!.click();
    await flush();
    expect(views.at(-1)).toEqual({ jump: "2026-12-09" });
    expect(rowIds(root)).toEqual(["p1a", "p1b"]);
    expect(root.querySelector(".jr-top")!.hidden).toBe(true);
    expect(doc.activeElement?.getAttribute("data-id")).toBe("p1a");
  });

  it("a Load older page asked before a new search's answer lands is dropped, never added under the new rows", async () => {
    const pending: Any = {};
    const ONLY = answer({ groups: [{ id: "day:2026-12-05", title: "Today", sub: "", count: 1, items: [DONE] }], end: null });
    const { root } = setup({
      view: (_name: string, params: Any = {}) => (params.cursor === "c1" ? new Promise((r) => (pending.older = r)) : params.q ? new Promise((r) => (pending.search = r)) : Promise.resolve(answer())),
    });
    await flush();
    const input = root.querySelector("input")!;
    input.value = "subj";
    input.fire("keydown", { key: "Enter" });
    await flush();
    // The search is on its way; the old rows' Load older is pressed meanwhile.
    root.querySelectorAll(".jr-end button")[0]!.click();
    await flush();
    pending.search(ONLY);
    await flush();
    expect(rowIds(root)).toEqual(["t-subj"]);
    pending.older(OLDER);
    await flush();
    expect(rowIds(root)).toEqual(["t-subj"]);
  });

  it("a trimmed list: at its top a change is the pill, not a read of the kept pages; Show reads the newest", async () => {
    const page = (n: number, next: string | null): Any =>
      answer({
        groups: [{ id: `day:2026-12-0${n}`, title: `Day ${n}`, sub: "", count: 2, items: [item(`p${n}a`, `Task ${n}a`), item(`p${n}b`, `Task ${n}b`)] }],
        end: { line: `Page ${n}.`, more: next ? { label: "Load 2 older", cursor: next } : null, jump: null },
        bound: { rows: 4, line: "Newer tasks left the list.", newest: { label: "Back to newest" } },
      });
    const byCursor: Any = { undefined: page(1, "c1"), c1: page(2, "c2"), c2: page(3, null) };
    const views: Any[] = [];
    const { root, handle } = setup({ view: async (_name: string, params: Any = {}) => (views.push(params), byCursor[params.cursor]) });
    await flush();
    for (let i = 0; i < 2; i++) {
      root.querySelectorAll(".jr-end button").find((b) => b.textContent === "Load 2 older")!.click();
      await flush();
    }
    expect(rowIds(root)).toEqual(["p2a", "p2b", "p3a", "p3b"]);
    root.scrollTop = 0;
    const reads = views.length;
    expect(handle.pill(2)).toEqual({ text: "2 new events", show: "Show" });
    await flush();
    expect(views.length).toBe(reads);
    await handle.reload();
    await flush();
    expect(views.at(-1)).toEqual({});
    expect(rowIds(root)).toEqual(["p1a", "p1b"]);
  });

  it("a filter whose read fails shows the card, not the rows of the query before", async () => {
    const { root } = setup({ answers: [answer(), new Error("down")] });
    await flush();
    expect(rowIds(root)).toHaveLength(5);
    const input = root.querySelector("input")!;
    input.value = "inbox";
    input.fire("keydown", { key: "Enter" });
    await flush();
    expect(rowIds(root)).toEqual([]);
    expect(root.textContent).toContain(WORDS.loading.failed.journal);
  });

  it("a read after a write keeps the pages loaded", async () => {
    const { root, handle, views } = setup();
    await flush();
    root.querySelectorAll(".jr-end button")[0]!.click();
    await flush();
    handle.wrote();
    await flush();
    expect(views.slice(-2).map((v) => v.cursor)).toEqual([undefined, "c1"]);
    expect(rowIds(root)).toHaveLength(7);
  });

  it("a row opens the task pane; the route keeps the Journal's query; j moves the pane along", async () => {
    const { root, handle, gone, ctx } = setup({ route: { view: "journal", pane: null, query: "status=completed" } });
    await flush();
    root.querySelectorAll(".row")[1]!.click();
    expect(gone).toEqual([routeHash({ view: "journal", query: "status=completed", pane: { kind: "task", id: "t-subj", group: "journal" } })]);
    // The pane asks for its place in the Journal's order.
    expect(gone[0]).toContain("group=journal");
    expect(gone[0]).toContain("t-subj");
    expect(gone[0]).toContain("status=completed");
    ctx.route = { ...ctx.route, pane: { kind: "task", id: "t-subj" } };
    handle.actions.next();
    expect(gone.at(-1)).toContain("t-fail");
    expect(root.querySelector(".row.sel")!.getAttribute("data-id")).toBe("t-fail");
  });

  it("Mark all read posts the answer's ids, shows the server's line and reads the sidebar count", async () => {
    const { header, posts, toasts, refetched } = setup();
    await flush();
    header.end[0].click();
    await flush();
    expect(posts).toEqual([["/api/view/bulk", { act: "read", group: "results", version: 7, ids: ["t-notes"] }]]);
    expect(toasts.map((t) => t.text)).toContain("Marked 1 result read.");
    expect(refetched).toEqual([["needs-you"]]);
  });

  it("without the act in the answer there is no Mark all read", async () => {
    const { header } = setup({ answers: [answer({ acts: [] })] });
    await flush();
    expect(header.end).toBeNull();
  });

  it("Copy title: Copied. only when the clipboard took it; a refused write is the app's refusal", async () => {
    const menu = { menu: [{ key: "copyTitle", label: "Copy title", state: { allowed: true }, shortcut: null, copy: "Draft three subject lines" }] };
    const { root, toasts, refused } = setup({ gets: { "/api/view/task/t-subj": menu } });
    await flush();
    const copyTitle = async (writeText: (text: string) => Promise<void>) => {
      vi.stubGlobal("navigator", { clipboard: { writeText } });
      root.querySelectorAll(".row").find((r) => r.getAttribute("data-id") === "t-subj")!.querySelector(".more")!.click();
      await flush();
      doc.body.querySelector(".pop .mi")!.click();
      await flush();
    };
    const written: string[] = [];
    await copyTitle(async (text) => void written.push(text));
    expect(written).toEqual(["Draft three subject lines"]);
    expect(toasts.map((t: Any) => t.text)).toEqual([BOOT_WORDS.copied]);
    await copyTitle(async () => Promise.reject(new Error("Write permission denied.")));
    expect(refused).toEqual([["Copy title", "Write permission denied."]]);
    expect(toasts).toHaveLength(1);
  });
});

describe("the Journal: the feed", () => {
  it("at the top a change reads the list again and shows no pill", async () => {
    const { handle, views } = setup();
    await flush();
    const before = views.length;
    expect(handle.pill(1)).toBeNull();
    await flush();
    expect(views.length).toBe(before + 1);
    expect(handle.pill(1)).toBeNull();
    await flush();
    expect(views.length).toBe(before + 1);
  });

  it("an open dialog does not hold the read at the top (only a menu does)", async () => {
    const { handle, views } = setup();
    await flush();
    const dlg = new FakeEl("div");
    dlg.setAttribute("class", "dlg");
    doc.body.append(dlg);
    const before = views.length;
    expect(handle.pill(1)).toBeNull();
    await flush();
    expect(views.length).toBe(before + 1);
    dlg.remove();
  });

  it("lower down the pill says how many, and nothing is read", async () => {
    const { root, handle, views } = setup();
    await flush();
    root.scrollTop = 800;
    const before = views.length;
    expect(handle.pill(3)).toEqual({ text: "3 new events", show: "Show" });
    await flush();
    expect(views.length).toBe(before);
  });
});
