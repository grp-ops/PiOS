import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { readFileSync } from "node:fs";
import type {
  CompactionEntry,
  CompactionResult,
  ExtensionAPI,
  ExtensionContext,
  FileOperations,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
  SessionBeforeTreeEvent,
  SessionBeforeTreeResult,
  SessionCompactEvent,
  SessionCompactFailedEvent,
} from "@earendil-works/pi-coding-agent";
import {
  convertToLlm,
  serializeConversation,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { uuidv7 } from "@earendil-works/pi-ai";
import { bridgeCall, type PluginState } from "./plugin.ts";
import { redactSecrets } from "./secret-tags.ts";

const execFileAsync = promisify(execFile);

export const COMPACTION_WRITER = "extensions/lifeos/src/compaction.ts";
export const COMPACTION_STREAM = "compaction";
export const MAX_SUMMARY_CHARS = 8000;
export const SUMMARY_TIMEOUT_MS = 120_000;
export const SUMMARY_MAX_TOKENS = 4096;

const ISA_HEADINGS = [
  "Direction",
  "Current state",
  "Durable pointers",
  "Open loops",
  "Next move",
  "Evidence",
  "Constraints",
  "Files",
];
const GENERIC_HEADINGS = [
  "Goal",
  "Progress",
  "Decisions",
  "Next steps",
  "Critical context",
  "Files",
];

const ISA_FORMAT = `## Direction
ISA path: <ISA path>
ISA slug: <ISA slug>
ISA phase: <ISA phase>
ISA progress: <ISA progress>
L3: <L3 sentence>
Principal goal: <principal goal>

## Current state
<what is done, in progress, blocked>

## Durable pointers
- ISA path: <ISA path>
- Open criteria: <open criterion ids>
- Frontier: <frontier edges>
- Previous summary: <previous summary or "(none)">
- File ops: readFiles=<files>; modifiedFiles=<files>

## Open loops
<unresolved questions, blockers, pending work>

## Next move
<the next concrete action>

## Evidence
- Verified: <receipts, tests, probes>
- Unverified: <claims without tool evidence or "(none)">

## Constraints
<constraints, preferences, rules>

## Files
- readFiles: <files>
- modifiedFiles: <files>`;

const GENERIC_FORMAT = `## Goal
<what the user is trying to accomplish>

## Progress
<done, in progress, blocked>

## Decisions
<key decisions and rationale>

## Next steps
<ordered next actions>

## Critical context
<data, examples, references needed to continue>

## Files
- readFiles: <files>
- modifiedFiles: <files>`;

export type IsaSnapshot = {
  path: string;
  relPath: string;
  digest: string;
  slug: string;
  phase: string;
  progress: string;
  principalGoal: string;
  l3: string;
  openCriteria: string[];
  frontier: Array<{ id: string; after: string[] }>;
};

export type IsaResolution =
  | { status: "found"; isa: IsaSnapshot }
  | { status: "none" }
  | { status: "error"; reason: string };

export type GoverningIsaFn = (
  state: PluginState,
  cwd: string,
) => Promise<{ isa: string | null } | null>;

export type ReplayResult =
  | { ok: true; id?: string; hlc?: string }
  | { ok: false; refused: string }
  | { ok: false; spooled: true; reason: string };

export type CompactionReplayInput = {
  sessionId: string;
  kind: "compaction" | "failed";
  title: string;
  ref?: string;
  data: Record<string, unknown>;
};

export type ReplayRunner = (
  input: CompactionReplayInput,
  install: string,
  statvsDir?: string,
) => Promise<ReplayResult>;

type PendingMeta = {
  sessionId: string;
  reason: "manual" | "threshold" | "overflow";
  outcome: "custom" | "fallback" | "default" | "failed" | "cancelled";
  model: string;
  isaSlug: string | null;
  isaPath: string | null;
  failureReason: string | null;
};

export type CompactionRuntime = {
  pendingMeta: Map<string, PendingMeta>;
};

export type CompactionDeps = {
  install: string;
  agentDir: string;
  getState: () => PluginState | null;
  getSessionIsaPath: () => string | null;
  replayRunner?: ReplayRunner;
  summaryTimeoutMs?: number;
  governingIsaFn?: GoverningIsaFn;
  statvsDir?: string;
};

export function createCompactionRuntime(): CompactionRuntime {
  return { pendingMeta: new Map() };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function notify(
  ctx: ExtensionContext,
  message: string,
  level: "info" | "warning" | "error" = "warning",
): void {
  if (ctx.hasUI) ctx.ui.notify(message, level);
}

function safeFailureReason(
  state: PluginState | null,
  text: string,
  cause = "failure",
): string {
  const bounded = text.trim().slice(0, 200);
  if (!state?.secretShapes) return cause;
  try {
    return redactSecrets(state, bounded).text;
  } catch {
    return "redaction failed";
  }
}

function frontmatterField(yaml: string, name: string): string {
  const match = yaml.match(new RegExp(`^${name}:\\s*(.*)$`, "m"));
  if (!match) return "";
  let value = match[1]!.trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  return value;
}

export function parseIsa(
  text: string,
  path: string,
  digest: string,
  install: string,
): IsaSnapshot {
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const yaml = fmMatch?.[1] ?? "";
  const slug = frontmatterField(yaml, "slug");
  const phase = frontmatterField(yaml, "phase");
  const progress = frontmatterField(yaml, "progress");
  const principalGoal = frontmatterField(yaml, "principal_stated_goal");
  const l3Match = /^### L3 · One sentence\s*$/m.exec(text);
  let l3 = "";
  if (l3Match) {
    const after = text.slice(l3Match.index + l3Match[0].length).trimStart();
    l3 = (after.split(/\n\s*\n/)[0] ?? "").replace(/\n/g, " ").trim();
  }
  const openCriteria: string[] = [];
  const frontier: Array<{ id: string; after: string[] }> = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^- \[ \] ([A-Za-z][A-Za-z0-9._-]*):/);
    if (!match) continue;
    const id = match[1]!;
    openCriteria.push(id);
    const afterMatch = line.match(/\(after:\s*([^)]+)\)/);
    if (afterMatch) {
      frontier.push({
        id,
        after: afterMatch[1]!
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean),
      });
    }
  }
  const rel = relative(install, path);
  const relPath = rel.startsWith("..") ? path : rel;
  return {
    path,
    relPath,
    digest,
    slug,
    phase,
    progress,
    principalGoal,
    l3,
    openCriteria,
    frontier,
  };
}

