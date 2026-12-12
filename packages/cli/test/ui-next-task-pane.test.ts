/**
 * The task pane of the new page (ui/next/task-pane.js, reply.js,
 * attachments.js): it draws the server's answer as it comes, opens a task
 * once with `open=1`, walks the list the server names, keeps task text as
 * text, reads a long section in full only when asked, acts by the server's
 * states through the row's code and the page's one store of held acts, and
 * keeps the reply draft, the reading place and the folds across reads.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { WORDS } from "../src/ui/views/words.js";
import { doc, FakeEl, installNextDom, texts, win } from "./fixtures/next-dom.js";

installNextDom();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const pane = (await import("../ui/next/task-pane.js")) as Any;
const replyMod = (await import("../ui/next/reply.js")) as Any;
const attachments = (await import("../ui/next/attachments.js")) as Any;
const undoMod = (await import("../ui/next/undo.js")) as Any;
const api = (await import("../ui/next/api.js")) as Any;
const { BOOT_WORDS } = (await import("../ui/next/boot-words.js")) as Any;

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const ALLOWED = { allowed: true };
const CANCEL_UNDO = { allowed: true, undo: { line: "Cancelled “Translate the guide”.", kept: "Kept “Translate the guide”." } };

/** `GET /api/view/task/t-wait?group=day:2026-12-05` as the server answers it: a waiting model task. */
function waitingAnswer(over: Any = {}): Any {
  return {
    version: 40,
    tz: "Europe/Paris",
    task_id: "t-wait",
    status: "scheduled",
    runner: "model",
    job_run: false,
    repeats: false,
    head: {
      state: "Waiting",
      title: "Translate the guide <b>into Polish</b>",
      line: "runs today 15:00 · must finish by today 23:59",
      parts: [{ text: "runs today 15:00" }, { band: { band: "very_clean", word: "very clean" } }, { text: "must finish by today 23:59" }],
      band: { band: "very_clean", word: "very clean" },
      position: { text: "2 of 14 today", previous: "t-prev", next: "t-next" },
      unread: false,
    },
    acts: [
      { key: "runNow", label: "Run now", state: ALLOWED },
      { key: "later", label: "Move…", state: ALLOWED },
      { key: "cancel", label: "Cancel task", state: CANCEL_UNDO },
    ],
    action_states: { runNow: ALLOWED, later: ALLOWED, reschedule: ALLOWED, cancel: CANCEL_UNDO },
    action_note: null,
    marked_read: false,
    sections: [
      { id: "why", title: null, text: "Why 15:00: it is the cleanest hour from now before the deadline, 34 g/kWh, 58% less than now." },
      {
        id: "prompt",
        title: "Prompt",
        text: "Translate docs/onboarding.md.\nSee https://example.com/x and <script>x</script>",
        more: { label: "Show all 38 lines", hidden: 36, full: "prompt" },
        copy: { key: "copy", label: "Copy", state: ALLOWED, section: "prompt", full: true },
      },
      { id: "schedule", title: "Schedule", rows: [{ label: "Runs", value: "today 15:00" }, { label: "Grid", value: "France (FR)" }] },
      { id: "from", title: "From", line: "A Claude Code session in site, today 13:40", hint: "Back to the session that queued this task: run this in a terminal.", copy: { text: "claude --resume 11111111", value: "cd site && claude --resume 11111111-2222-4333-8444-555555555555" }, acts: [] },
      { id: "history", title: "History", lines: ["today 13:40 · Queued from a terminal"] },
      { id: "details", title: "Details", folded: true, rows: [{ label: "Task", value: "t-wait", copy: true }] },
    ],
    ...over,
  };
}

/** A completed task with a question, the reply box, attachments and the receipt. */
function completedAnswer(over: Any = {}): Any {
  return {
    ...waitingAnswer(),
    task_id: "t-done",
    status: "completed",
    head: { state: "Completed", title: "Release notes draft", line: "ran today 10:12 · 4 min", band: null, position: null, unread: false },
    acts: [
      { key: "reply", label: "Reply", state: ALLOWED },
      { key: "copy", label: "Copy result", state: ALLOWED, section: "result" },
      { key: "markUnread", label: "Mark unread", state: ALLOWED },
    ],
    action_states: { reply: ALLOWED, markRead: ALLOWED },
    marked_read: true,
    sections: [
      { id: "result", title: "Result", text: "Should the breaking change go first?", more: null },
      {
        id: "conversation",
        title: "Conversation · 1 turn",
        turns: [{ who: "You", role: "user", text: "Draft release notes.", more: null }],
        more: null,
        reply: { placeholder: "Reply to continue…", note: "Same model, with this conversation. Starts within 5 minutes.", send: "Send", key: "⌘↵", state: ALLOWED, sent: "Reply queued · starts within 5 minutes." },
        note: null,
        earlier: null,
      },
      {
        id: "attachments",
        title: "Attachments",
        items: [
          { name: "chart.png", save_name: "chart.png", size: "PNG · 84 KB", image: true, path: "/api/tasks/t-done/attachments/1", line: null, acts: [{ key: "open_file", label: "Open", state: ALLOWED }, { key: "save_file", label: "Save", state: ALLOWED }] },
          { name: "old.pdf", save_name: "old.pdf", size: "PDF · 2 KB", image: false, path: null, line: "Expired: files are kept 7 days", acts: [] },
        ],
      },
      { id: "receipt", title: "Carbon receipt", text: "Ran 10:12 in France (FR) at 31 g/kWh · 0.4 g CO₂e", mark: { text: "signed ✓", tone: "ok" }, numbers_label: "Show numbers", numbers: [{ label: "Region", value: "France (FR)" }] },
    ],
    ...over,
  };
}

