import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { bridgeCall, type PluginState } from "./plugin.ts";
import { normalizePath } from "./paths.ts";

const TAG = /\[REDACTED-SECRET-([0-9a-f]{8})\]/g;

export function carriesTag(text: string): boolean {
  return /\[REDACTED-SECRET-[0-9a-f]{8}\]/.test(text);
}

const OPAQUE_EGRESS_TOOLS = new Set([
  "webfetch", "websearch", "web_fetch", "web_search", "codemode",
  "Agent", "subagent", "subagent_message",
]);

/** Refuses tagged values in outbound fetches or opaque code execution before dispatch. */
export function secretTagOutboundRefusal(toolName: string, input: Record<string, unknown>): string | null {
  if (!OPAQUE_EGRESS_TOOLS.has(toolName) && !toolName.startsWith("mcp__")) return null;
  try {
    return carriesTag(JSON.stringify(input)) ? "LifeOS: secret tag in outbound or opaque tool call; refused." : null;
  } catch {
    return "LifeOS: outbound tool input unavailable for secret-tag check; refused.";
  }
}

/** Refuses secret values in any tool input before a dispatcher or another guard can forward them. */
export function rawSecretInputRefusal(state: PluginState | null, input: Record<string, unknown>): string | null {
  if (!state?.secretShapes) return "LifeOS: secret-value shapes unavailable; tool refused.";
  const seen = new WeakSet<object>();
  const matches = (text: string): boolean => state.secretShapes!.some((shape) => {
    shape.lastIndex = 0;
    const found = shape.test(text);
    shape.lastIndex = 0;
    return found;
  });
  const visit = (part: unknown, depth: number): boolean => {
    if (typeof part === "string") return matches(part);
    if (part === null || typeof part !== "object") return false;
    if (depth > 64) return true;
    if (seen.has(part)) return false;
    seen.add(part);
    if (Array.isArray(part)) return part.some((child) => visit(child, depth + 1));
    if (part instanceof Uint8Array || part instanceof ArrayBuffer) return false;
    return Object.entries(part).some(([key, child]) => matches(key) || visit(child, depth + 1));
  };
  try { return visit(input, 0) ? "LifeOS: raw secret value in tool input; refused." : null; }
  catch { return "LifeOS: tool input unavailable for secret-value check; refused."; }
}

function tagFor(state: PluginState, value: string): string {
  for (let nonce = 0; ; nonce++) {
    const id = createHash("sha256").update(value).update(String(nonce)).digest("hex").slice(0, 8);
    const tag = `[REDACTED-SECRET-${id}]`;
    if (!state.secrets.has(tag) || state.secrets.get(tag) === value) return tag;
  }
}

export function redactSecrets(
  state: PluginState,
  text: string,
  seen?: Set<string>,
  sourcePath?: string,
  origin: "prompt" | "result" = "result",
): { text: string; count: number } {
  if (!state.secretShapes) throw new Error("LifeOS secret-value shapes unavailable");
  let result = text;
  let count = 0;
  for (const shape of state.secretShapes) {
    result = result.replace(shape, (value) => {
      let tag = state.secretsByValue.get(value);
      if (!tag) {
        tag = tagFor(state, value);
        state.secrets.set(tag, value);
        state.secretsByValue.set(value, tag);
        state.secretOrigin.set(tag, origin);
      } else if (origin === "prompt") {
        state.secretOrigin.set(tag, "prompt");
      }
      seen?.add(tag);
      if (sourcePath) {
        const sources = state.secretSources.get(tag) ?? new Set<string>();
        sources.add(secretFilePath(sourcePath, state.cwd));
        state.secretSources.set(tag, sources);
      }
      count++;
      return tag;
    });
  }
  return { text: result, count };
}

export function restoreSecrets(state: PluginState, text: string): string {
  return text.replace(TAG, (tag) => state.secrets.get(tag) ?? tag);
}

/** Redacts every string-bearing field of a Pi tool result, including structured values. */
export function redactDeepResult(
  state: PluginState,
  value: unknown,
  sourcePath?: string,
): { value: unknown; count: number } {
  let count = 0;
  const seen = new WeakMap<object, unknown>();
  const visit = (part: unknown, depth: number): unknown => {
    if (typeof part === "string") {
      const red = redactSecrets(state, part, undefined, sourcePath);
      count += red.count;
      return red.text;
    }
    if (part === null || typeof part !== "object") return part;
    if (depth > 64) { count++; return "[REDACTED]"; }
    if (seen.has(part)) return seen.get(part);
    if (Array.isArray(part)) {
      const values: unknown[] = [];
      seen.set(part, values);
      for (const child of part) values.push(visit(child, depth + 1));
      return values;
    }
    if (part instanceof Uint8Array || part instanceof ArrayBuffer) return part;
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    seen.set(part, result);
    for (const [key, child] of Object.entries(part)) {
      const redKey = redactSecrets(state, key, undefined, sourcePath);
      count += redKey.count;
      result[redKey.text] = visit(child, depth + 1);
    }
    return result;
  };
  try { return { value: visit(value, 0), count }; }
  catch { return { value: "[REDACTED]", count: count + 1 }; }
}

