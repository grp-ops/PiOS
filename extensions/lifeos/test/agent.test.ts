import { expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { resolveAgent, subagentArgs } from "../src/agent.ts";
const { agentResult } = await import("../index.ts");

const agents = join(resolve(import.meta.dir, "../../.."), "agents");

test("ISC-16 a type maps to its own agents/*.md, without case", () => {
  expect(resolveAgent(agents, "Sonnet")).toBe("Sonnet");
  expect(resolveAgent(agents, "sol")).toBe("Sol");
  expect(resolveAgent(agents, "explore")).toBe("Explore");
  expect(resolveAgent(agents, "NoSuchAgent")).toBe("general-purpose");
  expect(resolveAgent(agents, undefined)).toBe("general-purpose");
});
test("ISC-15 Agent forwards the brief without a model override", () => {
  const a = subagentArgs(
    { subagent_type: "Opus", prompt: "do the thing", description: "Do Thing" },
    agents,
  );
  expect(a).toMatchObject({ agent: "Opus", name: "opus" });
  expect(a).not.toHaveProperty("model");
  expect(a.task.indexOf("Return raw results only")).toBeLessThan(
    a.task.indexOf("do the thing"),
  );
  const oldCall = subagentArgs(
    { subagent_type: "Opus", prompt: "x", model: "haiku" } as Parameters<typeof subagentArgs>[0],
    agents,
  );
  expect(oldCall).not.toHaveProperty("model");
});
test("an unknown subagent_type is refused by name, a known one and an omitted one pass", async () => {
  const { unknownAgentRefusal } = await import("../src/agent.ts");
  const refusal = unknownAgentRefusal(agents, "Researcher");
  expect(refusal).toContain('Unknown subagent_type "Researcher"');
  expect(refusal).toContain("Sonnet");
  expect(unknownAgentRefusal(agents, "sonnet")).toBeNull();
  expect(unknownAgentRefusal(agents, undefined)).toBeNull();
});
test("subagentArgs prepends the SubagentRules digest between origin and task when provided", () => {
  const a = subagentArgs(
    { subagent_type: "Sonnet", prompt: "run the build" },
    agents,
    "## Code invariants\n- Allowlist child env.",
  );
  expect(a.task).toContain("## Code invariants");
  expect(a.task.indexOf("Return raw results only")).toBeLessThan(a.task.indexOf("## Code invariants"));
  expect(a.task.indexOf("## Code invariants")).toBeLessThan(a.task.indexOf("run the build"));
});
test("ISC-16 read-only agents get no write tools; Socrates gets no shell", async () => {
  const tools = async (n: string) =>
    /^tools: (.*)$/m.exec(await Bun.file(join(agents, `${n}.md`)).text())![1]!;
  expect(await tools("Fable")).not.toContain("write");
  expect(await tools("Sol")).toContain("bash");
  expect(await tools("Socrates")).toBe("read, grep, find, ls");
  expect(await tools("Sonnet")).toContain("edit");
});
test("a failed or blocked child throws, a good one returns its content", () => {
  expect(() =>
    agentResult({
      result: {
        content: [{ type: "text", text: "blocked by rule" }],
        isError: true,
      },
    }),
  ).toThrow("blocked by rule");
  expect(
    agentResult({ result: { content: [{ type: "text", text: "done" }] } })
      .content as unknown,
  ).toEqual([{ type: "text", text: "done" }]);
});
