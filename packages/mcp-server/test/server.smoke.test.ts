import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SERVER = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "server.js");

/**
 * Smoke test: import the compiled server module to make sure it parses
 * cleanly and registers without throwing. We don't actually run the
 * stdio transport here — that needs an MCP client on the other end.
 *
 * Detailed protocol tests will land in v0.2 once we wire an in-process
 * MCP client for integration testing.
 */
describe("tidegap-mcp server smoke", () => {
  it("imports without throwing", async () => {
    // Importing has side effects (it calls main()); the side effects
    // include opening stdio, which we don't want in tests. So we
    // instead import the building blocks and verify wiring would work.
    const core = await import("@tidegap/core");
    expect(typeof core.Scheduler).toBe("function");
    expect(typeof core.electricityMapsFeed).toBe("function");
    expect(typeof core.mockGridFeed).toBe("function");
  });

  it("can instantiate a scheduler with a mock feed", async () => {
    const { Scheduler, mockGridFeed } = await import("@tidegap/core");
    const s = new Scheduler({ feed: mockGridFeed() });
    const record = s.enqueue(async () => "ok", {
      deadline: new Date(Date.now() + 60 * 60 * 1000),
    });
    expect(record.status).toBe("queued");
    s.shutdown();
  });

  it("the built server answers the handshake, schedules and cancels over stdio, and exits 0 when stdin closes", async () => {
    if (!existsSync(SERVER)) throw new Error(`build the MCP server first: ${SERVER} is missing`);
    const home = mkdtempSync(join(tmpdir(), "tidegap-mcp-smoke-"));
    try {
      const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (b: Buffer) => (stdout += b.toString()));
      child.stderr.on("data", (b: Buffer) => (stderr += b.toString()));
      const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
      const replies = async (n: number) => {
        const deadline = Date.now() + 15_000;
        while (stdout.split("\n").filter(Boolean).length < n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
        return stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: number; result: Record<string, unknown> });
      };
      const send = (msg: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
      send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
      await replies(1);
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/list" });
      const deadline = new Date(Date.now() + 6 * 3_600_000).toISOString();
      send({ id: 3, method: "tools/call", params: { name: "schedule_task", arguments: { prompt: "smoke", deadline, region: "DE" } } });
      await replies(3);
      send({ id: 4, method: "tools/call", params: { name: "cancel_all", arguments: {} } });
      const [init, list, scheduled, cancelled] = await replies(4);
      child.stdin.end();
      expect(await exited).toBe(0);
      expect(init!.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "tidegap" } });
      expect((list!.result.tools as unknown[]).length).toBeGreaterThan(10);
      const textOf = (r: { result: Record<string, unknown> }) => (r.result.content as Array<{ text: string }>)[0]!.text;
      expect(textOf(scheduled!).split("\n").at(-1)).toBe("Tasks will not run: no tick daemon. Run `tidegap install`.");
      expect(textOf(cancelled!)).toBe("Cancelled 1 of 1 queued or scheduled tasks.");
      expect(stderr).toContain(`[tidegap-mcp] ready (stdio, v`);
      expect(stderr).toContain(`db=${join(home, ".tidegap", "queue.db")}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
