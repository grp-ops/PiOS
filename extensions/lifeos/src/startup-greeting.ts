import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readPiVoiceConfig } from "./voice-config.ts";
import { notificationChannel } from "./event-bus.ts";

const DA_IDENTITY_RELPATH = join("LIFEOS", "USER", "DIGITAL_ASSISTANT", "DA_IDENTITY.md");

/** Frontmatter block of a markdown file, or "" when the file has none. */
function frontmatter(text: string): string {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  return m ? m[1] : "";
}

/** Reads install settings.json safely, returning {} on error. */
function readInstallSettings(install: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(join(install, "settings.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Reads DA_IDENTITY.md from the install, returning "" when missing or unreadable. */
function readIdentityText(install: string): string {
  const identityPath = join(install, DA_IDENTITY_RELPATH);
  if (!existsSync(identityPath)) return "";
  try {
    return readFileSync(identityPath, "utf8");
  } catch {
    return "";
  }
}

/** The DA name from settings.daidentity.name, else the DA_IDENTITY.md Name line. */
function daName(settings: Record<string, unknown>, identityText: string): string | null {
  const fromSettings = (settings.daidentity as Record<string, unknown> | undefined)?.name;
  if (typeof fromSettings === "string" && fromSettings.trim()) return fromSettings.trim();
  const m = identityText.match(/\*\*Name:?\*\*\s*([^\s|]+)/i);
  return m ? m[1] : null;
}

/** True when this process is a subagent child; the launcher always sets PI_SUBAGENT_SESSION and PI_SUBAGENT_ID. */
export function isSubagentChild(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.PI_SUBAGENT_SESSION || env.PI_SUBAGENT_ID);
}

/** True when a main desktop session opens or resumes and should speak the startup greeting. */
export function shouldGreetPi(source: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return (source === "startup" || source === "resume") && !isSubagentChild(env) && notificationChannel(env) === "desktop";
}

/** Picks one random non-empty phrase from a list, or null when the list has none. */
function pickPhrase(phrases: string[]): string | null {
  const cleaned = phrases.map((p) => p.trim()).filter((p) => p.length > 0);
  if (cleaned.length === 0) return null;
  return cleaned[Math.floor(Math.random() * cleaned.length)];
}

/** Resolves the catchphrase: pi settings.json first, install settings.json second, DA_IDENTITY.md third. */
export function resolveStartupCatchphrase(install: string, agentDir?: string): string | null {
  const piConfig = agentDir ? readPiVoiceConfig(agentDir) : null;
  if (piConfig?.startupCatchphrase === "") return null;

  const settings = readInstallSettings(install);
  const identityText = readIdentityText(install);

  let template: string | null = null;
  const piPhrase = piConfig?.startupCatchphrase;
  if (Array.isArray(piPhrase)) {
    template = pickPhrase(piPhrase);
    if (template === null) return null;
  } else {
    template = piPhrase ?? null;
  }
  if (!template) {
    const fromSettings = (settings.daidentity as Record<string, unknown> | undefined)?.startupCatchphrase;
    if (typeof fromSettings === "string" && fromSettings.trim()) {
      template = fromSettings.trim();
    }
  }
  if (!template) {
    const fm = frontmatter(identityText);
    const m = fm.match(/^\s*startup_catchphrase:\s*(.+)$/m);
    if (m) template = m[1].trim().replace(/^["']|["']$/g, "");
  }
  if (!template) return null;

  const name = daName(settings, identityText);
  return name ? template.replace(/\{name\}/gi, name) : template;
}

import { resolvePulseBase } from "./portable.ts";

/** The Pulse or pi-proxy base URL; PULSE_URL overrides. */
function pulseBase(): string {
  return resolvePulseBase();
}

/** Reads an optional sound into a bounded base64 payload for Pulse. Missing or invalid files are skipped. */
function readStartupSound(file: string | undefined): string | undefined {
  if (!file?.trim()) return undefined;
  const path = file.trim() === "~" ? homedir() : file.trim().startsWith("~/")
    ? join(homedir(), file.trim().slice(2))
    : file.trim();
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return undefined;
    const audio = readFileSync(path);
    return audio.length > 0 && audio.length <= 1_000_000 ? audio.toString("base64") : undefined;
  } catch {
    return undefined;
  }
}

/** Sends the catchphrase and optional sound through Pulse /notify. Never throws. */
export async function speakStartupGreeting(install: string, agentDir?: string): Promise<boolean> {
  const piConfig = agentDir ? readPiVoiceConfig(agentDir) : null;
  const phrase = resolveStartupCatchphrase(install, agentDir);
  if (!phrase) return false;

  const settings = readInstallSettings(install);
  const identityText = readIdentityText(install);
  const name = daName(settings, identityText);

  const payload: Record<string, unknown> = {
    title: name ? `${name} ready` : "LifeOS Notification",
    message: phrase,
    voice_enabled: true,
  };
  if (piConfig?.voiceId) payload.voice_id = piConfig.voiceId;
  const startupSound = readStartupSound(piConfig?.startupSound);
  if (startupSound) payload.startup_sound = startupSound;

  try {
    const base = pulseBase();
    const res = await fetch(`${base}/notify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
}
