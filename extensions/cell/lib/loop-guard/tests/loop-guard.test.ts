import { describe, expect, test } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage, type Message, type Model } from "@earendil-works/pi-ai";
import { runAgentLoop, type AgentEvent, type StreamFn } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
  LoopGuard,
  canonicalJson,
  toolSignature,
  type LoopGuardDecision,
  type LoopGuardIncident,
} from "../core.ts";
import {
  enforceLoopGuardToolCall,
  installLoopGuardLifecycle,
} from "../adapter.ts";

const repeatedPreamble = {
  role: "assistant",
  content: [
    { type: "text", text: "Let me actually call the right tool." },
    { type: "toolCall", id: "call", name: "write", arguments: {} },
  ],
};

function beginTurn(guard: LoopGuard, message = repeatedPreamble): void {
  guard.startTurn();
  guard.observeAssistant(message);
}

function complete(
  guard: LoopGuard,
  toolCallId: string,
  toolName: string,
  input: Record<string, unknown>,
  text = "same result",
): void {
  guard.recordToolResult({
    toolCallId,
    toolName,
    input,
    content: [{ type: "text", text }],
    isError: false,
  });
}

describe("LoopGuard canonical signatures", () => {
  test("object key order is ignored while array order is preserved", () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe(canonicalJson({ a: 1, b: 2 }));
    expect(canonicalJson({ values: [1, 2] })).not.toBe(
      canonicalJson({ values: [2, 1] }),
    );
  });
});

