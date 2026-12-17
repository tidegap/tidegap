import { describe, expect, it } from "vitest";
import { hookDelivery } from "../src/session/index.js";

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
