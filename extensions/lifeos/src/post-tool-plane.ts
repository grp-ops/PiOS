import { pulseBase } from "./event-bus.ts";
import { normalizePath } from "./paths.ts";

export const POST_TOOL_FEEDBACK_HEADER = "[PostToolUse hook feedback]";

const PI_TO_CLAUDE: Record<string, string> = {
  bash: "Bash",
  safe_bash: "Bash",
  monitor_bash: "Bash",
  bg_run: "Bash",
  powershell: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  grep: "Grep",
  find: "Glob",
  ls: "LS",
};

const PATH_TOOLS = new Set(["read", "write", "edit"]);

export interface PiPostToolPayload {
  sessionId: string;
  cwd?: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  toolResponse: Record<string, unknown>;
  isError: boolean;
  durationMs?: number;
  toolCallId?: string;
  transcriptPath?: string;
  nativeObserverVersion?: 1;
}

/** Maps a pi tool name to the Claude hook name the LifeOS hooks speak. */
export function claudeToolName(piToolName: string): string {
  return PI_TO_CLAUDE[piToolName] ?? piToolName;
}

/** Maps pi tool input to the Claude-shaped hook input, with `file_path` resolved against `cwd`. */
export function claudeToolInput(
  piToolName: string,
  input: Record<string, unknown> | undefined,
  cwd: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(input ?? {}) };
  if (PATH_TOOLS.has(piToolName) && typeof out.path === "string") {
    try {
      out.file_path = normalizePath(out.path, cwd);
    } catch {
      out.file_path = out.path;
    }
  }
  if (piToolName === "edit" && Array.isArray(out.edits)) {
    const edits = out.edits as Array<{ oldText?: unknown; newText?: unknown }>;
    out.old_string = edits.map((e) => typeof e?.oldText === "string" ? e.oldText : "").join("\n");
    out.new_string = edits.map((e) => typeof e?.newText === "string" ? e.newText : "").join("\n");
  }
  if (piToolName === "grep" && typeof out.ignoreCase === "boolean") out["-i"] = out.ignoreCase;
  return out;
}

/** Renders pi result blocks into the Claude hook tool_response text. */
function resultText(content: readonly { type: string; text?: string }[]): string {
  return content
    .map((block) => block.type === "text" && typeof block.text === "string" ? block.text : "[image]")
    .join("\n");
}

/** Builds the Claude-shaped tool response from pi result content. */
export function claudeToolResponse(
  content: readonly { type: string; text?: string }[],
  isError: boolean,
): Record<string, unknown> {
  return { output: resultText(content), content, is_error: isError };
}

/** Posts normalized feedback; a matched ClaimProbe can extend the deadline only after Pulse acknowledges it. */
export async function requestPostToolFeedback(
  payload: PiPostToolPayload,
  timeoutMs = 1200,
  matchedDeadlineMs?: number,
): Promise<string[]> {
  const controller = new AbortController();
  const startedAt = performance.now();
  let timer = setTimeout(() => controller.abort(), timeoutMs);
  let hardDeadline: ReturnType<typeof setTimeout> | undefined;
  const feedback = (data: unknown): string[] => {
    if (!data || typeof data !== "object") return [];
    const answer = data as { ok?: unknown; feedback?: unknown };
    if (answer.ok !== true || !Array.isArray(answer.feedback)) return [];
    return answer.feedback
      .filter((line): line is string => typeof line === "string" && line.trim().length > 0)
      .map((line) => line.trim());
  };
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-post-tool`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(matchedDeadlineMs ? { Accept: "application/x-ndjson" } : {}) },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) return [];
    if (matchedDeadlineMs && res.headers.get("content-type")?.startsWith("application/x-ndjson")) {
      if (!res.body) return [];
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      let accepted = false;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return [];
        pending += decoder.decode(value, { stream: true });
        if (pending.length > 64 * 1024) return [];
        let newline: number;
        while ((newline = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          const data = JSON.parse(line) as { accepted?: unknown; heartbeat?: unknown; ok?: unknown };
          if (data.accepted === true && !accepted) {
            accepted = true;
            clearTimeout(timer);
            timer = setTimeout(() => controller.abort(), timeoutMs);
            hardDeadline = setTimeout(() => controller.abort(), Math.max(1, matchedDeadlineMs - (performance.now() - startedAt)));
          } else if (data.heartbeat === true && accepted) {
            clearTimeout(timer);
            timer = setTimeout(() => controller.abort(), timeoutMs);
          } else if (data.ok === true) return feedback(data);
          else return [];
        }
      }
    }
    return feedback(await res.json());
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    if (hardDeadline) clearTimeout(hardDeadline);
  }
}

/** Probes Pulse /hooks/pi-post-tool/health for diagnostics without mutating state. */
export async function probePiPostTool(
  timeoutMs = 1500,
): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-post-tool/health`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, detail: `Pulse /hooks/pi-post-tool/health returned HTTP ${res.status}` };
    const data = (await res.json()) as {
      status?: string;
      migratedPostToolHooks?: unknown[];
      stats?: { requests?: number; errors?: number; lastTotalMs?: number };
    };
    const owned = Array.isArray(data.migratedPostToolHooks) ? data.migratedPostToolHooks.length : 0;
    const requests = data.stats?.requests ?? 0;
    const errors = data.stats?.errors ?? 0;
    return {
      ok: data.status === "ok",
      detail: `${owned} post-tool hooks live (${requests} reqs, ${errors} errors, last ${data.stats?.lastTotalMs ?? 0}ms)`,
    };
  } catch {
    return { ok: false, detail: "Pulse /hooks/pi-post-tool/health unreachable" };
  }
}

/** Drops lines addressed to the primary session: a child runs its brief, not the Algorithm. */
export function primaryOnlyFeedback(line: string): boolean {
  return /^\s*🧭\s*ALGO-NUDGE/u.test(line);
}

/** Formats the feedback block appended after a chained tool result. */
export function postToolFeedbackText(
  feedback: readonly string[],
  options: { primarySession?: boolean } = {},
): string | null {
  const kept = options.primarySession === false
    ? feedback.filter((line) => !primaryOnlyFeedback(line))
    : [...feedback];
  if (kept.length === 0) return null;
  return `\n\n${POST_TOOL_FEEDBACK_HEADER}\n${kept.join("\n\n")}`;
}
