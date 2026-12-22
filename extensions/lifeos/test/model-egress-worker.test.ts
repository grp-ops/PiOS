import { expect, test } from "bun:test";
import { createPluginState } from "../src/plugin.ts";
import { installModelEgressGuard } from "../src/model-egress.ts";

const { executeCodemode } = await import(
  new URL("./extensions/codemode/execute.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
);

test("installed codemode worker refuses an assembled tag before reaching the classifier provider", async () => {
  const state = createPluginState("/tmp/example-lifeos", "/tmp/example-project", "worker-egress-test");
  state.secretShapes = [/sk-ant-api03-[A-Za-z0-9]{44}/g];
  let providerCalls = 0;
  const model = { provider: "fixture", id: "classifier" };
  const registry = {
    getModelOfType: (type: string, provider: string, id: string) =>
      type === "classifier" && provider === model.provider && id === model.id ? model : undefined,
    classify: async () => { providerCalls++; return { stopReason: "stop", result: { q: true } }; },
    generateImages: async () => { providerCalls++; return { stopReason: "stop" }; },
  };
  const undo = installModelEgressGuard(registry, () => state);
  const ctx = {
    tools: [],
    modelRegistry: registry,
    sessionManager: { getSessionId: () => "fixture-session", getBranch: () => [] },
  };
  const script = `const tag = "[REDACTED-SECRET-" + "0123abcd]";
return await models.classify({provider:"fixture",id:"classifier"}, {
  state:{data:tag},
  questions:{q:{type:"bool",instructions:"Is safe?",criteria:{true:"yes",false:"no"}}}
});`;
  try {
    const result = await executeCodemode("worker-fixture", { code: script },
      new AbortController().signal, undefined, ctx as never, { models: true });
    expect(result.content.map((item: { text?: string }) => item.text ?? "").join("\n")).toContain("model egress refused");
    expect(providerCalls).toBe(0);
    const safe = await executeCodemode("worker-control", { code: script.replace(
      '"[REDACTED-SECRET-" + "0123abcd]"', '"ordinary data"',
    ) }, new AbortController().signal, undefined, ctx as never, { models: true });
    expect(safe.content.map((item: { text?: string }) => item.text ?? "").join("\n")).toContain("Script completed");
    expect(providerCalls).toBe(1);
    const raw = await executeCodemode("worker-raw", { code: script.replace(
      '"[REDACTED-SECRET-" + "0123abcd]"', '"sk-ant-api03-" + "F".repeat(44)',
    ) }, new AbortController().signal, undefined, ctx as never, { models: true });
    expect(raw.content.map((item: { text?: string }) => item.text ?? "").join("\n")).toContain("model egress refused");
    expect(providerCalls).toBe(1);
  } finally { undo(); }
});
