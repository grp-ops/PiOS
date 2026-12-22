import { afterAll, beforeAll, expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, writeFileSync } from "node:fs";

const { createLifeos } = await import("../index.ts");
const { NATIVE_POST_TOOL_HOOKS } = await import("../src/hooks-manifest.ts");

// The plane stays silent until it owns a hook, so these tests give it one.
(NATIVE_POST_TOOL_HOOKS as Set<string>).add("ComposeProbe.hook.ts");

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
type ResultBlock = { type: string; text?: string };
type ChainedResult = { content: ResultBlock[] };

const handlers: Record<string, Handler[]> = {};
const tools: Record<string, { description: string }> = {};
const api = {
  on: (name: string, handler: Handler) => {
    (handlers[name] ??= []).push(handler);
  },
  registerTool: (tool: { name: string; description: string }) => {
    tools[tool.name] = tool;
  },
  registerCommand() {},
  registerShortcut() {},
};
const ctx = {
  cwd: "/tmp",
  hasUI: false,
  sessionManager: { getSessionId: () => "compose-test" },
  ui: {
    notify() {},
    setStatus() {},
    select: async () => "Deny",
    confirm: async () => false,
  },
};

let server: ReturnType<typeof Bun.serve>;
let mode: "ok" | "malformed" = "ok";
let postToolPosts = 0;
const priorPulseUrl = process.env.PULSE_URL;

beforeAll(async () => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/hooks/pi-post-tool") {
        postToolPosts++;
        await req.json();
        if (mode === "malformed") return Response.json({ ok: true, feedback: "not-an-array" });
        return Response.json({ ok: true, feedback: ["PROBE: keep climbing"], errors: [], totalMs: 2 });
      }
      if (url.pathname === "/hooks/pi-pre-tool") return Response.json({ ok: true, totalMs: 1 });
      if (url.pathname === "/hooks/pi-events") return new Response(null, { status: 202 });
      return new Response("not found", { status: 404 });
    },
  });
  process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
  delete (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("lifeos/permission-recheck")];
  await createLifeos(api as never, join(homedir(), ".claude"), "/tmp/agent-dir");
  await handlers.session_start?.[0]?.({}, ctx);
});

afterAll(() => {
  server.stop(true);
  if (priorPulseUrl === undefined) delete process.env.PULSE_URL;
  else process.env.PULSE_URL = priorPulseUrl;
});

/** Applies every tool_result handler in registration order, each seeing the previous patch. */
async function composeToolResult(event: Record<string, unknown>): Promise<ChainedResult> {
  const registered = handlers.tool_result ?? [];
  let current: Record<string, unknown> = { ...event };
  for (const handler of registered) {
    const patch = await handler(current, ctx);
    if (patch && typeof patch === "object") {
      current = { ...current, ...(patch as Record<string, unknown>) };
    }
  }
  return current as ChainedResult;
}

const resultTexts = (result: ChainedResult) =>
  result.content.map((block) => block.type === "text" ? block.text ?? "" : "").join("\n");

test("ISC-25 two tool_result handlers compose: redaction survives and feedback appends", async () => {
  expect(handlers.tool_result?.length).toBe(2);
  const secret = "sk-ant-api03-" + "B".repeat(44);
  mode = "ok";
  const result = await composeToolResult({
    toolName: "bash",
    toolCallId: "compose-secret",
    input: { command: "true" },
    isError: false,
    content: [{ type: "text", text: `token ${secret}\nok` }],
  });
  const text = resultTexts(result);
  expect(text).not.toContain(secret);
  expect(text).toContain("[PostToolUse hook feedback]");
  expect(text).toContain("PROBE: keep climbing");
});

test("ISC-25 the existing Bash read-back behaviour survives composition", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "lifeos-compose-readback-")), "source.ts");
  writeFileSync(file, "before\n");
  const readCall = handlers.tool_call?.[0];
  expect(typeof readCall).toBe("function");
  await readCall?.({ toolName: "read", toolCallId: "compose-read", input: { path: file } }, ctx);
  const readResult = handlers.tool_result?.[0];
  expect(typeof readResult).toBe("function");
  await readResult?.(
    {
      toolName: "read",
      toolCallId: "compose-read",
      input: { path: file },
      isError: false,
      content: [{ type: "text", text: "before\n" }],
    },
    ctx,
  );
  writeFileSync(file, "formatted\n");
  const result = await composeToolResult({
    toolName: "bash",
    toolCallId: "compose-bash",
    input: { command: "true" },
    isError: false,
    content: [{ type: "text", text: "done" }],
  });
  const text = resultTexts(result);
  expect(text).toContain("formatted\n");
  expect(text).toContain("[PostToolUse hook feedback]");
  expect(text).toContain("PROBE: keep climbing");
});

test("ISC-25 nested calls reach post-tool owner without feedback injection", async () => {
  const before = postToolPosts;
  const result = await composeToolResult({
    toolName: "bash",
    toolCallId: "compose-nested",
    parentToolCallId: "codemode",
    input: { command: "true" },
    isError: false,
    content: [{ type: "text", text: "done" }],
  });
  expect(postToolPosts).toBe(before + 1);
  expect(resultTexts(result)).not.toContain("[PostToolUse hook feedback]");
});

test("ISC-25 malformed answers fail open without a feedback block", async () => {
  mode = "malformed";
  const result = await composeToolResult({
    toolName: "bash",
    toolCallId: "compose-malformed",
    input: { command: "true" },
    isError: false,
    content: [{ type: "text", text: "done" }],
  });
  mode = "ok";
  expect(resultTexts(result)).not.toContain("[PostToolUse hook feedback]");
});

test("ISC-25 a Pulse outage adds no feedback block and keeps the existing handler output", async () => {
  process.env.PULSE_URL = "http://127.0.0.1:1";
  const result = await composeToolResult({
    toolName: "bash",
    toolCallId: "compose-outage",
    input: { command: "true" },
    isError: false,
    content: [{ type: "text", text: "done" }],
  });
  process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
  const text = resultTexts(result);
  expect(text).toContain("done");
  expect(text).not.toContain("[PostToolUse hook feedback]");
});