async function defaultGoverningIsa(
  state: PluginState,
  cwd: string,
): Promise<{ isa: string | null } | null> {
  const verdict = await bridgeCall(state, "isa-governing", [cwd]);
  if (!verdict) return null;
  return { isa: typeof verdict.isa === "string" ? verdict.isa : null };
}

/** ISAs this session read or mutated in their current form, most recent last (isa-gate's own record). */
function seenIsaPaths(state: PluginState): string[] {
  return [...state.isaSync.seen.keys()].filter((path) =>
    path.endsWith("/ISA.md"),
  );
}

/** Reads an ISA file for summarization; compaction is read-only, so no isa-gate admission. */
function readIsa(path: string, install: string): IsaSnapshot | null {
  try {
    const text = readFileSync(path, "utf8");
    if (!text.trim() || text.includes("\0")) return null;
    return parseIsa(text, path, sha256(text), install);
  } catch {
    return null;
  }
}

export async function resolveSessionIsa(
  state: PluginState | null,
  sessionIsaPath: string | null,
  cwd: string,
  install: string,
  governingIsaFn: GoverningIsaFn = defaultGoverningIsa,
): Promise<IsaResolution> {
  if (sessionIsaPath) {
    const isa = readIsa(sessionIsaPath, install);
    return isa
      ? { status: "found", isa }
      : { status: "error", reason: `ISA unreadable: ${sessionIsaPath}` };
  }
  if (!state) return { status: "error", reason: "LifeOS state unavailable" };
  for (const path of seenIsaPaths(state).reverse()) {
    const isa = readIsa(path, install);
    if (isa) return { status: "found", isa };
  }
  const verdict = await governingIsaFn(state, cwd);
  if (!verdict)
    return { status: "error", reason: "isa-governing bridge unavailable" };
  if (verdict.isa === null) return { status: "none" };
  if (!verdict.isa.endsWith("/ISA.md"))
    return { status: "error", reason: "isa-governing returned invalid ISA" };
  const isa = readIsa(verdict.isa, install);
  return isa
    ? { status: "found", isa }
    : { status: "error", reason: `governing ISA unreadable: ${verdict.isa}` };
}

