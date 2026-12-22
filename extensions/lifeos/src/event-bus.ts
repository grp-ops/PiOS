import { resolvePulseBase } from "./portable.ts";

export type PiRunOrigin = { kind: "user" } | { kind: "custom"; timestamp: number; customType: string };

/** Reads the run owner from pi's before_agent_start event without inspecting prompt text. */
export function runOriginOf(event: { messageType?: unknown; message?: unknown }): PiRunOrigin | null {
  if (event.messageType === "user") return { kind: "user" };
  if (event.messageType !== "custom" || !event.message || typeof event.message !== "object") return null;
  const message = event.message as { customType?: unknown; timestamp?: unknown };
  return typeof message.customType === "string" && message.customType &&
    typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
    ? { kind: "custom", customType: message.customType, timestamp: message.timestamp }
    : null;
}

export type PiEventPayload =
  | {
      type: "session.start";
      sessionId: string;
      cwd?: string;
      reason?: string;
      voiceId?: string;
    }
  | {
      type: "session.end";
      sessionId: string;
      cwd?: string;
      transcriptPath?: string;
      reason?: "quit" | "reload" | "new" | "resume" | "fork";
    }
  | {
      type: "tool.finished";
      sessionId: string;
      cwd?: string;
      toolName: string;
      toolCallId?: string;
      toolInput?: Record<string, unknown>;
      toolOutput?: unknown;
      isError?: boolean;
      durationMs?: number;
    }
  | {
      type: "stop.failed";
      sessionId: string;
      cwd?: string;
      error?: string;
      errorDetails?: string;
      lastAssistantMessage?: string;
    }
  | {
      type: "turn.settled";
      sessionId: string;
      cwd?: string;
      lastAssistantMessage?: string;
      voiceId?: string;
      aborted?: boolean;
      messages?: unknown[];
      runOrigin?: PiRunOrigin;
      channel?: string;
      texting?: boolean;
      transcriptPath?: string;
    }
  | {
      type: "subagent.started";
      sessionId: string;
      cwd?: string;
      agentId: string;
      agentName: string;
      agentType: string;
      description: string;
      promptChars: number;
      promptSha256: string;
      model?: string;
      sessionModel?: string;
      agentsDir?: string;
    }
  | {
      type: "subagent.stopped";
      sessionId: string;
      cwd?: string;
      agentId?: string;
      agentName?: string;
      agentType?: string;
      voiceId?: string;
      lastAssistantMessage?: string;
    }
  | {
      type: "permission.blocked";
      sessionId: string;
      cwd?: string;
      message: string;
      channel?: string;
      texting?: boolean;
    }
  | {
      type: "config.changed";
      sessionId: string;
      cwd?: string;
      configPath?: string;
      configKey?: string;
    };

/** The session's LifeOS notification channel, sniffed the way hooks/lib/notification-channel.ts does. */
export function notificationChannel(env: NodeJS.ProcessEnv = process.env): string {
  if (env.LIFEOS_NOTIFICATION_CHANNEL) return env.LIFEOS_NOTIFICATION_CHANNEL;
  if (env.TERM || env.TERM_PROGRAM || env.KITTY_WINDOW_ID || env.SSH_TTY) return "desktop";
  return "headless";
}

/** Resolves the Pulse or local pi-proxy base URL from env or install presence. */
export function pulseBase(): string {
  return resolvePulseBase();
}

/** Sends one typed observer event to Pulse /hooks/pi-events, failing open on any error. */
export async function emitPiEvent(
  event: PiEventPayload,
  timeoutMs = 1500,
): Promise<boolean> {
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Checks Pulse /hooks/pi-events/health for diagnostics without mutating state. */
export async function probePiEventBus(
  timeoutMs = 1500,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-events/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, detail: `Pulse /hooks/pi-events/health returned HTTP ${res.status}` };
    const data = (await res.json()) as {
      status?: string;
      migratedObservers?: unknown[];
      stats?: { received?: number; coalesced?: number };
    };
    const count = Array.isArray(data.migratedObservers) ? data.migratedObservers.length : 0;
    const received = data.stats?.received ?? 0;
    const coalesced = data.stats?.coalesced ?? 0;
    return {
      ok: data.status === "ok",
      detail: `${count} observers live (${received} received, ${coalesced} coalesced)`,
    };
  } catch {
    return { ok: false, detail: "Pulse /hooks/pi-events/health unreachable" };
  }
}

/** Extracts text blocks from a pi message or tool result object. */
function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const b = block as { type?: unknown; text?: unknown };
      return b.type === "text" && typeof b.text === "string" ? b.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Extracts the latest assistant text from pi's in-memory session branch. */
export function extractLastAssistantText(branch: readonly unknown[]): string {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry || typeof entry !== "object") continue;
    const e = entry as { type?: unknown; message?: { role?: unknown; content?: unknown } };
    if (e.type !== "message" || e.message?.role !== "assistant") continue;
    const text = textFromContent(e.message.content).trim();
    if (text) return text;
  }
  return "";
}

/** Extracts a bounded string preview from a pi tool_execution_end result. */
export function extractToolOutput(result: unknown, maxChars = 4000): string {
  if (!result || typeof result !== "object") return typeof result === "string" ? result.slice(0, maxChars) : "";
  const text = textFromContent((result as { content?: unknown }).content);
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}
