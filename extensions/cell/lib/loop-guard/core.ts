import { createHash } from "node:crypto";

const PREAMBLE_MAX_CHARS = 2_048;
const RESULT_MAX_CHARS = 8_192;
const DEFAULT_MAX_TRACKED_SIGNATURES = 128;
const STOP_WORDS = new Set(["STOP", "HALT", "ABORT", "CANCEL"]);
const OBSERVATIONAL_TOOLS = new Set(["read", "grep", "find", "ls"]);
const HIGH_IMPACT_TOOLS = new Set(["edit", "write"]);
// The response-format boundary that used to live here was removed in Cell 3.0.
// Enforcing a prose contract by blocking tool calls with `terminate: true`
// made the guard the cause of the violation it detected: a turn that emitted
// the closer and then called a tool - including save_memory - was killed
// mid-contract with no recovery path. Response format is not a loop concern.
const TEST_COMMAND = /^\s*(?:(?:[A-Z_][A-Z0-9_]*)=\S+\s+)*(?:bun\s+test\b|npm\s+(?:run\s+)?test\b|pnpm\s+(?:run\s+)?test\b|yarn\s+test\b|pytest\b|go\s+test\b|cargo\s+test\b|(?:npx\s+)?(?:vitest|jest)\b)/i;

export interface LoopGuardToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: Record<string, unknown>;
}

export interface LoopGuardToolResult extends LoopGuardToolCall {
  readonly content: readonly unknown[];
  readonly isError: boolean;
}

export interface LoopGuardIncident {
  readonly version: 1;
  readonly incidentId: string;
  readonly signature: string;
  readonly toolName: string;
  readonly count: number;
  readonly threshold: number;
  readonly turnSerial: number;
  readonly evidence: "repeated-preamble" | "stagnant-result";
}

export type LoopGuardDecision =
  | {
      readonly block: false;
      readonly signature: string;
      readonly correction?: undefined;
      readonly incident?: undefined;
    }
  | {
      readonly block: true;
      readonly signature: string;
      readonly reason: string;
      // No `terminate` field: the loop guard blocks a call, it never kills a
      // turn. Termination was only ever used by the removed response-format
      // boundary, and it left the model with no way to finish or correct.
      readonly correction?: string;
      readonly incident?: LoopGuardIncident;
    };

interface SignatureState {
  toolName: string;
  lastTurnSerial: number;
  consecutiveTurns: number;
  repeatedPreambleTurns: number;
  lastPreambleHash?: string;
  lastResultHash?: string;
  stagnantResultRepeats: number;
}

export interface LoopGuardOptions {
  readonly maxTrackedSignatures?: number;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : { $number: String(value) };
  }
  if (typeof value === "undefined") return { $type: "undefined" };
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (typeof value === "symbol") return { $symbol: String(value.description ?? "") };
  if (typeof value === "function") return { $function: value.name || "anonymous" };
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return { $type: "circular" };

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalValue(item, seen));
    }
    const object = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(object).sort()) {
      normalized[key] = canonicalValue(object[key], seen);
    }
    return normalized;
  } finally {
    seen.delete(value);
  }
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value, new WeakSet<object>()));
}

export function toolSignature(
  toolName: string,
  input: Record<string, unknown>,
): string {
  return hash(`${toolName}\n${canonicalJson(input)}`);
}

export function isExactStopRequest(text: string): boolean {
  return STOP_WORDS.has(text.trim().toUpperCase());
}

export function assistantPreambleHash(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const candidate = message as { role?: unknown; content?: unknown };
  if (candidate.role !== "assistant" || !Array.isArray(candidate.content)) {
    return undefined;
  }

  const pieces: string[] = [];
  for (const block of candidate.content) {
    if (!block || typeof block !== "object") continue;
    const typed = block as { type?: unknown; text?: unknown };
    if (typed.type === "toolCall") break;
    if (typed.type === "text" && typeof typed.text === "string") {
      pieces.push(typed.text);
    }
  }

  const normalized = pieces
    .join("\n")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, PREAMBLE_MAX_CHARS);
  return normalized.length >= 12 ? hash(normalized) : undefined;
}

function resultHash(content: readonly unknown[], isError: boolean): string {
  let remaining = RESULT_MAX_CHARS;
  const bounded = content.map((block) => {
    if (!block || typeof block !== "object") return block;
    const item = block as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") {
      const text = item.text.slice(0, Math.max(0, remaining));
      remaining -= text.length;
      return { type: "text", text };
    }
    if (item.type === "image") {
      const encoded = canonicalJson(item).slice(0, Math.max(0, remaining));
      remaining -= encoded.length;
      return { type: "image", digest: hash(encoded) };
    }
    return canonicalValue(item, new WeakSet<object>());
  });
  return hash(canonicalJson({ isError, content: bounded }));
}