export function resolveSummarizerModel(
  ctx: ExtensionContext,
  agentDir: string,
): Model<any> | null {
  try {
    const settings = JSON.parse(
      readFileSync(join(agentDir, "settings.json"), "utf8"),
    ) as {
      defaultProvider?: unknown;
      defaultModel?: unknown;
    };
    if (
      typeof settings.defaultProvider === "string" &&
      typeof settings.defaultModel === "string"
    ) {
      const model = ctx.modelRegistry.find(
        settings.defaultProvider,
        settings.defaultModel,
      );
      if (model) return model;
    }
  } catch {
    /* settings unavailable; fall through to the session model */
  }
  return ctx.model ?? null;
}

function fileOpLists(fileOps: FileOperations): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  const modified = new Set<string>([...fileOps.edited, ...fileOps.written]);
  const readFiles = [...fileOps.read].filter((file) => !modified.has(file));
  return { readFiles, modifiedFiles: [...modified] };
}

function createFileOps(): FileOperations {
  return { read: new Set(), written: new Set(), edited: new Set() };
}

function extractFileOpsFromMessage(
  message: { role?: unknown; content?: unknown; nestedCalls?: unknown },
  fileOps: FileOperations,
): void {
  if (message.role === "toolResult") {
    const nested = message.nestedCalls as
      { calls?: Array<{ name?: unknown; arguments?: unknown }> } | undefined;
    for (const call of nested?.calls ?? []) {
      addFileOp(call.name, call.arguments, fileOps);
    }
    return;
  }
  if (message.role !== "assistant" || !Array.isArray(message.content)) return;
  for (const block of message.content as Array<{
    type?: unknown;
    name?: unknown;
    arguments?: unknown;
  }>) {
    if (block.type === "toolCall")
      addFileOp(block.name, block.arguments, fileOps);
  }
}

function addFileOp(
  toolName: unknown,
  args: unknown,
  fileOps: FileOperations,
): void {
  const path =
    typeof (args as { path?: unknown } | null)?.path === "string"
      ? (args as { path: string }).path
      : undefined;
  if (!path) return;
  if (toolName === "read") fileOps.read.add(path);
  else if (toolName === "write") fileOps.written.add(path);
  else if (toolName === "edit") fileOps.edited.add(path);
}

function isaContext(isa: IsaSnapshot): string {
  const open = isa.openCriteria.join(", ") || "(none)";
  const frontier =
    isa.frontier
      .map((item) => `${item.id} after: ${item.after.join(", ")}`)
      .join("; ") || "(none)";
  return [
    `ISA path: ${isa.relPath}`,
    `ISA slug: ${isa.slug}`,
    `ISA phase: ${isa.phase}`,
    `ISA progress: ${isa.progress}`,
    `L3: ${isa.l3}`,
    `Principal goal: ${isa.principalGoal}`,
    `Open criteria: ${open}`,
    `Frontier: ${frontier}`,
  ].join("\n");
}

export function buildSummaryPrompt(args: {
  schema: "isa" | "generic";
  isa: IsaSnapshot | null;
  conversationText: string;
  turnPrefixText?: string;
  previousSummary: string;
  customInstructions?: string;
  fileOps: { readFiles: string[]; modifiedFiles: string[] };
  maxChars: number;
}): string {
  const {
    schema,
    isa,
    conversationText,
    turnPrefixText,
    previousSummary,
    customInstructions,
    fileOps,
    maxChars,
  } = args;
  const lines = [
    "You are a LifeOS compaction summarizer. Create a structured handover summary for the next run. Do not continue the conversation. Do not answer questions in the conversation. Output only the structured summary.",
    "",
    "## Required format",
    schema === "isa" ? ISA_FORMAT : GENERIC_FORMAT,
    "",
    "## Rules",
    "- Never assert done without tool evidence.",
    "- Carry receipts, tests, and probes.",
    "- List unverified claims.",
    "- Copy ISA path, slug, open criterion ids, frontier ids, and file paths exactly.",
    `- Keep the summary under ${maxChars} characters.`,
    "- Secret values appear as [REDACTED-SECRET-...] tags; keep the tags.",
  ];
  if (customInstructions)
    lines.push("", "## Custom instructions", customInstructions);
  if (isa) lines.push("", "## ISA context", isaContext(isa));
  lines.push("", "## Previous summary", previousSummary || "(none)");
  lines.push(
    "",
    "## File ops",
    `readFiles: ${fileOps.readFiles.join(", ") || "(none)"}`,
    `modifiedFiles: ${fileOps.modifiedFiles.join(", ") || "(none)"}`,
  );
  lines.push("", "## Conversation", conversationText);
  if (turnPrefixText)
    lines.push("", "## Turn context (split turn)", turnPrefixText);
  return lines.join("\n");
}