describe("LoopGuard detection", () => {
  // ISC-4 regression: the response-format boundary is gone. A tool call that
  // follows the closer in the same message runs normally. The observed failure
  // was save_memory being blocked with "Final response boundary blocked tool
  // execution", which killed the turn instead of protecting anything.
  test("a tool call after the response closer is not blocked", () => {
    const guard = new LoopGuard();
    guard.startTurn();
    guard.observeAssistant({
      role: "assistant",
      content: [
        { type: "text", text: "════ Pi ═══════════════════════════\n\nDone.\n🗣️ Pi: complete." },
        { type: "toolCall", id: "late-memory", name: "save_memory", arguments: { text: "note" } },
      ],
    });
    const decision = guard.beforeToolCall({
      toolCallId: "late-memory",
      toolName: "save_memory",
      input: { text: "note" },
    });
    expect(decision.block).toBe(false);
  });

  test("no decision path can request turn termination for a response-format reason", () => {
    const guard = new LoopGuard();
    guard.startTurn();
    guard.observeAssistant({
      role: "assistant",
      content: [
        { type: "text", text: "🗣️ Pi: done." },
        { type: "toolCall", id: "late", name: "read", arguments: {} },
      ],
    });
    const decision = guard.beforeToolCall({ toolCallId: "late", toolName: "read", input: {} });
    expect("terminate" in decision && decision.terminate).toBeFalsy();
  });

  test("allows intermediate progress commentary that has not emitted the closer", () => {
    const guard = new LoopGuard();
    guard.startTurn();
    guard.observeAssistant({
      role: "assistant",
      content: [
        { type: "text", text: "════ Pi ═══════════════════════════\n\nI am checking the live sources now." },
        { type: "toolCall", id: "research", name: "websearch", arguments: {} },
      ],
    });
    expect(guard.beforeToolCall({ toolCallId: "research", toolName: "websearch", input: {} }).block).toBe(false);
  });

  test("a new assistant turn keeps ordinary calls flowing", () => {
    const guard = new LoopGuard();
    guard.startTurn();
    guard.observeAssistant({
      role: "assistant",
      content: [
        { type: "text", text: "════ Pi ═══════════════════════════\n\nDone.\n🗣️ Pi: complete." },
        { type: "toolCall", id: "late", name: "read", arguments: {} },
      ],
    });
    expect(guard.beforeToolCall({ toolCallId: "late", toolName: "read", input: {} }).block).toBe(false);

    guard.startTurn();
    guard.observeAssistant(repeatedPreamble);
    expect(guard.beforeToolCall({ toolCallId: "next", toolName: "read", input: {} }).block).toBe(false);
  });

  test("blocks the third repeated high-impact call and emits one correction", () => {
    const guard = new LoopGuard();
    const input = { path: "/tmp/loop-secret.txt", content: "raw-secret-value" };
    const decisions: LoopGuardDecision[] = [];

    for (let occurrence = 1; occurrence <= 4; occurrence += 1) {
      beginTurn(guard);
      const toolCallId = `write-${occurrence}`;
      const decision = guard.beforeToolCall({ toolCallId, toolName: "write", input });
      decisions.push(decision);
      if (!decision.block) complete(guard, toolCallId, "write", input);
    }

    expect(decisions[0].block).toBe(false);
    expect(decisions[1].block).toBe(false);
    expect(decisions[2].block).toBe(true);
    expect(decisions.filter((decision) => decision.correction !== undefined)).toHaveLength(1);
    expect(decisions[3].block).toBe(true);
    expect(decisions[3].correction).toBeUndefined();

    const incident = decisions[2].incident;
    expect(incident).toBeDefined();
    const persisted = JSON.stringify(incident);
    expect(persisted).not.toContain("/tmp/loop-secret.txt");
    expect(persisted).not.toContain("raw-secret-value");
  });

  test("allows observational repeats below threshold and changed output clears stagnation", () => {
    const guard = new LoopGuard();
    const input = {};

    for (let occurrence = 1; occurrence <= 3; occurrence += 1) {
      beginTurn(guard);
      const toolCallId = `health-${occurrence}`;
      const decision = guard.beforeToolCall({
        toolCallId,
        toolName: "pi_intelligence_health",
        input,
      });
      expect(decision.block).toBe(false);
      complete(
        guard,
        toolCallId,
        "pi_intelligence_health",
        input,
        occurrence === 3 ? "daemon changed" : "daemon stable",
      );
    }

    beginTurn(guard);
    const fourth = guard.beforeToolCall({
      toolCallId: "health-4",
      toolName: "pi_intelligence_health",
      input,
    });
    expect(fourth.block).toBe(false);
  });

  test("blocks the fourth stagnant observational repeat with matching preamble", () => {
    const guard = new LoopGuard();
    const input = {};
    const decisions: LoopGuardDecision[] = [];

    for (let occurrence = 1; occurrence <= 4; occurrence += 1) {
      beginTurn(guard);
      const toolCallId = `health-${occurrence}`;
      const decision = guard.beforeToolCall({
        toolCallId,
        toolName: "pi_intelligence_health",
        input,
      });
      decisions.push(decision);
      if (!decision.block) {
        complete(guard, toolCallId, "pi_intelligence_health", input);
      }
    }

    expect(decisions.slice(0, 3).every((decision) => !decision.block)).toBe(true);
    expect(decisions[3].block).toBe(true);
  });

  test("blocks the repeated find and grep sequence observed in a scout subagent", () => {
    const guard = new LoopGuard();
    const calls = [
      {
        toolName: "find",
        input: { path: "/tmp/pios-test/.pi/agent", pattern: "**/reducer.ts" },
      },
      {
        toolName: "grep",
        input: {
          path: "/tmp/pios-test/.pi/agent",
          pattern: "security.*reducer",
        },
      },
    ];
    const decisions: LoopGuardDecision[] = [];

    for (let turn = 1; turn <= 4; turn += 1) {
      beginTurn(guard);
      for (const [index, call] of calls.entries()) {
        const toolCallId = `scout-${turn}-${index}`;
        const decision = guard.beforeToolCall({ toolCallId, ...call });
        decisions.push(decision);
        if (!decision.block) {
          complete(guard, toolCallId, call.toolName, call.input);
        }
      }
    }

    expect(decisions.slice(0, 6).every((decision) => !decision.block)).toBe(true);
    expect(decisions.slice(6).every((decision) => decision.block)).toBe(true);
  });

  test("productive observational work with changing results remains allowed", () => {
    const guard = new LoopGuard();
    const input = { path: "/tmp/changing-status.txt" };

    for (let turn = 1; turn <= 8; turn += 1) {
      beginTurn(guard);
      const toolCallId = `productive-${turn}`;
      const decision = guard.beforeToolCall({
        toolCallId,
        toolName: "read",
        input,
      });
      expect(decision.block).toBe(false);
      complete(guard, toolCallId, "read", input, `result ${turn}`);
    }
  });

  test("duplicate sibling calls count at most once per turn", () => {
    const guard = new LoopGuard();
    const input = { path: "same.txt", content: "same" };

    beginTurn(guard);
    const first = guard.beforeToolCall({ toolCallId: "one-a", toolName: "write", input });
    const sibling = guard.beforeToolCall({ toolCallId: "one-b", toolName: "write", input });
    expect(first.block).toBe(false);
    expect(sibling.block).toBe(false);
    complete(guard, "one-a", "write", input);
    complete(guard, "one-b", "write", input);

    beginTurn(guard);
    const secondTurn = guard.beforeToolCall({
      toolCallId: "two",
      toolName: "write",
      input,
    });
    expect(secondTurn.block).toBe(false);
    complete(guard, "two", "write", input);

    beginTurn(guard);
    const thirdTurn = guard.beforeToolCall({
      toolCallId: "three",
      toolName: "write",
      input,
    });
    expect(thirdTurn.block).toBe(true);
    expect(thirdTurn.incident?.count).toBe(3);
  });
});