function isTestLikeBash(toolName: string, input: Record<string, unknown>): boolean {
  if (toolName !== "bash" && toolName !== "safe_bash" && toolName !== "monitor_bash" && toolName !== "bg_run") return false;
  return typeof input.command === "string" && TEST_COMMAND.test(input.command);
}

function isHighImpact(toolName: string, input: Record<string, unknown>): boolean {
  if (HIGH_IMPACT_TOOLS.has(toolName)) return true;
  if (toolName === "bash" || toolName === "safe_bash" || toolName === "monitor_bash" || toolName === "bg_run") {
    return !isTestLikeBash(toolName, input);
  }
  return false;
}

export class LoopGuard {
  readonly #maxTrackedSignatures: number;
  readonly #states = new Map<string, SignatureState>();
  readonly #tripped = new Set<string>();
  readonly #seenThisTurn = new Set<string>();
  readonly #resultSeenThisTurn = new Set<string>();
  readonly #pendingByToolCallId = new Map<string, string>();
  #turnSerial = 0;
  #preambleHash: string | undefined;
  #hardStopRequested = false;

  constructor(options: LoopGuardOptions = {}) {
    this.#maxTrackedSignatures = Math.max(
      8,
      options.maxTrackedSignatures ?? DEFAULT_MAX_TRACKED_SIGNATURES,
    );
  }

  startTurn(): void {
    this.#turnSerial += 1;
    this.clearTurn();
  }

  clearTurn(): void {
    this.#seenThisTurn.clear();
    this.#resultSeenThisTurn.clear();
    this.#pendingByToolCallId.clear();
    this.#preambleHash = undefined;
  }

  observeAssistant(message: unknown): void {
    if (!message || typeof message !== "object") return;
    const candidate = message as { role?: unknown };
    if (candidate.role !== "assistant") return;
    this.#preambleHash = assistantPreambleHash(message);
  }

  requestHardStop(): void {
    this.#hardStopRequested = true;
  }

  reset(): void {
    this.#states.clear();
    this.#tripped.clear();
    this.#turnSerial = 0;
    this.#hardStopRequested = false;
    this.clearTurn();
  }

  restoreIncident(incident: LoopGuardIncident): void {
    if (
      incident.version !== 1 ||
      !incident.signature ||
      !incident.toolName ||
      !Number.isFinite(incident.count)
    ) {
      return;
    }
    this.#tripped.add(incident.signature);
    this.#states.set(incident.signature, {
      toolName: incident.toolName,
      lastTurnSerial: incident.turnSerial,
      consecutiveTurns: incident.count,
      repeatedPreambleTurns: 0,
      stagnantResultRepeats: 0,
    });
    this.#turnSerial = Math.max(this.#turnSerial, incident.turnSerial);
    this.#prune();
  }

  replayToolCall(call: LoopGuardToolCall): void {
    const signature = toolSignature(call.toolName, call.input);
    this.#observeSignature(signature, call.toolName);
    this.#pendingByToolCallId.set(call.toolCallId, signature);
  }

  beforeToolCall(call: LoopGuardToolCall): LoopGuardDecision {
    const signature = toolSignature(call.toolName, call.input);
    if (this.#hardStopRequested) {
      return {
        block: true,
        signature,
        reason: "Loop guard blocked tool execution after an explicit stop request.",
      };
    }
    if (this.#tripped.has(signature)) {
      return {
        block: true,
        signature,
        reason: "Loop guard blocked this identical call because its incident remains active.",
      };
    }

    const duplicateInTurn = this.#seenThisTurn.has(signature);
    const state = this.#observeSignature(signature, call.toolName);
    this.#pendingByToolCallId.set(call.toolCallId, signature);
    if (duplicateInTurn) return { block: false, signature };

    const highImpact = isHighImpact(call.toolName, call.input);
    const repeatedPreambleThreshold = highImpact ? 3 : 4;
    const stagnantThreshold = highImpact ? 4 : 6;
    const hasRepeatedPreamble =
      state.consecutiveTurns >= repeatedPreambleThreshold &&
      state.repeatedPreambleTurns >= repeatedPreambleThreshold;
    const hasCorroboratingStagnation =
      state.stagnantResultRepeats >= repeatedPreambleThreshold - 2;
    const hasStagnantResults =
      state.consecutiveTurns >= stagnantThreshold &&
      state.stagnantResultRepeats >= stagnantThreshold - 2;

    if (
      (hasRepeatedPreamble && (highImpact || hasCorroboratingStagnation)) ||
      hasStagnantResults
    ) {
      const threshold = hasRepeatedPreamble
        ? repeatedPreambleThreshold
        : stagnantThreshold;
      const evidence = hasRepeatedPreamble
        ? "repeated-preamble"
        : "stagnant-result";
      return this.#trip(signature, state, threshold, evidence);
    }
    return { block: false, signature };
  }

  recordToolResult(result: LoopGuardToolResult): void {
    const signature =
      this.#pendingByToolCallId.get(result.toolCallId) ??
      toolSignature(result.toolName, result.input);
    this.#pendingByToolCallId.delete(result.toolCallId);
    if (this.#resultSeenThisTurn.has(signature)) return;
    this.#resultSeenThisTurn.add(signature);

    const state = this.#states.get(signature);
    if (!state) return;
    const fingerprint = resultHash(result.content, result.isError);
    state.stagnantResultRepeats =
      state.lastResultHash === undefined
        ? 0
        : state.lastResultHash === fingerprint
          ? state.stagnantResultRepeats + 1
          : 0;
    state.lastResultHash = fingerprint;

    if (!result.isError && HIGH_IMPACT_TOOLS.has(result.toolName)) {
      this.#resetOtherSignatures(signature);
    }
  }

  #observeSignature(signature: string, toolName: string): SignatureState {
    const duplicateInTurn = this.#seenThisTurn.has(signature);
    const previous = this.#states.get(signature);
    if (duplicateInTurn && previous) return previous;
    this.#seenThisTurn.add(signature);

    const consecutive = previous?.lastTurnSerial === this.#turnSerial - 1;
    const samePreamble =
      consecutive &&
      this.#preambleHash !== undefined &&
      previous?.lastPreambleHash === this.#preambleHash;
    const state: SignatureState = {
      toolName,
      lastTurnSerial: this.#turnSerial,
      consecutiveTurns: consecutive ? (previous?.consecutiveTurns ?? 0) + 1 : 1,
      repeatedPreambleTurns: this.#preambleHash
        ? samePreamble
          ? (previous?.repeatedPreambleTurns ?? 0) + 1
          : 1
        : 0,
      lastPreambleHash: this.#preambleHash,
      lastResultHash: consecutive ? previous?.lastResultHash : undefined,
      stagnantResultRepeats: consecutive
        ? previous?.stagnantResultRepeats ?? 0
        : 0,
    };
    this.#states.set(signature, state);
    this.#prune();
    return state;
  }

  #trip(
    signature: string,
    state: SignatureState,
    threshold: number,
    evidence: LoopGuardIncident["evidence"],
  ): LoopGuardDecision {
    this.#tripped.add(signature);
    const incident: LoopGuardIncident = Object.freeze({
      version: 1,
      incidentId: `lg-${signature.slice(0, 12)}-${this.#turnSerial}`,
      signature,
      toolName: state.toolName,
      count: state.consecutiveTurns,
      threshold,
      turnSerial: this.#turnSerial,
      evidence,
    });
    return {
      block: true,
      signature,
      incident,
      correction:
        `Loop guard blocked a repeated ${state.toolName} call after ` +
        `${state.consecutiveTurns} consecutive turns. Do not retry it with identical arguments. ` +
        "Re-read the latest user instruction, especially STOP or HALT, and either stop, explain the loop, or choose a materially different action.",
      reason: `Loop guard blocked this identical call; incident ${incident.incidentId}. Do not retry unchanged.`,
    };
  }

  #resetOtherSignatures(preservedSignature: string): void {
    for (const signature of this.#states.keys()) {
      if (signature !== preservedSignature) this.#states.delete(signature);
    }
    for (const signature of this.#tripped) {
      if (signature !== preservedSignature) this.#tripped.delete(signature);
    }
  }

  #prune(): void {
    while (this.#states.size > this.#maxTrackedSignatures) {
      const candidate = this.#states.keys().next().value as string | undefined;
      if (!candidate) break;
      if (this.#tripped.has(candidate)) {
        const state = this.#states.get(candidate);
        this.#states.delete(candidate);
        if (state) this.#states.set(candidate, state);
        if ([...this.#states.keys()].every((key) => this.#tripped.has(key))) break;
        continue;
      }
      this.#states.delete(candidate);
    }
  }
}