const SHELL_INERT = /^(?:Bearer )?(?!-)[A-Za-z0-9._~+=\/%:-]+$/;

/** Keeps result-derived command tags literal when their values could execute shell text. */
export function restoreShellSecrets(state: PluginState, text: string): string | null {
  let refused = false;
  const restored = text.replace(TAG, (tag) => {
    const value = state.secrets.get(tag);
    if (value === undefined) return tag;
    if (state.secretOrigin.get(tag) !== "prompt" && !SHELL_INERT.test(value)) {
      refused = true;
      return tag;
    }
    return value;
  });
  return refused ? null : restored;
}

/** Checks destination shape with the upstream LifeOS parser before restoring a Bash tag. */
export async function guardTaggedShell(
  state: PluginState,
  taggedCommand: string,
): Promise<{ command: string; refusal: string | null }> {
  if (!carriesTag(taggedCommand)) return { command: taggedCommand, refusal: null };
  const command = restoreShellSecrets(state, taggedCommand);
  if (command === null)
    return { command: taggedCommand, refusal: "LifeOS: a result-derived secret is not shell-inert; command refused." };
  const policy = await bridgeCall(state, "pi-secret-policy", [], JSON.stringify({
    op: "command", shown: taggedCommand, restored: command,
    namedHosts: [...state.namedHosts],
    fromResult: [...taggedCommand.matchAll(TAG)].some(([tag]) => state.secretOrigin.get(tag) !== "prompt"),
  }));
  if (policy?.ok !== true || policy.allow !== true)
    return { command: taggedCommand, refusal: "LifeOS: secret-tag destination unavailable or not named by the principal; command refused." };
  return { command, refusal: null };
}

function secretFilePath(path: string, cwd: string): string {
  const absolute = resolve(normalizePath(path, cwd));
  try { return realpathSync(absolute); } catch { return absolute; }
}

/** Restores known tags only to their read source or the install's canonical credential file. */
export function restoreFileSecrets(
  state: PluginState,
  path: string,
  text: string,
): { text: string; refusal: string | null } {
  const dest = secretFilePath(path, state.cwd);
  const canonicalCredentialPath = resolve(state.claudeDir, ".env");
  const namesCredentialPath = resolve(normalizePath(path, state.cwd)) === canonicalCredentialPath;
  const known = [...text.matchAll(TAG)].map(([tag]) => tag).filter((tag) => state.secrets.has(tag));
  if (known.some((tag) => !namesCredentialPath && !state.secretSources.get(tag)?.has(dest)))
    return { text, refusal: "LifeOS: secret tag cannot be written outside its read source or the credential file." };
  return { text: restoreSecrets(state, text), refusal: null };
}

/** Authorizes file-tool tag restoration once for the direct and nested Pi entry points. */
export function restoreWriteInput(
  state: PluginState,
  toolName: string,
  input: Record<string, unknown>,
): string | null {
  if (toolName !== "write" && toolName !== "edit") return null;
  if (typeof input.path !== "string")
    return carriesTag(JSON.stringify(input)) ? "LifeOS: secret tag has no destination file; refused." : null;
  if (toolName === "write" && typeof input.content === "string") {
    const restored = restoreFileSecrets(state, input.path, input.content);
    if (restored.refusal) return restored.refusal;
    input.content = restored.text;
  }
  if (toolName === "edit" && Array.isArray(input.edits)) {
    const edits = input.edits as Array<Record<string, unknown>>;
    const restored = edits.map((entry) => ({
      before: typeof entry.oldText === "string" ? restoreFileSecrets(state, input.path as string, entry.oldText) : null,
      after: typeof entry.newText === "string" ? restoreFileSecrets(state, input.path as string, entry.newText) : null,
    }));
    const refusal = restored.flatMap((entry) => [entry.before?.refusal, entry.after?.refusal]).find(Boolean);
    if (refusal) return refusal;
    input.edits = edits.map((entry, i) => ({ ...entry,
      ...(restored[i]?.before ? { oldText: restored[i]!.before!.text } : {}),
      ...(restored[i]?.after ? { newText: restored[i]!.after!.text } : {}),
    }));
  }
  return null;
}