function hasHeading(summary: string, heading: string): boolean {
  return new RegExp(`^## ${heading}\\s*$`, "m").test(summary);
}

function sectionText(summary: string, heading: string): string {
  const match = new RegExp(`^## ${heading}\\s*$`, "m").exec(summary);
  if (!match) return "";
  const start = match.index + match[0].length;
  const rest = summary.slice(start);
  const next = rest.search(/^## /m);
  return next >= 0 ? rest.slice(0, next) : rest;
}

export function validateSummary(
  summary: string,
  schema: "isa" | "generic",
  isa: IsaSnapshot | null,
  fileOps: { readFiles: string[]; modifiedFiles: string[] },
  previousSummary: string,
): string | null {
  if (!summary.trim()) return "summary is empty";
  if (summary.length > MAX_SUMMARY_CHARS)
    return `summary exceeds ${MAX_SUMMARY_CHARS} characters`;
  const headings = schema === "isa" ? ISA_HEADINGS : GENERIC_HEADINGS;
  for (const heading of headings) {
    if (!hasHeading(summary, heading))
      return `summary missing heading ${heading}`;
  }
  if (schema === "isa" && isa) {
    const direction = sectionText(summary, "Direction");
    if (!direction.trim()) return "Direction section is empty";
    if (!direction.includes(isa.relPath)) return "Direction missing ISA path";
    if (!direction.includes(isa.slug)) return "Direction missing ISA slug";
    for (const id of isa.openCriteria) {
      if (!summary.includes(id)) return `summary missing open criterion ${id}`;
    }
    for (const item of isa.frontier) {
      if (!summary.includes(item.id))
        return `summary missing frontier ${item.id}`;
    }
    const pointers = sectionText(summary, "Durable pointers");
    if (previousSummary) {
      if (!pointers.trim()) return "Durable pointers missing previous summary";
      if (!/Previous summary:/i.test(pointers))
        return "Durable pointers missing previous summary";
      if (/Previous summary:\s*\(none\)/i.test(pointers))
        return "Durable pointers dropped previous summary";
    }
    for (const file of fileOps.modifiedFiles) {
      if (!summary.includes(file))
        return `summary missing modified file ${file}`;
    }
    const evidence = sectionText(summary, "Evidence");
    if (!evidence.includes("Unverified"))
      return "Evidence missing unverified claims line";
  }
  return null;
}

function combinedSignal(
  eventSignal: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort(eventSignal.reason);
  if (eventSignal.aborted) controller.abort(eventSignal.reason);
  else eventSignal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error("summarizer timeout")),
    timeoutMs,
  );
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      eventSignal.removeEventListener("abort", onAbort);
    },
  };
}

function recordMeta(runtime: CompactionRuntime, meta: PendingMeta): void {
  runtime.pendingMeta.set(meta.sessionId, meta);
}

export async function handleSessionBeforeCompact(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  deps: CompactionDeps,
  runtime: CompactionRuntime,
): Promise<SessionBeforeCompactResult | undefined> {
  try {
    return await handleSessionBeforeCompactInner(event, ctx, deps, runtime);
  } catch (error) {
    const sessionId = ctx.sessionManager.getSessionId();
    recordMeta(runtime, {
      sessionId,
      reason: event.reason,
      outcome: "fallback",
      model: ctx.model?.id ?? "default",
      isaSlug: null,
      isaPath: null,
      failureReason: safeFailureReason(
        deps.getState(),
        error instanceof Error ? error.message : String(error),
        "handler failed",
      ),
    });
    notify(
      ctx,
      "Compaction fallback: LifeOS compaction handler failed; pi default runs",
      "warning",
    );
    return undefined;
  }
}

