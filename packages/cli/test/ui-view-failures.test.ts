/**
 * Failure sentences (redesign U19): one stored error per class, in the
 * shapes today's runners write (values invented), gives its plain sentence
 * and what helps; an unknown error says only its own first line.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import Anthropic from "@anthropic-ai/sdk";
import { AnthropicAdapter, finalFailureError, GeminiAdapter, OllamaAdapter, OpenAIAdapter, type TaskEvent } from "@tidegap/core";
import OpenAI from "openai";
import { describe, expect, it } from "vitest";

import { ClaudeCodeAdapter } from "../src/providers/claude-code.js";
import { attemptsOf, classifyFailure, failureSentence } from "../src/ui/views/failures.js";
import { Formatter, machine } from "../src/ui/views/words.js";

const T0 = Date.parse("2026-12-05T11:40:00+01:00");
const fmt = new Formatter("Europe/Paris", new Date(T0));
const where = machine();

describe("classifyFailure", () => {
  it("rate limit: the provider's 429, as each SDK words it", () => {
    for (const error of [
      '429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit"}}',
      "429 Rate limit reached for gpt-4o in organization org-invented on requests per min (RPM): Limit 3, Used 3.",
      "Gemini API 429: RESOURCE_EXHAUSTED",
    ]) {
      const f = classifyFailure(error, error.startsWith("Gemini") ? "gemini" : error.includes("gpt") ? "openai" : "anthropic", true);
      expect(f.kind).toBe("rate_limit");
      expect(f.help).toBe("This limit clears in a minute or two. Retry runs the task within 5 minutes.");
    }
    expect(classifyFailure("429 Too Many Requests", "openai").sentence).toBe("OpenAI refused the request: too many requests this minute.");
    // Without Retry open, the help does not name it.
    expect(classifyFailure("429 Too Many Requests", "openai", false).help).toBe("This limit clears in a minute or two.");
  });

  it("not signed in: Claude Code's login refusal, with the way to sign in", () => {
    const f = classifyFailure("claude-code: Not logged in · Please run /login; run `claude` once as this user and complete /login", "claude-code");
    expect(f).toMatchObject({ kind: "not_signed_in", sentence: `Claude Code is not signed in on this ${where}.`, copy: { value: "claude" } });
    expect(f.help).toBe("Sign in once in a terminal; the next run then works.");
    expect(classifyFailure("claude-code: Not logged in · Please run /login; run `claude` once as this user and complete /login", "claude-code", true).help).toBe(
      "Sign in once in a terminal, then Retry.",
    );
  });

  it("exit code: the code and the command's last line, cut", () => {
    const tail = `line one\n${"x".repeat(500)}`;
    const f = classifyFailure(`command exited with code 2; stderr: ${tail}`, "command");
    expect(f.kind).toBe("exit_code");
    expect(f.sentence).toBe("The command stopped with exit code 2.");
    expect(f.help!.startsWith("Its last line: “xxx")).toBe(true);
    expect(f.help!.length).toBeLessThan(220);
    expect(f.help!.endsWith("…”")).toBe(true);
    expect(classifyFailure("command exited with code 127 (command not found under the daemon's PATH; use an absolute path)", "command").sentence).toBe(
      "The command was not found (exit code 127).",
    );
    expect(classifyFailure("command stopped by signal SIGKILL", "command").sentence).toBe("The command was stopped by the signal SIGKILL.");
  });

  it("time limit: a command's and a provider's", () => {
    expect(classifyFailure("stopped: command time limit 30m; stderr: still working", "command").sentence).toBe("The command ran past its time limit of 30 min.");
    expect(classifyFailure("stopped: command time limit 1h30m", "command").sentence).toBe("The command ran past its time limit of 90 min.");
    expect(classifyFailure("anthropic: timed out after 600s", "anthropic").sentence).toBe("Anthropic did not answer within the time limit of 10 min.");
  });

  it("provider down: a 5xx or no connection", () => {
    expect(classifyFailure('529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', "anthropic", true)).toMatchObject({
      kind: "provider_down",
      sentence: "Anthropic had a problem on its side (error 529).",
      help: "This is not your task's fault; it often clears within minutes. Retry runs the task within 5 minutes.",
    });
    expect(classifyFailure("Ollama API 503: model loading", "ollama").sentence).toBe("Ollama had a problem on its side (error 503).");
    expect(classifyFailure("fetch failed", "gemini").sentence).toBe("Gemini could not be reached.");
  });

  it("batch lost and key missing", () => {
    expect(classifyFailure("batch lost: the provider did not answer for msgbatch_invented; check the provider's batch list", "anthropic").kind).toBe("batch_lost");
    expect(classifyFailure("AnthropicAdapter: no API key. Set ANTHROPIC_API_KEY or pass { apiKey } to the constructor.", "anthropic").sentence).toBe(
      `There is no Anthropic key on this ${where}.`,
    );
  });

  it("a task's own words never pick the cause: only the place each runner writes counts", () => {
    // A command whose stderr mentions a key or a login is still a command's exit.
    expect(classifyFailure("command exited with code 2; stderr: error: no API key set", "command").kind).toBe("exit_code");
    expect(classifyFailure("command exited with code 1; stderr: 429 Too Many Requests", "command").kind).toBe("exit_code");
    // Claude Code: "/login" in later output is not the runner's logged-out refusal.
    expect(classifyFailure("claude-code: timed out after 600s; cwd /tmp/x\nstderr: please /login", "claude-code").kind).toBe("time_limit");
    expect(classifyFailure("claude-code: Not logged in", "claude-code").kind).toBe("unknown");
    // A number inside the message is no HTTP status.
    expect(classifyFailure("Gemini API 400: prompt has 512 tokens", "gemini").kind).toBe("unknown");
    expect(classifyFailure("400 invalid value 'gpt-500'", "openai").kind).toBe("unknown");
    expect(classifyFailure("claude-code: Overloaded (API status 529)", "claude-code").sentence).toBe("Claude Code had a problem on its side (error 529).");
    // A key named only in the answer's text is no missing key.
    expect(classifyFailure("400 the model said: AnthropicAdapter: no API key", "anthropic").kind).toBe("unknown");
    // Bidirectional overrides and line separators never reach a sentence.
    expect(classifyFailure("boom \u202Eevil\u2028next", "anthropic").sentence).toBe("boom evil next");
  });

  it("unknown: the error's own first line, nothing after it", () => {
    const f = classifyFailure("TypeError: Cannot read properties of undefined (reading 'x')\n    at run (/somewhere/file.js:1:1)", "anthropic");
    expect(f.kind).toBe("unknown");
    expect(f.sentence).toBe("TypeError: Cannot read properties of undefined (reading 'x')");
    expect(f.help).toBeNull();
    expect(failureSentence(undefined, "anthropic")).toBe("It stopped without an error message.");
    // The core's attempt count on a final failure is not part of the sentence.
    expect(classifyFailure("429 Too Many Requests (after 2 attempts)", "openai").sentence).toBe("OpenAI refused the request: too many requests this minute.");
  });
});

/** What the scheduler stores of a run that threw: the error's message, with the attempt count on a final failure (`failRun`). */
async function stored(run: Promise<unknown>, attempts = 2): Promise<string> {
  try {
    await run;
  } catch (err) {
    return finalFailureError(err instanceof Error ? err.message : String(err), attempts);
  }
  throw new Error("expected the run to fail");
}

