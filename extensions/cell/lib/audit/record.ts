/**
 * Audit records.
 *
 * The audit log is a durable sink, so it gets the same redaction as model
 * context. A credential that survives into the log has still escaped, it has
 * just escaped somewhere less visible.
 */

import { redactSecrets } from "../security/secrets.ts";
import type { CommandDecision } from "../command/policy.ts";

export const CELL_POLICY_VERSION = "2026-09-18.1";

const PREVIEW_MAX_CHARS = 400;
const EXCERPT_MAX_CHARS = 200;

/** Redact first, then bound: truncation must never be what hides a secret. */
export function safeText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  const redacted = redactSecrets(value).text;
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars)}…` : redacted;
}

export interface DecisionRecordInput {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly input?: unknown;
  readonly decision: CommandDecision;
  readonly mode?: string;
  readonly interactive?: boolean;
  readonly timestamp?: string;
}

export interface ResultRecordInput {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly source: string;
  readonly severity: string | null;
  readonly hits: ReadonlyArray<{ category: string; severity: string; excerpt?: string }>;
  readonly redactionKinds?: readonly string[];
  readonly timestamp?: string;
}

export function buildDecisionRecord(input: DecisionRecordInput): Record<string, unknown> {
  const record = (input.input ?? {}) as Record<string, unknown>;
  const subject =
    typeof record.command === "string"
      ? record.command
      : typeof record.path === "string"
        ? record.path
        : "";

  return {
    timestamp: input.timestamp ?? new Date().toISOString(),
    policyVersion: CELL_POLICY_VERSION,
    event: "tool-call-decision",
    tool: input.toolName,
    toolCallId: safeText(input.toolCallId, 128),
    tier: input.decision.tier,
    rule: input.decision.ruleId,
    ...(input.decision.degradedFrom ? { degradedFrom: input.decision.degradedFrom } : {}),
    ...(input.decision.matched ? { matched: safeText(input.decision.matched, EXCERPT_MAX_CHARS) } : {}),
    subject: safeText(subject, PREVIEW_MAX_CHARS),
    ...(input.mode ? { mode: input.mode } : {}),
    ...(input.interactive === undefined ? {} : { interactive: input.interactive }),
  };
}

export function buildResultRecord(input: ResultRecordInput): Record<string, unknown> {
  return {
    timestamp: input.timestamp ?? new Date().toISOString(),
    policyVersion: CELL_POLICY_VERSION,
    event: "tool-result-scan",
    tool: input.toolName,
    toolCallId: safeText(input.toolCallId, 128),
    source: input.source,
    severity: input.severity,
    hits: input.hits.map((hit) => ({
      category: hit.category,
      severity: hit.severity,
      excerpt: safeText(hit.excerpt, EXCERPT_MAX_CHARS),
    })),
    ...(input.redactionKinds?.length ? { redacted: [...input.redactionKinds] } : {}),
  };
}
