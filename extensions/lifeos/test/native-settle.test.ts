import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createLifeos } from "../index.ts";
import { NATIVE_STOP_ACTIVE_KEY, SETTLE_GATE_MESSAGE_TYPE } from "../src/settle-gates.ts";

type Handler = (event: any, ctx: any) => any;

const requests: any[] = [];
const settledEvents: any[] = [];
let responseIndex = 0;
const responses = [
  { ok: true, decision: "block", reason: "Fix the final reply", gate: "StopGates", totalMs: 1 },
  { ok: true, decision: "allow", notes: ["Advisory gate note"], totalMs: 1 },
  { ok: true, decision: "allow", totalMs: 1 },
];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname === "/hooks/pi-events") {
      settledEvents.push(await req.json());
      return Response.json({ accepted: true }, { status: 202 });
    }
    if (new URL(req.url).pathname !== "/hooks/pi-settle") return new Response("not found", { status: 404 });
    requests.push(await req.json());
    return Response.json(responses[responseIndex++] ?? responses.at(-1));
  },
});

afterAll(() => server.stop(true));
beforeEach(() => {
  requests.length = 0;
  settledEvents.length = 0;
  responseIndex = 0;
});

describe("native LifeOS settle ownership", () => {
  test("custom wake origin survives from before_agent_start to settled event", async () => {
    const handlers: Record<string, Handler> = {};
    await createLifeos({
      on(name: string, handler: Handler) { handlers[name] = handler; },
      registerTool() {}, registerCommand() {}, registerShortcut() {}, events: { on() {} },
    } as never, "/missing-lifeos", "/tmp/native-settle-agent");
    const ctx = {
      cwd: "/tmp", hasUI: false, ui: { notify() {} }, abort() {},
      sessionManager: {
        getSessionId: () => "wake-s1",
        getBranch: () => [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }],
      },
    };
    const previousUrl = process.env.PULSE_URL;
    process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
    try {
      responseIndex = 2;
      await handlers.before_agent_start!({ messageType: "custom", message: { customType: "followup", content: "wake", timestamp: 200 } }, ctx);
      await handlers.agent_before_settle!({ outcome: "completed", entries: [], context: { contextMessages: [
        { role: "custom", customType: "followup", content: "wake", timestamp: 200 },
        { role: "assistant", content: [{ type: "text", text: "done" }] },
      ] } }, ctx);
      await handlers.agent_settled!({ aborted: false }, ctx);
      await Bun.sleep(50);
      expect(settledEvents).toMatchObject([{ type: "turn.settled", runOrigin: { kind: "custom", customType: "followup", timestamp: 200 } }]);
    } finally {
      if (previousUrl === undefined) delete process.env.PULSE_URL;
      else process.env.PULSE_URL = previousUrl;
    }
  });

  test("ISC-15 a provider error cannot settle the prior answer", async () => {
    const handlers: Record<string, Handler> = {};
    await createLifeos({
      on(name: string, handler: Handler) { handlers[name] = handler; },
      registerTool() {}, registerCommand() {}, registerShortcut() {}, events: { on() {} },
    } as never, "/missing-lifeos", "/tmp/native-settle-agent");
    const branch = [{ type: "message", message: {
      role: "assistant", content: [{ type: "text", text: "prior answer" }],
    } }];
    const ctx = {
      cwd: "/tmp", hasUI: false, ui: { notify() {} }, abort() {},
      sessionManager: {
        getSessionId: () => "provider-error-s1",
        getBranch: () => branch,
      },
    };
    const priorUrl = process.env.PULSE_URL;
    const priorResponseIndex = responseIndex;
    process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
    settledEvents.length = 0;
    try {
      await handlers.agent_before_settle!({ outcome: "error", entries: [], context: { contextMessages: [] } }, ctx);
      await handlers.agent_settled!({ aborted: false }, ctx);
      await Bun.sleep(50);
      expect(settledEvents).toEqual([]);
      responseIndex = 2;
      branch.push({ type: "message", message: {
        role: "assistant", content: [{ type: "text", text: "new answer" }],
      } });
      await handlers.agent_before_settle!({ outcome: "completed", entries: [], context: { contextMessages: branch.map((e) => e.message) } }, ctx);
      await handlers.agent_settled!({ aborted: false }, ctx);
      await Bun.sleep(50);
      expect(settledEvents).toMatchObject([{ type: "turn.settled", lastAssistantMessage: "new answer" }]);
      await handlers.agent_settled!({ aborted: false }, ctx);
      await Bun.sleep(50);
      expect(settledEvents).toHaveLength(1);
    } finally {
      responseIndex = priorResponseIndex;
      if (priorUrl === undefined) delete process.env.PULSE_URL;
      else process.env.PULSE_URL = priorUrl;
    }
  });

  test("block continues once, recovery carries stop_hook_active, allow settles, and outage aborts", async () => {
    const handlers: Record<string, Handler> = {};
    const api = {
      on(name: string, handler: Handler) { handlers[name] = handler; },
      registerTool() {},
      registerCommand() {},
      registerShortcut() {},
      events: { on() {} },
    };
    await createLifeos(api as never, "/missing-lifeos", "/tmp/native-settle-agent");
    let aborts = 0;
    const notices: string[] = [];
    const ctx = {
      cwd: "/tmp",
      hasUI: true,
      abort() { aborts++; },
      ui: { notify(message: string) { notices.push(message); } },
      sessionManager: {
        getSessionId: () => "native-settle-session",
        getBranch: () => [],
      },
    };
    const event = (text: string) => ({
      outcome: "completed",
      entries: [],
      context: { contextMessages: [
        { role: "user", content: "request" },
        { role: "assistant", content: [{ type: "text", text }] },
      ] },
    });

    const priorUrl = process.env.PULSE_URL;
    process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
    try {
      const blocked = await handlers.agent_before_settle!(event("first answer"), ctx);
      expect(blocked).toMatchObject({
        continue: true,
        entries: [{ customType: SETTLE_GATE_MESSAGE_TYPE, content: "Fix the final reply", display: false }],
      });
      expect(requests[0]).toMatchObject({ lastAssistantMessage: "first answer", stopHookActive: false });
      expect((globalThis as any)[NATIVE_STOP_ACTIVE_KEY]).toBe(true);

      expect(await handlers.agent_before_settle!(event("repaired answer"), ctx)).toBeUndefined();
      expect(requests[1]).toMatchObject({ lastAssistantMessage: "repaired answer", stopHookActive: true });
      expect(aborts).toBe(0);
      expect(notices).toContain("Advisory gate note");

      await handlers.agent_settled!({ aborted: true }, ctx);
      expect((globalThis as any)[NATIVE_STOP_ACTIVE_KEY]).toBe(false);
      expect(await handlers.agent_before_settle!(event("next turn"), ctx)).toBeUndefined();
      expect(requests[2]).toMatchObject({ lastAssistantMessage: "next turn", stopHookActive: false });

      process.env.PULSE_URL = "http://127.0.0.1:1";
      expect(await handlers.agent_before_settle!(event("outage"), ctx)).toBeUndefined();
      expect(aborts).toBe(1);
      expect(notices.some((n) => n.includes("settle gates unavailable"))).toBe(true);
    } finally {
      if (priorUrl === undefined) delete process.env.PULSE_URL;
      else process.env.PULSE_URL = priorUrl;
      (globalThis as any)[NATIVE_STOP_ACTIVE_KEY] = false;
    }
  });
});
