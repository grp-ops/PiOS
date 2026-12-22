import { pulseBase } from "./event-bus.ts";

export const LIFEOS_CONTEXT_TYPE = "lifeos-context";

/** Counts only direct terminal input, never extension or queued steering, as a short-reply source. */
export function trustedShortReplyInput(
  event: { text: string; source: string; streamingBehavior?: string },
  mode: string,
): boolean {
  return (
    /^[yc]$/i.test(event.text.trim()) &&
    event.source === "interactive" &&
    mode === "tui" &&
    event.streamingBehavior !== "steer"
  );
}

/** Reads only a completed assistant turn in pi's current, post-compaction model context. */
export function precedingAssistantText(
  messages: readonly unknown[],
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as {
      role?: unknown;
      stopReason?: unknown;
      content?: unknown;
    } | null;
    if (message?.role === "user") return null;
    if (message?.role !== "assistant") continue;
    if (message.stopReason !== "stop" || !Array.isArray(message.content))
      return null;
    const text = message.content
      .filter(
        (part): part is { type: "text"; text: string } =>
          !!part && part.type === "text" && typeof part.text === "string",
      )
      .map((part) => part.text)
      .join("\n")
      .trim();
    return text && text.length <= 6000 ? text : null;
  }
  return null;
}

export interface PiContextBlock {
  source: string;
  text: string;
}

export interface PiContextRequestPayload {
  phase: "session_start" | "prompt" | "subagent_start";
  sessionId: string;
  cwd?: string;
  source?: string;
  channel?: string;
  prompt?: string;
  promptId?: string;
  model?: string;
  sessionTitle?: string;
  sshConnection?: string;
  lastAssistantMessage?: string;
  trustedTerminal?: boolean;
  agentType?: string;
}

export interface PiContextResult {
  ok: boolean;
  phase: "session_start" | "prompt" | "subagent_start";
  blocks: PiContextBlock[];
  sessionTitle?: string;
  errors: string[];
  timingsMs: Record<string, number>;
  totalMs: number;
}

/** Fetches composed LifeOS context from Pulse /hooks/pi-context, returning null on any failure. */
export async function fetchPiContext(
  payload: PiContextRequestPayload,
  timeoutMs = 4000,
): Promise<PiContextResult | null> {
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-context`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as PiContextResult;
    return data?.ok && Array.isArray(data.blocks) ? data : null;
  } catch {
    return null;
  }
}

/** Fetches the LifeOS SubagentRules digest from Pulse /hooks/pi-context, failing open to null. */
export async function fetchSubagentRules(
  sessionId: string,
  cwd?: string,
  timeoutMs = 1500,
  agentType?: string,
): Promise<string | null> {
  const res = await fetchPiContext(
    {
      phase: "subagent_start",
      sessionId,
      ...(cwd ? { cwd } : {}),
      ...(agentType ? { agentType } : {}),
    },
    timeoutMs,
  );
  if (!res) return null;
  return buildContextMessage(res.blocks)?.content ?? null;
}

/** Probes Pulse /hooks/pi-context/health for diagnostics without mutating state. */
export async function probePiContext(
  timeoutMs = 1500,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-context/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok)
      return {
        ok: false,
        detail: `Pulse /hooks/pi-context/health returned HTTP ${res.status}`,
      };
    const data = (await res.json()) as {
      status?: string;
      migratedContextHooks?: unknown[];
      stats?: { requests?: number; lastTotalMs?: number };
    };
    const count = Array.isArray(data.migratedContextHooks)
      ? data.migratedContextHooks.length
      : 0;
    const reqs = data.stats?.requests ?? 0;
    const ms = data.stats?.lastTotalMs ?? 0;
    return {
      ok: data.status === "ok",
      detail: `${count} composers live (${reqs} reqs, last ${ms}ms)`,
    };
  } catch {
    return { ok: false, detail: "Pulse /hooks/pi-context/health unreachable" };
  }
}

/** Probes Pulse /hooks/pi-prompt/health for diagnostics without mutating state. */
export async function probePiPrompt(
  timeoutMs = 1500,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-prompt/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok)
      return {
        ok: false,
        detail: `Pulse /hooks/pi-prompt/health returned HTTP ${res.status}`,
      };
    const data = (await res.json()) as {
      status?: string;
      migratedPromptHooks?: unknown[];
      stats?: { requests?: number; lastTotalMs?: number };
    };
    const count = Array.isArray(data.migratedPromptHooks)
      ? data.migratedPromptHooks.length
      : 0;
    const reqs = data.stats?.requests ?? 0;
    const ms = data.stats?.lastTotalMs ?? 0;
    return {
      ok: data.status === "ok",
      detail: `${count} prompt hooks live (${reqs} reqs, last ${ms}ms)`,
    };
  } catch {
    return { ok: false, detail: "Pulse /hooks/pi-prompt/health unreachable" };
  }
}

/** Joins non-empty context blocks into one hidden message body with source metadata. */
export function buildContextMessage(blocks: readonly PiContextBlock[]): {
  content: string;
  sources: string[];
} | null {
  const kept = blocks.filter(
    (b) => typeof b.text === "string" && b.text.trim().length > 0,
  );
  if (kept.length === 0) return null;
  return {
    content: kept.map((b) => b.text.trim()).join("\n\n"),
    sources: kept.map((b) => b.source),
  };
}

/** Moves a lifeos-context custom message immediately ahead of the preceding user message. */
export function hoistLifeosContext<T>(messages: T[]): T[] {
  let changed = false;
  const out = [...messages];
  for (let i = 1; i < out.length; i++) {
    const cur = out[i] as { role?: unknown; customType?: unknown } | null;
    const prev = out[i - 1] as { role?: unknown } | null;
    if (
      cur?.role === "custom" &&
      cur.customType === LIFEOS_CONTEXT_TYPE &&
      prev?.role === "user"
    ) {
      out[i - 1] = out[i]!;
      out[i] = prev as T;
      changed = true;
    }
  }
  return changed ? out : messages;
}
