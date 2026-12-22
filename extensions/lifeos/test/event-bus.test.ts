import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  emitPiEvent,
  extractLastAssistantText,
  extractToolOutput,
  probePiEventBus,
  runOriginOf,
} from "../src/event-bus.ts";

describe("event-bus helpers", () => {
  test("run origin keeps native user versus custom wake provenance", () => {
    expect(runOriginOf({ messageType: "user" })).toEqual({ kind: "user" });
    expect(runOriginOf({ messageType: "custom", message: { customType: "followup", timestamp: 200 } }))
      .toEqual({ kind: "custom", customType: "followup", timestamp: 200 });
    expect(runOriginOf({ messageType: "custom", message: { customType: "followup" } })).toBeNull();
  });

  test("extractLastAssistantText reads the latest assistant text from pi branch entries", () => {
    const branch = [
      { type: "message", message: { role: "user", content: "hi" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "first" }] } },
      { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "ok" }] } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "secret" },
            { type: "text", text: "final answer\n🗣️ assistant: Done." },
          ],
        },
      },
    ];
    expect(extractLastAssistantText(branch)).toBe("final answer\n🗣️ assistant: Done.");
    expect(extractLastAssistantText([])).toBe("");
  });

  test("extractToolOutput extracts bounded text from tool results", () => {
    expect(extractToolOutput({ content: [{ type: "text", text: "hello" }] })).toBe("hello");
    expect(extractToolOutput({ content: [{ type: "text", text: "x".repeat(50) }] }, 10)).toBe("x".repeat(10));
    expect(extractToolOutput(null)).toBe("");
  });
});

describe("emitPiEvent and probePiEventBus", () => {
  let received: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const pathname = new URL(req.url).pathname;
      if (pathname === "/hooks/pi-events/health") {
        return Response.json({
          status: "ok",
          migratedObservers: ["EventLogger.hook.ts", "VoiceCompletion.hook.ts"],
          stats: { received: received.length, coalesced: 1 },
        });
      }
      if (pathname === "/hooks/pi-events") {
        received.push({ url: pathname, body: (await req.json()) as Record<string, unknown> });
        return Response.json({ accepted: true }, { status: 202 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  beforeEach(() => {
    received = [];
  });

  afterAll(() => {
    server.stop(true);
  });

  test("POSTs typed events to /hooks/pi-events and probes /hooks/pi-events/health", async () => {
    process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
    try {
      const ok = await emitPiEvent({
        type: "turn.settled",
        sessionId: "s1",
        cwd: "/tmp",
        lastAssistantMessage: "Done.\n🗣️ assistant: Ready.",
        voiceId: "assistant",
        aborted: false,
        runOrigin: { kind: "custom", customType: "followup", timestamp: 200 },
      });
      expect(ok).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0].body).toMatchObject({
        type: "turn.settled",
        sessionId: "s1",
        voiceId: "assistant",
        runOrigin: { kind: "custom", customType: "followup", timestamp: 200 },
      });

      const endOk = await emitPiEvent({
        type: "session.end",
        sessionId: "s1",
        cwd: "/tmp",
        transcriptPath: "/tmp/s1.jsonl",
      });
      expect(endOk).toBe(true);
      expect(received[1].body).toEqual({
        type: "session.end",
        sessionId: "s1",
        cwd: "/tmp",
        transcriptPath: "/tmp/s1.jsonl",
      });

      const health = await probePiEventBus();
      expect(health.ok).toBe(true);
      expect(health.detail).toContain("2 observers live");
    } finally {
      delete process.env.PULSE_URL;
    }
  });

  test("fails open without throwing when Pulse is unreachable", async () => {
    process.env.PULSE_URL = "http://127.0.0.1:1";
    try {
      expect(await emitPiEvent({ type: "session.start", sessionId: "s1" }, 300)).toBe(false);
      const health = await probePiEventBus(300);
      expect(health.ok).toBe(false);
    } finally {
      delete process.env.PULSE_URL;
    }
  });
});
