import { pulseBase } from "./event-bus.ts";

export type GuardVerdict = { blocked: boolean; reason?: string };
export type Fetcher = (
  url: string,
  init: RequestInit,
) => Promise<{ text(): Promise<string>; status?: number; ok?: boolean }>;

/** An HTTP hook failure does not block on Claude Code, and SkillGuard and AgentGuard only run while Pulse does. */
export async function callGuard(
  path: "skill-guard" | "agent-guard",
  toolName: string,
  toolInput: Record<string, unknown>,
  sessionId: string,
  fetcher: Fetcher = fetch,
): Promise<GuardVerdict> {
  let res: { text(): Promise<string>; status?: number; ok?: boolean };
  let body: string;
  try {
    res = await fetcher(`${pulseBase()}/hooks/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: toolName,
        tool_input: toolInput,
        session_id: sessionId,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    body = await res.text();
  } catch {
    return { blocked: true, reason: `LifeOS: ${path} unavailable; call refused.` };
  }

  const status = typeof res.status === "number" ? res.status : undefined;
  if (status === undefined) {
    return { blocked: true, reason: `LifeOS: ${path} returned no HTTP status; call refused.` };
  }
  if (status < 200 || status >= 300) {
    return { blocked: true, reason: `LifeOS: ${path} returned HTTP ${status}; call refused.` };
  }
  if (res.ok === false) {
    return { blocked: true, reason: `LifeOS: ${path} returned an unhealthy response; call refused.` };
  }

  const trimmed = body.trim();
  if (!trimmed) {
    // Pulse's SkillGuard and AgentGuard allow a call with an empty 200 body.
    return { blocked: false };
  }

  let parsed: {
    decision?: string;
    permissionDecision?: string;
    ok?: boolean;
    error?: unknown;
    reason?: string;
    hookSpecificOutput?: {
      permissionDecision?: string;
      permissionDecisionReason?: string;
    };
  };
  try {
    parsed = JSON.parse(trimmed) as typeof parsed;
  } catch {
    return { blocked: true, reason: `LifeOS: ${path} returned an unusable verdict; call refused.` };
  }

  const verdicts = [
    parsed.hookSpecificOutput?.permissionDecision,
    parsed.permissionDecision,
    parsed.decision,
  ].filter((verdict): verdict is string => typeof verdict === "string");
  if (verdicts.some((verdict) => verdict === "deny" || verdict === "block")) {
    return {
      blocked: true,
      reason:
        parsed.reason ??
        parsed.hookSpecificOutput?.permissionDecisionReason ??
        `${path} refused this call`,
    };
  }
  if (parsed.ok === false || (parsed.error !== undefined && parsed.error !== null)) {
    return {
      blocked: true,
      reason: typeof parsed.error === "string" ? parsed.error : `${path} returned an error; call refused.`,
    };
  }
  if (!verdicts.includes("allow")) {
    return { blocked: true, reason: `LifeOS: ${path} returned no explicit allow verdict; call refused.` };
  }
  return { blocked: false };
}