async function handleSessionBeforeCompactInner(
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  deps: CompactionDeps,
  runtime: CompactionRuntime,
): Promise<SessionBeforeCompactResult | undefined> {
  const sessionId = ctx.sessionManager.getSessionId();
  const preparation = event.preparation;
  const {
    messagesToSummarize,
    turnPrefixMessages,
    isSplitTurn,
    firstKeptEntryId,
  } = preparation;
  const fileOps = fileOpLists(preparation.fileOps);
  if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) {
    return undefined;
  }
  const state = deps.getState();
  if (!state || !state.secretShapes) {
    recordMeta(runtime, {
      sessionId,
      reason: event.reason,
      outcome: "cancelled",
      model: ctx.model?.id ?? "default",
      isaSlug: null,
      isaPath: null,
      failureReason: "secret-value shapes unavailable",
    });
    notify(ctx, "Compaction cancelled: LifeOS redaction unavailable", "error");
    return { cancel: true };
  }
  const resolution = await resolveSessionIsa(
    state,
    deps.getSessionIsaPath(),
    ctx.cwd,
    deps.install,
    deps.governingIsaFn,
  );
  if (resolution.status === "error") {
    recordMeta(runtime, {
      sessionId,
      reason: event.reason,
      outcome: "fallback",
      model: ctx.model?.id ?? "default",
      isaSlug: null,
      isaPath: null,
      failureReason: safeFailureReason(
        state,
        resolution.reason,
        "ISA resolution failed",
      ),
    });
    notify(
      ctx,
      `Compaction fallback: ISA resolution failed (${safeFailureReason(state, resolution.reason)})`,
      "warning",
    );
    return undefined;
  }
  const isa = resolution.status === "found" ? resolution.isa : null;
  const schema = isa ? "isa" : "generic";
  const model = resolveSummarizerModel(ctx, deps.agentDir);
  if (!model) {
    recordMeta(runtime, {
      sessionId,
      reason: event.reason,
      outcome: "fallback",
      model: ctx.model?.id ?? "default",
      isaSlug: isa?.slug ?? null,
      isaPath: isa?.relPath ?? null,
      failureReason: "summarizer model unavailable",
    });
    notify(ctx, "Compaction fallback: summarizer model unavailable", "warning");
    return undefined;
  }
  const rawConversation = serializeConversation(
    convertToLlm(messagesToSummarize),
  );
  const rawTurnPrefix =
    isSplitTurn && turnPrefixMessages.length > 0
      ? serializeConversation(convertToLlm(turnPrefixMessages))
      : undefined;
  const rawPrevious = preparation.previousSummary ?? "";
  let conversationText: string;
  let turnPrefixText: string | undefined;
  let previousSummary: string;
  let redactionCount = 0;
  try {
    const redConversation = redactSecrets(state, rawConversation);
    conversationText = redConversation.text;
    redactionCount += redConversation.count;
    if (rawTurnPrefix !== undefined) {
      const redTurnPrefix = redactSecrets(state, rawTurnPrefix);
      turnPrefixText = redTurnPrefix.text;
      redactionCount += redTurnPrefix.count;
    }
    const redPrevious = redactSecrets(state, rawPrevious);
    previousSummary = redPrevious.text;
    redactionCount += redPrevious.count;
  } catch {
    recordMeta(runtime, {
      sessionId,
      reason: event.reason,
      outcome: "cancelled",
      model: model.id,
      isaSlug: isa?.slug ?? null,
      isaPath: isa?.relPath ?? null,
      failureReason: "redaction failed",
    });
    notify(ctx, "Compaction cancelled: LifeOS redaction failed", "error");
    return { cancel: true };
  }
  const prompt = buildSummaryPrompt({
    schema,
    isa,
    conversationText,
    turnPrefixText,
    previousSummary,
    customInstructions: event.customInstructions,
    fileOps,
    maxChars: MAX_SUMMARY_CHARS,
  });
  const summaryMessages = [
    {
      role: "user" as const,
      content: [{ type: "text" as const, text: prompt }],
      timestamp: Date.now(),
    },
  ];
  const timeoutMs = deps.summaryTimeoutMs ?? SUMMARY_TIMEOUT_MS;
  const combined = combinedSignal(event.signal, timeoutMs);
  let response;
  try {
    response = await ctx.modelRegistry.complete(
      model,
      { messages: summaryMessages },
      {
        maxTokens: SUMMARY_MAX_TOKENS,
        signal: combined.signal,
        cacheRetention: "none",
        sessionId: uuidv7(),
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordMeta(runtime, {
      sessionId,
      reason: event.reason,
      outcome: "fallback",
      model: model.id,
      isaSlug: isa?.slug ?? null,
      isaPath: isa?.relPath ?? null,
      failureReason: safeFailureReason(state, message, "summarizer failed"),
    });
    notify(
      ctx,
      `Compaction fallback: summarizer failed (${safeFailureReason(state, message)})`,
      "warning",
    );
    return undefined;
  } finally {
    combined.dispose();
  }
  const rawSummary = response.content
    .filter(
      (block): block is { type: "text"; text: string } =>
        block.type === "text" &&
        typeof (block as { text?: unknown }).text === "string",
    )
    .map((block) => block.text)
    .join("\n")
    .trim();
  if (!rawSummary) {
    recordMeta(runtime, {
      sessionId,
      reason: event.reason,
      outcome: "fallback",
      model: model.id,
      isaSlug: isa?.slug ?? null,
      isaPath: isa?.relPath ?? null,
      failureReason: "summary is empty",
    });
    notify(ctx, "Compaction fallback: summary is empty", "warning");
    return undefined;
  }
  let summary: string;
  try {
    const redSummary = redactSecrets(state, rawSummary);
    summary = redSummary.text;
    redactionCount += redSummary.count;
  } catch {
    recordMeta(runtime, {
      sessionId,
      reason: event.reason,
      outcome: "cancelled",
      model: model.id,
      isaSlug: isa?.slug ?? null,
      isaPath: isa?.relPath ?? null,
      failureReason: "redaction failed",
    });
    notify(ctx, "Compaction cancelled: LifeOS redaction failed", "error");
    return { cancel: true };
  }
  const validationError = validateSummary(
    summary,
    schema,
    isa,
    fileOps,
    previousSummary,
  );
  if (validationError) {
    recordMeta(runtime, {
      sessionId,
      reason: event.reason,
      outcome: "fallback",
      model: model.id,
      isaSlug: isa?.slug ?? null,
      isaPath: isa?.relPath ?? null,
      failureReason: safeFailureReason(
        state,
        validationError,
        "summary validation failed",
      ),
    });
    notify(
      ctx,
      `Compaction fallback: summary validation failed (${safeFailureReason(state, validationError)})`,
      "warning",
    );
    return undefined;
  }
  recordMeta(runtime, {
    sessionId,
    reason: event.reason,
    outcome: "custom",
    model: model.id,
    isaSlug: isa?.slug ?? null,
    isaPath: isa?.relPath ?? null,
    failureReason: null,
  });
  const compaction: CompactionResult = {
    summary,
    firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    usage: response.usage,
    details: {
      schemaVersion: 1,
      schema,
      isaSlug: isa?.slug ?? null,
      isaPath: isa?.relPath ?? null,
      model: model.id,
      summarySha256: sha256(summary),
      summaryChars: summary.length,
      redactionCount,
    },
  };
  return { compaction };
}

export function compactionRowData(
  meta: PendingMeta,
  entry: CompactionEntry,
  ctx: ExtensionContext,
): Record<string, unknown> {
  return {
    sessionId: meta.sessionId,
    trigger: meta.reason,
    tokensBefore: entry.tokensBefore,
    tokensAfter: ctx.getContextUsage()?.tokens ?? null,
    firstKeptEntryId: entry.firstKeptEntryId,
    compactionEntryId: entry.id,
    summarySha256: sha256(entry.summary),
    summaryChars: entry.summary.length,
    isaSlug: meta.isaSlug,
    isaPath: meta.isaPath,
    model: meta.model,
    usage: entry.usage ?? null,
    outcome: meta.outcome,
    failureReason: meta.failureReason ?? null,
  };
}

export function buildReplayArgs(
  input: CompactionReplayInput,
  install: string,
): string[] {
  const replayPath = join(install, "LIFEOS", "REPLAY", "Replay.ts");
  const args = [
    replayPath,
    "append",
    "--writer",
    COMPACTION_WRITER,
    "--stream",
    COMPACTION_STREAM,
    "--class",
    "personal",
    "--kind",
    input.kind,
    "--title",
    input.title,
    "--session",
    input.sessionId,
  ];
  if (input.ref) args.push("--ref", input.ref);
  args.push("--data", JSON.stringify(input.data));
  return args;
}

export function buildReplayEnv(
  install: string,
  statvsDir?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: homedir(),
    LANG: process.env.LANG ?? "C",
    TERM: process.env.TERM ?? "dumb",
    LIFEOS_DIR: join(install, "LIFEOS"),
    CLAUDE_CONFIG_DIR: install,
  };
  if (statvsDir) env.STATVS_DIR = statvsDir;
  return env;
}

