import type {
  ExtensionAPI,
  ToolCallEvent,
  ToolCallEventResult,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";

import {
  LoopGuard,
  isExactStopRequest,
  type LoopGuardIncident,
} from "./core.ts";

export const LOOP_GUARD_STATE_TYPE = "loop-guard-state";
export const LOOP_GUARD_MESSAGE_TYPE = "loop-guard";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isIncident(value: unknown): value is LoopGuardIncident {
  if (!isRecord(value)) return false;
  return (
    value.version === 1 &&
    typeof value.incidentId === "string" &&
    typeof value.signature === "string" &&
    typeof value.toolName === "string" &&
    typeof value.count === "number" &&
    typeof value.threshold === "number" &&
    typeof value.turnSerial === "number" &&
    (value.evidence === "repeated-preamble" || value.evidence === "stagnant-result")
  );
}

function replayBranch(guard: LoopGuard, entries: readonly unknown[]): void {
  guard.reset();
  for (const value of entries) {
    if (!isRecord(value) || typeof value.type !== "string") continue;

    if (value.type === "model_change") {
      guard.reset();
      continue;
    }
    if (
      value.type === "custom" &&
      value.customType === LOOP_GUARD_STATE_TYPE &&
      isIncident(value.data)
    ) {
      guard.restoreIncident(value.data);
      continue;
    }
    if (value.type !== "message" || !isRecord(value.message)) continue;

    const message = value.message;
    if (message.role === "user") {
      guard.reset();
      continue;
    }
    if (message.role === "assistant") {
      guard.startTurn();
      guard.observeAssistant(message);
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (!isRecord(block) || block.type !== "toolCall") continue;
        if (
          typeof block.id !== "string" ||
          typeof block.name !== "string" ||
          !isRecord(block.arguments)
        ) {
          continue;
        }
        guard.replayToolCall({
          toolCallId: block.id,
          toolName: block.name,
          input: block.arguments,
        });
      }
      continue;
    }
    if (
      message.role === "toolResult" &&
      typeof message.toolCallId === "string" &&
      typeof message.toolName === "string" &&
      Array.isArray(message.content)
    ) {
      guard.recordToolResult({
        toolCallId: message.toolCallId,
        toolName: message.toolName,
        input: {},
        content: message.content,
        isError: message.isError === true,
      });
    }
  }
}

function blockedLoopGuardToolCallResult(
  decision: Extract<ReturnType<LoopGuard["beforeToolCall"]>, { block: true }>,
): ToolCallEventResult {
  return {
    block: true,
    reason: decision.reason,
  };
}

export function enforceLoopGuardToolCall(
  pi: ExtensionAPI,
  guard: LoopGuard,
  event: ToolCallEvent,
): ToolCallEventResult | undefined {
  const decision = guard.beforeToolCall({
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    input: event.input as Record<string, unknown>,
  });
  if (!decision.block) return undefined;

  if (decision.incident && decision.correction) {
    pi.appendEntry(LOOP_GUARD_STATE_TYPE, decision.incident);
    pi.sendMessage(
      {
        customType: LOOP_GUARD_MESSAGE_TYPE,
        content: decision.correction,
        display: true,
        details: decision.incident,
      },
      { deliverAs: "steer" },
    );
  }
  return blockedLoopGuardToolCallResult(decision);
}

export function recordLoopGuardToolResult(
  guard: LoopGuard,
  event: ToolResultEvent,
): void {
  guard.recordToolResult({
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    input: event.input,
    content: event.content,
    isError: event.isError,
  });
}

export function installLoopGuardLifecycle(
  pi: ExtensionAPI,
  guard: LoopGuard,
): void {
  let replayWarningShown = false;
  const restore = (entries: readonly unknown[], notify?: (message: string) => void) => {
    try {
      replayBranch(guard, entries);
      replayWarningShown = false;
    } catch {
      guard.reset();
      if (!replayWarningShown) {
        replayWarningShown = true;
        notify?.("Loop guard could not replay session state; monitoring restarted cleanly.");
      }
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    restore(
      ctx.sessionManager.getBranch(),
      ctx.hasUI ? (message) => ctx.ui.notify(message, "warning") : undefined,
    );
  });

  pi.on("session_tree", async (_event, ctx) => {
    restore(
      ctx.sessionManager.getBranch(),
      ctx.hasUI ? (message) => ctx.ui.notify(message, "warning") : undefined,
    );
  });

  pi.on("turn_start", () => {
    guard.startTurn();
  });

  pi.on("message_end", (event) => {
    guard.observeAssistant(event.message);
  });

  pi.on("input", (event, ctx) => {
    if (event.source === "extension") return { action: "continue" };
    if (isExactStopRequest(event.text) && !ctx.isIdle()) {
      guard.requestHardStop();
      ctx.abort();
      return { action: "continue" };
    }
    guard.reset();
    return { action: "continue" };
  });

  pi.on("model_select", (event) => {
    if (event.source !== "restore") guard.reset();
  });

  pi.on("agent_settled", () => {
    guard.clearTurn();
  });

  pi.on("session_shutdown", () => {
    guard.reset();
  });
}
