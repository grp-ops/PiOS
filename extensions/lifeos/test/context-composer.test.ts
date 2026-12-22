import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  buildContextMessage,
  fetchPiContext,
  fetchSubagentRules,
  hoistLifeosContext,
  LIFEOS_CONTEXT_TYPE,
  probePiContext,
  probePiPrompt,
} from "../src/context-composer.ts";

describe("context-composer helpers", () => {
  test("buildContextMessage joins non-empty blocks and preserves source names", () => {
    const built = buildContextMessage([
      { source: "DriftReminder", text: "FORMAT CONTRACT" },
      { source: "Empty", text: "   " },
      { source: "TimeContext", text: "<time-now>10:00</time-now>" },
    ]);
    expect(built).toEqual({
      content: "FORMAT CONTRACT\n\n<time-now>10:00</time-now>",
      sources: ["DriftReminder", "TimeContext"],
    });
    expect(buildContextMessage([])).toBeNull();
  });

  test("hoistLifeosContext places lifeos-context before the user prompt it accompanied", () => {
    const user = { role: "user", content: "hello" };
    const ctx = { role: "custom", customType: LIFEOS_CONTEXT_TYPE, content: "FORMAT CONTRACT" };
    const assistant = { role: "assistant", content: "hi" };
    const input = [assistant, user, ctx];
    const ordered = hoistLifeosContext(input);
    expect(ordered).toEqual([assistant, ctx, user]);

    const alreadyOrdered = [assistant, ctx, user];
    expect(hoistLifeosContext(alreadyOrdered)).toBe(alreadyOrdered);
  });
});

describe("fetchPiContext and probePiContext", () => {
  let lastReq: Record<string, unknown> | null = null;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const pathname = new URL(req.url).pathname;
      if (pathname === "/hooks/pi-context/health") {
        return Response.json({
          status: "ok",
          migratedContextHooks: ["TimeContext.hook.ts", "MemoryTurnStart.hook.ts"],
          stats: { requests: 3, lastTotalMs: 7.4 },
        });
      }
      if (pathname === "/hooks/pi-prompt/health") {
        return Response.json({
          status: "ok",
          migratedPromptHooks: ["PromptProcessing", "TurnRecord"],
          stats: { requests: 4, lastTotalMs: 2.1 },
        });
      }
      if (pathname === "/hooks/pi-context") {
        lastReq = (await req.json()) as Record<string, unknown>;
        return Response.json({
          ok: true,
          phase: lastReq.phase,
          sessionTitle: "Pi Context Work",
          blocks: [{ source: "TimeContext", text: "<time-now>10:00</time-now>" }],
          errors: [],
          timingsMs: { TimeContext: 1.2 },
          totalMs: 1.5,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  beforeEach(() => {
    lastReq = null;
  });

  afterAll(() => {
    server.stop(true);
  });

  test("fetches composed prompt context and probes health", async () => {
    process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
    try {
      const res = await fetchPiContext({
        phase: "prompt",
        sessionId: "s1",
        cwd: "/tmp",
        prompt: "keep climbing",
        model: "gemini",
      });
      expect(res?.ok).toBe(true);
      expect(res?.sessionTitle).toBe("Pi Context Work");
      expect(res?.blocks).toEqual([{ source: "TimeContext", text: "<time-now>10:00</time-now>" }]);
      expect(lastReq).toMatchObject({ phase: "prompt", sessionId: "s1", prompt: "keep climbing" });

      const health = await probePiContext();
      expect(health.ok).toBe(true);
      expect(health.detail).toContain("2 composers live");

      const promptHealth = await probePiPrompt();
      expect(promptHealth.ok).toBe(true);
      expect(promptHealth.detail).toContain("2 prompt hooks live");

      const rules = await fetchSubagentRules("s1", "/tmp");
      expect(rules).toBe("<time-now>10:00</time-now>");
      expect(lastReq).toMatchObject({ phase: "subagent_start", sessionId: "s1", cwd: "/tmp" });
    } finally {
      delete process.env.PULSE_URL;
    }
  });

  test("returns null and fails open when Pulse is unreachable", async () => {
    process.env.PULSE_URL = "http://127.0.0.1:1";
    try {
      expect(await fetchPiContext({ phase: "prompt", sessionId: "s1", prompt: "hi" }, 300)).toBeNull();
      expect(await fetchSubagentRules("s1", "/tmp", 300)).toBeNull();
      expect((await probePiContext(300)).ok).toBe(false);
      expect((await probePiPrompt(300)).ok).toBe(false);
    } finally {
      delete process.env.PULSE_URL;
    }
  });
});