export async function runReplayAppend(
  input: CompactionReplayInput,
  install: string,
  statvsDir?: string,
): Promise<ReplayResult> {
  const args = buildReplayArgs(input, install);
  const env = buildReplayEnv(install, statvsDir);
  try {
    const { stdout } = await execFileAsync("bun", args, {
      cwd: install,
      env,
      timeout: 15_000,
      maxBuffer: 1_000_000,
    });
    return parseReplayStdout(stdout);
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout ?? "";
    const parsed = parseReplayStdout(stdout);
    if (parsed.ok === false && "spooled" in parsed) return parsed;
    if (
      parsed.ok === false &&
      "refused" in parsed &&
      parsed.refused !== "refused"
    )
      return parsed;
    return {
      ok: false,
      refused: error instanceof Error ? error.message : String(error),
    };
  }
}

export function parseReplayStdout(stdout: string): ReplayResult {
  const line = stdout.trim().split("\n").pop() ?? "";
  if (!line) return { ok: false, refused: "refused" };
  try {
    const parsed = JSON.parse(line) as {
      ok?: unknown;
      id?: unknown;
      hlc?: unknown;
      refused?: unknown;
      spooled?: unknown;
      reason?: unknown;
    };
    if (parsed.ok === true) {
      return {
        ok: true,
        ...(typeof parsed.id === "string" ? { id: parsed.id } : {}),
        ...(typeof parsed.hlc === "string" ? { hlc: parsed.hlc } : {}),
      };
    }
    if (parsed.spooled === true) {
      return {
        ok: false,
        spooled: true,
        reason: typeof parsed.reason === "string" ? parsed.reason : "spooled",
      };
    }
    return {
      ok: false,
      refused: typeof parsed.refused === "string" ? parsed.refused : "refused",
    };
  } catch {
    return { ok: false, refused: "refused" };
  }
}