/** A failed command task: Run again asks with the command and its folder. */
function commandAnswer(): Any {
  const retry = { allowed: true, confirm: { title: "Run the command again?", body: "Within 5 minutes Tidegap runs this on this Mac, as you:", keep: "Keep", go: "Run again", command: "make index", folder: "~/projects/site" } };
  return {
    ...waitingAnswer(),
    task_id: "t-cmd",
    status: "failed",
    runner: "command",
    head: { state: "Failed", title: "Rebuild the search index", line: "failed today 06:42", band: null, position: { text: "1 of 3 failed", previous: null, next: "t-f2" }, unread: true },
    acts: [
      { key: "retry", label: "Run again…", state: retry },
      { key: "copy", label: "Copy output", state: ALLOWED, section: "output" },
      { key: "markRead", label: "Mark read", state: ALLOWED },
    ],
    action_states: { retry, markRead: ALLOWED },
    action_note: null,
    sections: [
      { id: "failure", title: null, sentence: "The command stopped with exit code 2.", help: "Its last line: “index: no such file”", copy: null, tried: null, body: "Its last line: “index: no such file”" },
      { id: "output", title: "Output", text: "index: no such file", more: null },
      { id: "command", title: "Command", command: "make index", more: null, folder: "~/projects/site" },
    ],
  };
}

const NOT_HERE = { error: "not found", title: "This task is not here.", line: "It may have been removed, or the link comes from another Tidegap setup.", acts: [{ key: "back", label: "Back to the Agenda", state: ALLOWED }] };

/** A context as the app hands one to the pane; `answers` answers the pane's reads in turn (the last one repeats). */
function setup({ id = "t-wait", group = "day:2026-12-05", answers = [waitingAnswer()], fulls = {}, post = async () => ({}), route = { view: "agenda", pane: { kind: "task", id, group }, query: "" } }: Any = {}) {
  const root = new FakeEl("section");
  root.setAttribute("id", "pane");
  const app = new FakeEl("div");
  app.append(root);
  doc.body.append(app);
  const gets: string[] = [];
  const posts: Any[] = [];
  const toasts: Any[] = [];
  const refused: Any[] = [];
  const wrote = vi.fn();
  const opened = vi.fn();
  const queue = [...answers];
  const ctx: Any = {
    id,
    group,
    route,
    go: (hash: string) => (win.location.hash = hash),
    offline: () => false,
    refused: (label: string, err: Error) => refused.push([label, err.message]),
    // An Undo toast runs out at its deadline, as the kit's does.
    toasts: {
      show: (t: Any) => {
        toasts.push(t);
        const timer = t.undo ? setTimeout(() => t.undo.onExpire?.(), Math.max(0, t.undo.deadline - Date.now())) : null;
        return { dismiss: () => clearTimeout(timer ?? undefined) };
      },
    },
    wrote,
    opened,
    api: {
      get: async (path: string) => {
        gets.push(path.replace(/[?&]tz=[^&]*/, ""));
        const full = /[?&]full=([^&]+)/.exec(path)?.[1];
        if (full) return fulls[decodeURIComponent(full)];
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next instanceof Error) throw next;
        return typeof next === "function" ? next(path) : next;
      },
      post: async (path: string, body: Any) => {
        posts.push([path, body]);
        return post(path, body);
      },
    },
  };
  const handle = pane.render(root, { ...WORDS }, ctx);
  return { root, app, handle, ctx, gets, posts, toasts, refused, wrote, opened };
}

