import { pulseBase } from "./event-bus.ts";
import { claudeToolInput, claudeToolName } from "./post-tool-plane.ts";

export type PreToolVerdict = { block: { reason: string } | null; nudge: string | null; updatedInput?: Record<string, unknown> };

const GUARDED_CLAUDE_TOOLS = new Set(["Bash", "Read", "Write", "Edit", "MultiEdit"]);

/** True when the pi tool maps to a guard Pulse evaluates natively. */
export function guardedPreTool(piToolName: string): boolean {
  return GUARDED_CLAUDE_TOOLS.has(claudeToolName(piToolName));
}

/** Builds the Claude-shaped /hooks/pi-pre-tool payload from a pi tool call. */
export function preToolPayload(
  sessionId: string,
  cwd: string,
  piToolName: string,
  input: Record<string, unknown>,
) {
  return {
    sessionId,
    cwd,
    toolName: claudeToolName(piToolName),
    toolInput: claudeToolInput(piToolName, input, cwd),
  };
}

/** POSTs to Pulse; unavailable blocking guards refuse the guarded call. */
export async function requestPreToolGuard(
  payload: { sessionId: string; cwd?: string; toolName: string; toolInput?: Record<string, unknown> },
  timeoutMs = 5000,
): Promise<PreToolVerdict> {
  const unavailable: PreToolVerdict = {
    block: { reason: "LifeOS pre-tool guards unavailable; tool refused." },
    nudge: null,
  };
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-pre-tool`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return unavailable;
    const data = await res.json() as { ok?: unknown; block?: { reason?: unknown }; errors?: unknown; nudge?: unknown; updatedInput?: unknown };
    if (data.ok !== true || (data.errors !== undefined && (!Array.isArray(data.errors) || data.errors.length > 0)) ||
        (data.block !== undefined && (typeof data.block?.reason !== "string" || !data.block.reason)))
      return unavailable;
    const reason = data.block?.reason;
    return {
      block: typeof reason === "string" && reason ? { reason } : null,
      nudge: typeof data.nudge === "string" && data.nudge ? data.nudge : null,
      ...(data.updatedInput && typeof data.updatedInput === "object" && !Array.isArray(data.updatedInput)
        ? { updatedInput: data.updatedInput as Record<string, unknown> } : {}),
    };
  } catch {
    return unavailable;
  }
}

/** Probes Pulse /hooks/pi-pre-tool/health for diagnostics without mutating state. */
export async function probePiPreTool(
  timeoutMs = 1500,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-pre-tool/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, detail: `Pulse /hooks/pi-pre-tool/health returned HTTP ${res.status}` };
    const data = await res.json() as {
      status?: string;
      guards?: unknown[];
      stats?: { requests?: number; errors?: number; lastTotalMs?: number };
    };
    const owned = Array.isArray(data.guards) ? data.guards.length : 0;
    const requests = data.stats?.requests ?? 0;
    const errors = data.stats?.errors ?? 0;
    return {
      ok: data.status === "ok",
      detail: `${owned} pre-tool guards live (${requests} reqs, ${errors} errors, last ${data.stats?.lastTotalMs ?? 0}ms)`,
    };
  } catch {
    return { ok: false, detail: "Pulse /hooks/pi-pre-tool/health unreachable" };
  }
}
