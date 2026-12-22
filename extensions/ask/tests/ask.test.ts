import { expect, test } from "bun:test";
import askExtension, { askUser } from "../index.ts";
import { AskDialog } from "../dialog.ts";
import { visibleWidth } from "@earendil-works/pi-tui";

test("registers the ask tool and demo command", () => {
  const registered: { tools: any[]; command?: string } = { tools: [] };
  askExtension({
    registerTool(tool: unknown) { registered.tools.push(tool); },
    registerCommand(name: string) { registered.command = name; },
  } as never);
  expect(registered.tools.map((tool) => tool.name)).toEqual(["ask", "ask_user_question"]);
  expect(registered.tools.every((tool) => tool.executionMode === "sequential")).toBe(true);
  expect(registered.tools[1].exposure).toBe("model-only");
  expect(registered.tools[1].parameters).toBe(registered.tools[0].parameters);
  expect(registered.command).toBe("ask-demo");
});

test("both Ask tool names return identical answers through their registered handlers", async () => {
  const tools: any[] = [];
  askExtension({ registerTool: (tool: unknown) => tools.push(tool), registerCommand: () => {} } as never);
  const ctx = { mode: "tui", ui: { custom: async () => ({ selected: ["Yes"], custom: null }) } };
  const results = await Promise.all(tools.map((tool) => tool.execute("call", { question: "Continue?" }, undefined, undefined, ctx)));
  expect(results[0]).toEqual(results[1]);
  expect(results[0].details.status).toBe("answered");
});

test("non-interactive use returns unavailable without inventing an answer", async () => {
  const result = await askUser({ question: "Choose?" }, { mode: "rpc" } as never);
  expect(result.details).toEqual({ question: "Choose?", status: "unavailable", selected: [], custom: null });
});

test("renders in the editor area and keeps the answer envelope", async () => {
  let placement: unknown = "not called";
  const ctx = {
    mode: "tui",
    ui: {
      custom: async (_factory: unknown, options?: unknown) => {
        placement = options;
        return { selected: ["Keep it"], custom: null };
      },
    },
  };
  const result = await askUser({ question: "Where should Ask go?", options: [{ label: "Keep it" }] }, ctx as never);
  expect(placement).toBeUndefined();
  expect(result.details).toEqual({
    question: "Where should Ask go?", status: "answered", selected: ["Keep it"], custom: null,
  });
});

test("editor-area card stays inside a narrow terminal", () => {
  const theme = {
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
    bold: (text: string) => text,
  };
  const dialog = new AskDialog(
    { question: "A long question that must wrap in the narrow card?", options: [
      { label: "One especially long option label that cannot fit in one row", description: "A detailed choice" },
      { label: "Another choice" },
    ] },
    { terminal: { rows: 12 }, requestRender: () => {} } as never,
    theme as never,
    { matches: () => false } as never,
    () => {},
  );
  const rows = dialog.render(32);
  expect(rows.length).toBeLessThanOrEqual(12);
  expect(rows.every((row) => visibleWidth(row) <= 32)).toBe(true);
});

test("dismissal remains distinct from an answer in the editor area", async () => {
  const ctx = { mode: "tui", ui: { custom: async () => null } };
  const result = await askUser({ question: "Continue?" }, ctx as never);
  expect(result.details).toEqual({ question: "Continue?", status: "cancelled", selected: [], custom: null });
  expect(result.content[0].text).toContain("Do not infer agreement");
});

test("blank questions and duplicate labels are rejected", async () => {
  await expect(askUser({ question: " " }, { mode: "rpc" } as never)).rejects.toThrow("cannot be blank");
  await expect(askUser({ question: "Choose?", options: [{ label: "A" }, { label: "A" }] }, { mode: "rpc" } as never)).rejects.toThrow("unique");
});