const buttonNamed = (root: FakeEl, label: string) => root.querySelectorAll("button").find((b) => b.textContent === label)!;
const notFound = () => new api.ApiError(404, "not found", { body: NOT_HERE });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the pane draws the answer", () => {
  it("draws the head, its place in the list, the acts and the sections in the answer's order", async () => {
    const { root } = setup();
    await flush();
    expect(root.querySelector("h2")!.textContent).toBe("Translate the guide <b>into Polish</b>");
    // The head's parts in the server's order: when, the band of the hour, the deadline.
    expect(texts(root.querySelector(".meta")!)).toEqual(["Waiting", "runs today 15:00", "very clean", "must finish by today 23:59"]);
    expect(root.querySelector(".ppos")!.textContent).toBe("2 of 14 today");
    // The mockup's order: Previous, Next, then the place.
    expect(root.querySelector(".pnv")!.children.map((c) => c.textContent)).toEqual(["Previous", "Next", "2 of 14 today"]);
    expect(root.querySelectorAll(".pnb .acts .btn").map((b) => b.textContent)).toEqual(["Run now", "Move…", "Cancel task"]);
    expect(root.querySelectorAll(".pnb [data-section]").map((s) => s.getAttribute("data-section"))).toEqual(["prompt", "schedule", "from", "history", "details"]);
    // The prompt's Copy sits at its section (mockup `task-scheduled`).
    expect(root.querySelector("[data-section=prompt] .sh .pcs")!.textContent).toBe("Copy");
    // The pane is a region named by its heading.
    expect(root.getAttribute("role")).toBe("region");
    expect(root.getAttribute("aria-labelledby")).toBe(root.querySelector("h2")!.getAttribute("id"));
    expect(texts(root.querySelector(".call.a")!)).toEqual(["Why 15:00: it is the cleanest hour from now before the deadline, 34 g/kWh, 58% less than now."]);
  });

  it("task text stays text: no markup, no link the server did not mark", async () => {
    const { root } = setup();
    await flush();
    const prompt = root.querySelector("[data-section=prompt] .res")!;
    expect(prompt.textContent).toContain("<script>x</script>");
    expect(prompt.querySelectorAll("a")).toHaveLength(0);
    expect(prompt.children).toHaveLength(0);
  });

  it("hostile task text reaches the DOM as text only: no element, no link, no source, no handler made from it", async () => {
    const huge = "x".repeat(2_000_000);
    const hostile = ["<img src=x onerror=alert(1)>", "javascript:alert(1)", "abc\u202Eexe.fdp", huge].join("\n");
    const answer = completedAnswer({
      head: { state: "Completed", title: "<img src=x onerror=alert(1)>", line: "javascript:alert(1)", parts: [{ text: "javascript:alert(1)" }], band: null, position: null, unread: false },
    });
    answer.sections[0] = { id: "result", title: "Result", text: hostile, more: null };
    answer.sections[2] = { ...answer.sections[2], items: [{ name: "../../x\u0007.png", save_name: "_.._x.png", size: "PNG · 1 B", image: true, path: "/api/tasks/t-done/attachments/1", line: null, acts: [] }] };
    const { root } = setup({ id: "t-done", group: null, answers: [answer] });
    await flush();
    const walk = (el: FakeEl): FakeEl[] => [el, ...el.children.flatMap(walk)];
    const all = walk(root.querySelector(".pnb")!);
    expect(all.filter((e) => ["img", "script", "a", "iframe", "object", "embed"].includes(e.tagName))).toEqual([]);
    for (const e of all) for (const k of e.attrs.keys()) expect(/^(href|src|srcdoc|action|formaction)$|^on/.test(k), `${e.tagName} ${k}`).toBe(false);
    expect(root.querySelector("[data-section=result] .res")!.textContent).toBe(hostile);
    expect(root.querySelector("[data-section=result] .res")!.children).toHaveLength(0);
    expect(root.querySelector("h2")!.textContent).toBe("<img src=x onerror=alert(1)>");
  });

  it("no address in the pane's modules is built from task content: the one href is the file's blob address", async () => {
    const { readFileSync } = await import("node:fs");
    const { join, dirname } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const dir = join(dirname(fileURLToPath(import.meta.url)), "../ui/next");
    const hits = ["task-pane.js", "reply.js", "attachments.js"].flatMap((f) =>
      readFileSync(join(dir, f), "utf8")
        .split("\n")
        .filter((l) => /\b(href|src|srcdoc|action|formaction)\b\s*(:|=(?!=))|setAttribute\(\s*"(href|src)/.test(l))
        .map((l) => `${f}: ${l.trim()}`),
    );
    expect(hits).toEqual(["attachments.js: if (tab) tab.location.href = url;", "attachments.js: const a = h(\"a\", { href: url, download: name, hidden: true });"]);
  });

  it("opened from the Journal, it asks for its place with the Journal's filters, never its page or jump", async () => {
    const { gets } = setup({ group: "journal", route: { view: "journal", pane: { kind: "task", id: "t-wait", group: "journal" }, query: "q=inbox&status=completed&jump=2026-12-01&cursor=abc&x=1" } });
    await flush();
    expect(gets).toEqual(["/api/view/task/t-wait?open=1&group=journal&q=inbox&status=completed"]);
  });

  it("opens the task once with open=1 and the list it came from; a later read does not open it again", async () => {
    const { handle, gets } = setup();
    await flush();
    handle.changed(["t-wait"]);
    await flush();
    expect(gets).toEqual(["/api/view/task/t-wait?open=1&group=day%3A2026-12-05", "/api/view/task/t-wait?group=day%3A2026-12-05"]);
  });

  it("a result opened unread is marked read: the list hears it as the page's own, and its event is not read again", async () => {
    const { handle, gets, wrote, opened } = setup({ id: "t-done", group: null, answers: [completedAnswer()] });
    await flush();
    expect(opened).toHaveBeenCalledOnce();
    expect(wrote).not.toHaveBeenCalled();
    handle.changed(["t-done"]);
    await flush();
    expect(gets).toHaveLength(1);
    handle.changed(["t-done"]);
    await flush();
    expect(gets).toHaveLength(2);
  });

  it("the heading takes the focus when the pane opens; a list row keeps it (j and k)", async () => {
    const first = setup();
    first.root.focus();
    await flush();
    expect(doc.activeElement).toBe(first.root.querySelector("h2"));
    const row = new FakeEl("div");
    doc.body.append(row);
    row.focus();
    setup();
    await flush();
    expect(doc.activeElement).toBe(row);
  });
});

