import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { currentSession, type SessionSources } from "../src/handoff/session.js";
import { hookDelivery, readCapture, type CapturedSession } from "../src/session/index.js";

const S = "5e55a0b1-2222-4333-8444-955566667777";
const OTHER = "77aa0b1c-3333-4444-8555-a66677778888";

describe("hookDelivery: did the plugin's hooks run in this session", () => {
  it("is on only when the capture names the session and the environment agrees or is absent", () => {
    expect(hookDelivery(S, 1, { sessionId: S, pid: 1 }, undefined)).toBe("on");
    expect(hookDelivery(S, 1, { sessionId: S, pid: 1 }, S)).toBe("on");
  });

  it("is off with no capture or a capture of another session, and unsure when the environment names another session", () => {
    expect(hookDelivery(S, 1, undefined, S)).toBe("off");
    expect(hookDelivery(S, 1, { sessionId: OTHER, pid: 1 }, S)).toBe("off");
    expect(hookDelivery(S, 1, { sessionId: S, pid: 1 }, OTHER)).toBe("unsure");
  });

  it("is unsure when the session's claude process was not found: its hook could not write a capture either", () => {
    expect(hookDelivery(S, undefined, undefined, S)).toBe("unsure");
    expect(hookDelivery(S, undefined, { sessionId: S, pid: 1 }, S)).toBe("unsure");
  });
});

/** Sources for a session whose claude process is pid 42, with an optional capture and environment id. */
function inside(capture: string | undefined, env: string | undefined): SessionSources {
  const captured: CapturedSession | undefined = capture ? { sessionId: capture, pid: 42, projectDir: "/work/app", transcriptPath: "/t/x.jsonl" } : undefined;
  return { claudePid: () => 42, readCapture: () => captured, envSessionId: () => env, envProjectDir: () => "/work/env" };
}

describe("currentSession: the environment first, the capture as fallback", () => {
  // #397 known case 2: `/clear` with the hooks off leaves the capture of the old session.
  it("after /clear binds to the environment's new id, and reads off when the capture names the old one", () => {
    expect(currentSession(inside(OTHER, S))).toEqual({ sessionId: S, origin: { agent: "claude-code", via: "env" }, cwd: "/work/env", hooks: "off" });
    expect(currentSession(inside(undefined, S))).toMatchObject({ sessionId: S, hooks: "off" });
  });

  it("reads on when the environment and the capture agree, with the capture's folder and transcript", () => {
    expect(currentSession(inside(S, S))).toEqual({
      sessionId: S,
      origin: { agent: "claude-code", via: "hook", transcriptPath: "/t/x.jsonl" },
      cwd: "/work/app",
      hooks: "on",
    });
  });

  it("falls back to the capture when the environment id is absent or invalid", () => {
    for (const env of [undefined, "", "short", "has space-0000", "x".repeat(129), "../../etc/passwd"]) {
      expect(currentSession(inside(S, env))).toMatchObject({ sessionId: S, origin: { via: "hook" }, hooks: "on" });
    }
    expect(currentSession(inside(undefined, "bad id"))).toBeUndefined();
  });

  // #397 known case 1: a stale capture of a reused pid no longer names the session.
  it("ignores a capture written before its claude process started", () => {
    const dir = mkdtempSync(join(tmpdir(), "tidegap-identity-"));
    try {
      writeFileSync(
        join(dir, "claude-42.json"),
        JSON.stringify({ v: 1, pid: 42, session_id: OTHER, project_dir: "", written_at: "2026-12-01T10:00:00Z", hook: { session_id: OTHER } }),
      );
      const at = (startedAt: string): SessionSources => ({
        claudePid: () => 42,
        readCapture: (pid) => readCapture(pid, dir, () => Date.parse(startedAt)),
        envSessionId: () => undefined,
      });
      expect(currentSession(at("2026-12-17T09:00:00Z"))).toBeUndefined();
      expect(currentSession({ ...at("2026-12-17T09:00:00Z"), envSessionId: () => S })).toMatchObject({ sessionId: S, hooks: "off" });
      expect(currentSession(at("2026-12-01T09:59:59Z"))).toMatchObject({ sessionId: OTHER, hooks: "on" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
