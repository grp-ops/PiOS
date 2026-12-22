import { statSync } from "node:fs";
import { pulseBase } from "./event-bus.ts";

export interface PiTranscriptSessionManager {
  getSessionId: () => string;
  getSessionFile?: () => string | undefined;
}

export interface PiPromptTranscriptSource {
  transcriptPath: string;
  piTranscriptOffset: number;
  sessionFile?: string;
  transcriptPending: boolean;
  noSession: boolean;
}

export interface PiPromptDispatchPayload {
  sessionId: string;
  cwd?: string;
  prompt: string;
  model?: string;
  transcriptPath: string;
  piTranscriptOffset: number;
  sessionFile?: string;
  agentDir: string;
  transcriptPending: boolean;
  noSession: boolean;
  channel?: string;
  voiceId?: string;
  promptModel?: string;
  nativePromptVersion: 1;
}

/** Resolves the native pi transcript source for TurnRecord without ever writing a Claude-format copy. */
export function resolvePiTranscriptSource(manager: PiTranscriptSessionManager): PiPromptTranscriptSource {
  const sessionId = manager.getSessionId();
  const sessionFile = manager.getSessionFile?.();
  if (!sessionFile) {
    return {
      transcriptPath: `pi://no-session/${sessionId}`,
      piTranscriptOffset: 0,
      transcriptPending: false,
      noSession: true,
    };
  }
  try {
    const info = statSync(sessionFile);
    if (!info.isFile()) {
      throw new Error(`Pi session transcript is not a file: ${sessionFile}`);
    }
    return {
      transcriptPath: sessionFile,
      piTranscriptOffset: info.size,
      sessionFile,
      transcriptPending: false,
      noSession: false,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        transcriptPath: sessionFile,
        piTranscriptOffset: 0,
        sessionFile,
        transcriptPending: true,
        noSession: false,
      };
    }
    throw error;
  }
}

/** Dispatches the UserPromptSubmit side-effect plane to Pulse /hooks/pi-prompt; fails open with detail. */
export async function dispatchPiPrompt(
  payload: PiPromptDispatchPayload,
  timeoutMs = 3000,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${pulseBase()}/hooks/pi-prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
