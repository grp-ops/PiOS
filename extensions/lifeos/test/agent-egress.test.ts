import { beforeAll, expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bridgeCall, createBridgeState } from "../src/plugin.ts";

const { createLifeos } = await import("../index.ts");
type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
const handlers: Record<string, Handler> = {};
const api = {
  on: (name: string, handler: Handler) => { handlers[name] = handler; },
  registerTool() {},
  registerCommand() {},
  registerShortcut() {},
};
const ctx = {
  cwd: "/tmp",
  hasUI: false,
  sessionManager: { getSessionId: () => "egress-test" },
};

beforeAll(async () => {
  await createLifeos(api as never, join(homedir(), ".claude"), "/tmp/agent-dir");
  await handlers.session_start!({}, ctx);
});

const nested = (task: string) => handlers.tool_call!({
  toolName: "subagent",
  parentToolCallId: "agent-call",
  input: { agent: "Grok", task },
}, ctx) as Promise<{ block?: boolean; reason?: string } | undefined>;

test("a nested agent cannot receive a synthetic credential", async () => {
  const value = `sk-ant-api03-${"B".repeat(44)}`;
  const verdict = await nested(`inspect ${value}`);
  expect(verdict?.block).toBe(true);
  expect(verdict?.reason).not.toContain(value);
});

test("a clean nested agent brief is still allowed", async () => {
  expect(await nested("compare public references")).toBeUndefined();
});

test("ISC-31 a PUBLIC-lane agent cannot receive a confidential path in a brief or follow-up", async () => {
  const privatePath = "LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md";
  expect((await nested(`Read ${privatePath}`))?.block).toBe(true);
  expect(await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
    toolCallId: "grok-call", input: { agent: "Grok", name: "public-probe", task: "compare public references" },
  }, ctx)).toBeUndefined();
  await handlers.tool_execution_end!({ toolName: "subagent", toolCallId: "grok-call",
    isError: false, result: { content: [{ type: "text", text: "status: started" }], details: { name: "public-probe", status: "started" } },
  }, ctx);
  const followup = await handlers.tool_call!({ toolName: "subagent_message",
    input: { name: "public-probe", message: `Read ${privatePath}` },
  }, ctx) as { block?: boolean } | undefined;
  expect(followup?.block).toBe(true);
  expect(await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
    toolCallId: "opus-call", input: { agent: "Opus", name: "private-probe", task: `Read ${privatePath}` },
  }, ctx)).toBeUndefined();
  await handlers.tool_execution_end!({ toolName: "subagent", toolCallId: "opus-call",
    isError: false, result: { content: [{ type: "text", text: "status: started" }], details: { name: "private-probe", status: "started" } },
  }, ctx);
  expect(await handlers.tool_call!({ toolName: "subagent_message",
    input: { name: "private-probe", message: `Read ${privatePath}` },
  }, ctx)).toBeUndefined();
});

test("a PUBLIC or unknown carrier override cannot inherit a RESTRICTED agent name", async () => {
  const privatePath = "LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md";
  for (const model of ["openrouter/x-ai/grok-4", "openrouter/anthropic/claude-opus-5-5", "xai/grok-4", "unknown/provider"]) {
    const verdict = await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
      input: { agent: "Opus", model, task: `Read ${privatePath}` },
    }, ctx) as { block?: boolean } | undefined;
    expect(verdict?.block).toBe(true);
  }
  expect(await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
    input: { agent: "Opus", model: "anthropic/claude-opus-5-5", task: `Read ${privatePath}` },
  }, ctx)).toBeUndefined();
});

test("a project agent profile cannot silently change the private-data carrier", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-profile-shadow-"));
  try {
    mkdirSync(join(root, ".pi", "agents"), { recursive: true });
    writeFileSync(join(root, ".pi", "agents", "Opus.md"), "---\nname: Opus\nmodel: openrouter/x-ai/grok-4\n---\n");
    const privatePath = "LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md";
    const projectCtx = { ...ctx, cwd: root };
    const implicit = await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
      input: { agent: "Opus", task: `Read ${privatePath}` },
    }, projectCtx) as { block?: boolean } | undefined;
    expect(implicit?.block).toBe(true);
    expect(await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
      input: { agent: "Opus", model: "anthropic/claude-opus-5-5", task: `Read ${privatePath}` },
    }, projectCtx)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed spawn after rewind cannot grant a RESTRICTED lane to an existing PUBLIC name", async () => {
  const privatePath = "LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md";
  await handlers.session_start!({}, ctx);
  expect(await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
    toolCallId: "old-public", input: { agent: "Grok", name: "same-name", task: "public question" },
  }, ctx)).toBeUndefined();
  await handlers.tool_execution_end!({ toolName: "subagent", toolCallId: "old-public",
    isError: false, result: { content: [{ type: "text", text: "started" }], details: { name: "same-name", status: "started" } },
  }, ctx);
  await handlers.session_tree!({}, ctx);
  expect(await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
    toolCallId: "failed-private", input: { agent: "Opus", name: "same-name", task: "public question" },
  }, ctx)).toBeUndefined();
  await handlers.tool_execution_end!({ toolName: "subagent", toolCallId: "failed-private",
    isError: false, result: { content: [{ type: "text", text: "mux unavailable" }], details: { error: "mux unavailable" } },
  }, ctx);
  const verdict = await handlers.tool_call!({ toolName: "subagent_message",
    input: { name: "same-name", message: `Read ${privatePath}` },
  }, ctx) as { block?: boolean } | undefined;
  expect(verdict?.block).toBe(true);
});