export async function writeCompactionReplayRow(
  input: CompactionReplayInput,
  deps: CompactionDeps,
): Promise<ReplayResult> {
  const runner = deps.replayRunner ?? runReplayAppend;
  return runner(input, deps.install, deps.statvsDir);
}

export async function handleSessionCompact(
  event: SessionCompactEvent,
  ctx: ExtensionContext,
  deps: CompactionDeps,
  runtime: CompactionRuntime,
): Promise<ReplayResult> {
  const sessionId = ctx.sessionManager.getSessionId();
  const entry = event.compactionEntry;
  if (!entry || typeof entry.id !== "string") {
    return { ok: false, refused: "no compaction entry" };
  }
  const meta: PendingMeta = runtime.pendingMeta.get(sessionId) ?? {
    sessionId,
    reason: event.reason,
    outcome: event.fromExtension ? "custom" : "default",
    model: ctx.model?.id ?? "default",
    isaSlug: null,
    isaPath: null,
    failureReason: null,
  };
  runtime.pendingMeta.delete(sessionId);
  const input: CompactionReplayInput = {
    sessionId,
    kind: "compaction",
    title: `Compaction ${event.reason}`,
    ref: entry.id,
    data: compactionRowData(meta, entry, ctx),
  };
  const result = await writeCompactionReplayRow(input, deps);
  if (!result.ok) {
    const reason = "refused" in result ? result.refused : result.reason;
    notify(
      ctx,
      `Compaction Replay row not recorded: ${reason.slice(0, 180)}`,
      "warning",
    );
  }
  return result;
}

export async function handleSessionCompactFailed(
  event: SessionCompactFailedEvent,
  ctx: ExtensionContext,
  deps: CompactionDeps,
  runtime: CompactionRuntime,
): Promise<ReplayResult> {
  const sessionId = ctx.sessionManager.getSessionId();
  const pending = runtime.pendingMeta.get(sessionId);
  runtime.pendingMeta.delete(sessionId);
  const failureReason = event.errorMessage
    ? safeFailureReason(
        deps.getState(),
        event.errorMessage,
        "compaction failed",
      )
    : (pending?.failureReason ?? "compaction failed");
  const input: CompactionReplayInput = {
    sessionId,
    kind: "failed",
    title: `Compaction failed ${event.reason}`,
    data: {
      sessionId,
      trigger: event.reason,
      outcome: event.aborted ? "cancelled" : "failed",
      failureReason,
      tokensBefore: null,
      tokensAfter: null,
      firstKeptEntryId: null,
      compactionEntryId: null,
      summarySha256: null,
      summaryChars: null,
      isaSlug: pending?.isaSlug ?? null,
      isaPath: pending?.isaPath ?? null,
      model: pending?.model ?? ctx.model?.id ?? "default",
      usage: null,
    },
  };
  const result = await writeCompactionReplayRow(input, deps);
  if (!result.ok) {
    const reason = "refused" in result ? result.refused : result.reason;
    notify(
      ctx,
      `Compaction failure Replay row not recorded: ${reason.slice(0, 180)}`,
      "warning",
    );
  }
  notify(ctx, `Compaction failed: ${failureReason.slice(0, 180)}`, "error");
  return result;
}

