/**
 * Cell - Pi security extension.
 *
 *   1. Deny unrecoverable operations. Block in every context, including
 *      subagents. Confirm destructive-but-recoverable actions
 *   2. Stop tool-call loops (lib/loop-guard).
 *   3. Keep credentials out of model context, transcripts, and logs.
 *
 * Cell is an in-process policy boundary, not an OS sandbox. It decides on
 * parsed command structure, never on raw command text - previous version's
 * matched regexes against the whole command string and blocked ordinary work
 * whose filenames or search patterns happened to contain dangerous-looking
 * substrings.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type ExtensionAPI,
  type ExtensionContext,
  ProjectTrustStore,
  type ToolCallEvent,
  type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";

import {
  buildDecisionRecord,
  buildResultRecord,
  CELL_POLICY_VERSION,
} from "./lib/audit/record.ts";
import {
  AbortMemo,
  classifyCommand,
  classifyFileMutation,
  policyFailure,
  resolveForContext,
  type CommandDecision,
} from "./lib/command/policy.ts";
import {
  installLoopGuardLifecycle,
  enforceLoopGuardToolCall,
  recordLoopGuardToolResult,
} from "./lib/loop-guard/adapter.ts";
import { LoopGuard } from "./lib/loop-guard/core.ts";
import { agentDir, SECURITY_DIR } from "./lib/paths.ts";
import { sharedReliableIO } from "./lib/reliability/io.ts";
import {
  loadState,
  type RuntimeState,
} from "./lib/security/configurable-cloak.ts";
import { credentialPathInInput, redactToolResult } from "./lib/security/secrets.ts";
import { sanitizeToolResult } from "./lib/security/untrusted-content.ts";

export const CELL_EXTENSION_VERSION = "3.0.0";
export { CELL_POLICY_VERSION };
export const CELL_EXTENSION_PATH = fileURLToPath(import.meta.url);

export const CELL_AUDIT_PATH = join(SECURITY_DIR, "cell-log.jsonl");
export const CELL_AUDIT_MAX_BYTES = 10 * 1024 * 1024;
export const CELL_AUDIT_MAX_ARCHIVES = 30;

export const SUBAGENT_POLICY_EXTENSIONS_KEY = Symbol.for(
  "pi-subagents/mandatory-policy-extensions",
);

/** Subagents inherit this policy: pi-subagents loads every registered path. */
export function registerCellSubagentPolicy(): void {
  const shared = globalThis as typeof globalThis & {
    [SUBAGENT_POLICY_EXTENSIONS_KEY]?: Set<string>;
  };
  const registry = shared[SUBAGENT_POLICY_EXTENSIONS_KEY] ?? new Set<string>();
  registry.add(CELL_EXTENSION_PATH);
  shared[SUBAGENT_POLICY_EXTENSIONS_KEY] = registry;
}

export function isShellTool(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return lower === "bash" || lower === "safe_bash" || lower === "bg_run" || lower.endsWith("_bash");
}

export function isFileMutationTool(toolName: string): boolean {
  return /^(?:write|edit|multi_?edit|apply_patch)$/i.test(toolName);
}

/**
 * A subagent has no stdin, so nobody can answer a prompt. Interactive means a
 * real UI in the top-level session and nothing else.
 */
export function isInteractiveContext(
  ctx: Pick<ExtensionContext, "hasUI">,
): boolean {
  const depth = Number(process.env.PI_SUBAGENT_DEPTH ?? "0");
  return ctx.hasUI === true && !process.env.PI_SUBAGENT_SESSION && !process.env.PI_SUBAGENT_ID && Number.isFinite(depth) && depth === 0;
}

export interface CellOptions {
  /** Override the audit sink. Tests use this; Pi never passes it. */
  readonly auditPath?: string;
}

/**
 * Audit is observability, not admission control.
 */
async function appendAudit(
  auditPath: string,
  record: Record<string, unknown>,
): Promise<void> {
  await sharedReliableIO.appendTextRotating(
    auditPath,
    `${JSON.stringify(record)}\n`,
    { maxBytes: CELL_AUDIT_MAX_BYTES, maxArchives: CELL_AUDIT_MAX_ARCHIVES },
  );
}