describe("Previous and Next", () => {
  it("go to the neighbours the server names, in the same list; one with none is grey", async () => {
    const { root } = setup({ id: "t-cmd", group: "failed", answers: [commandAnswer()] });
    await flush();
    const prev = buttonNamed(root, WORDS.pane.previous);
    const next = buttonNamed(root, WORDS.pane.next);
    expect(prev.getAttribute("aria-disabled")).toBe("true");
    prev.click();
    expect(win.location.hash).toBe("");
    next.click();
    expect(win.location.hash).toBe("#/agenda/task/t-f2?group=failed");
  });

  it("keep the place the pane opened with when a later read finds the task gone from its list (read, it left Failed)", async () => {
    const read = commandAnswer();
    read.head = { ...read.head, position: null, unread: false };
    const { root, handle } = setup({ id: "t-cmd", group: "failed", answers: [commandAnswer(), read] });
    await flush();
    handle.changed(null);
    await flush();
    expect(root.querySelector(".ppos")!.textContent).toBe("1 of 3 failed");
    expect(root.querySelector(".pnv")!.hidden).toBe(false);
  });

  it("are not drawn when the pane names no list", async () => {
    const { root } = setup({ id: "t-done", group: null, answers: [completedAnswer()] });
    await flush();
    expect(root.querySelector(".pnv")!.hidden).toBe(true);
  });
});

describe("long text and Copy", () => {
  it("Show all reads the rest with full=, once, and the reading place stays", async () => {
    const { root, gets } = setup({ fulls: { prompt: { text: "line 1\nline 2\nline 38", more: null } } });
    await flush();
    const body = root.querySelector(".pnb")!;
    (body as Any).scrollTop = 240;
    buttonNamed(root, "Show all 38 lines").click();
    await flush();
    expect(root.querySelector("[data-section=prompt] .res")!.textContent).toBe("line 1\nline 2\nline 38");
    expect(buttonNamed(root, "Show all 38 lines")).toBeUndefined();
    expect((body as Any).scrollTop).toBe(240);
    expect(gets.filter((g) => g.includes("full="))).toEqual(["/api/view/task/t-wait?full=prompt"]);
  });

  it("Copy of a section cut short reads it in full first; Copy of a whole one copies what is drawn", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { root, gets } = setup({ fulls: { prompt: { text: "the whole prompt", more: null } } });
    await flush();
    root.querySelector("[data-section=prompt] .pcs")!.click();
    await flush();
    expect(gets.at(-1)).toBe("/api/view/task/t-wait?full=prompt");
    expect(writeText).toHaveBeenLastCalledWith("the whole prompt");
    const done = setup({ id: "t-done", group: null, answers: [completedAnswer()] });
    await flush();
    buttonNamed(done.root, "Copy result").click();
    await flush();
    expect(writeText).toHaveBeenLastCalledWith("Should the breaking change go first?");
    expect(done.gets.some((g) => g.includes("full="))).toBe(false);
  });

  it("the resume command's chip shows its start and copies the whole command", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const { root } = setup();
    await flush();
    const chip = root.querySelector("[data-section=from] .cpy")!;
    expect(chip.firstElementChild!.textContent).toBe("claude --resume 11111111");
    chip.querySelector("button")!.click();
    await flush();
    expect(writeText).toHaveBeenCalledWith("cd site && claude --resume 11111111-2222-4333-8444-555555555555");
  });
});

