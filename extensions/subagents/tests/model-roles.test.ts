import { expect, test } from "bun:test";
import { parseAgentDefinition, resolveAgentModel } from "../agent-profile.ts";

test("judgment profiles inherit the selected parent rather than a startup default", () => {
  for (const name of ["planner", "reviewer", "verifier", "oracle"]) {
    const content = `---\nname: ${name}\ndescription: Judgment role\n---\nBody\n`;
    const profile = parseAgentDefinition(content, name)!;
    expect(resolveAgentModel(name, profile.model, "provider/selected")).toEqual({
      model: "provider/selected", source: "parent", role: "judgment",
    });
  }
});

test("ISC-17 model-less profiles inherit the current parent regardless of role", () => {
  for (const name of ["worker", "scout", "custom", "general-purpose"]) {
    for (const parent of ["openai-codex/gpt-6-sol", "anthropic/claude-opus-5-5"]) {
      expect(resolveAgentModel(name, undefined, parent).model).toBe(parent);
    }
  }
});

test("ISC-16 frontmatter model wins across providers", () => {
  for (const profileModel of ["openai-codex/gpt-6-sol", "anthropic/claude-opus-5-5"]) {
    const profile = parseAgentDefinition(`---\nname: worker\nmodel: ${profileModel}\n---\nBody`, "worker")!;
    expect(resolveAgentModel(profile.name, profile.model, "other/parent").model).toBe(profileModel);
  }
});

test("ISC-31 profile or parent model is the only source", () => {
  expect(resolveAgentModel("worker", "provider/profile", "provider/parent").model).toBe("provider/profile");
  expect(resolveAgentModel("worker", undefined, "provider/parent").model).toBe("provider/parent");
});
