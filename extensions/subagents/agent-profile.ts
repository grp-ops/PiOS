export type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

export type ModelRole = "judgment" | "execution" | "trivial";
export const PROFILE_MODEL_ROLES: Readonly<Record<string, ModelRole>> = {
  planner: "judgment", reviewer: "judgment", verifier: "judgment", oracle: "judgment",
  worker: "execution", scout: "trivial",
};

export function resolveAgentModel(name: string | undefined, profileModel?: string, parent?: string): {
  model: string | undefined; source: "profile" | "parent"; role: ModelRole;
} {
  const role = PROFILE_MODEL_ROLES[name ?? ""] ?? "judgment";
  if (profileModel) return { model: profileModel, source: "profile", role };
  return { model: parent, source: "parent", role };
}

export interface AgentDefaults {
  model?: string;
  tools?: string;
  skills?: string;
  thinking?: string;
  subagentAgents?: string[];
  autoExit?: boolean;
  interactive?: boolean;
  systemPromptMode?: "append" | "replace";
  sessionMode?: SubagentSessionMode;
  cwd?: string;
  cli?: string;
  voiceId?: string;
  color?: string;
  body?: string;
  disableModelInvocation?: boolean;
}

export interface AgentDefinition extends AgentDefaults {
  name: string;
  description?: string;
  disableModelInvocation: boolean;
}

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export const SESSION_MODES = ["standalone", "lineage-only", "fork"] as const;
export const SYSTEM_PROMPT_MODES = ["append", "replace"] as const;
export const CLI_VALUES = ["claude"] as const;

export const AGENT_FRONTMATTER_CONTRACT = {
  version: 1,
  modernFields: {
    name: { type: "string", default: "file stem" },
    description: { type: "string" },
    model: { type: "model-reference", default: "active parent model" },
    tools: { type: "csv-tool-reference", default: "unrestricted Pi toolset" },
    thinking: { type: "enum", values: THINKING_LEVELS },
    skills: { type: "csv-skill-reference" },
    subagent_agents: {
      type: "csv-agent-reference",
      effect: "grants subagent, subagent_message, and subagents_list; restricts child targets",
    },
    "session-mode": { type: "enum", values: SESSION_MODES, default: "standalone" },
    "system-prompt": { type: "enum", values: SYSTEM_PROMPT_MODES, default: "task-prefix" },
    "auto-exit": { type: "boolean", default: false },
    interactive: { type: "boolean", default: "inverse of auto-exit" },
    cwd: { type: "path", default: "parent cwd" },
    "disable-model-invocation": { type: "boolean", default: false },
    cli: { type: "enum", values: CLI_VALUES, default: "pi" },
    voiceId: { type: "string", default: "none" },
    color: { type: "color", default: "theme accent" },
  },
  compatibilityFields: {
    skill: { replacement: "skills", behavior: "used only when skills is absent" },
    systemPromptMode: { replacement: "system-prompt", behavior: "modern field wins" },
    defaultContext: {
      replacement: "session-mode",
      behavior: "fork maps to fork; fresh maps to standalone; modern field wins",
    },
    inheritProjectContext: { replacement: "session-mode", behavior: "ignored; marks a legacy profile" },
    inheritSkills: { replacement: "skills", behavior: "ignored; marks a legacy profile" },
    defaultReads: { replacement: null, behavior: "ignored; marks a legacy profile" },
    defaultProgress: { replacement: null, behavior: "ignored; marks a legacy profile" },
    output: { replacement: null, behavior: "ignored; marks a legacy profile" },
    maxTurns: { replacement: null, behavior: "ignored; marks a legacy profile" },
    completionGuard: { replacement: null, behavior: "ignored; marks a legacy profile" },
    acceptanceRole: { replacement: null, behavior: "ignored; marks a legacy profile" },
  },
  legacyToolAliases: {
    contact_supervisor: "ask_question",
    intercom: "ask_question",
  },
  implicitControlTools: ["ask_question"],
  disallowedProfileTools: {
    ask_user_question: "asks the human in the child pane; use implicit ask_question for orchestrator coordination",
  },
} as const;

export const MODERN_AGENT_FIELDS = Object.freeze(
  Object.keys(AGENT_FRONTMATTER_CONTRACT.modernFields),
);
export const COMPATIBILITY_AGENT_FIELDS = Object.freeze(
  Object.keys(AGENT_FRONTMATTER_CONTRACT.compatibilityFields),
);

export const VOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const AGENT_NAMED_COLORS: Readonly<Record<string, string>> = {
  red: "#EF4444",
  orange: "#F97316",
  yellow: "#EAB308",
  green: "#22C55E",
  teal: "#14B8A6",
  cyan: "#06B6D4",
  blue: "#3B82F6",
  indigo: "#6366F1",
  purple: "#A855F7",
  magenta: "#D946EF",
  pink: "#EC4899",
  gray: "#9CA3AF",
  grey: "#9CA3AF",
  white: "#E5E7EB",
};