describe("acts by the server's states", () => {
  it("Run now posts once, reads the task again, and the list hears it as the page's own", async () => {
    const { root, posts, gets, wrote, handle } = setup();
    await flush();
    buttonNamed(root, "Run now").click();
    await flush();
    expect(posts).toEqual([["/api/tasks/t-wait/run-now", undefined]]);
    expect(gets).toHaveLength(2);
    expect(wrote).toHaveBeenCalledOnce();
    // Its event is the page's own: not read a third time.
    handle.changed(["t-wait"]);
    await flush();
    expect(gets).toHaveLength(2);
  });

  it("a grey act keeps its reason; pressed, it sends nothing", async () => {
    const grey = waitingAnswer({ acts: [{ key: "runNow", label: "Run now", state: { allowed: false, reason: "Tasks cannot run now: the background service is off." } }] });
    const { root, posts } = setup({ answers: [grey] });
    await flush();
    expect(root.querySelector(".pnb .acts .why")!.textContent).toBe("Tasks cannot run now: the background service is off.");
    buttonNamed(root, "Run now").click();
    await flush();
    expect(posts).toEqual([]);
  });

  it("Run again of a command asks with the command and its folder; Keep sends nothing, Run again posts the retry", async () => {
    const { root, posts } = setup({ id: "t-cmd", group: "failed", answers: [commandAnswer()] });
    await flush();
    // The failure leads, then the acts: a command lacks no act a failed task has, so no note.
    expect(root.querySelectorAll(".pnb .call").map((c) => c.classList.contains("pfl"))).toEqual([true]);
    buttonNamed(root, "Run again…").click();
    await flush();
    const dlg = doc.body.querySelector(".dlg")!;
    expect(texts(dlg)).toEqual(["Run the command again?", "Within 5 minutes Tidegap runs this on this Mac, as you:", "make index", "~/projects/site", "Keep", "Run again"]);
    buttonNamed(dlg, "Keep").click();
    await flush();
    expect(posts).toEqual([]);
    buttonNamed(root, "Run again…").click();
    await flush();
    buttonNamed(doc.body.querySelector(".dlg")!, "Run again").click();
    await flush();
    expect(posts).toEqual([["/api/tasks/t-cmd/retry", undefined]]);
  });

  it("Cancel is held in the page's one store: the pane shows it held, the row's store holds it, Undo sends nothing", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 12, 0, 0));
    const { root, posts, ctx } = setup();
    await vi.advanceTimersByTimeAsync(10);
    buttonNamed(root, "Cancel task").click();
    await vi.advanceTimersByTimeAsync(10);
    const store = undoMod.pageUndo({ toasts: ctx.toasts, words: WORDS, send: () => {} });
    expect(store.holds("t-wait")?.kind).toBe("cancel");
    expect(texts(root.querySelector(".acts.held")!)).toEqual([WORDS.held.cancelling, "Undo in 5 s"]);
    expect(root.querySelector("h2")!.classList.contains("del")).toBe(true);
    // A second act on the held task waits: nothing posted.
    store.undoLast();
    await vi.advanceTimersByTimeAsync(6000);
    expect(posts).toEqual([]);
    expect(root.querySelector(".acts.held")).toBeNull();
  });

  it("Cancel left to run out is sent as the server wrote it, and the task is read again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 11, 5, 12, 0, 0));
    const { root, posts, gets } = setup();
    await vi.advanceTimersByTimeAsync(10);
    buttonNamed(root, "Cancel task").click();
    await vi.advanceTimersByTimeAsync(5100);
    expect(posts).toEqual([["/api/tasks/t-wait/cancel", { waiting: true }]]);
    expect(gets).toHaveLength(2);
  });

  it("a Cancel held at the row shows held in the pane of that task", async () => {
    const { root, ctx } = setup();
    await flush();
    const store = undoMod.pageUndo({ toasts: ctx.toasts, words: WORDS, send: async () => ({}) });
    store.hold({ id: "t-wait", kind: "move", line: "Moved.", kept: "Kept.", send: { method: "POST", path: "/x" } });
    expect(texts(root.querySelector(".acts.held")!)[0]).toBe(WORDS.held.moving);
    store.undoLast();
    expect(root.querySelector(".acts.held")).toBeNull();
  });
});

