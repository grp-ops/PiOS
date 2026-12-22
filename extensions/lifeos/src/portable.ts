// Adapter-backed portability helpers for piOS (local stock ~/.claude read only; zero Lockbox or pi-proxy).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PULSE_URL,
  evaluateBashGuards,
  loadSecretValueShapes,
  piosStateDir,
  resolveAgentDir,
} from "../../../src/adapter/index.ts";

export const DEFAULT_LOCAL_PULSE_URL = DEFAULT_PULSE_URL;

/** Resolves the piOS state directory under the Pi agent dir. */
export function proxyStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return piosStateDir(env.PI_CODING_AGENT_DIR);
}

/** Compatibility helper returning the piOS state dir (no remote snapshot cache in v1). */
export function proxySnapshotDir(env: NodeJS.ProcessEnv = process.env): string {
  return proxyStateDir(env);
}

/** True when a local ~/.claude LifeOS install with HookBridge exists on disk. */
export function hasLocalClaudeInstall(
  install = process.env.LIFEOS_INSTALL ?? join(process.env.HOME?.trim() || homedir(), ".claude"),
): boolean {
  return (
    existsSync(join(install, "LIFEOS", "CONSTITUTION.md")) &&
    existsSync(join(install, "LIFEOS", "TOOLS", "HookBridge.ts"))
  );
}

/** Resolves the Pulse base URL from env or default loopback. */
export function resolvePulseBase(
  env: NodeJS.ProcessEnv = process.env,
  _install?: string,
): string {
  if (env.PULSE_URL?.trim()) return env.PULSE_URL.trim().replace(/\/+$/, "");
  if (env.LIFEOS_PULSE_URL?.trim()) return env.LIFEOS_PULSE_URL.trim().replace(/\/+$/, "");
  return DEFAULT_LOCAL_PULSE_URL;
}

/** No remote snapshot fallback in v1 local mode; returns null. */
export function mapClaudePathToSnapshot(_candidatePath: string, _snapDir?: string): string | null {
  return null;
}

/** Resolves the upstream skills directory under the local LifeOS install. */
export function resolveSkillsDir(
  install = process.env.LIFEOS_INSTALL ?? join(process.env.HOME?.trim() || homedir(), ".claude"),
  _snapDir?: string,
): string {
  return join(install, "skills");
}

/** Loads compiled secret regex shapes from the standalone piOS adapter. */
export function loadSnapshotSecretShapes(stateDir = proxyStateDir()): RegExp[] | null {
  const result = loadSecretValueShapes(stateDir);
  if (!result.ok || result.shapes.length === 0) return null;
  try {
    return result.shapes.map((s) => new RegExp(s.pattern.source, s.pattern.flags.includes("g") ? s.pattern.flags : `${s.pattern.flags}g`));
  } catch {
    return null;
  }
}

/** Evaluates deterministic local bash guards via the standalone piOS adapter. */
export function portableBashGuard(command: string, agentDir = resolveAgentDir()): { refusal: string | null; rewritten: string | null } {
  const verdict = evaluateBashGuards(command, { agentDir });
  if (verdict.decision === "block") {
    return { refusal: verdict.reason ?? "LifeOS guard: command refused.", rewritten: null };
  }
  return { refusal: null, rewritten: null };
}

/** No remote proxy in v1; always returns null. */
export async function probeProxyStatus(_proxyUrl?: string, _timeoutMs?: number): Promise<null> {
  return null;
}
