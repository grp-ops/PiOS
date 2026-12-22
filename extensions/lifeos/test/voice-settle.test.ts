import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";

const { createLifeos } = await import("../index.ts");

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
const handlers: Record<string, Handler> = {};
const sent: Array<Record<string, unknown>> = [];

const api = {
  getSessionName: () => undefined,
  setSessionName: () => {},
  on: (name: string, h: Handler) => { handlers[name] = h; },
  registerTool: () => {},
  registerCommand: () => {},
  registerShortcut: () => {},
  getCommands: () => [],
  events: { on: () => {}, emit: () => {} },
} as never;

const ctx = {
  cwd: "/tmp",
  hasUI: false,
  isIdle: () => true,
  sessionManager: {
    getSessionId: () => "settle-test",
    getSessionFile: () => undefined,
    getBranch: () => [{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Final answer text." }] } }],
  },
  ui: { notify() {}, setStatus() {}, setWidget() {} },
} as never;

test("a clean settle emits turn.settled with the final assistant text", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init: { body?: string } | undefined) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (String(url).includes("/hooks/pi-settle")) return Response.json({ ok: true, decision: "allow" });
    sent.push(body as Record<string, unknown>);
    return Response.json({ ok: true });
  }) as typeof fetch;
  try {
    await createLifeos(api, join(homedir(), ".claude"), "/tmp/agent-dir");
    expect(handlers.agent_before_settle).toBeDefined();
    expect(handlers.agent_settled).toBeDefined();
    await handlers.agent_before_settle!(
      { outcome: "completed", context: { contextMessages: [{ role: "assistant", content: [{ type: "text", text: "Final answer text." }] }] } },
      ctx,
    );
    await handlers.agent_settled!({ aborted: false }, ctx);
    const settled = sent.find((e) => e.type === "turn.settled");
    expect(settled).toBeDefined();
    expect(settled!.lastAssistantMessage).toBe("Final answer text.");
    expect(settled!.sessionId).toBe("settle-test");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
