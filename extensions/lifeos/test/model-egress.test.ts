import { expect, test } from "bun:test";
import { createPluginState } from "../src/plugin.ts";
import { installModelEgressGuard } from "../src/model-egress.ts";

test("codemode model calls refuse assembled tags and raw values before the provider", async () => {
  const state = createPluginState("/tmp/example-lifeos", "/tmp/example-project", "model-egress-test");
  state.secretShapes = [/sk-ant-api03-[A-Za-z0-9]{44}/g];
  let sent = 0;
  const registry = {
    classify: async (_model: unknown, _context: unknown) => { sent++; return { ok: true }; },
    generateImages: async (_model: unknown, _context: unknown) => { sent++; return { ok: true }; },
  };
  const originalClassify = registry.classify;
  const undo = installModelEgressGuard(registry, () => state);
  try {
    const assembledTag = "[REDACTED-SECRET-" + "0123abcd" + "]";
    await expect(registry.classify({}, { state: { data: assembledTag } })).rejects.toThrow("model egress");
    const raw = "sk-ant-api03-" + "F".repeat(44);
    await expect(registry.generateImages({}, { input: [{ type: "text", text: raw }] })).rejects.toThrow("model egress");
    expect(sent).toBe(0);
    await expect(registry.classify({}, { state: { data: "ordinary" } })).resolves.toEqual({ ok: true });
    expect(sent).toBe(1);
  } finally {
    undo();
  }
  expect(registry.classify).toBe(originalClassify);
});

test("a shared registry remains guarded for each active Pi session until its own shutdown", async () => {
  const first = createPluginState("/tmp/example-lifeos", "/tmp/a", "first");
  const second = createPluginState("/tmp/example-lifeos", "/tmp/b", "second");
  first.secretShapes = [/first-session-value/g];
  second.secretShapes = [/second-session-value/g];
  let delivered = 0;
  const registry = {
    classify: async (_input: unknown, _context: unknown) => { delivered++; return { ok: true }; },
    generateImages: async (_input: unknown, _context: unknown) => { delivered++; return { ok: true }; },
  };
  const original = registry.classify;
  const undoFirst = installModelEgressGuard(registry, () => first);
  const undoSecond = installModelEgressGuard(registry, () => second);
  try {
    await expect(registry.classify({}, { state: { data: "first-session-value" } })).rejects.toThrow("model egress");
    await expect(registry.classify({}, { state: { data: "second-session-value" } })).rejects.toThrow("model egress");
    undoFirst();
    await expect(registry.classify({}, { state: { data: "second-session-value" } })).rejects.toThrow("model egress");
    expect(delivered).toBe(0);
  } finally {
    undoFirst();
    undoSecond();
  }
  expect(registry.classify).toBe(original);
});
