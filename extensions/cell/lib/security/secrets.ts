/**
 * Secret redaction.
 *
 * Goal: a credential never reaches the model's context, the transcript, or the
 * audit log. The previous implementation keyed part of its behavior on which
 * tool produced the bytes, so `read .env` was protected while `bash cat .env`
 * was not, and its value patterns required the bare word `token` adjacent to a
 * separator, so JSON fields and prefixed environment variables passed through.
 *
 * This module keys on content and on paths named by the call - never on the
 * tool name.
 */

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { parseCommand } from "../command/tokenize.ts";
import { cloakText, type RuntimeState } from "./configurable-cloak.ts";

export interface RedactionResult {
  readonly text: string;
  readonly modified: boolean;
  readonly kinds: readonly string[];
}

interface SecretPattern {
  readonly kind: string;
  readonly pattern: RegExp;
  readonly replacement: string;
}

/** JSON and YAML style key names whose values are credentials. */
const SECRET_KEY_NAMES = [
  "token", "access_token", "accessToken", "refresh_token", "refreshToken",
  "id_token", "idToken", "session_token", "sessionToken", "api_key", "apiKey",
  "apikey", "secret", "client_secret", "clientSecret", "password", "passwd",
  "private_key", "privateKey", "authorization", "auth_token", "authToken",
  "credential", "credentials",
].join("|");

/** Environment-variable names whose values are credentials, including prefixed forms. */
const SECRET_ENV_SUFFIX = "(?:TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API_KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|CREDENTIALS?|AUTH)";

const SECRET_PATTERNS: readonly SecretPattern[] = Object.freeze([
  {
    kind: "private-key",
    pattern: /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g,
    replacement: "[PRIVATE_KEY_REDACTED]",
  },
  { kind: "openai-key", pattern: /\bsk-[a-zA-Z0-9_-]{16,}\b/g, replacement: "[REDACTED]" },
  { kind: "github-token", pattern: /\bgh[pousr]_[a-zA-Z0-9]{20,}\b/g, replacement: "[REDACTED]" },
  { kind: "slack-token", pattern: /\bxox[baprs]-[a-zA-Z0-9-]{10,}\b/g, replacement: "[REDACTED]" },
  { kind: "aws-key", pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, replacement: "[REDACTED]" },
  { kind: "anthropic-key", pattern: /\bsk-ant-[a-zA-Z0-9_-]{16,}\b/g, replacement: "[REDACTED]" },
  { kind: "google-key", pattern: /\bAIza[a-zA-Z0-9_-]{30,}\b/g, replacement: "[REDACTED]" },
  { kind: "bearer-header", pattern: /\b(bearer)\s+[a-zA-Z0-9._~+/-]{20,}=*/gi, replacement: "$1 [REDACTED]" },
  {
    kind: "connection-uri",
    pattern: /((?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqp|ftp|ssh):\/\/[^\s:@/]+:)[^\s@]+(@)/gi,
    replacement: "$1[REDACTED]$2",
  },
  {
    kind: "json-field",
    pattern: new RegExp(`("(?:${SECRET_KEY_NAMES})"\\s*:\\s*")[^"\\n]{6,}(")`, "g"),
    replacement: "$1[REDACTED]$2",
  },
  {
    kind: "yaml-field",
    pattern: new RegExp(`\\b((?:${SECRET_KEY_NAMES})\\s*:\\s*)(?!\\s*[\\[{&*])['"]?([^\\s'"#,}\\]]{8,})['"]?`, "g"),
    replacement: "$1[REDACTED]",
  },
  {
    kind: "env-assignment",
    pattern: new RegExp(`\\b([A-Z0-9_]*${SECRET_ENV_SUFFIX})(\\s*=\\s*)(?!\\$|\\s|["']?\\s*$)["']?([^\\s"'#]{8,})["']?`, "g"),
    replacement: "$1$2[REDACTED]",
  },
  {
    kind: "generic-assignment",
    pattern: /\b(api[_-]?key|apikey|secret|token|password|passwd|client[_-]?secret)(\s*=\s*)(?!\$)['"]?([a-zA-Z0-9_\-./+]{16,})['"]?/gi,
    replacement: "$1$2[REDACTED]",
  },
]);

/** Files whose entire contents are credentials. */
const SENSITIVE_FILES: readonly RegExp[] = Object.freeze([
  /(^|\/)\.env$/i,
  /(^|\/)\.env\.(?!example$|sample$|template$)[^/]+$/i,
  /\.dev\.vars($|\.[^/]+$)/i,
  /(^|\/)secrets?\.(json|ya?ml|toml)$/i,
  /(^|\/)credentials?(?:\.|$)/i,
  /(^|\/)credentials\/[^/]+$/i,
  /(^|\/)id_(?:rsa|dsa|ecdsa|ed25519)$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)auth\.json$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.pgpass$/i,
  /(^|\/)mcp-auth\.json$/i,
  /(^|\/)\.zsh_secrets$/i,
  /(^|\/)\.password-store(\/|$)/i,
  /(^|\/)\.ssh\/(?!(?:[^/]+\.pub|config|known_hosts(?:\.old)?|authorized_keys)$)[^/]+$/i,
]);