describe("the reply", () => {
  it("keeps its draft per task across panes and reads, in memory only; ⌘↵ sends it and the new task opens", async () => {
    const first = setup({ id: "t-done", group: null, answers: [completedAnswer()], post: async () => ({ task_id: "t-child" }) });
    await flush();
    // Closed until Reply (mockup `task-completed`); Reply opens it with the focus in it (mockup `task-reply`).
    expect(first.root.querySelector(".reply")).toBeNull();
    buttonNamed(first.root, "Reply").click();
    await flush();
    const field = first.root.querySelector(".reply textarea")!;
    expect(doc.activeElement).toBe(field);
    expect(field.getAttribute("placeholder")).toBe("Reply to continue…");
    expect(texts(first.root.querySelector(".reply .ft")!)[0]).toBe("Same model, with this conversation. Starts within 5 minutes.");
    field.value = "First, in a short box.";
    field.fire("input");
    first.handle.leave();
    // Another pane of the same task, then a read from the feed: the text is still there.
    const again = setup({ id: "t-done", group: null, answers: [completedAnswer({ marked_read: false })], post: async () => ({ task_id: "t-child" }) });
    await flush();
    again.handle.changed(["t-done"]);
    await flush();
    const box = again.root.querySelector(".reply textarea")!;
    expect(box.value).toBe("First, in a short box.");
    box.focus();
    again.handle.actions.send();
    await flush();
    expect(again.posts).toEqual([["/api/tasks/t-done/reply", { text: "First, in a short box." }]]);
    expect(again.toasts.at(-1).text).toBe("Reply queued · starts within 5 minutes.");
    expect(win.location.hash).toBe("#/agenda/task/t-child");
    expect(replyMod.replyBox(completedAnswer().sections[1].reply, { taskId: "t-done", onSend: async () => true }).element.querySelector("textarea")!.value).toBe("");
  });

  it("a refused reply keeps its text and says the server's sentence", async () => {
    const { root, refused, handle } = setup({ id: "t-done", group: null, answers: [completedAnswer()], post: async () => Promise.reject(new api.ApiError(429, "Wait 20 seconds and try again.")) });
    await flush();
    handle.actions.reply();
    const field = root.querySelector(".reply textarea")!;
    field.value = "Again please";
    field.fire("input");
    buttonNamed(root, "Send⌘↵").click();
    await flush();
    expect(refused).toEqual([["Reply", "Wait 20 seconds and try again."]]);
    expect(root.querySelector(".reply textarea")!.value).toBe("Again please");
  });

  it("is grey with the server's reason where Reply is not allowed; absent, the server's note says why", async () => {
    const grey = completedAnswer();
    grey.sections[1] = { ...grey.sections[1], reply: { ...grey.sections[1].reply, state: { allowed: false, reason: "Offline: no change can be sent" } } };
    const { root, handle } = setup({ id: "t-done", group: null, answers: [grey] });
    await flush();
    handle.actions.reply();
    expect(root.querySelector(".reply textarea")!.hasAttribute("disabled")).toBe(true);
    expect(root.querySelector(".reply .why")!.textContent).toBe("Offline: no change can be sent");
    const none = completedAnswer();
    none.sections[1] = { ...none.sections[1], reply: null, note: "A failed task cannot be replied to." };
    const other = setup({ id: "t-done", group: null, answers: [none] });
    await flush();
    expect(other.root.querySelector(".reply")).toBeNull();
    expect(texts(other.root.querySelector("[data-section=conversation]")!)).toContain("A failed task cannot be replied to.");
  });

  it("⌘↵ held down sends once; offline, Send is refused with the frame's reason and the text stays", async () => {
    let answer: (v: Any) => void = () => {};
    const { root, handle, posts, ctx, toasts } = setup({ id: "t-once", group: null, answers: [completedAnswer({ task_id: "t-once" })], post: () => new Promise((r) => (answer = r)) });
    await flush();
    handle.actions.reply();
    const field = root.querySelector(".reply textarea")!;
    field.value = "Only once";
    field.fire("input");
    field.focus();
    handle.actions.send();
    handle.actions.send();
    await flush();
    expect(posts).toHaveLength(1);
    // While it is on its way the field cannot change.
    expect((field as Any).readOnly).toBe(true);
    answer({});
    await flush();
    expect((field as Any).readOnly).toBe(false);
    field.value = "Offline text";
    field.fire("input");
    ctx.offline = () => true;
    handle.actions.send();
    await flush();
    expect(posts).toHaveLength(1);
    expect(toasts.at(-1).text).toBe(BOOT_WORDS.offline_reason);
    expect(root.querySelector(".reply textarea")!.value).toBe("Offline text");
  });

  it("a reply taken after the person moved on does not pull them back to the new task", async () => {
    let answer: (v: Any) => void = () => {};
    win.location.hash = "#/agenda/task/t-next";
    const { root, handle } = setup({ id: "t-late", group: null, answers: [completedAnswer({ task_id: "t-late" })], post: () => new Promise((r) => (answer = r)) });
    await flush();
    handle.actions.reply();
    const field = root.querySelector(".reply textarea")!;
    field.value = "Later";
    field.fire("input");
    field.focus();
    handle.actions.send();
    handle.leave();
    answer({ task_id: "t-child-2" });
    await flush();
    expect(win.location.hash).toBe("#/agenda/task/t-next");
  });

  it("a feed read while typing keeps the focus and the caret in the reply field", async () => {
    const { root, handle } = setup({ id: "t-type", group: null, answers: [completedAnswer({ task_id: "t-type" })] });
    await flush();
    handle.actions.reply();
    const field = root.querySelector(".reply textarea")! as Any;
    field.value = "Half a sente";
    field.fire("input");
    field.focus();
    field.selectionStart = field.selectionEnd = 4;
    handle.changed(["t-type"]);
    handle.changed(["t-type"]);
    await flush();
    expect(doc.activeElement).toBe(root.querySelector(".reply textarea"));
    expect([field.selectionStart, field.selectionEnd]).toEqual([4, 4]);
  });
});

