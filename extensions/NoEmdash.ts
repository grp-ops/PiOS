/**
 * NOTE: Replace em and en dashes in assistant text and every tool call argument.
 */
import { fileURLToPath } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const DASH_PATTERN = /[\u2014\u2013]/g;
const SUBAGENT_POLICY_EXTENSIONS_KEY = Symbol.for(
  "pi-subagents/mandatory-policy-extensions",
);
const EXTENSION_PATH = fileURLToPath(import.meta.url);

function scrub(input: string): string {
  return input.replace(DASH_PATTERN, "-");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function scrubValue(
  value: unknown,
  shouldSkip: (key: string) => boolean,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") return scrub(value);
  if (!isRecord(value) || seen.has(value)) return value;

  seen.add(value);
  for (const key of Object.keys(value)) {
    if (!shouldSkip(key)) value[key] = scrubValue(value[key], shouldSkip, seen);
  }
  return value;
}

function scrubToolInput(toolName: string, input: unknown): void {
  // edit selectors remain verbatim to match existing file content.
  const shouldSkip = (key: string) => toolName === "edit" && key === "oldText";
  scrubValue(input, shouldSkip);
}

function registerSubagentPolicy(): void {
  const shared = globalThis as typeof globalThis & {
    [SUBAGENT_POLICY_EXTENSIONS_KEY]?: Set<string>;
  };
  const registry = shared[SUBAGENT_POLICY_EXTENSIONS_KEY] ?? new Set<string>();
  registry.add(EXTENSION_PATH);
  shared[SUBAGENT_POLICY_EXTENSIONS_KEY] = registry;
}

export default function register(pi: ExtensionAPI) {
  registerSubagentPolicy();
  pi.on("message_end", async (event) => {
    if (event.message?.role !== "assistant") return;
    const content = event.message.content;
    if (!Array.isArray(content)) return;

    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") {
        block.text = scrub(block.text);
      }
      if (block?.type === "thinking" && typeof block.thinking === "string") {
        block.thinking = scrub(block.thinking);
      }
      if (block?.type === "toolCall" && isRecord(block.arguments)) {
        scrubToolInput(block.name, block.arguments);
      }
    }

    return { message: event.message };
  });

  pi.on("tool_call", async (event) => {
    scrubToolInput(event.toolName, event.input);
  });
}
