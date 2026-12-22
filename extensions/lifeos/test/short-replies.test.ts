import { afterAll, describe, expect, test } from "bun:test";
import { createLifeos } from "../index.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { precedingAssistantText, trustedShortReplyInput } from "../src/context-composer.ts";

const assistant = (text: string, stopReason = "stop") => ({ role: "assistant", content: [{ type: "text", text }], stopReason });
const requests: Record<string, unknown>[] = [];
const prompts: Record<string, unknown>[] = [];
const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/hooks/pi-prompt") {
      prompts.push(await request.json() as Record<string, unknown>);
      return new Response("ok");
    }
    if (path !== "/hooks/pi-context") return new Response("not found", { status: 404 });
    const data = await request.json() as Record<string, unknown>;
    requests.push(data);
    return Response.json({ ok: true, phase: "prompt", blocks: [], errors: [], timingsMs: {}, totalMs: 1 });
  },
});
afterAll(() => server.stop(true));
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });

describe("pi short reply session provenance", () => {
  test("reads the latest complete assistant reply on the active projection", () => {
    const messages = [user("old"), assistant("❓ OPEN:\n1. Old offer?"), user("new"), assistant("❓ OPEN:\n1. New offer?")];
    expect(precedingAssistantText(messages)).toContain("New offer?");
  });
  test("does not infer from a compacted summary, an unanswered user, or an interrupted reply", () => {
    expect(precedingAssistantText([{ role: "compactionSummary", content: "❓ OPEN: Old offer?" }])).toBeNull();
    expect(precedingAssistantText([assistant("Old offer"), user("Different request")])).toBeNull();
    expect(precedingAssistantText([assistant("Partial", "toolUse")])).toBeNull();
    expect(precedingAssistantText([])).toBeNull();
  });
  test("real session branches and compactions expose only retained assistant replies", () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage(user("initial") as never);
    const earlier = manager.appendMessage(assistant("❓ OPEN:\n1. Earlier?") as never);
    manager.appendMessage(user("new subject") as never);
    manager.appendMessage(assistant("❓ OPEN:\n1. Current?") as never);
    expect(precedingAssistantText(manager.buildSessionProjection().messages)).toContain("Current?");
    manager.branch(earlier);
    manager.appendMessage(user("other branch") as never);
    expect(precedingAssistantText(manager.buildSessionProjection().messages)).toBeNull();
    manager.appendCompaction("Previous discussion of Earlier?", null, 2000);
    expect(precedingAssistantText(manager.buildSessionProjection().messages)).toBeNull();
    manager.appendMessage(assistant("⏳ Continuing new work.") as never);
    expect(precedingAssistantText(manager.buildSessionProjection().messages)).toContain("Continuing new work.");
  });
  test("only direct terminal input qualifies, not RPC, extension, or mid-stream steering", () => {
    const input = { text: "y", source: "interactive" };
    expect(trustedShortReplyInput(input, "tui")).toBe(true);
    expect(trustedShortReplyInput({ ...input, text: "c", streamingBehavior: "followUp" }, "tui")).toBe(true);
    expect(trustedShortReplyInput({ ...input, source: "rpc" }, "tui")).toBe(false);
    expect(trustedShortReplyInput({ ...input, source: "extension" }, "tui")).toBe(false);
    expect(trustedShortReplyInput(input, "rpc")).toBe(false);
    expect(trustedShortReplyInput({ ...input, streamingBehavior: "steer" }, "tui")).toBe(false);
    expect(trustedShortReplyInput({ ...input, text: "y, and deploy" }, "tui")).toBe(false);
  });
  test("a direct terminal y is trusted after the input and session handlers run", async () => {
    const install = mkdtempSync(join(tmpdir(), "pi-short-reply-"));
    const bridge = join(install, "LIFEOS", "TOOLS");
    mkdirSync(bridge, { recursive: true });
    writeFileSync(join(bridge, "HookBridge.ts"), 'if (process.argv[2] === "secret-value-shapes") console.log(JSON.stringify({shapes:[{source:"NEVER_MATCH_TEST",flags:"g"}]}));\n');
    const handlers: Record<string, (event: any, ctx: any) => any> = {};
    const ctx = {
      cwd: "/tmp", hasUI: false, mode: "tui", model: { id: "test" },
      sessionManager: {
        getSessionId: () => "s-trusted",
        getSessionFile: () => undefined,
        buildSessionProjection: () => ({ messages: [user("prior"), assistant("❓ Ready?\n\n❓ OPEN:\n1. Build parser?\n\n🗣️ assistant: Waiting.")] }),
      },
    };
    const prior = process.env.PULSE_URL;
    process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
    try {
      await createLifeos({
        on(name: string, handler: (event: any, ctx: any) => any) { handlers[name] = handler; },
        registerTool() {}, registerCommand() {}, registerShortcut() {}, events: { on() {} },
      } as never, install, join(install, "agent"));
      await handlers.session_start!({ reason: "resume" }, ctx);
      requests.length = 0;
      prompts.length = 0;
      expect(handlers.input!({ text: "y", source: "interactive" }, ctx)).toEqual({ action: "continue" });
      await handlers.before_agent_start!({ messageType: "user", prompt: "y" }, ctx);
      expect(requests).toMatchObject([{ prompt: "y", trustedTerminal: true, lastAssistantMessage: expect.stringContaining("Build parser?") }]);
      await Bun.sleep(20);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.prompt).toBe("y");
    } finally {
      if (prior === undefined) delete process.env.PULSE_URL;
      else process.env.PULSE_URL = prior;
      rmSync(install, { recursive: true, force: true });
    }
  });
  test("the native handler sends the projected reply only for a bare token", async () => {
    const handlers: Record<string, (event: any, ctx: any) => any> = {};
    await createLifeos({
      on(name: string, handler: (event: any, ctx: any) => any) { handlers[name] = handler; },
      registerTool() {}, registerCommand() {}, registerShortcut() {}, events: { on() {} },
    } as never, "/missing-install", "/missing-agent-dir");
    const ctx = {
      cwd: "/tmp", hasUI: false, mode: "tui", model: { id: "test" },
      sessionManager: {
        getSessionId: () => "s-short",
        getSessionFile: () => undefined,
        buildSessionProjection: () => ({ messages: [user("prior"), assistant("❓ OPEN:\n1. Build parser?")] }),
      },
    };
    const prior = process.env.PULSE_URL;
    process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
    try {
      requests.length = 0;
      await handlers.before_agent_start!({ messageType: "user", prompt: "y" }, ctx);
      expect(requests[0]).toMatchObject({ prompt: "y", lastAssistantMessage: "❓ OPEN:\n1. Build parser?", trustedTerminal: false });
      await handlers.before_agent_start!({ messageType: "user", prompt: "ordinary request" }, ctx);
      expect(requests[1]).not.toHaveProperty("lastAssistantMessage");
      expect(requests[1]).not.toHaveProperty("trustedTerminal");
    } finally {
      if (prior === undefined) delete process.env.PULSE_URL;
      else process.env.PULSE_URL = prior;
    }
  });
  test("full text is extracted without tool output or custom-message impersonation", () => {
    expect(precedingAssistantText([assistant("Real answer"), { role: "custom", content: "❓ OPEN:\n1. Fake?" }])).toBe("Real answer");
  });
});
