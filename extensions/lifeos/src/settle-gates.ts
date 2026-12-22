import { pulseBase } from "./event-bus.ts";

export const SETTLE_GATE_MESSAGE_TYPE = "lifeos-settle-gate";
export const NATIVE_STOP_ACTIVE_KEY = Symbol.for("lifeos/native-stop-active");

export interface PiSettleRequestPayload {
  sessionId: string;
  cwd?: string;
  lastAssistantMessage: string;
  stopHookActive?: boolean;
  messages?: unknown[];
}

export interface PiSettleVerdict {
  ok: boolean;
  decision: "allow" | "block";
  reason?: string;
  gate?: string;
  notes?: string[];
  totalMs: number;
}

/** Extracts the last assistant text directly from pi's live contextMessages array. */
export function lastAssistantMessageText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = messages[i];
    if (!raw || typeof raw !== "object") continue;
    const msg = raw as { role?: unknown; content?: unknown };
    if (msg.role !== "assistant") continue;
    if (typeof msg.content === "string" && msg.content.trim()) return msg.content.trim();
    if (Array.isArray(msg.content)) {
      const text = msg.content
        .map((b) => {
          if (!b || typeof b !== "object") return "";
          const block = b as { type?: unknown; text?: unknown };
          return block.type === "text" && typeof block.text === "string" ? block.text : "";
        })
        .filter(Boolean)
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return "";
}

/** Calls the native settle route, which retains the existing LifeOS gate implementations. */
export async function evaluateSettleGates(
  payload: PiSettleRequestPayload,
  timeoutMs = 15_000,
): Promise<PiSettleVerdict | null> {
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-settle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as PiSettleVerdict;
    return data?.ok && (data.decision === "allow" || data.decision === "block") ? data : null;
  } catch {
    return null;
  }
}

/** Probes Pulse /hooks/pi-settle/health for diagnostics without mutating state. */
export async function probePiSettle(
  timeoutMs = 1500,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-settle/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, detail: `Pulse /hooks/pi-settle/health returned HTTP ${res.status}` };
    const data = (await res.json()) as {
      status?: string;
      nativeDispatchGates?: unknown[];
      stats?: { allowed?: number; blocked?: number; lastTotalMs?: number };
    };
    const count = Array.isArray(data.nativeDispatchGates) ? data.nativeDispatchGates.length : 0;
    const allowed = data.stats?.allowed ?? 0;
    const blocked = data.stats?.blocked ?? 0;
    const ms = data.stats?.lastTotalMs ?? 0;
    return {
      ok: data.status === "ok",
      detail: `${count} native settle gates live (${allowed} allowed, ${blocked} blocked, last ${ms}ms)`,
    };
  } catch {
    return { ok: false, detail: "Pulse /hooks/pi-settle/health unreachable" };
  }
}