const HEX_COLOR_RE = /^#(?:([0-9a-fA-F]{3})|([0-9a-fA-F]{6}))$/;

/** Normalizes a named or hex color to uppercase #RRGGBB, or undefined if invalid. */
export function parseAgentColor(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const named = AGENT_NAMED_COLORS[trimmed.toLowerCase()];
  if (named) return named;
  const match = HEX_COLOR_RE.exec(trimmed);
  if (!match) return undefined;
  if (match[1]) {
    const [r, g, b] = match[1].toUpperCase().split("");
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  return `#${match[2]!.toUpperCase()}`;
}

/** Wraps text with a 24-bit ANSI foreground escape while preserving background fill. */
export function colorizeAgentText(
  text: string,
  color: string | undefined,
  fallback?: (input: string) => string,
): string {
  const hex = parseAgentColor(color);
  if (!hex) return fallback ? fallback(text) : text;
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function unquoteFrontmatterValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseVoiceId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return VOICE_ID_RE.test(value) ? value : undefined;
}

export function getFrontmatterValue(frontmatter: string, key: string): string | undefined {
  const match = frontmatter.match(new RegExp(`^${escapeRegExp(key)}:\\s*(.+)$`, "m"));
  if (!match) return undefined;
  const value = unquoteFrontmatterValue(match[1]!);
  return value.length > 0 ? value : undefined;
}

function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  return value != null ? value === "true" : undefined;
}

function parseCommaList(value: string | undefined): string[] | undefined {
  if (value == null) return undefined;
  const list = value.split(",").map((item) => item.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function parseSessionMode(value: string | undefined): SubagentSessionMode | undefined {
  return SESSION_MODES.includes(value as SubagentSessionMode)
    ? value as SubagentSessionMode
    : undefined;
}

export function isLegacyAgentProfile(frontmatter: string): boolean {
  return COMPATIBILITY_AGENT_FIELDS
    .filter((field) => field !== "skill")
    .some((field) => getFrontmatterValue(frontmatter, field) != null);
}

function normalizeLegacyTools(value: string | undefined, legacyProfile: boolean): string | undefined {
  if (!legacyProfile || value == null) return value;
  const aliases = AGENT_FRONTMATTER_CONTRACT.legacyToolAliases as Record<string, string>;
  const tools = value
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean)
    .map((tool) => aliases[tool] ?? tool);
  return tools.length > 0 ? [...new Set(tools)].join(", ") : undefined;
}

export function parseAgentDefinition(content: string, fallbackName: string): AgentDefinition | null {
  const normalized = content.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const frontmatter = match[1]!;
  const body = normalized.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
  const legacyProfile = isLegacyAgentProfile(frontmatter);
  const modernSystemPromptMode = getFrontmatterValue(frontmatter, "system-prompt");
  const systemPromptMode = modernSystemPromptMode != null
    ? modernSystemPromptMode
    : getFrontmatterValue(frontmatter, "systemPromptMode");
  const modernAutoExit = getFrontmatterValue(frontmatter, "auto-exit");
  const modernSessionMode = getFrontmatterValue(frontmatter, "session-mode");
  const defaultContext = getFrontmatterValue(frontmatter, "defaultContext");

  return {
    name: getFrontmatterValue(frontmatter, "name") ?? fallbackName,
    description: getFrontmatterValue(frontmatter, "description"),
    model: getFrontmatterValue(frontmatter, "model"),
    tools: normalizeLegacyTools(getFrontmatterValue(frontmatter, "tools"), legacyProfile),
    systemPromptMode:
      systemPromptMode === "replace"
        ? "replace"
        : systemPromptMode === "append"
          ? "append"
          : undefined,
    skills: getFrontmatterValue(frontmatter, "skills") ?? getFrontmatterValue(frontmatter, "skill"),
    thinking: getFrontmatterValue(frontmatter, "thinking"),
    subagentAgents: parseCommaList(getFrontmatterValue(frontmatter, "subagent_agents")),
    autoExit: modernAutoExit != null
      ? parseOptionalBoolean(modernAutoExit)
      : legacyProfile
        ? true
        : undefined,
    interactive: parseOptionalBoolean(getFrontmatterValue(frontmatter, "interactive")),
    sessionMode: modernSessionMode != null
      ? parseSessionMode(modernSessionMode)
      : defaultContext === "fork"
        ? "fork"
        : defaultContext === "fresh"
          ? "standalone"
          : undefined,
    cwd: getFrontmatterValue(frontmatter, "cwd"),
    cli: getFrontmatterValue(frontmatter, "cli"),
    voiceId: parseVoiceId(
      getFrontmatterValue(frontmatter, "voiceId") ?? getFrontmatterValue(frontmatter, "voice_id"),
    ),
    color: parseAgentColor(getFrontmatterValue(frontmatter, "color")),
    body: body || undefined,
    disableModelInvocation:
      getFrontmatterValue(frontmatter, "disable-model-invocation")?.toLowerCase() === "true",
  };
}