describe("focus after a redraw", () => {
  it("an act or a refetch puts the focus back on the same control, not on the page", async () => {
    const { root, handle } = setup();
    await flush();
    buttonNamed(root, "Move…").focus();
    handle.changed(["t-wait"]);
    await flush();
    expect(doc.activeElement).toBe(buttonNamed(root, "Move…"));
  });

  it("a full text read for an earlier answer is not drawn over a newer one", async () => {
    const second = waitingAnswer();
    second.sections = second.sections.map((x: Any) => (x.id === "prompt" ? { ...x, text: "A new prompt start" } : x));
    const { root, handle } = setup({ answers: [waitingAnswer(), second], fulls: { prompt: { text: "Translate docs/onboarding.md.\nall of it", more: null } } });
    await flush();
    buttonNamed(root, "Show all 38 lines").click();
    await flush();
    expect(root.querySelector("[data-section=prompt] .res")!.textContent).toBe("Translate docs/onboarding.md.\nall of it");
    handle.changed(null);
    await flush();
    expect(root.querySelector("[data-section=prompt] .res")!.textContent).toBe("A new prompt start");
  });

  it("a section the server could not read is its sentence, as text", async () => {
    const { root } = setup({ answers: [waitingAnswer({ sections: [{ id: "unreadable", title: "Prompt", text: "Tidegap could not read this part of the task. The rest of it is shown." }] })] });
    await flush();
    expect(texts(root.querySelector("[data-section=unreadable]")!)).toEqual(["Prompt", "Tidegap could not read this part of the task. The rest of it is shown."]);
  });
});

describe("attachments", () => {
  it("names and sizes as given; an expired file has its line and no act; Save reads the file with the token in a header", async () => {
    const fetch = vi.fn(async () => new Response(new Blob(["png"]), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    api.setToken("tok");
    const { root } = setup({ id: "t-done", group: null, answers: [completedAnswer()] });
    await flush();
    const rows = root.querySelectorAll(".att");
    expect(texts(rows[0]!)).toEqual(["chart.png", "PNG · 84 KB", "Open", "Save"]);
    expect(texts(rows[1]!)).toEqual(["old.pdf", "Expired: files are kept 7 days"]);
    expect(rows[1]!.querySelectorAll("button")).toHaveLength(0);
    buttonNamed(rows[0]!, "Save").click();
    await flush();
    const [path, init] = fetch.mock.calls[0] as Any;
    expect(path).toBe("/api/tasks/t-done/attachments/1");
    expect(init.headers.authorization).toBe("Bearer tok");
  });

  it("Save grey in a Mac window that cannot save, with the reason", () => {
    const section = {
      id: "attachments",
      title: "Attachments · 1",
      items: [{ name: "a.png", save_name: "a.png", size: "PNG · 1 KB", image: true, path: "/api/tasks/t/attachments/1", line: null, acts: [{ key: "open_file", label: "Open", state: ALLOWED }, { key: "save_file", label: "Save", state: { allowed: false, reason: "Saving works in the browser" } }] }],
    };
    const el = attachments.attachmentsSection(section, { refused: () => {}, offline: () => false });
    expect(texts(el)).toEqual(["Attachments · 1", "a.png", "PNG · 1 KB", "Open", "Save", "Saving works in the browser"]);
  });

  it("Open grey in the Mac window that saves, with the server's reason; a press opens nothing; Save stays", () => {
    const opened = vi.fn();
    vi.stubGlobal("open", opened);
    const reason = "Open works in a browser. Here, use Save.";
    const section = {
      id: "attachments",
      title: "Attachments · 1",
      items: [{ name: "a.png", save_name: "a.png", size: "PNG · 1 KB", image: true, path: "/api/tasks/t/attachments/1", line: null, acts: [{ key: "open_file", label: "Open", state: { allowed: false, reason } }, { key: "save_file", label: "Save", state: ALLOWED }] }],
    };
    const el = attachments.attachmentsSection(section, { refused: () => {}, offline: () => false });
    expect(texts(el)).toEqual(["Attachments · 1", "a.png", "PNG · 1 KB", "Open", reason, "Save"]);
    const open = buttonNamed(el, "Open");
    expect(open.getAttribute("aria-disabled") === "true" || open.hasAttribute("disabled")).toBe(true);
    open.click();
    expect(opened).not.toHaveBeenCalled();
    expect(buttonNamed(el, "Save").getAttribute("aria-disabled")).not.toBe("true");
    vi.unstubAllGlobals();
  });

  it("a download is saved under the server's save name, never the shown name with folder parts", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(["x"]), { status: 200 })));
    const made: Any[] = [];
    const created = vi.spyOn(doc, "createElement");
    const section = {
      id: "attachments",
      title: "Attachments · 1",
      items: [{ name: "../../x.csv", save_name: "_.._x.csv", size: "CSV · 1 B", image: false, path: "/api/tasks/t/attachments/1", line: null, acts: [{ key: "save_file", label: "Save", state: ALLOWED }] }],
    };
    vi.stubGlobal("URL", { createObjectURL: () => "blob:x", revokeObjectURL: () => {} });
    const el = attachments.attachmentsSection(section, { refused: () => {}, offline: () => false });
    buttonNamed(el, "Save").click();
    await flush();
    for (const r of created.mock.results) if ((r.value as Any)?.tagName === "a") made.push(r.value);
    expect(made.at(-1).getAttribute("download")).toBe("_.._x.csv");
    created.mockRestore();
  });
});