export function projectPathIsTrusted(
  canonicalPath: string,
  trustStore: ProjectTrustStore,
): boolean {
  try {
    // Only an explicit persisted decision grants content trust.
    return trustStore.get(canonicalPath) === true;
  } catch {
    return false;
  }
}

/**
 * Injection categories that fire on ordinary documentation. A README that
 * shows `rm -rf node_modules` in a fenced block is not an attack, and marking
 * it as one spends attention that the real categories need.
 */
const DOCUMENTARY_CATEGORIES = new Set([
  "command-example",
  "dangerous-command",
]);

/** Categories that are never legitimate in tool output, at any severity. */
const ALWAYS_DEFANG_CATEGORIES = new Set([
  "hidden-unicode",
  "smuggled-unicode",
]);

export function scanRequiresDefang(
  hits: ReadonlyArray<{ category: string; severity: string }>,
): boolean {
  return hits.some(
    (hit) =>
      ALWAYS_DEFANG_CATEGORIES.has(hit.category) ||
      (hit.severity === "high" && !DOCUMENTARY_CATEGORIES.has(hit.category)),
  );
}

function commandOf(input: unknown): string {
  const record = (input ?? {}) as Record<string, unknown>;
  return typeof record.command === "string" ? record.command : "";
}

function pathOf(input: unknown): string {
  const record = (input ?? {}) as Record<string, unknown>;
  if (typeof record.path === "string") return record.path;
  if (typeof record.file_path === "string") return record.file_path;
  return "";
}

const DECLINED_MESSAGE =
  "Blocked: User declined this command. Do not retry it or a rewritten variant. Instead: continue with the rest of the task, or tell the user what you need and why.";

