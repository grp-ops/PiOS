import { readFileSync } from "node:fs";
import { join } from "node:path";

const VOICE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const PROMPT_MODEL_RE = /^[a-z0-9][a-z0-9._:/-]{0,127}$/i;

export type PiVoiceConfig = {
  voiceId: string | null;
  startupCatchphrase: string | string[] | undefined;
  startupSound: string | undefined;
};

/** Validates a voice identifier accepted by Pulse and pocket-tts. */
export function parseVoiceId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("..") || !VOICE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

/** Validates a local model identifier for prompt processing. */
export function parsePromptModel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("..") || !PROMPT_MODEL_RE.test(trimmed)) return null;
  return trimmed;
}

/** Reads optional pi voice overrides from <agentDir>/settings.json under the "lifeos" key. */
export function readPiVoiceConfig(agentDir: string): PiVoiceConfig {
  try {
    const raw = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as {
      lifeos?: Record<string, unknown>;
    };
    const lifeos = raw?.lifeos;
    if (!lifeos || typeof lifeos !== "object") {
      return { voiceId: null, startupCatchphrase: undefined, startupSound: undefined };
    }
    const voiceId = parseVoiceId(lifeos.voiceId);
    let startupCatchphrase: string | string[] | undefined;
    if (lifeos.startupCatchphrase === false) {
      startupCatchphrase = "";
    } else if (typeof lifeos.startupCatchphrase === "string") {
      startupCatchphrase = lifeos.startupCatchphrase.trim();
    } else if (Array.isArray(lifeos.startupCatchphrase)) {
      startupCatchphrase = lifeos.startupCatchphrase
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim())
        .filter((v) => v.length > 0);
    }
    let startupSound: string | undefined;
    if (typeof lifeos.startupSound === "string") {
      const trimmed = lifeos.startupSound.trim();
      if (trimmed.length > 0) startupSound = trimmed;
    }
    return { voiceId, startupCatchphrase, startupSound };
  } catch {
    return { voiceId: null, startupCatchphrase: undefined, startupSound: undefined };
  }
}

/** Reads optional lifeos.promptModel override from <agentDir>/settings.json. */
export function readPiPromptModel(agentDir: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as {
      lifeos?: Record<string, unknown>;
    };
    return parsePromptModel(raw?.lifeos?.promptModel);
  } catch {
    return null;
  }
}

/** Syncs process env LIFEOS_VOICE_ID to pi's configured voiceId, clearing it when unset. */
export function syncPiVoiceEnv(
  agentDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const { voiceId } = readPiVoiceConfig(agentDir);
  if (voiceId) {
    env.LIFEOS_VOICE_ID = voiceId;
  } else {
    delete env.LIFEOS_VOICE_ID;
  }
  return voiceId;
}