/** Basenames that carry credentials even when the path has no directory part. */
const SENSITIVE_BASENAMES = /^(?:\.env(?:\..+)?|auth\.json|credentials?(?:\..+)?|secrets?\.(?:json|ya?ml|toml)|.*\.vars(?:\..+)?|\.netrc|\.npmrc|\.pgpass|id_(?:rsa|dsa|ecdsa|ed25519))$/i;

export function isSensitiveFile(path: string): boolean {
  if (/(^|\/)\.env\.(?:example|sample|template)$/i.test(path)) return false;
  return SENSITIVE_FILES.some((pattern) => pattern.test(path));
}

export function redactSecrets(input: string): RedactionResult {
  if (typeof input !== "string" || input.length === 0) {
    return { text: input ?? "", modified: false, kinds: [] };
  }
  let text = input;
  const kinds: string[] = [];
  for (const { kind, pattern, replacement } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const next = text.replace(pattern, replacement);
    if (next !== text) {
      kinds.push(kind);
      text = next;
    }
  }
  return { text, modified: text !== input, kinds };
}

// ---------------------------------------------------------------------------
// Path extraction
// ---------------------------------------------------------------------------

function looksLikePath(text: string): boolean {
  if (text.length === 0 || text.length > 4_096) return false;
  if (text.includes("/") || text.startsWith("~") || text.startsWith(".")) return true;
  if (/[*?]/.test(text) && pathPatternNamesCredential(text)) return true;
  return SENSITIVE_BASENAMES.test(text);
}

function expandHome(value: string): string {
  return value.startsWith("~") ? value.replace(/^~/, homedir()) : value;
}

/**
 * Which files could this call have read? For a path-taking tool the input says
 * so directly. For a shell command the parsed words say so - which is why this
 * reuses the policy tokenizer instead of scanning the command text.
 */
export function candidatePathsFromInput(toolName: string, input: unknown): string[] {
  const record = (input ?? {}) as Record<string, unknown>;

  if (typeof record.path === "string" && record.path.length > 0) return [record.path];
  if (typeof record.file_path === "string" && record.file_path.length > 0) return [record.file_path];

  if ((toolName === "bash" || toolName === "monitor_bash" || toolName === "bg_run") && typeof record.command === "string") {
    const parsed = parseCommand(record.command);
    const paths: string[] = [];
    for (const segment of parsed.segments) {
      for (const word of segment.words) {
        if (word.text.startsWith("-")) continue;
        if (looksLikePath(word.text)) paths.push(expandHome(word.text));
      }
      for (const redirect of segment.redirects) {
        if (looksLikePath(redirect.target)) paths.push(expandHome(redirect.target));
      }
    }
    return [...new Set(paths)];
  }

  return [];
}

export function credentialPathInInput(toolName: string, input: unknown, cwd: string): string | null {
  const lower = toolName.toLowerCase();
  const source = lower === "bash" || lower === "safe_bash" || lower === "bg_run" || lower.endsWith("_bash") ? "bash" : toolName;
  for (const candidate of candidatePathsFromInput(source, input)) {
    const absolute = resolve(cwd, expandHome(candidate));
    let canonical = absolute;
    try { canonical = realpathSync(absolute); } catch { /* Missing paths keep their lexical name. */ }
    if (isSensitiveFile(absolute) || isSensitiveFile(canonical)) return candidate;
    if (pathPatternNamesCredential(candidate) || pathPatternNamesCredential(absolute)) return candidate;
    for (const embedded of candidate.matchAll(EMBEDDED_PATH)) {
      if (isSensitiveFile(embedded[0]) || isSensitiveFile(resolve(cwd, expandHome(embedded[0])))) return candidate;
      if (pathPatternNamesCredential(embedded[0])) return candidate;
      const unGlobbed = embedded[0].replace(/[*?]+$/, "");
      if (unGlobbed !== embedded[0] && (isSensitiveFile(unGlobbed) || isSensitiveFile(resolve(cwd, expandHome(unGlobbed))))) return candidate;
    }
  }
  return null;
}

