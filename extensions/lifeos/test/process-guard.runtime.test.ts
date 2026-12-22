import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, SessionManager, SettingsManager, type ToolExecutionEndEvent } from "@earendil-works/pi-coding-agent";

const blocked = "pgrep() { printf reached > blocked.marker; }; pgrep -f fixture";
const allowed = "printf '%s\\n' 'pgrep -f inert text' > allowed.marker";
const nested = "pidwait() { printf reached > nested.marker; }; pidwait --full fixture";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

test("ISC-70 pi auto-loads ProcessGuard and blocks direct and nested tool calls before spawn", async () => {
  const root = mkdtempSync(join(tmpdir(), "process-guard-runtime-"));
  const trace: ToolExecutionEndEvent[] = [];
  let calls = 0;
  try {
    mkdirSync(join(root, "extensions"));
    copyFileSync(new URL("../../ProcessGuard.hook.ts", import.meta.url), join(root, "extensions", "ProcessGuard.hook.ts"));
    const runtime = await createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager }) => {
      const services = await createAgentSessionServices({
        cwd, agentDir, settingsManager: SettingsManager.inMemory(),
        resourceLoaderOptions: {
          noSkills: true, noThemes: true, noPromptTemplates: true,
          extensionFactories: [(pi) => {
            pi.registerProvider("fixture", {
              api: "process-guard-fixture", apiKey: "unused", baseUrl: "http://127.0.0.1:1",
              models: [{ id: "recorded", name: "Recorded tool calls", input: ["text"], reasoning: false,
                cost, contextWindow: 4096, maxTokens: 512 }],
              streamSimple(model) {
                const first = calls++ === 0;
                const stopReason = first ? "toolUse" : "stop";
                const stream = createAssistantMessageEventStream();
                stream.push({ type: "done", reason: stopReason, message: {
                  role: "assistant", api: model.api, provider: model.provider, model: model.id,
                  content: first ? [
                    { type: "toolCall", id: "blocked", name: "bash", arguments: { command: blocked } },
                    { type: "toolCall", id: "allowed", name: "bash", arguments: { command: allowed } },
                    { type: "toolCall", id: "parent", name: "fixture_nested", arguments: {} },
                  ] : [{ type: "text", text: "done" }],
                  usage: { ...cost, totalTokens: 0, cost }, stopReason, timestamp: Date.now(),
                } });
                return stream;
              },
            });
            pi.registerTool({
              name: "fixture_nested", label: "Nested", description: "Exercise nested Bash admission",
              parameters: { type: "object", properties: {} },
              async execute(_id, _input, _signal, _update, ctx) {
                await ctx.executeTool("bash", { command: nested });
                return { content: [{ type: "text", text: "done" }], details: {} };
              },
            });
            pi.on("tool_execution_end", (event) => { trace.push(event); });
          }],
        },
      });
      const result = await createAgentSessionFromServices({ services, sessionManager });
      return { ...result, services, diagnostics: services.diagnostics };
    }, { cwd: root, agentDir: root, sessionManager: SessionManager.inMemory(root) });
    try {
      await runtime.session.bindExtensions({});
      const model = runtime.services.modelRuntime.getModel("fixture", "recorded");
      assert.ok(model);
      await runtime.session.setModel(model);
      await runtime.session.prompt("Replay Bash tool calls");
      const direct = trace.find((event) => event.toolCallId === "blocked");
      const child = trace.find((event) => event.toolName === "bash" && event.parentToolCallId === "parent");
      for (const refusal of [direct, child]) {
        assert.equal(refusal?.isError, true);
        assert.match(JSON.stringify(refusal?.result), /\[ProcessGuard\]/);
      }
      assert.equal(trace.find((event) => event.toolCallId === "allowed")?.isError, false);
      assert.equal(existsSync(join(root, "blocked.marker")), false);
      assert.equal(existsSync(join(root, "nested.marker")), false);
      assert.equal(readFileSync(join(root, "allowed.marker"), "utf8"), "pgrep -f inert text\n");
    } finally {
      await runtime.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