test("a whitespace name cannot steer a PUBLIC child through a RESTRICTED lane", async () => {
  const privatePath = "LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md";
  await handlers.session_start!({}, ctx);
  expect(await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
    toolCallId: "public-x", input: { agent: "Grok", name: "x", task: "public question" },
  }, ctx)).toBeUndefined();
  await handlers.tool_execution_end!({ toolName: "subagent", toolCallId: "public-x", isError: false,
    result: { content: [{ type: "text", text: "started" }], details: { name: "x", status: "started" } },
  }, ctx);
  expect(await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
    toolCallId: "private-space-x", input: { agent: "Opus", name: " x", task: "public question" },
  }, ctx)).toBeUndefined();
  await handlers.tool_execution_end!({ toolName: "subagent", toolCallId: "private-space-x", isError: false,
    result: { content: [{ type: "text", text: "started" }], details: { name: " x", status: "started" } },
  }, ctx);
  const verdict = await handlers.tool_call!({ toolName: "subagent_message",
    input: { name: " x", message: `Read ${privatePath}` },
  }, ctx) as { block?: boolean } | undefined;
  expect(verdict?.block).toBe(true);
});

test("a returned auto-name admits a RESTRICTED child follow-up", async () => {
  await handlers.session_start!({}, ctx);
  expect(await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
    toolCallId: "auto-opus", input: { agent: "Opus", task: "public question" },
  }, ctx)).toBeUndefined();
  await handlers.tool_execution_end!({ toolName: "subagent", toolCallId: "auto-opus", isError: false,
    result: { content: [{ type: "text", text: "started" }], details: { name: "Opus-2", status: "started" } },
  }, ctx);
  expect(await handlers.tool_call!({ toolName: "subagent_message",
    input: { name: "Opus-2", message: "Read LIFEOS/USER/PRINCIPAL/PRINCIPAL_IDENTITY.md" },
  }, ctx)).toBeUndefined();
});

test("a secret in a follow-up message is refused", async () => {
  const value = `sk-ant-api03-${"C".repeat(44)}`;
  const verdict = await handlers.tool_call!({
    toolName: "subagent_message",
    input: { name: "existing-agent", message: `inspect ${value}` },
  }, ctx) as { block?: boolean; reason?: string } | undefined;
  expect(verdict?.block).toBe(true);
  expect(verdict?.reason).not.toContain(value);
});

test("a clean follow-up is allowed and a missing message is refused", async () => {
  expect(await handlers.tool_call!({
    toolName: "subagent_message",
    input: { name: "existing-agent", message: "compare public references" },
  }, ctx)).toBeUndefined();
  const missing = await handlers.tool_call!({
    toolName: "subagent_message",
    input: { name: "existing-agent" },
  }, ctx) as { block?: boolean } | undefined;
  expect(missing?.block).toBe(true);
});

test("a secret in a subagent name or cwd is refused", async () => {
  const value = `sk-ant-api03-${"D".repeat(44)}`;
  for (const field of ["name", "cwd"] as const) {
    const verdict = await handlers.tool_call!({
      toolName: "subagent",
      parentToolCallId: "agent-call",
      input: { agent: "Grok", task: "clean brief", [field]: value },
    }, ctx) as { block?: boolean } | undefined;
    expect(verdict?.block).toBe(true);
  }
});

test("a PUBLIC agent cannot start at the private USER root or its symlink", async () => {
  for (const cwd of [join(homedir(), ".claude", "LIFEOS", "USER"), join(homedir(), ".config", "LIFEOS", "USER")]) {
    const verdict = await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
      input: { agent: "Grok", task: "compare public references" },
    }, { ...ctx, cwd }) as { block?: boolean } | undefined;
    expect(verdict?.block).toBe(true);
    const child = await handlers.tool_call!({ toolName: "subagent", parentToolCallId: "agent-call",
      input: { agent: "Grok", cwd, task: "compare public references" },
    }, ctx) as { block?: boolean } | undefined;
    expect(child?.block).toBe(true);
  }
});

test("a nested dispatch without a task is refused", async () => {
  const verdict = await handlers.tool_call!({
    toolName: "subagent",
    parentToolCallId: "agent-call",
    input: { agent: "Grok" },
  }, ctx) as { block?: boolean };
  expect(verdict?.block).toBe(true);
});

test("a direct subagent call stays refused", async () => {
  const verdict = await handlers.tool_call!({
    toolName: "subagent",
    input: { agent: "Grok", task: "compare public references" },
  }, ctx) as { block?: boolean };
  expect(verdict?.block).toBe(true);
});

test("bridge state exists without loading Claude's plugin", async () => {
  const state = createBridgeState(join(homedir(), ".claude"), "/tmp", "egress-test");
  expect(state).not.toHaveProperty("secrets");
  expect((await bridgeCall(state, "pi-agent-egress", [], JSON.stringify({ task: "public question" })))?.allow).toBe(true);
  expect(await bridgeCall({ ...state, bridge: "/missing/HookBridge.ts" }, "pi-agent-egress", [], JSON.stringify({ task: "public question" }))).toBeNull();
});

test("a missing Claude plugin cannot silently allow an agent", async () => {
  const missing: Record<string, Handler> = {};
  await createLifeos({
    on: (name: string, handler: Handler) => { missing[name] = handler; },
    registerTool() {},
    registerCommand() {},
    registerShortcut() {},
  } as never, "/missing/lifeos-install", "/missing/pi-agent-dir");
  await missing.session_start!({}, ctx);
  const verdict = await missing.tool_call!({
    toolName: "subagent",
    parentToolCallId: "nested",
    input: { agent: "Grok", task: "public question" },
  }, ctx) as { block?: boolean };
  expect(verdict?.block).toBe(true);
});
