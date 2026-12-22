import { DEFAULT_PULSE_URL, type FetchLike } from "./types.ts";

// Upstream Pulse routes piOS reuses.
export const UPSTREAM_SKILL_GUARD_PATH = "/hooks/skill-guard";
export const UPSTREAM_AGENT_GUARD_PATH = "/hooks/agent-guard";
export const UPSTREAM_PULSE_HEALTH_PATH = "/api/pulse/health";

// Upstream's default blocked skill list, applied locally when Pulse is unavailable.
export const DEFAULT_BLOCKED_SKILLS: readonly string[] = ["keybindings-help"];

// Default timeout for upstream Pulse calls.
export const DEFAULT_PULSE_TIMEOUT_MS = 1500;

// Hosts accepted for upstream Pulse.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

// Verdict from a reused upstream guard or its local fallback.
export interface UpstreamGuardVerdict {
  decision: "allow" | "deny";
  reason?: string;
  additionalContext?: string;
  source: "upstream" | "local";
  upstreamError?: string;
}

// Tool input sent to /hooks/agent-guard.
export interface AgentGuardInput {
  run_in_background?: boolean;
  subagent_type?: string;
  model?: string;
  prompt?: string;
  description?: string;
  name?: string;
}

// Options for the upstream Pulse client.
export interface UpstreamPulseOptions {
  pulseUrl?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  blockedSkills?: readonly string[];
}

// Reachability of upstream Pulse.
export interface PulseHealth {
  reachable: boolean;
  status?: number;
  error?: string;
}

// Client for upstream Pulse guards.
export interface UpstreamPulseClient {
  readonly baseUrl: string;
  skillGuard(input: { skill: string }): Promise<UpstreamGuardVerdict>;
  agentGuard(input: AgentGuardInput): Promise<UpstreamGuardVerdict>;
  health(): Promise<PulseHealth>;
}

// Parses a Pulse URL and refuses anything but http on a loopback host.
export function parseLoopbackUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`upstream Pulse URL is not a URL: ${raw}`);
  }
  if (url.protocol !== "http:")
    throw new Error(`upstream Pulse URL must use http on loopback: ${raw}`);
  if (!LOOPBACK_HOSTS.has(url.hostname))
    throw new Error(
      `upstream Pulse URL must be loopback (127.0.0.1, localhost, ::1): ${raw}`,
    );
  return url;
}

// Evaluates the skill guard locally against the blocked list.
export function localSkillGuard(
  skill: string,
  blocked: readonly string[] = DEFAULT_BLOCKED_SKILLS,
): UpstreamGuardVerdict {
  const name = skill.toLowerCase().trim();
  if (blocked.includes(name)) {
    return {
      decision: "deny",
      reason: `BLOCKED: "${name}" is a known false-positive skill. Continue with the task that was actually requested.`,
      source: "local",
    };
  }
  return { decision: "allow", source: "local" };
}

// Outcome of parsing an upstream guard response.
type ParsedGuard =
  | { kind: "verdict"; verdict: UpstreamGuardVerdict }
  | { kind: "malformed"; error: string };

// Parses the upstream PreToolUse hook response contract.
async function parseGuardResponse(res: Response): Promise<ParsedGuard> {
  if (res.status !== 200)
    return { kind: "malformed", error: `HTTP ${res.status}` };
  const text = await res.text();
  if (text.trim().length === 0)
    return {
      kind: "verdict",
      verdict: { decision: "allow", source: "upstream" },
    };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "malformed", error: "response is not JSON" };
  }
  const out =
    body && typeof body === "object"
      ? (body as { hookSpecificOutput?: unknown }).hookSpecificOutput
      : undefined;
  if (!out || typeof out !== "object")
    return { kind: "malformed", error: "response has no hookSpecificOutput" };
  const o = out as {
    permissionDecision?: unknown;
    permissionDecisionReason?: unknown;
    additionalContext?: unknown;
  };
  if (o.permissionDecision !== "allow" && o.permissionDecision !== "deny")
    return { kind: "malformed", error: "unknown permissionDecision" };
  const verdict: UpstreamGuardVerdict = {
    decision: o.permissionDecision,
    source: "upstream",
  };
  if (typeof o.permissionDecisionReason === "string")
    verdict.reason = o.permissionDecisionReason;
  if (typeof o.additionalContext === "string")
    verdict.additionalContext = o.additionalContext;
  return { kind: "verdict", verdict };
}

// Creates a client that reuses upstream guards and applies each guard's offline contract.
export function createUpstreamPulseClient(
  opts: UpstreamPulseOptions = {},
): UpstreamPulseClient {
  const base = parseLoopbackUrl(opts.pulseUrl ?? DEFAULT_PULSE_URL);
  const baseUrl = base.origin;
  const doFetch: FetchLike =
    opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PULSE_TIMEOUT_MS;
  const blocked = opts.blockedSkills ?? DEFAULT_BLOCKED_SKILLS;

  const post = async (
    path: string,
    toolName: string,
    toolInput: object,
  ): Promise<ParsedGuard> => {
    try {
      const res = await doFetch(`${baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: toolName,
          tool_input: toolInput,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return await parseGuardResponse(res);
    } catch (err) {
      return {
        kind: "malformed",
        error: `unreachable: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };

  return {
    baseUrl,
    async skillGuard(input) {
      const skill = typeof input.skill === "string" ? input.skill : "";
      const parsed = await post(UPSTREAM_SKILL_GUARD_PATH, "Skill", { skill });
      if (parsed.kind === "verdict") return parsed.verdict;
      return {
        ...localSkillGuard(skill, blocked),
        upstreamError: parsed.error,
      };
    },
    async agentGuard(input) {
      const parsed = await post(UPSTREAM_AGENT_GUARD_PATH, "Agent", input);
      if (parsed.kind === "verdict") return parsed.verdict;
      return {
        decision: "allow",
        source: "local",
        upstreamError: parsed.error,
      };
    },
    async health() {
      try {
        const res = await doFetch(`${baseUrl}${UPSTREAM_PULSE_HEALTH_PATH}`, {
          signal: AbortSignal.timeout(timeoutMs),
        });
        await res.body?.cancel();
        return { reachable: res.status < 500, status: res.status };
      } catch (err) {
        return {
          reachable: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
