// Repository source and mutable runtime paths.
//
// Runtime root resolution order:
//   1. process.env.PI_AGENT_DIR   (explicit override)
//   2. process.env.LIFE_DIR       (backward-compatible override)
//   3. ~/.pi/agent                (default)
//
// Extensions import these constants instead of rebuilding agent-root paths.
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export function agentDir(): string {
  return (
    process.env.PI_AGENT_DIR ||
    process.env.LIFE_DIR ||
    getAgentDir()
  );
}

export function sourceDir(): string {
  return (
    process.env.LIFEOS_V1_DIR ||
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  );
}

const R = agentDir();
const S = sourceDir();

export const PI_AGENT_DIR = R;
export const LIFEOS_V1_DIR = S;
export const MEMORY_DIR = path.join(R, "memory");
export const STATE_DIR = path.join(MEMORY_DIR, "state");
export const WORK_DIR = path.join(MEMORY_DIR, "work");
export const OBSERVABILITY_DIR = path.join(MEMORY_DIR, "observability");
export const SECURITY_DIR = path.join(MEMORY_DIR, "security");
export const LEARNING_DIR = path.join(MEMORY_DIR, "learning");
export const VAULT_DIR = path.join(MEMORY_DIR, "vault");
export const VOICE_DIR = path.join(MEMORY_DIR, "voice");
export const RELATIONSHIP_DIR = path.join(MEMORY_DIR, "relationship");
export const WISDOM_DIR = path.join(MEMORY_DIR, "wisdom");
export const SKILLS_DIR = path.join(S, "skills");
export const USER_DIR = path.join(R, "user");
export const DOCS_DIR = path.join(S, "docs");
export const ALGORITHM_DIR = path.join(S, "algorithm");
export const ISA_DOCS_DIR = path.join(DOCS_DIR, "isa");
export const EXECUTION_LOG_PATH = path.join(MEMORY_DIR, "skills", "execution.jsonl");
export const TELOS_DIR = path.join(USER_DIR, "telos");
export const EXTENSIONS_DIR = path.join(S, "extensions");
export const SETTINGS_PATH = path.join(R, "settings.json");

// containment-relative subpaths (used by containment-guard allowlist).
export const REL = {
  user: "user/",
  docs: "docs/",
  algorithm: "algorithm/",
  skills: "skills/",
  memory: "memory/",
  telos: "telos/",
} as const;