describe("the feed, folds and the states of a pane", () => {
  it("a change of another task reads nothing; of this task, once; the folds, the draft and the place stay", async () => {
    const { root, handle, gets } = setup();
    await flush();
    handle.changed(["t-other"]);
    await flush();
    expect(gets).toHaveLength(1);
    const history = root.querySelector("[data-section=history]")! as Any;
    history.open = true;
    history.fire("toggle");
    (root.querySelector(".pnb") as Any).scrollTop = 90;
    handle.changed(["t-wait"]);
    handle.changed(null);
    await flush();
    expect(gets).toHaveLength(3);
    expect(root.querySelector("[data-section=history]")!.hasAttribute("open")).toBe(true);
    expect((root.querySelector(".pnb") as Any).scrollTop).toBe(90);
    // The fold stays open in the next pane too (the session).
    const other = setup();
    await flush();
    expect(other.root.querySelector("[data-section=history]")!.hasAttribute("open")).toBe(true);
  });

  it("a task that is gone closes the pane with the server's sentence", async () => {
    const { handle, toasts } = setup({ answers: [waitingAnswer(), notFound()] });
    await flush();
    handle.changed(["t-wait"]);
    await flush();
    expect(toasts.at(-1).text).toBe("This task is not here.");
    expect(win.location.hash).toBe("#/agenda");
  });

  it("a task that is not here says so with the server's words and its way back", async () => {
    const { root } = setup({ id: "nope", answers: [notFound()] });
    await flush();
    expect(texts(root.querySelector(".pnb")!)).toEqual(["This task is not here.", NOT_HERE.line, "Back to the Agenda"]);
    buttonNamed(root, "Back to the Agenda").click();
    expect(win.location.hash).toBe("#/agenda");
  });

  it("a load that failed says nothing changed, with Retry and Close; Retry reads again", async () => {
    const { root, gets } = setup({ answers: [new Error("down"), waitingAnswer()] });
    await flush();
    expect(texts(root.querySelector(".pnb")!)).toEqual([WORDS.loading.failed.task, WORDS.loading.noAnswer, WORDS.loading.retry, WORDS.acts.close]);
    buttonNamed(root, WORDS.loading.retry).click();
    await flush();
    expect(root.querySelector("h2")!.textContent).toBe("Translate the guide <b>into Polish</b>");
    expect(gets[1]).toContain("open=1");
  });

  it("a running command's new lines wait under the server's button until pressed", async () => {
    const running = (lines: string[], seq: number, fresh: string | null) =>
      waitingAnswer({ status: "running", runner: "command", acts: [], sections: [{ id: "progress", title: "Progress", lines, new_lines: fresh, seq }] });
    const { root, handle, gets } = setup({ answers: [running(["a", "b"], 2, null), running(["a", "b", "c"], 3, "1 new line")] });
    await flush();
    handle.changed(["t-wait"]);
    await flush();
    expect(gets[1]).toContain("since=2");
    expect(texts(root.querySelector("[data-section=progress] .code")!)).toEqual(["a", "b"]);
    buttonNamed(root, "1 new line").click();
    expect(texts(root.querySelector("[data-section=progress] .code")!)).toEqual(["a", "b", "c"]);
  });

  it("the receipt's mark is the server's word and tone", async () => {
    const { root } = setup({ id: "t-done", group: null, answers: [completedAnswer()] });
    await flush();
    const mark = root.querySelector("[data-section=receipt] .rmk")!;
    expect(mark.textContent).toBe("signed ✓");
    expect(mark.classList.contains("ok")).toBe(true);
  });

  it("no word of its own before an answer: the loading block says the word list's words", () => {
    const { root } = setup({ answers: [new Promise(() => {})] });
    expect(root.querySelector(".pnb .skel .sr")!.textContent).toBe(WORDS.loading.loading);
    expect(BOOT_WORDS.copied).toBe("Copied.");
  });
});
