import { afterAll, describe, expect, test } from "bun:test";
import {
  evaluateSettleGates,
  lastAssistantMessageText,
  probePiSettle,
} from "../src/settle-gates.ts";

describe("lastAssistantMessageText", () => {
  test("extracts latest assistant text from pi contextMessages", () => {
    expect(
      lastAssistantMessageText([
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "internal" },
            { type: "text", text: "Done.\n🗣️ assistant: Shipped." },
          ],
        },
      ]),
    ).toBe("Done.\n🗣️ assistant: Shipped.");
    expect(lastAssistantMessageText([{ role: "user", content: "only user" }])).toBe("");
  });
});

describe("evaluateSettleGates and probePiSettle", () => {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const pathname = new URL(req.url).pathname;
      if (pathname === "/hooks/pi-settle/health") {
        return Response.json({
          status: "ok",
          nativeDispatchGates: ["StopGates.hook.ts", "ForYouGate.hook.ts"],
          stats: { allowed: 4, blocked: 1, lastTotalMs: 6.2 },
        });
      }
      if (pathname === "/hooks/pi-settle") {
        const body = (await req.json()) as { lastAssistantMessage?: string };
        if (body.lastAssistantMessage?.includes("BLOCK")) {
          return Response.json({
            ok: true,
            decision: "block",
            gate: "StopGates",
            reason: "Missing closer line",
            totalMs: 4.1,
          });
        }
        return Response.json({ ok: true, decision: "allow", totalMs: 2.0 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  afterAll(() => {
    server.stop(true);
  });

  test("returns block and allow verdicts and probes health", async () => {
    process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
    try {
      const blocked = await evaluateSettleGates({
        sessionId: "s1",
        lastAssistantMessage: "BLOCK me",
        messages: [],
      });
      expect(blocked).toMatchObject({ decision: "block", gate: "StopGates", reason: "Missing closer line" });

      const allowed = await evaluateSettleGates({
        sessionId: "s1",
        lastAssistantMessage: "Clean.\n🗣️ assistant: Done.",
        messages: [],
      });
      expect(allowed).toMatchObject({ decision: "allow" });

      const health = await probePiSettle();
      expect(health.ok).toBe(true);
      expect(health.detail).toContain("2 native settle gates live");
    } finally {
      delete process.env.PULSE_URL;
    }
  });

  test("fails open when Pulse is unreachable", async () => {
    process.env.PULSE_URL = "http://127.0.0.1:1";
    try {
      expect(
        await evaluateSettleGates({ sessionId: "s1", lastAssistantMessage: "hi", messages: [] }, 300),
      ).toBeNull();
      expect((await probePiSettle(300)).ok).toBe(false);
    } finally {
      delete process.env.PULSE_URL;
    }
  });
});
