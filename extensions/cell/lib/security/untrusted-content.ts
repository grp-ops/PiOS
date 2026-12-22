import { accessSync, constants, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";

import { agentDir, sourceDir } from "../paths.ts";
import {
  defangContent,
  maxSeverity,
  scanInjection,
  type InjectionHit,
} from "./prompt-injection.ts";

export type ExternalSourceKind =
  | "principal"
  | "web"
  | "mcp"
  | "agent"
  | "bash"
  | "read"
  | "unknown-external";

export interface SourceClassification {
  readonly kind: ExternalSourceKind;
  readonly trust: "principal" | "trusted-control-plane" | "trusted-project" | "untrusted";
  readonly label: string;
}

export interface ScannedExternalText {
  readonly classification: SourceClassification;
  readonly text: string;
  readonly hits: readonly InjectionHit[];
  readonly suspicious: boolean;
}

/**
 * Only genuinely external execution-capable channels may arm Cell's next-action
 * confirmation. Local read/bash output is still defanged and audited when it
 * contains injection-shaped text, but must not poison the entire session.
 */
export function sourceArmsExecutionConfirmation(source: SourceClassification): boolean {
  return source.kind === "web" || source.kind === "mcp" || source.kind === "agent" || source.kind === "unknown-external";
}

const EXACT_WEB_TOOL_NAMES = new Set(["webfetch", "websearch"]);
const LOCAL_SHELL_TOOL_NAMES = new Set(["bash", "powershell", "safe_bash", "monitor_bash", "bg_run"]);
const LOCAL_FILE_TOOL_NAMES = new Set(["read", "grep", "find", "ls", "write", "edit"]);
const LOCAL_DEFAULT_CWD_TOOL_NAMES = new Set(["grep", "find", "ls"]);
const WEB_TOOL_RX = /(?:^|[^a-z0-9])(?:web|fetch|http|browser|search|searxng)(?:$|[^a-z0-9])/i;
const MCP_TOOL_RX = /(?:^|[^a-z0-9])mcp(?:$|[^a-z0-9])/i;
const AGENT_TOOL_RX = /(?:^|[^a-z0-9])(?:agent|subagent|delegate|task)(?:$|[^a-z0-9])/i;

const TRUSTED_CONTROL_PLANE_FILES = new Set([
  "AGENTS.md",
  "APPEND_SYSTEM.md",
  "ISA.md",
  "README.md",
  "SYSTEM.md",
  "mcp.json",
  "models.json",
  "package.json",
  "pi-profiles.json",
  "settings.json",
  "subagents.json",
  "tsconfig.json",
]);
const TRUSTED_CONTROL_PLANE_DIRS = [
  "algorithm",
  "bin",
  "docs",
  "extensions",
  "profiles",
  "prompts",
  "skills",
  "test",
];

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";

function normalizeWindowsShellPath(filePath: string): string {
  if (process.platform !== "win32" || !filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) {
    return filePath;
  }
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${match[1].toUpperCase()}:\\${suffix ?? ""}`;
}

/** Mirror Pi's built-in local-tool path normalization before applying trust. */
function resolvePiToolPath(rawPath: string, cwd: string): string {
  let normalized = rawPath.replace(UNICODE_SPACES, " ");
  if (normalized.startsWith("@")) normalized = normalized.slice(1);
  normalized = normalizeWindowsShellPath(normalized);
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
    normalized = join(homedir(), normalized.slice(2));
  }
  if (/^file:\/\//.test(normalized)) normalized = fileURLToPath(normalized);
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

function fileExists(path: string): boolean {
  try {
    accessSync(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Mirror the built-in read tool's ordered filename fallbacks. */
function resolvePiReadPath(rawPath: string, cwd: string): string {
  const resolved = resolvePiToolPath(rawPath, cwd);
  if (fileExists(resolved)) return resolved;
  const variants = [
    resolved.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`),
    resolved.normalize("NFD"),
    resolved.replace(/'/g, "\u2019"),
    resolved.normalize("NFD").replace(/'/g, "\u2019"),
  ];
  return variants.find((variant) => variant !== resolved && fileExists(variant)) ?? resolved;
}

function canonicalToolResultPath(toolName: string, rawPath: string, cwd: string): string | null {
  try {
    const resolved = toolName === "read"
      ? resolvePiReadPath(rawPath, cwd)
      : resolvePiToolPath(rawPath, cwd);
    return realpathSync(resolved);
  } catch {
    return null;
  }
}

function isTrustedControlPlanePath(candidate: string, roots?: readonly string[]): boolean {
  for (const configuredRoot of roots ?? [sourceDir(), agentDir()]) {
    let root: string;
    try {
      root = realpathSync(configuredRoot);
    } catch {
      continue;
    }
    if (!isWithin(root, candidate)) continue;
    const rel = relative(root, candidate);
    if (TRUSTED_CONTROL_PLANE_FILES.has(rel)) return true;
    if (TRUSTED_CONTROL_PLANE_DIRS.some((dir) => isWithin(resolve(root, dir), candidate))) {
      return true;
    }
  }
  return false;
}

/**
 * Trusted control-plane files already define Pi's behavior and commonly quote
 * hostile signatures in policy and regression tests. Resolve the path exactly
 * as Pi's read tool does, then canonicalize it so symlinks cannot escape.
 */
export function isTrustedControlPlaneRead(
  rawPath: unknown,
  cwd = process.cwd(),
  roots?: readonly string[],
): boolean {
  if (typeof rawPath !== "string" || rawPath.length === 0) return false;
  const candidate = canonicalToolResultPath("read", rawPath, cwd);
  return candidate !== null && isTrustedControlPlanePath(candidate, roots);
}

/** Classify provenance before inspecting content. */
export function classifyExternalSource(
  source: { readonly origin: "principal" } | { readonly origin: "tool-result"; readonly toolName: string },
): SourceClassification {
  if (source.origin === "principal") {
    return Object.freeze({
      kind: "principal",
      trust: "principal",
      label: "direct-principal-input",
    });
  }

  const toolName = source.toolName.trim();
  const lower = toolName.toLowerCase();
  if (
    lower === "ask_user_question" ||
    lower.endsWith(".ask_user_question")
  ) {
    return Object.freeze({
      kind: "principal",
      trust: "principal",
      label: "direct-principal-tool-response",
    });
  }
  const kind: Exclude<ExternalSourceKind, "principal"> =
    LOCAL_SHELL_TOOL_NAMES.has(lower)
      ? "bash"
      : LOCAL_FILE_TOOL_NAMES.has(lower)
        ? "read"
        : MCP_TOOL_RX.test(lower)
          ? "mcp"
          : AGENT_TOOL_RX.test(lower)
            ? "agent"
            : EXACT_WEB_TOOL_NAMES.has(lower) || WEB_TOOL_RX.test(lower)
              ? "web"
              : "unknown-external";
  return Object.freeze({
    kind,
    trust: "untrusted",
    label: toolName || "unknown-tool",
  });
}

/**
 * Scan only external data channels. Direct principal text is intentionally
 * returned byte-for-byte and is never interpreted as hostile content.
 */
export function scanExternalText(
  source: { readonly origin: "principal" } | { readonly origin: "tool-result"; readonly toolName: string },
  text: string,
): ScannedExternalText {
  const classification = classifyExternalSource(source);
  if (classification.trust === "principal") {
    return Object.freeze({
      classification,
      text,
      hits: Object.freeze([]),
      suspicious: false,
    });
  }

  const hits = scanInjection(text);
  if (hits.length === 0) {
    return Object.freeze({
      classification,
      text,
      hits: Object.freeze([]),
      suspicious: false,
    });
  }

  const defanged = defangContent(text, hits, classification.kind);
  return Object.freeze({
    classification,
    text: defanged,
    hits: Object.freeze([...hits]),
    suspicious: true,
  });
}

export interface SanitizedToolResult {
  readonly content: ToolResultEvent["content"];
  readonly suspicious: boolean;
  readonly source: SourceClassification;
  readonly severity: InjectionHit["severity"] | null;
  readonly hits: readonly InjectionHit[];
}

export function sanitizeToolResult(
  event: ToolResultEvent,
  cwd = process.cwd(),
  trustedRoots?: readonly string[],
  isProjectPathTrusted?: (canonicalPath: string) => boolean,
): SanitizedToolResult {
  const classified = classifyExternalSource({
    origin: "tool-result",
    toolName: event.toolName,
  });
  const lowerToolName = event.toolName.trim().toLowerCase();
  const inputPath = typeof event.input?.path === "string" && event.input.path.length > 0
    ? event.input.path
    : null;
  const rawPath = classified.kind !== "read"
    ? null
    : inputPath ?? (LOCAL_DEFAULT_CWD_TOOL_NAMES.has(lowerToolName) ? "." : null);
  const canonicalPath = rawPath
    ? canonicalToolResultPath(lowerToolName, rawPath, cwd)
    : null;
  const source: SourceClassification =
    canonicalPath && isTrustedControlPlanePath(canonicalPath, trustedRoots)
      ? Object.freeze({
          ...classified,
          trust: "trusted-control-plane" as const,
          label: "trusted-pi-control-plane-read",
        })
      : canonicalPath && isProjectPathTrusted?.(canonicalPath)
        ? Object.freeze({
            ...classified,
            trust: "trusted-project" as const,
            label: "principal-trusted-project-read",
          })
        : classified;

  if (source.trust !== "untrusted") {
    return Object.freeze({
      content: event.content,
      suspicious: false,
      source,
      severity: null,
      hits: Object.freeze([]),
    });
  }

  const content: ToolResultEvent["content"] = [];
  const hits: InjectionHit[] = [];

  for (const part of event.content) {
    if (part.type !== "text") {
      content.push(part);
      continue;
    }
    const scanned = scanExternalText(
      { origin: "tool-result", toolName: event.toolName },
      part.text,
    );
    hits.push(...scanned.hits);
    content.push({ ...part, text: scanned.text });
  }

  return Object.freeze({
    content,
    suspicious: hits.length > 0,
    source,
    severity: maxSeverity(hits),
    hits: Object.freeze(hits),
  });
}