function serializeTreeEntries(
  preparation: SessionBeforeTreeEvent["preparation"],
): string {
  const messages = preparation.entriesToSummarize
    .flatMap((entry) => sessionEntryToContextMessages(entry))
    .filter((message) => message.role !== "system");
  return serializeConversation(convertToLlm(messages));
}

export async function handleSessionBeforeTree(
  event: SessionBeforeTreeEvent,
  ctx: ExtensionContext,
  deps: CompactionDeps,
): Promise<SessionBeforeTreeResult | undefined> {
  try {
    const preparation = event.preparation;
    if (
      !preparation.userWantsSummary ||
      preparation.entriesToSummarize.length === 0
    )
      return undefined;
    const state = deps.getState();
    if (!state || !state.secretShapes) {
      notify(
        ctx,
        "Branch summary cancelled: LifeOS redaction unavailable",
        "error",
      );
      return { cancel: true };
    }
    const model = resolveSummarizerModel(ctx, deps.agentDir);
    if (!model) {
      notify(
        ctx,
        "Branch summary fallback: summarizer model unavailable",
        "warning",
      );
      return undefined;
    }
    let conversationText: string;
    try {
      conversationText = redactSecrets(
        state,
        serializeTreeEntries(preparation),
      ).text;
    } catch {
      notify(ctx, "Branch summary cancelled: LifeOS redaction failed", "error");
      return { cancel: true };
    }
    const fileOps = { readFiles: [], modifiedFiles: [] };
    const prompt = buildSummaryPrompt({
      schema: "generic",
      isa: null,
      conversationText,
      previousSummary: "",
      customInstructions: preparation.customInstructions,
      fileOps,
      maxChars: MAX_SUMMARY_CHARS,
    });
    const timeoutMs = deps.summaryTimeoutMs ?? SUMMARY_TIMEOUT_MS;
    const combined = combinedSignal(event.signal, timeoutMs);
    let response;
    try {
      response = await ctx.modelRegistry.complete(
        model,
        {
          messages: [
            {
              role: "user" as const,
              content: [{ type: "text" as const, text: prompt }],
              timestamp: Date.now(),
            },
          ],
        },
        {
          maxTokens: SUMMARY_MAX_TOKENS,
          signal: combined.signal,
          cacheRetention: "none",
          sessionId: uuidv7(),
        },
      );
    } catch {
      notify(ctx, "Branch summary fallback: summarizer failed", "warning");
      return undefined;
    } finally {
      combined.dispose();
    }
    const rawSummary = response.content
      .filter(
        (block): block is { type: "text"; text: string } =>
          block.type === "text" &&
          typeof (block as { text?: unknown }).text === "string",
      )
      .map((block) => block.text)
      .join("\n")
      .trim();
    if (!rawSummary) {
      notify(ctx, "Branch summary fallback: summary is empty", "warning");
      return undefined;
    }
    let summary: string;
    try {
      summary = redactSecrets(state, rawSummary).text;
    } catch {
      notify(ctx, "Branch summary cancelled: LifeOS redaction failed", "error");
      return { cancel: true };
    }
    const validationError = validateSummary(
      summary,
      "generic",
      null,
      fileOps,
      "",
    );
    if (validationError) {
      notify(
        ctx,
        `Branch summary fallback: summary validation failed (${validationError})`,
        "warning",
      );
      return undefined;
    }
    return {
      summary: {
        summary,
        usage: response.usage,
        details: {
          schemaVersion: 1,
          schema: "generic",
          summarySha256: sha256(summary),
          summaryChars: summary.length,
        },
      },
    };
  } catch {
    notify(
      ctx,
      "Branch summary fallback: LifeOS handler failed; pi default runs",
      "warning",
    );
    return undefined;
  }
}

export function registerCompaction(
  pi: ExtensionAPI,
  deps: CompactionDeps,
): CompactionRuntime {
  const runtime = createCompactionRuntime();
  pi.on("session_before_compact", async (event, ctx) =>
    handleSessionBeforeCompact(event, ctx, deps, runtime),
  );
  pi.on("session_compact", async (event, ctx) => {
    await handleSessionCompact(event, ctx, deps, runtime);
  });
  pi.on("session_compact_failed", async (event, ctx) => {
    await handleSessionCompactFailed(event, ctx, deps, runtime);
  });
  pi.on("session_before_tree", async (event, ctx) =>
    handleSessionBeforeTree(event, ctx, deps),
  );
  return runtime;
}