export default function cellExtension(
  pi: ExtensionAPI,
  options: CellOptions = {},
): void {
  registerCellSubagentPolicy();

  const auditPath = options.auditPath ?? CELL_AUDIT_PATH;
  const loopGuard = new LoopGuard();
  const abortMemo = new AbortMemo();
  const projectTrustStore = new ProjectTrustStore(agentDir());
  let cloakState: RuntimeState = loadState(join(agentDir(), "cloak.json"));

  installLoopGuardLifecycle(pi, loopGuard);

  pi.on("session_start", async (_event, ctx) => {
    cloakState = loadState(join(agentDir(), "cloak.json"));
    if (cloakState.error && ctx.hasUI)
      ctx.ui.notify(cloakState.error, "warning");
  });

  pi.registerCommand("cloak-status", {
    description: "Reload and report Cell's cloak configuration",
    handler: async (_args, ctx) => {
      cloakState = loadState(join(agentDir(), "cloak.json"));
      const summary = cloakState.error
        ? `${cloakState.error}\npatterns: ${cloakState.rules.length}`
        : `cloak enabled=${cloakState.config.enabled !== false} patterns=${cloakState.rules.length} config=${cloakState.configPath}`;
      ctx.ui.notify(summary, cloakState.error ? "warning" : "info");
    },
  });

  const checkToolCall = async (event: ToolCallEvent, ctx: ExtensionContext, finalInput = false) => {
    const interactive = isInteractiveContext(ctx);
    const home = homedir();
    let decision: CommandDecision;

    try {
      if (isShellTool(event.toolName)) {
        const command = commandOf(event.input);
        if (abortMemo.isSuppressed(command)) {
          await appendAudit(
            auditPath,
            buildDecisionRecord({
              toolName: event.toolName,
              toolCallId: event.toolCallId,
              input: event.input,
              decision: {
                tier: "block",
                ruleId: "recently-declined",
                operation: "a command user just declined",
                message: DECLINED_MESSAGE,
              },
              mode: ctx.mode,
              interactive,
            }),
          );
          return { block: true, reason: DECLINED_MESSAGE };
        }
        decision = resolveForContext(
          classifyCommand(command, { cwd: ctx.cwd, home }),
          { interactive },
        );
      } else if (isFileMutationTool(event.toolName)) {
        decision = classifyFileMutation(pathOf(event.input), {
          cwd: ctx.cwd,
          home,
        });
      } else {
        decision = {
          tier: "allow",
          ruleId: "allowed",
          operation: "allowed",
          message: "",
        };
      }
    } catch {
      // A policy that cannot evaluate a request denies it.
      decision = policyFailure(commandOf(event.input) || pathOf(event.input));
    }

    if (decision.tier !== "block") {
      try {
        const credentialPath = credentialPathInInput(event.toolName, event.input, ctx.cwd);
        if (credentialPath) {
          decision = resolveForContext({
            tier: "confirm",
            ruleId: "credential-access",
            operation: "credential-file access",
            message: "Blocked: credential-file access needs your direct approval. Do not retry through another tool.",
            prompt: "Approve this credential-file access?",
          }, { interactive });
        }
      } catch {
        decision = policyFailure(commandOf(event.input) || pathOf(event.input));
      }
    }

    if (decision.tier === "confirm") {
      let approved = false;
      const detail = commandOf(event.input) || pathOf(event.input);
      pi.events?.emit("lifeos:permission-prompt", {
        sessionId: ctx.sessionManager?.getSessionId?.() ?? "",
        cwd: ctx.cwd,
        operation: decision.operation,
        detail: decision.ruleId === "credential-access" ? "[REDACTED]" : detail,
      });
      try {
        approved = await ctx.ui.confirm(
          decision.ruleId === "credential-access" ? "Cell: approve credential access" : "Cell: confirm destructive operation",
          `${decision.operation}\n\n${detail}`,
        );
      } catch {
        approved = false;
      }
      if (approved) {
        decision = {
          ...decision,
          tier: "allow",
          ruleId: `${decision.ruleId}:confirmed`,
        };
      } else {
        abortMemo.remember(commandOf(event.input));
        decision = {
          ...decision,
          tier: "block",
          ruleId: `${decision.ruleId}:declined`,
          message: DECLINED_MESSAGE,
        };
      }
    }

    if (decision.tier !== "allow" || decision.ruleId !== "allowed") {
      await appendAudit(
        auditPath,
        buildDecisionRecord({
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          input: decision.ruleId.startsWith("credential-access") ? { path: "[REDACTED]" } : event.input,
          decision,
          mode: ctx.mode,
          interactive,
        }),
      );
    }

    if (decision.tier === "block")
      return { block: true, reason: decision.message };

    return finalInput ? undefined : enforceLoopGuardToolCall(pi, loopGuard, event);
  };
  pi.on("tool_call", checkToolCall);

  const cellRecheck = async (toolName: string, input: Record<string, unknown>, ctx: ExtensionContext) =>
    checkToolCall({ type: "tool_call", toolName, input, toolCallId: "cell-final-input" }, ctx, true);
  const key = Symbol.for("cell/security-recheck");
  const shared = globalThis as unknown as Record<symbol, typeof cellRecheck | undefined>;
  shared[key] = cellRecheck;
  pi.on("session_start", () => { shared[key] = cellRecheck; });
  pi.on("session_shutdown", () => { if (shared[key] === cellRecheck) delete shared[key]; });

  pi.on("tool_result", async (event: ToolResultEvent, ctx) => {
    recordLoopGuardToolResult(loopGuard, event);

    try {
      const scan = sanitizeToolResult(
        event,
        ctx.cwd,
        undefined,
        (canonicalPath: string) =>
          projectPathIsTrusted(canonicalPath, projectTrustStore),
      );
      const defang = scan.suspicious && scanRequiresDefang(scan.hits);

      const redaction = redactToolResult(
        {
          toolName: event.toolName,
          input: event.input,
          content: (defang ? scan.content : event.content) as never,
        },
        { cwd: ctx.cwd, cloakState },
      );

      if (scan.suspicious || redaction.modified) {
        await appendAudit(
          auditPath,
          buildResultRecord({
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            source: scan.source.kind,
            severity: scan.severity,
            hits: scan.hits.map((hit) => ({
              category: hit.category,
              severity: hit.severity,
              excerpt: hit.excerpt,
            })),
            redactionKinds: redaction.kinds,
          }),
        );
      }

      if (!defang && !redaction.modified) return undefined;
      return {
        content: redaction.content as ToolResultEvent["content"],
        isError: event.isError,
      };
    } catch {
      // The reducer failed, so the content was never screened. Withhold it.
      return {
        content: [
          {
            type: "text",
            text: "Cell withheld this tool output: its security reducer failed, so the content was never screened. Do not retry the same call. Instead: narrow the command, or tell the user.",
          },
        ] as ToolResultEvent["content"],
        isError: true,
      };
    }
  });
}