/** A fetch that answers every request with `status` and `body` (JSON), as a provider's API does. */
const answering = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("classifyFailure on what each runner really stores", () => {
  it("Anthropic, through its SDK: 429 is the rate limit, 529 the provider's problem", async () => {
    const run = (status: number, body: unknown) =>
      new AnthropicAdapter({ client: new Anthropic({ apiKey: "invented", maxRetries: 0, fetch: answering(status, body) }) }).dispatch("claude-sonnet-4-5", "hi");
    const limit = await stored(run(429, { type: "error", error: { type: "rate_limit_error", message: "Number of request tokens has exceeded your per-minute rate limit." } }));
    expect(classifyFailure(limit, "anthropic", true)).toMatchObject({ kind: "rate_limit", sentence: "Anthropic refused the request: too many requests this minute." });
    const down = await stored(run(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
    expect(classifyFailure(down, "anthropic").sentence).toBe("Anthropic had a problem on its side (error 529).");
  });

  it("OpenAI, through its SDK: 429 is the rate limit, 503 the provider's problem", async () => {
    const run = (status: number, body: unknown) => new OpenAIAdapter({ client: new OpenAI({ apiKey: "invented", maxRetries: 0, fetch: answering(status, body) }) }).dispatch("gpt-5-mini", "hi");
    const limit = await stored(run(429, { error: { message: "Rate limit reached for gpt-5-mini on requests per min (RPM): Limit 3, Used 3.", type: "requests", code: "rate_limit_exceeded" } }));
    expect(classifyFailure(limit, "openai", true)).toMatchObject({
      kind: "rate_limit",
      sentence: "OpenAI refused the request: too many requests this minute.",
      help: "This limit clears in a minute or two. Retry runs the task within 5 minutes.",
    });
    const down = await stored(run(503, { error: { message: "The server is overloaded." } }));
    expect(classifyFailure(down, "openai").kind).toBe("provider_down");
  });

  it("Gemini and Ollama, through their adapters", async () => {
    const reply = (status: number, text: string) => async () => ({ ok: false, status, json: async () => ({}), text: async () => text });
    const gemini = await stored(new GeminiAdapter({ apiKey: "invented", fetchImpl: reply(429, "RESOURCE_EXHAUSTED") as never }).dispatch("gemini-2.5-flash", "hi"));
    expect(classifyFailure(gemini, "gemini").kind).toBe("rate_limit");
    const ollama = await stored(new OllamaAdapter({ fetchImpl: reply(503, "model loading") as never }).dispatch("llama3", "hi"));
    expect(classifyFailure(ollama, "ollama").kind).toBe("provider_down");
  });

  it("Claude Code, logged out: the sign-in sentence with its fix", async () => {
    const root = mkdtempSync(join(tmpdir(), "tidegap-failures-cc-"));
    try {
      const fake = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-claude", "claude");
      const adapter = new ClaudeCodeAdapter({ binaryPath: fake, env: { PATH: "/usr/bin:/bin", FAKE_CLAUDE_MODE: "logged-out", FAKE_CLAUDE_LOG: join(root, "log") }, scratchRoot: root });
      const error = await stored(adapter.dispatch("default", "hi"), 1);
      expect(classifyFailure(error, "claude-code")).toMatchObject({ kind: "not_signed_in", copy: { value: "claude" } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a made-up prefix is not a runner's shape: it falls back to its own first line", () => {
    // The old seed's line: no runner writes "provider error: …", so the view cannot (and must not) read a status from it.
    expect(classifyFailure("provider error: 429 rate_limit_error — too many", "openai").kind).toBe("unknown");
  });
});

describe("attemptsOf", () => {
  const ev = (id: number, at: number, kind: TaskEvent["kind"], details: Record<string, unknown> = {}): TaskEvent => ({
    id,
    taskId: "t",
    at: new Date(at).toISOString(),
    kind,
    actor: "tick",
    details,
  });

  it("two tries, 30 minutes apart, then the final failure", () => {
    const events = [
      ev(1, T0 - 3 * 3_600_000, "created"),
      ev(2, T0 - 2 * 3_600_000, "attempt_failed", { attempt: 1, failure_class: "transient", error: "429 Too Many Requests", retry_at: new Date(T0 - 90 * 60_000).toISOString() }),
      ev(3, T0 - 90 * 60_000, "failed", { attempts: 2, failure_class: "transient" }),
    ];
    const a = attemptsOf(events, "openai", fmt, { nextTry: null, finalError: "429 Too Many Requests (after 2 attempts)" });
    expect(a.lines).toEqual(["Attempt 1 · 09:40 · too many requests (temporary)", "Attempt 2 · 10:10 · too many requests (temporary)"]);
    expect(a.tried).toBe("Tidegap tried twice, 30 minutes apart.");
    expect(a.count).toBe(2);
  });

  it("a retry by hand starts a new count; a waiting retry shows its next try", () => {
    const events = [
      ev(1, T0 - 5 * 3_600_000, "created"),
      ev(2, T0 - 4 * 3_600_000, "failed", { attempts: 1, failure_class: "permanent" }),
      ev(3, T0 - 3 * 3_600_000, "rescheduled", { reason: "retry" }),
      ev(4, T0 - 2 * 3_600_000, "attempt_failed", { attempt: 1, failure_class: "transient", error: "fetch failed" }),
    ];
    const a = attemptsOf(events, "gemini", fmt, { nextTry: new Date(T0 + 3_600_000).toISOString() });
    expect(a.lines).toEqual(["Attempt 1 · 09:40 · the provider could not be reached (temporary)", "Attempt 2 · 12:40 · waits to run"]);
    expect(a.tried).toBeNull();
  });
});