function extensionHarness() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const messages: Array<{ message: any; options: any }> = [];
  const entries: Array<{ customType: string; data: any }> = [];
  const pi = {
    on(name: string, handler: (event: any, ctx: any) => unknown) {
      const registered = handlers.get(name) ?? [];
      registered.push(handler);
      handlers.set(name, registered);
    },
    sendMessage(message: any, options: any) {
      messages.push({ message, options });
    },
    appendEntry(customType: string, data: any) {
      entries.push({ customType, data });
    },
  } as unknown as ExtensionAPI;
  return { pi, handlers, messages, entries };
}

async function fire(
  handlers: Map<string, Array<(event: any, ctx: any) => unknown>>,
  name: string,
  event: any,
  ctx: any,
): Promise<unknown[]> {
  const results: unknown[] = [];
  for (const handler of handlers.get(name) ?? []) {
    results.push(await handler(event, ctx));
  }
  return results;
}

describe("LoopGuard Pi lifecycle adapter", () => {
  test("runs a tool call emitted after the final response closer", async () => {
    const guard = new LoopGuard();
    const { pi, handlers, messages, entries } = extensionHarness();
    installLoopGuardLifecycle(pi, guard);
    const ctx = {
      isIdle: () => false,
      abort() {},
      sessionManager: { getBranch: () => [] },
      hasUI: false,
      ui: { notify() {} },
    };

    await fire(handlers, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 }, ctx);
    await fire(
      handlers,
      "message_end",
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "════ Pi ═══════════════════════════\n\nDone.\n\n🗣️ Pi: complete." },
            { type: "toolCall", id: "late-edit", name: "edit", arguments: { path: "target.ts" } },
          ],
          stopReason: "toolUse",
        },
      },
      ctx,
    );

    const lateEdit = {
      type: "tool_call" as const,
      toolCallId: "late-edit",
      toolName: "edit" as const,
      input: { path: "target.ts" },
    };
    expect(enforceLoopGuardToolCall(pi, guard, lateEdit)).toBeUndefined();
    expect(messages).toHaveLength(0);
    expect(entries).toHaveLength(0);
  });

  test("persists no incident or steering message for a late tool call", async () => {
    const guard = new LoopGuard();
    const { pi, handlers, messages, entries } = extensionHarness();
    installLoopGuardLifecycle(pi, guard);
    const ctx = {
      isIdle: () => false,
      abort() {},
      sessionManager: { getBranch: () => [] },
      hasUI: false,
      ui: { notify() {} },
    };
    await fire(handlers, "turn_start", { type: "turn_start", turnIndex: 0, timestamp: 1 }, ctx);
    await fire(handlers, "message_end", {
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "════ Pi ═══════════════════════════\n\nDone.\n🗣️ Pi: complete." },
          { type: "toolCall", id: "late-read", name: "read", arguments: {} },
        ],
      },
    }, ctx);
    expect(enforceLoopGuardToolCall(pi, guard, {
      type: "tool_call",
      toolCallId: "late-read",
      toolName: "read",
      input: { path: "README.md" },
    })).toBeUndefined();
    expect(messages).toHaveLength(0);
    expect(entries).toHaveLength(0);
  });

  test("the real agent lifecycle executes tools requested after the closer", async () => {
    const guard = new LoopGuard();
    const { pi } = extensionHarness();
    const events: AgentEvent[] = [];
    let streamCalls = 0;
    let toolExecutions = 0;
    const model: Model<"openai-completions"> = {
      id: "final-response-boundary-fixture",
      name: "Final response boundary fixture",
      api: "openai-completions",
      provider: "fixture",
      baseUrl: "http://127.0.0.1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8_192,
      maxTokens: 1_024,
    };
    const message: AssistantMessage = {
      role: "assistant",
      content: [
        { type: "text", text: "════ Pi ═══════════════════════════\n\nComplete.\n\n🗣️ Pi: done." },
        { type: "toolCall", id: "late-read", name: "fixture_tool", arguments: {} },
        { type: "toolCall", id: "late-write", name: "fixture_tool", arguments: {} },
      ],
      api: "openai-completions",
      provider: "fixture",
      model: "fixture",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 1,
    };

    const result = await runAgentLoop(
      [{ role: "user", content: "run once", timestamp: 0 }],
      {
        systemPrompt: "fixture",
        messages: [],
        tools: [{
          name: "fixture_tool",
          label: "Fixture tool",
          description: "Records an execution if the final response boundary fails.",
          parameters: Type.Object({}),
          async execute() {
            toolExecutions += 1;
            return { content: [{ type: "text", text: "executed" }], details: {} };
          },
        }],
      } as never,
      {
        model,
        convertToLlm: (messages) => messages as Message[],
        beforeToolCall: async ({ toolCall, args }) => enforceLoopGuardToolCall(pi, guard, {
          type: "tool_call",
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          input: args as Record<string, unknown>,
        }),
        getSteeringMessages: async () => [],
        getFollowUpMessages: async () => [],
        toolExecution: "sequential",
      },
      async (event) => {
        events.push(event);
        if (event.type === "turn_start") guard.startTurn();
        if (event.type === "message_end") guard.observeAssistant(event.message);
      },
      undefined,
      (() => {
        streamCalls += 1;
        const stream = createAssistantMessageEventStream();
        if (streamCalls === 1) {
          stream.push({ type: "done", reason: "toolUse", message });
        } else {
          const fallback: AssistantMessage = {
            ...message,
            content: [{ type: "text", text: "Unexpected continuation." }],
            stopReason: "stop",
          };
          stream.push({ type: "done", reason: "stop", message: fallback });
        }
        return stream;
      }) as unknown as StreamFn,
    );

    // Both tools run: the closer is prose, not a gate.
    expect(toolExecutions).toBe(2);
    const toolResults = result.filter((entry) => entry.role === "toolResult");
    expect(toolResults).toHaveLength(2);
    expect(toolResults.some((entry) => entry.isError)).toBe(false);
    expect(
      toolResults.some(
        (entry) => entry.content[0]?.type === "text" && entry.content[0].text.includes("Final response boundary"),
      ),
    ).toBe(false);
  });

  test("persists one incident and sends exactly one steering correction", () => {
    const guard = new LoopGuard();
    const { pi, messages, entries } = extensionHarness();
    const input = { path: "same.txt", content: "same" };

    for (let occurrence = 1; occurrence <= 4; occurrence += 1) {
      beginTurn(guard);
      const toolCallId = `adapter-${occurrence}`;
      const result = enforceLoopGuardToolCall(pi, guard, {
        type: "tool_call",
        toolCallId,
        toolName: "write",
        input,
      });
      if (!result) complete(guard, toolCallId, "write", input);
    }

    expect(entries).toHaveLength(1);
    expect(entries[0].customType).toBe("loop-guard-state");
    expect(messages).toHaveLength(1);
    expect(messages[0].options).toEqual({ deliverAs: "steer" });
    expect(messages[0].message.customType).toBe("loop-guard");
  });

  test("active STOP input aborts and blocks tools until a new instruction", async () => {
    const guard = new LoopGuard();
    const { pi, handlers } = extensionHarness();
    installLoopGuardLifecycle(pi, guard);
    let aborts = 0;
    const ctx = {
      isIdle: () => false,
      abort: () => {
        aborts += 1;
      },
      sessionManager: { getBranch: () => [] },
      hasUI: false,
      ui: { notify() {} },
    };

    await fire(
      handlers,
      "input",
      { type: "input", text: "HALT", source: "interactive", streamingBehavior: "steer" },
      ctx,
    );
    expect(aborts).toBe(1);
    expect(
      enforceLoopGuardToolCall(pi, guard, {
        type: "tool_call",
        toolCallId: "blocked-after-stop",
        toolName: "read",
        input: { path: "README.md" },
      })?.block,
    ).toBe(true);

    await fire(
      handlers,
      "input",
      { type: "input", text: "Try a different approach", source: "interactive" },
      ctx,
    );
    expect(
      enforceLoopGuardToolCall(pi, guard, {
        type: "tool_call",
        toolCallId: "allowed-after-reset",
        toolName: "read",
        input: { path: "README.md" },
      }),
    ).toBeUndefined();
  });

  test("extension-originated input does not clear hard-stop state", async () => {
    const guard = new LoopGuard();
    const { pi, handlers } = extensionHarness();
    installLoopGuardLifecycle(pi, guard);
    guard.requestHardStop();
    const ctx = {
      isIdle: () => false,
      abort() {},
      sessionManager: { getBranch: () => [] },
      hasUI: false,
      ui: { notify() {} },
    };

    await fire(
      handlers,
      "input",
      { type: "input", text: "extension follow-up", source: "extension" },
      ctx,
    );
    expect(
      enforceLoopGuardToolCall(pi, guard, {
        type: "tool_call",
        toolCallId: "still-blocked",
        toolName: "read",
        input: { path: "README.md" },
      })?.block,
    ).toBe(true);
  });

  test("session replay restores incidents only from the active branch", async () => {
    const guard = new LoopGuard();
    const { pi, handlers } = extensionHarness();
    installLoopGuardLifecycle(pi, guard);
    const input = { path: "same.txt", content: "same" };
    const signature = toolSignature("write", input);
    const incident: LoopGuardIncident = {
      version: 1,
      incidentId: "lg-replayed",
      signature,
      toolName: "write",
      count: 3,
      threshold: 3,
      turnSerial: 3,
      evidence: "repeated-preamble",
    };
    let branch: any[] = [
      {
        type: "custom",
        customType: "loop-guard-state",
        data: incident,
      },
    ];
    const ctx = {
      isIdle: () => true,
      abort() {},
      sessionManager: { getBranch: () => branch },
      hasUI: false,
      ui: { notify() {} },
    };

    await fire(handlers, "session_start", { type: "session_start", reason: "resume" }, ctx);
    expect(
      enforceLoopGuardToolCall(pi, guard, {
        type: "tool_call",
        toolCallId: "replayed-block",
        toolName: "write",
        input,
      })?.block,
    ).toBe(true);

    branch = [];
    await fire(
      handlers,
      "session_tree",
      { type: "session_tree", newLeafId: null, oldLeafId: "old" },
      ctx,
    );
    expect(
      enforceLoopGuardToolCall(pi, guard, {
        type: "tool_call",
        toolCallId: "branch-allow",
        toolName: "write",
        input,
      }),
    ).toBeUndefined();
  });
});