/** Path-shaped substrings inside a shell word: interpreter strings, runtime-built forms. */
const EMBEDDED_PATH = /(?:[\w.~-]+\/)+[\w.~.*?-]*/g;

/**
 * Names a basename or directory glob pattern could expand to. A trailing-glob
 * form like `.en*` never names `.env` lexically, yet the shell expands it into
 * one, so the floor tests the PATTERN against the credential vocabulary and
 * holds whenever any sensitive name could match.
 */
const GLOB_NAME_VOCABULARY: readonly string[] = Object.freeze([
  ".env", ".env.local", ".env.production", ".env.staging",
  "auth.json", "credential", "credentials", "credentials.json",
  "secrets.json", "secrets.yaml", "secrets.yml", "secrets.toml",
  ".netrc", ".npmrc", ".pgpass",
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
  "prod.vars", "dev.vars",
]);

const GLOB_DIR_VOCABULARY: readonly string[] = Object.freeze(["credential", "credentials"]);

function globSegmentCouldNameCredential(segment: string, vocabulary: readonly string[]): boolean {
  if (!/[*?]/.test(segment)) return false;
  if (!/[^*?]/.test(segment)) return false; // a bare wildcard discriminates nothing.
  const regex = new RegExp(
    "^" + segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
    "i",
  );
  return vocabulary.some((name) => regex.test(name));
}

/** True when any path segment's glob pattern could expand to a credential name. */
export function pathPatternNamesCredential(path: string): boolean {
  const segments = path.split("/");
  const last = segments.length - 1;
  return segments.some((segment, index) =>
    globSegmentCouldNameCredential(segment, index === last ? GLOB_NAME_VOCABULARY : GLOB_DIR_VOCABULARY));
}

// ---------------------------------------------------------------------------
// Tool-result redaction
// ---------------------------------------------------------------------------

export interface RedactableEvent {
  readonly toolName: string;
  readonly input?: unknown;
  readonly content: Array<{ type: string; text?: string; [key: string]: unknown }>;
}

export interface RedactToolResultOptions {
  readonly cwd?: string;
  readonly cloakState?: RuntimeState;
}

export interface ToolResultRedaction {
  readonly content: RedactableEvent["content"];
  readonly modified: boolean;
  readonly reason?: string;
  readonly kinds: readonly string[];
}

export function redactToolResult(
  event: RedactableEvent,
  options: RedactToolResultOptions = {},
): ToolResultRedaction {
  const cwd = options.cwd ?? process.cwd();
  const paths = candidatePathsFromInput(event.toolName, event.input);

  // A file that is nothing but credentials is never echoed, whatever asked for it.
  const explicitPath =
    typeof (event.input as Record<string, unknown> | undefined)?.path === "string"
      ? ((event.input as Record<string, unknown>).path as string)
      : undefined;
  if (explicitPath && isSensitiveFile(explicitPath)) {
    return {
      content: [{ type: "text", text: `[Contents of ${explicitPath} withheld: credential file]` }],
      modified: true,
      reason: "sensitive-file",
      kinds: ["sensitive-file"],
    };
  }

  const kinds = new Set<string>();
  let modified = false;

  const content = event.content.map((part) => {
    if (part.type !== "text" || typeof part.text !== "string") return part;
    let text = part.text;

    const redaction = redactSecrets(text);
    if (redaction.modified) {
      text = redaction.text;
      for (const kind of redaction.kinds) kinds.add(kind);
    }

    if (options.cloakState) {
      for (const candidate of paths) {
        const absolute = isAbsolute(candidate) ? candidate : resolve(cwd, candidate);
        const cloaked = cloakText(text, absolute, cwd, options.cloakState);
        if (cloaked !== text) {
          text = cloaked;
          kinds.add("cloak-rule");
        }
      }
    }

    if (text === part.text) return part;
    modified = true;
    return { ...part, text };
  });

  return {
    content,
    modified,
    ...(modified ? { reason: [...kinds].join(",") } : {}),
    kinds: [...kinds],
  };
}
