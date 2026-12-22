import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { JsonValue } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { AGENT_DIR, INSTALL, normalizePath } from "./src/paths.ts";
import {
  hasLocalClaudeInstall,
  resolveSkillsDir,
} from "./src/portable.ts";
import { callGuard } from "./src/guards.ts";
import { isSubagentChild, shouldGreetPi, speakStartupGreeting } from "./src/startup-greeting.ts";
import { readPiPromptModel, readPiVoiceConfig, syncPiVoiceEnv } from "./src/voice-config.ts";
import { parseVoiceAction, piVoiceMode } from "./src/voice-mode.ts";
import {
  emitPiEvent,
  extractLastAssistantText,
  extractToolOutput,
  notificationChannel,
  runOriginOf,
  type PiRunOrigin,
} from "./src/event-bus.ts";
import {
  claudeToolInput,
  claudeToolName,
  claudeToolResponse,
  postToolFeedbackText,
  requestPostToolFeedback,
} from "./src/post-tool-plane.ts";
import {
  buildContextMessage,
  precedingAssistantText,
  trustedShortReplyInput,
  fetchPiContext,
  fetchSubagentRules,
  hoistLifeosContext,
  LIFEOS_CONTEXT_TYPE,
  type PiContextBlock,
} from "./src/context-composer.ts";
import {
  dispatchPiPrompt,
  resolvePiTranscriptSource,
} from "./src/prompt-plane.ts";
import {
  evaluateSettleGates,
  lastAssistantMessageText,
  NATIVE_STOP_ACTIVE_KEY,
  SETTLE_GATE_MESSAGE_TYPE,
} from "./src/settle-gates.ts";
import {
  guardedPreTool,
  preToolPayload,
  requestPreToolGuard,
} from "./src/tool-guards.ts";
import { loadSkill, querySkills, readPrefs, skillListing } from "./src/skill.ts";
import { registerSkillDescriptions } from "./src/skill-descriptions.ts";
import { registerThenRunRepos } from "./src/then-run-repos.ts";
import { subagentArgs, unknownAgentRefusal } from "./src/agent.ts";
import { isaStatus } from "./src/sight.ts";
import { isaPathsRead } from "./src/shell-reads.ts";
import {
  composePiTabTitle,
  paintPiHerdrTab,
  recordPiHerdrTabName,
} from "./src/herdr-tab-name.ts";
import {
  prefixChildDispatchId,
  wrapChildShellCommand,
} from "./src/bwrap-sandbox.ts";
import { StaleFiles, toolFile } from "./src/stale-files.ts";
import {
  bashGuard,
  loadSecretShapes,
  bridgeCall,
  createBridgeState,
  createPluginState,
  recordPromptOrigin,
  reviewGrant,
  type BridgeState,
  type PluginState,
} from "./src/plugin.ts";
import {
  admittedIsaSnapshot,
  clearIsaObservations,
  isaMutationObserved,
  isaReadObserved,
  isaReadProof,
  isaStartRefusal,
  ungovernedAt,
  type IsaMutationProof,
  type IsaReadWindow,
} from "./src/isa-gate.ts";
import { forbiddenLanguageFile, shellWriteHint, shellWriteSuspect } from "./src/shell-writes.ts";
import { registerCompaction } from "./src/compaction.ts";
import { NATIVE_POST_TOOL_HOOKS } from "./src/hooks-manifest.ts";
import { guardTaggedShell, rawSecretInputRefusal, redactDeepResult, redactSecrets, restoreSecrets, restoreWriteInput, secretTagOutboundRefusal } from "./src/secret-tags.ts";
import { installModelEgressGuard } from "./src/model-egress.ts";
import { checkBashInput } from "../ProcessGuard.hook.ts";

type Decision = { block: true; reason: string } | undefined;
type RecheckFn = (
  toolName: string,
  input: Record<string, unknown>,
  ctx: ExtensionContext,
) => Promise<Decision>;
const RECHECK_KEY = Symbol.for("lifeos/permission-recheck");
const HERE = dirname(fileURLToPath(import.meta.url));
const POLICY_KEY = Symbol.for("pi-subagents/mandatory-policy-extensions");
const WRITE_TOOLS = new Set(["edit", "write"]);
const BASH_TOOLS = new Set(["bash", "safe_bash", "monitor_bash", "bg_run", "powershell"]);
const MUTATING_TOOLS = new Set([...BASH_TOOLS, ...WRITE_TOOLS]);

type AgentOutcome = {
  isError?: boolean;
  result?: { content?: { type: string; text?: string }[]; isError?: boolean };
};

/** executeTool never rejects; a failed or blocked child comes back flagged, so Agent throws it. */
export function agentResult(outcome: AgentOutcome) {
  const content = outcome.result?.content ?? [];
  if (outcome.isError || outcome.result?.isError) {
    const text = content
      .map((b) => b.text ?? "")
      .join("\n")
      .slice(0, 2000);
    throw new Error(`Agent failed: ${text || "no detail"}`);
  }
  return { content: content as never, details: undefined };
}

/** Subagent children load these too, whatever extension set they are given. */
function registerForChildren(): void {
  const shared = globalThis as unknown as Record<
    symbol,
    Set<string> | undefined
  >;
  const registry = shared[POLICY_KEY] ?? new Set<string>();
  registry.add(fileURLToPath(import.meta.url));
  registry.add(resolve(HERE, "..", "ProcessGuard.hook.ts"));
  shared[POLICY_KEY] = registry;
}

export async function createLifeos(
  pi: ExtensionAPI,
  install: string,
  agentDir: string,
): Promise<void> {
  process.env.LIFEOS_PI_SESSION = "1";
  process.env.LIFEOS_HARNESS = "pi";
  // A child runs its brief; the primary session owns context, nudges and settle gates.
  const primarySession = () => !isSubagentChild();
  syncPiVoiceEnv(agentDir);
  registerForChildren();
  if (primarySession()) {
    const switchVoice = async (ctx: ExtensionContext, action: "toggle" | "on" | "off" | "status") => {
      if (!ctx.hasUI) return;
      try {
        const on = await piVoiceMode(ctx.sessionManager.getSessionId(), action);
        pi.events?.emit("lifeos:voice:changed", { on });
        ctx.ui.notify(`Voice ${on ? "on " : "off"}`, "info");
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "Voice mode unavailable", "error");
      }
    };
    pi.registerCommand("voice", {
      description: "Toggle full-answer voice for this session (on|off|status)",
      handler: async (args, ctx) => {
        const action = parseVoiceAction(args);
        if (action) await switchVoice(ctx, action);
        else ctx.ui.notify("Usage: /voice [on|off|status]", "warning");
      },
    });
    pi.registerShortcut("alt+v", {
      description: "Toggle full-answer voice",
      handler: (ctx) => switchVoice(ctx, "toggle"),
    });
    pi.events?.on("lifeos:permission-prompt", (raw: unknown) => {
      const data = raw as { sessionId?: unknown; cwd?: unknown; operation?: unknown; detail?: unknown } | null;
      if (!data || typeof data !== "object") return;
      const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
      const operation = typeof data.operation === "string" ? data.operation.trim() : "";
      const detail = typeof data.detail === "string" ? data.detail.trim() : "";
      const message = detail ? `${operation || "approval required"}: ${detail}` : operation || "a tool call needs your approval";
      void emitPiEvent({
        type: "permission.blocked",
        sessionId,
        ...(typeof data.cwd === "string" ? { cwd: data.cwd } : {}),
        message,
        channel: notificationChannel(),
        texting: !!process.env.LIFEOS_TEXTING_SESSION,
      });
    });
  }
  const stale = new StaleFiles();
  const writePaths = new Map<string, string>();
  const pendingShellReadbacks = new Map<string, { path: string; digest: string; text: string }>();
  const pendingIsaReads = new Map<string, Set<string>>();
  const isaCandidates = new Map<string, { path: string; exact: boolean; window?: IsaReadWindow }[]>();
  const pendingIsaMutations = new Map<string, { path: string; proof: IsaMutationProof }>();
  const agentLanes = new Map<string, "PUBLIC" | "RESTRICTED">();
  const pendingAgentLanes = new Map<string, "PUBLIC" | "RESTRICTED">();
  const pendingToolArgs = new Map<string, Record<string, unknown>>();
  const pendingToolStartedAt = new Map<string, number>();
  const pendingNudges = new Map<string, string>();
  let pendingSessionContext: PiContextBlock[] = [];
  let pendingShortReplyInput: { text: string; trusted: boolean } | null = null;
  let pendingPromptOrigin: { text: string; kind: string } | null = null;
  let nativeStopActive = false;
  let completedBeforeSettle = false;
  let settledMessages: unknown[] = [];
  let currentRunOrigin: PiRunOrigin | null = null;
  let latestCtx: ExtensionContext | null = null;
  let latestBand: Record<string, unknown> | null = null;
  let undoModelGuard: (() => void) | null = null;
  let modelGuardActive = false;
  const lifecycle = globalThis as unknown as Record<symbol, boolean | undefined>;
  const shared = globalThis as unknown as Record<symbol, RecheckFn | undefined>;
  const previousRecheck = shared[RECHECK_KEY];
  const staleRecheck: RecheckFn = async (toolName, input, ctx) => {
    const rawRefusal = rawSecretInputRefusal(state, input);
    if (rawRefusal) return { block: true, reason: rawRefusal };
    if (toolName === "codemode" && !modelGuardActive)
      return { block: true, reason: "LifeOS: model egress guard unavailable; codemode refused." };
    const languageRefusal = forbiddenLanguageFile(toolName, input.path, ctx.cwd);
    if (languageRefusal) return { block: true, reason: languageRefusal };
    const previous = await previousRecheck?.(toolName, input, ctx);
    if (previous?.block) return previous;
    const outboundRefusal = secretTagOutboundRefusal(toolName, input);
    if (outboundRefusal) return { block: true, reason: outboundRefusal };
    const processGuard = checkBashInput(toolName, input);
    if (processGuard) return processGuard;
    if (guardedPreTool(toolName)) {
      const recheckCtx = ctx as { sessionManager?: { getSessionId?: () => string } };
      const verdict = await requestPreToolGuard(
        preToolPayload(
          recheckCtx.sessionManager?.getSessionId?.() ?? "",
          ctx.cwd,
          toolName,
          input,
        ),
      );
      if (verdict.block) return { block: true, reason: verdict.block.reason };
    }
    if (state?.secretShapes) {
      const refusal = restoreWriteInput(state, toolName, input);
      if (refusal) return { block: true, reason: refusal };
    }
    if (BASH_TOOLS.has(toolName) && typeof input.command === "string") {
      if (!state?.secretShapes) return { block: true, reason: "LifeOS: Bash guards unavailable; command refused." };
      const guard = await bashGuard(state, input.command);
      if (!guard) return { block: true, reason: "LifeOS: Bash guards unavailable; command refused." };
      if (guard.refusal) return { block: true, reason: redactSecrets(state, guard.refusal).text };
      const shell = await guardTaggedShell(state, guard.rewritten ?? input.command);
      if (shell.refusal) return { block: true, reason: shell.refusal };
      const restoredGuard = checkBashInput(toolName, { command: shell.command });
      if (restoredGuard) return restoredGuard;
      let finalCommand = shell.command;
      if (!primarySession() && toolName !== "powershell") {
        const dispatchId = `${ctx.sessionManager.getSessionId()}::${process.env.PI_SUBAGENT_ID ?? "child"}::nested-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
        finalCommand = prefixChildDispatchId(finalCommand, dispatchId);
        finalCommand = wrapChildShellCommand(finalCommand, { claudeDir: install, agentDir }).command;
      }
      input.command = finalCommand;
    }
    const file = toolFile(input.path, ctx.cwd);
    if (
      file &&
      (toolName === "read" || WRITE_TOOLS.has(toolName)) &&
      state
    ) {
      const tool =
        toolName === "read" ? "Read" : toolName === "edit" ? "Edit" : "Write";
      const refusal = await isaStartRefusal(state, tool, file).catch(
        () => tool === "Read" ? null : "LifeOS: governing ISA check failed; edit refused.",
      );
      if (refusal)
        return {
          block: true,
          reason: redactSecrets(state, refusal).text,
        };
    }
    const reason = file && stale.guard(toolName, file);
    return reason ? { block: true, reason } : undefined;
  };
  shared[RECHECK_KEY] = staleRecheck;
  let compactionRuntime: ReturnType<typeof registerCompaction> | null = null;
  pi.on("session_shutdown", async (event, ctx) => {
    undoModelGuard?.();
    undoModelGuard = null;
    modelGuardActive = false;
    if (shared[RECHECK_KEY] === staleRecheck)
      shared[RECHECK_KEY] = previousRecheck;
    compactionRuntime?.pendingMeta.clear();
    pendingIsaReads.clear();
    isaCandidates.clear();
    pendingIsaMutations.clear();
    if (state) clearIsaObservations(state);
    const sid = ctx?.sessionManager?.getSessionId?.();
    if (sid) {
      const sessionFile = ctx.sessionManager.getSessionFile?.();
      await emitPiEvent({
        type: "session.end",
        sessionId: sid,
        cwd: ctx.cwd,
        ...(sessionFile ? { transcriptPath: sessionFile } : {}),
        ...(event.reason ? { reason: event.reason } : {}),
      });
    }
  });
  let bridgeState: BridgeState | null = null;

  let state: PluginState | null = null;
  let rawClaudeMd = "";
  try {
    rawClaudeMd = realpathSync(join(install, "CLAUDE.md"));
  } catch {
    /* no install CLAUDE.md */
  }

  const paintPiTab = (): void => {
    if (!primarySession()) return;
    const isa = (latestBand?.isa as { icon?: string; label?: string; state?: string } | null | undefined) ?? null;
    const icon = typeof isa?.icon === "string" && isa.icon ? isa.icon : "🥾";
    const state = typeof isa?.state === "string" && isa.state ? isa.state : "traverse";
    const label = typeof isa?.label === "string" && isa.label ? isa.label : "Traverse";
    const desc = state === "cairn" ? "Done" : label;
    const sessionName = typeof pi.getSessionName === "function" ? pi.getSessionName() : undefined;
    paintPiHerdrTab(composePiTabTitle(icon, desc, sessionName), sessionName, undefined, process.env);
  };

  const refreshBand = async (ctx: ExtensionContext): Promise<void> => {
    if (!bridgeState || !ctx.hasUI) return;
    const band = (await bridgeCall(bridgeState, "band-state", [
      bridgeState.sessionId,
    ])) as Record<string, unknown> | null;
    latestBand = band;
    ctx.ui.setStatus(
      "lifeos-isa",
      isaStatus(band as Parameters<typeof isaStatus>[0]),
    );
    paintPiTab();
  };

  pi.on("session_start", async (event, ctx) => {
    latestCtx = ctx;
    const voiceId = syncPiVoiceEnv(agentDir);
    stale.clear();
    writePaths.clear();
    pendingShellReadbacks.clear();
    pendingIsaReads.clear();
    isaCandidates.clear();
    pendingIsaMutations.clear();
    agentLanes.clear();
    pendingAgentLanes.clear();
    pendingToolArgs.clear();
    pendingToolStartedAt.clear();
    pendingSessionContext = [];
    pendingShortReplyInput = null;
    pendingPromptOrigin = null;
    nativeStopActive = false;
    completedBeforeSettle = false;
    settledMessages = [];
    currentRunOrigin = null;
    lifecycle[NATIVE_STOP_ACTIVE_KEY] = false;
    bridgeState = createBridgeState(install, ctx.cwd, ctx.sessionManager.getSessionId());
    state = createPluginState(
      install,
      ctx.cwd,
      ctx.sessionManager.getSessionId(),
    );
    undoModelGuard?.();
    undoModelGuard = null;
    modelGuardActive = false;
    try {
      undoModelGuard = installModelEgressGuard(ctx.modelRegistry, () => state);
      modelGuardActive = true;
    } catch {
      if (ctx.hasUI) ctx.ui.notify("LifeOS model egress guard unavailable; codemode refused", "error");
    }
    const startReason = (event as { reason?: string }).reason;
    const [shapesOk, startCtx] = await Promise.all([
      loadSecretShapes(state),
      primarySession()
        ? fetchPiContext({
          phase: "session_start",
          sessionId: ctx.sessionManager.getSessionId(),
          cwd: ctx.cwd,
          ...(startReason ? { source: startReason } : {}),
          channel: notificationChannel(),
        })
        : null,
      refreshBand(ctx),
    ]);
    if (startCtx?.blocks.length) pendingSessionContext.push(...startCtx.blocks);
    if (!shapesOk && ctx.hasUI)
      ctx.ui.notify("LifeOS secret-value shapes unavailable; prompts and tools will be refused", "error");
    // Greets at startup or resume for desktop main sessions.
    if (shouldGreetPi(startReason)) {
      void speakStartupGreeting(install, agentDir).catch(() => {});
    }
    void emitPiEvent({
      type: "session.start",
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      reason: startReason,
      ...(voiceId ? { voiceId } : {}),
    });
  });

  pi.on("session_tree", () => {
    stale.clear();
    writePaths.clear();
    pendingShellReadbacks.clear();
    pendingIsaReads.clear();
    isaCandidates.clear();
    pendingIsaMutations.clear();
    agentLanes.clear();
    pendingAgentLanes.clear();
    pendingToolArgs.clear();
    pendingToolStartedAt.clear();
    pendingSessionContext = [];
    pendingShortReplyInput = null;
    pendingPromptOrigin = null;
    nativeStopActive = false;
    lifecycle[NATIVE_STOP_ACTIVE_KEY] = false;
    if (state) clearIsaObservations(state);
    state?.secrets.clear();
    state?.secretsByValue.clear();
    state?.secretSources.clear();
    state?.secretOrigin.clear();
    state?.namedHosts.clear();
  });

  pi.on("session_compact", () => {
    pendingShellReadbacks.clear();
    pendingIsaReads.clear();
    isaCandidates.clear();
    pendingIsaMutations.clear();
    if (state) clearIsaObservations(state);
    state?.secrets.clear();
    state?.secretsByValue.clear();
    state?.secretSources.clear();
    state?.secretOrigin.clear();
    state?.namedHosts.clear();
  });

  compactionRuntime = registerCompaction(pi, {
    install,
    agentDir,
    getState: () => state,
    getSessionIsaPath: () => null,
  });

  pi.on("turn_start", async (_event, ctx) => {
    latestCtx = ctx;
    syncPiVoiceEnv(agentDir);
    await refreshBand(ctx);
  });

  pi.on("tool_execution_start", (event) => {
    const args = event.args && typeof event.args === "object"
      ? (event.args as Record<string, unknown>)
      : {};
    pendingToolArgs.set(event.toolCallId, args);
    pendingToolStartedAt.set(event.toolCallId, performance.now());
  });

  pi.on("agent_end", (event, ctx) => {
    latestCtx = ctx;
    const msgs = Array.isArray(event.messages) ? event.messages : [];
    const last = msgs[msgs.length - 1] as
      | { role?: string; stopReason?: string; errorMessage?: string; content?: unknown }
      | undefined;
    if (last?.role === "assistant" && last.stopReason === "error") {
      void emitPiEvent({
        type: "stop.failed",
        sessionId: ctx.sessionManager.getSessionId(),
        cwd: ctx.cwd,
        error: "provider_error",
        errorDetails: typeof last.errorMessage === "string" ? last.errorMessage : "assistant error",
      });
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    latestCtx = ctx;
    completedBeforeSettle = event.outcome === "completed";
    if (!completedBeforeSettle || !primarySession()) return undefined;
    const messages = event.context.contextMessages;
    settledMessages = Array.isArray(messages) ? messages : [];
    const lastAssistantMessage = lastAssistantMessageText(messages);
    if (!lastAssistantMessage) return undefined;
    const stopHookActive = nativeStopActive || lifecycle[NATIVE_STOP_ACTIVE_KEY] === true;
    const verdict = await evaluateSettleGates({
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      lastAssistantMessage,
      stopHookActive,
      messages,
    });
    if (!verdict) {
      if (ctx.hasUI) ctx.ui.notify("LifeOS settle gates unavailable; stopping this run", "error");
      ctx.abort();
      return undefined;
    }
    for (const note of verdict.notes ?? []) {
      if (ctx.hasUI) ctx.ui.notify(note, "warning");
    }
    if (verdict.decision !== "block") return undefined;
    nativeStopActive = true;
    lifecycle[NATIVE_STOP_ACTIVE_KEY] = true;
    const reason = verdict.reason ?? "LifeOS settle gate requested a revision";
    if (ctx.hasUI) ctx.ui.notify(`Settle gate (${verdict.gate ?? "LifeOS"}): ${reason.slice(0, 180)}`, "warning");
    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message",
          customType: SETTLE_GATE_MESSAGE_TYPE,
          content: reason,
          display: false,
          details: { gate: verdict.gate ?? "LifeOS" },
        },
      ],
      continue: true,
    };
  });

  pi.on("agent_settled", (event, ctx) => {
    latestCtx = ctx;
    nativeStopActive = false;
    lifecycle[NATIVE_STOP_ACTIVE_KEY] = false;
    const completed = completedBeforeSettle;
    completedBeforeSettle = false;
    const messages = settledMessages;
    settledMessages = [];
    const runOrigin = currentRunOrigin;
    currentRunOrigin = null;
    if (event.aborted || !completed || !primarySession()) return;
    const branch = typeof ctx.sessionManager.getBranch === "function"
      ? ctx.sessionManager.getBranch()
      : [];
    const lastAssistantMessage = extractLastAssistantText(branch);
    const { voiceId } = readPiVoiceConfig(agentDir);
    const sessionFile = ctx.sessionManager.getSessionFile?.();
    void refreshBand(ctx);
    void emitPiEvent({
      type: "turn.settled",
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      lastAssistantMessage,
      ...(voiceId ? { voiceId } : {}),
      aborted: false,
      messages,
      ...(runOrigin ? { runOrigin } : {}),
      channel: notificationChannel(),
      texting: Boolean(process.env.LIFEOS_TEXTING_SESSION),
      ...(sessionFile ? { transcriptPath: sessionFile } : {}),
    });
  });

  pi.events?.on("subagent:stop", (raw: unknown) => {
    if (!latestCtx || !raw || typeof raw !== "object") return;
    const data = raw as Record<string, unknown>;
    const agentId = typeof data.agent_id === "string" ? data.agent_id : "";
    const agentName = typeof data.agent_name === "string" ? data.agent_name : "";
    const agentType = typeof data.agent_type === "string" ? data.agent_type : "";
    const voiceId = typeof data.voice_id === "string" && data.voice_id ? data.voice_id : undefined;
    const lastAssistantMessage = typeof data.last_assistant_message === "string" ? data.last_assistant_message : "";
    void emitPiEvent({
      type: "subagent.stopped",
      sessionId: latestCtx.sessionManager.getSessionId(),
      cwd: latestCtx.cwd,
      agentId,
      agentName,
      agentType,
      ...(voiceId ? { voiceId } : {}),
      ...(lastAssistantMessage ? { lastAssistantMessage } : {}),
    });
  });

  // AGENTS.md already imports CLAUDE.md, so the raw copy pi finds walking up from ~/.claude is dropped.
  pi.on("before_agent_start", async (event, ctx) => {
    currentRunOrigin = runOriginOf(event);
    const origin = pendingPromptOrigin;
    pendingPromptOrigin = null;
    const files = (
      event as { systemPromptOptions?: { contextFiles?: { path: string }[] } }
    ).systemPromptOptions?.contextFiles;
    if (files && rawClaudeMd) {
      for (let i = files.length - 1; i >= 0; i--) {
        let real = files[i]!.path;
        try {
          real = realpathSync(real);
        } catch {
          /* keep the given path */
        }
        if (real === rawClaudeMd) files.splice(i, 1);
      }
    }
    if ((event as { messageType?: string }).messageType !== "user" || !primarySession()) return undefined;
    latestCtx = ctx;
    const prompt = typeof (event as { prompt?: unknown }).prompt === "string"
      ? (event as { prompt: string }).prompt
      : "";
    const shortReply = /^[yc]$/i.test(prompt.trim());
    const trustedTerminal = shortReply && pendingShortReplyInput?.text === prompt && pendingShortReplyInput.trusted;
    pendingShortReplyInput = null;
    if (state && origin) {
      await recordPromptOrigin(state, ctx.sessionManager.getSessionId(), origin.kind, prompt);
      if (origin.kind === "composer") {
        const named = await bridgeCall(state, "pi-secret-policy", [],
          JSON.stringify({ op: "prompt", text: origin.text }));
        if (named?.ok === true && Array.isArray(named.hosts))
          for (const host of named.hosts) if (typeof host === "string") state.namedHosts.add(host);
      }
    }
    if (state && shortReply && trustedTerminal && notificationChannel() === "desktop") {
      const transcriptPath = ctx.sessionManager.getSessionFile?.() ?? "";
      const line = await reviewGrant(state, {
        session_id: ctx.sessionManager.getSessionId(),
        transcript_path: transcriptPath,
        prompt,
        channel: notificationChannel(),
        subagent: false,
      });
      if (line && ctx.hasUI) ctx.ui.notify(line, "info");
    }
    let lastAssistantMessage: string | null = null;
    if (shortReply) {
      try {
        lastAssistantMessage = precedingAssistantText(ctx.sessionManager.buildSessionProjection().messages);
      } catch { /* A missing projection has no safe referent. */ }
    }
    let promptDispatch: Promise<void> = Promise.resolve();
    try {
      const source = resolvePiTranscriptSource(ctx.sessionManager);
      const { voiceId } = readPiVoiceConfig(agentDir);
      const promptModel = readPiPromptModel(agentDir);
      promptDispatch = dispatchPiPrompt({
        sessionId: ctx.sessionManager.getSessionId(),
        cwd: ctx.cwd,
        prompt,
        model: ctx.model?.id,
        ...source,
        agentDir,
        channel: notificationChannel(),
        ...(voiceId ? { voiceId } : {}),
        ...(promptModel ? { promptModel } : {}),
        nativePromptVersion: 1,
      }).then((res) => {
        if (!res.ok && ctx.hasUI) {
          ctx.ui.notify(`LifeOS native prompt route warning: ${res.error ?? "failed"}`, "warning");
        }
      });
    } catch (err) {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `LifeOS native prompt transcript source failed: ${err instanceof Error ? err.message : String(err)}`,
          "warning",
        );
      }
    }
    if (primarySession() && process.env.HERDR_ENV === "1" && process.env.HERDR_PANE_ID) {
      try {
        recordPiHerdrTabName({
          sessionId: ctx.sessionManager.getSessionId(),
          prompt,
          paneId: process.env.HERDR_PANE_ID,
          stateDir: join(agentDir, "state", "herdr-tabs"),
          env: process.env,
        });
      } catch { /* display-only side effect */ }
    }
    const composed = await fetchPiContext({
      phase: "prompt",
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      prompt,
      model: ctx.model?.id,
      ...(shortReply ? {
        trustedTerminal: !!trustedTerminal,
        ...(lastAssistantMessage ? { lastAssistantMessage } : {}),
      } : {}),
      sessionTitle: typeof pi.getSessionName === "function" ? pi.getSessionName() : undefined,
      ...(process.env.SSH_CONNECTION ? { sshConnection: process.env.SSH_CONNECTION } : {}),
    });
    await promptDispatch;
    if (composed?.sessionTitle && typeof pi.setSessionName === "function") {
      pi.setSessionName(composed.sessionTitle);
    }
    paintPiTab();
    const blocks = [...pendingSessionContext, ...(composed?.blocks ?? [])];
    if (shortReply && !composed) blocks.push({ source: "ShortReply", text: "Short reply context is unavailable: ask for clarification; do not act or assume approval." });
    pendingSessionContext = [];
    const built = buildContextMessage(blocks);
    if (!built) return undefined;
    return {
      message: {
        customType: LIFEOS_CONTEXT_TYPE,
        content: built.content,
        display: false,
        details: { sources: built.sources, totalMs: composed?.totalMs ?? 0 },
      },
    };
  });

  pi.on("session_info_changed", () => {
    paintPiTab();
  });

  pi.on("context", (event) => {
    const ordered = hoistLifeosContext(event.messages);
    return ordered === event.messages ? undefined : { messages: ordered };
  });

  pi.on("input", (event, ctx) => {
    pendingShortReplyInput = null;
    pendingPromptOrigin = null;
    if (!state?.secretShapes) {
      if (ctx.hasUI) ctx.ui.notify("LifeOS redaction unavailable; prompt refused", "error");
      return { action: "handled" };
    }
    if (/^[yc]$/i.test(event.text.trim())) {
      pendingShortReplyInput = { text: event.text, trusted: trustedShortReplyInput(event, ctx.mode) };
    }
    const red = redactSecrets(state, event.text, undefined, undefined,
      event.source === "interactive" ? "prompt" : "result");
    const finalText = red.count > 0 ? red.text : event.text;
    const kind = event.source === "interactive" ? "composer" : event.source === "rpc" ? "rpc" : "extension";
    pendingPromptOrigin = { text: finalText, kind };
    if (red.count === 0) return { action: "continue" };
    if (ctx.hasUI)
      ctx.ui.notify(
        `${red.count} secret(s) redacted from the prompt; tools get the value back`,
        "info",
      );
    return { action: "transform", text: red.text };
  });

  pi.on("tool_call", async (event, ctx): Promise<Decision> => {
    if (!state?.secretShapes)
      return { block: true, reason: "LifeOS redaction unavailable; tool refused." };
    const toolName = event.toolName;
    const input = event.input as Record<string, unknown>;
    const rawRefusal = rawSecretInputRefusal(state, input);
    if (rawRefusal) return { block: true, reason: rawRefusal };
    if (toolName === "codemode" && !modelGuardActive)
      return { block: true, reason: "LifeOS: model egress guard unavailable; codemode refused." };
    const languageRefusal = forbiddenLanguageFile(toolName, input.path, ctx.cwd);
    if (languageRefusal) return { block: true, reason: languageRefusal };
    const outboundRefusal = secretTagOutboundRefusal(toolName, input);
    if (outboundRefusal) return { block: true, reason: outboundRefusal };
    if (toolName === "subagent" || toolName === "subagent_message") {
      if (toolName === "subagent" && !(event as { parentToolCallId?: string }).parentToolCallId)
        return { block: true, reason: "LifeOS: dispatch through the Agent tool." };
      if (!state || !bridgeState)
        return { block: true, reason: "LifeOS: agent guards unavailable." };
      const priorLane = toolName === "subagent_message" && typeof input.name === "string"
        ? agentLanes.get(input.name.trim()) : undefined;
      const verdict = await bridgeCall(bridgeState, "pi-agent-egress", [], JSON.stringify({
        kind: toolName, input, lane: priorLane ?? "PUBLIC", cwd: ctx.cwd,
      }));
      if (verdict?.ok !== true || verdict.allow !== true)
        return {
          block: true,
          reason: typeof verdict?.reason === "string"
            ? verdict.reason
            : "LifeOS: agent brief guard unavailable.",
        };
      if (toolName === "subagent") {
        if (verdict.lane !== "PUBLIC" && verdict.lane !== "RESTRICTED")
          return { block: true, reason: "LifeOS: agent lane unavailable; dispatch refused." };
        if (typeof event.toolCallId === "string")
          pendingAgentLanes.set(event.toolCallId, verdict.lane);
      }
    }
    if (!state) {
      return MUTATING_TOOLS.has(toolName)
        ? {
            block: true,
            reason: "LifeOS: the guards did not initialize, so this call was refused.",
          }
        : undefined;
    }
    const tagged = (reason: string) =>
      redactSecrets(state!, reason).text;
    let preToolNudge: string | null = null;
    if (guardedPreTool(toolName)) {
      const verdict = await requestPreToolGuard(
        preToolPayload(ctx.sessionManager.getSessionId(), ctx.cwd, toolName, input),
      );
      if (verdict.block) return { block: true, reason: tagged(verdict.block.reason) };
      if (toolName === "write" && typeof verdict.updatedInput?.content === "string")
        input.content = verdict.updatedInput.content;
      if (toolName === "edit" && Array.isArray(input.edits) && Array.isArray(verdict.updatedInput?.edits)) {
        const original = input.edits as Array<Record<string, unknown>>;
        const updated = verdict.updatedInput.edits as Array<Record<string, unknown>>;
        if (original.length === updated.length && updated.every((item) => item && typeof item.newText === "string"))
          input.edits = original.map((item, i) => ({ ...item, newText: updated[i]!.newText }));
      }
      preToolNudge = verdict.nudge;
    }
    const writeRefusal = restoreWriteInput(state, toolName, input);
    if (writeRefusal) return { block: true, reason: writeRefusal };
    if (BASH_TOOLS.has(toolName) && typeof input.command === "string") {
      const guard = await bashGuard(state, input.command);
      if (guard === null)
        return { block: true, reason: "LifeOS: Bash guards unavailable; command refused." };
      if (guard.refusal) return { block: true, reason: tagged(guard.refusal) };
      const shell = await guardTaggedShell(state, guard.rewritten ?? input.command);
      if (shell.refusal) return { block: true, reason: shell.refusal };
      let command = shell.command;
      if (command !== input.command) {
        const processGuard = checkBashInput(toolName, { command });
        if (processGuard) return processGuard;
      }
      if (!primarySession() && toolName !== "powershell") {
        const dispatchId = `${ctx.sessionManager.getSessionId()}::${process.env.PI_SUBAGENT_ID ?? "child"}::${event.toolCallId}`;
        command = prefixChildDispatchId(command, dispatchId);
        command = wrapChildShellCommand(command, { claudeDir: install, agentDir }).command;
      }
      if (command !== input.command) input.command = command;
    }
    if (
      (toolName === "read" || WRITE_TOOLS.has(toolName)) &&
      typeof input.path === "string"
    ) {
      const tool =
        toolName === "read" ? "Read" : toolName === "edit" ? "Edit" : "Write";
      const refusal = await isaStartRefusal(
        state,
        tool,
        normalizePath(input.path, ctx.cwd),
      ).catch(() => tool === "Read" ? null : "LifeOS: governing ISA check failed; edit refused.");
      if (refusal) return { block: true, reason: tagged(refusal) };
    }
    const file = toolFile(input.path, ctx.cwd);
    if (file) {
      const reason = stale.guard(toolName, file);
      if (reason) return { block: true, reason };
      if (toolName === "read") stale.startRead(event.toolCallId, file, input);
      if (WRITE_TOOLS.has(toolName)) {
        writePaths.set(event.toolCallId, file);
        if (!(event as { parentToolCallId?: string }).parentToolCallId &&
          (file === "ISA.md" || file.endsWith("/ISA.md"))) {
          let proof: IsaMutationProof;
          if (toolName === "write") {
            proof = { tool: "write", content: typeof input.content === "string" ? input.content : undefined };
          } else {
            const prior = admittedIsaSnapshot(state, file);
            const edits = Array.isArray(input.edits)
              ? input.edits.filter((item): item is { oldText: string; newText: string } =>
                Boolean(item && typeof item === "object" &&
                  typeof (item as { oldText?: unknown }).oldText === "string" &&
                  typeof (item as { newText?: unknown }).newText === "string"))
              : [];
            proof = {
              tool: "edit",
              priorDigest: prior?.digest,
              priorText: prior?.text,
              edits,
            };
          }
          pendingIsaMutations.set(event.toolCallId, { path: file, proof });
        }
      }
    }
    if (preToolNudge && WRITE_TOOLS.has(toolName))
      pendingNudges.set(event.toolCallId, preToolNudge);
    return undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    const file = toolFile((event.input as { path?: unknown })?.path, ctx.cwd);
    if (
      file &&
      WRITE_TOOLS.has(event.toolName) &&
      writePaths.has(event.toolCallId)
    )
      writePaths.set(event.toolCallId, file);
    if (file && event.toolName === "read")
      stale.finish(
        event.toolCallId,
        "read",
        event.isError,
        file,
        event.content,
      );
    const activeState = state;
    if (!activeState?.secretShapes) {
      pendingIsaReads.delete(event.toolCallId);
      isaCandidates.delete(event.toolCallId);
      pendingIsaMutations.delete(event.toolCallId);
      return {
        content: [{ type: "text" as const, text: "[REDACTED]" }],
        ...(event.details !== undefined ? { details: "[REDACTED]" } : {}),
        ...(event.structuredContent !== undefined ? { structuredContent: "[REDACTED]" } : {}),
      };
    }
    const candidates: { path: string; exact: boolean; window?: IsaReadWindow }[] = [];
    if (file && event.toolName === "read" && !event.isError) {
      const readInput = event.input as { offset?: unknown; limit?: unknown };
      candidates.push({
        path: file,
        exact: true,
        window: {
          ...(typeof readInput.offset === "number" ? { offset: readInput.offset } : {}),
          ...(typeof readInput.limit === "number" ? { limit: readInput.limit } : {}),
        },
      });
    }
    const command = (event as { input?: { command?: unknown } }).input?.command;
    if (BASH_TOOLS.has(event.toolName) && typeof command === "string")
      for (const isa of isaPathsRead(command, ctx.cwd))
        candidates.push({ path: isa, exact: false });
    if (candidates.length) isaCandidates.set(event.toolCallId, candidates);
    const sourcePath = file && event.toolName === "read" && !event.isError ? file : undefined;
    const redContent = redactDeepResult(activeState, event.content, sourcePath);
    const redDetails = redactDeepResult(activeState, event.details, sourcePath);
    const redStructured = redactDeepResult(activeState, event.structuredContent, sourcePath);
    let changed = redContent.count + redDetails.count + redStructured.count > 0;
    let content = redContent.value as typeof event.content;
    // Advisory only: command text cannot prove or prevent a
    // write, so nothing is refused; the session is told which ISA owns the tree.
    if (BASH_TOOLS.has(event.toolName) && !event.isError) {
      if (typeof command === "string" && shellWriteSuspect(command)) {
        const gov = await ungovernedAt(activeState, ctx.cwd);
        if (gov) {
          const hint = shellWriteHint(gov);
          const last = content.length - 1;
          const tail = last >= 0 ? content[last] : undefined;
          if (tail?.type === "text") {
            const merged = { ...tail, text: `${tail.text ?? ""}\n${hint}` };
            content = content.map((block, i) => (i === last ? merged : block));
          } else content = [...content, { type: "text", text: hint }];
          changed = true;
        }
      }
    }
    const nudge = pendingNudges.get(event.toolCallId);
    if (nudge) {
      pendingNudges.delete(event.toolCallId);
      content = [...content, { type: "text", text: nudge }];
      changed = true;
    }
    if ((BASH_TOOLS.has(event.toolName) || event.toolName === "codemode") &&
      !event.isError && !event.parentToolCallId) {
      const readback = stale.changedForVisibleResult();
      const currentBytes = content.reduce((sum, block) =>
        sum + (block.type === "text" ? Buffer.byteLength(block.text) : 0), 0);
      if (readback && currentBytes + Buffer.byteLength(readback.text) < 48 * 1024 &&
        redactSecrets(activeState, readback.text).count === 0) {
        content = [...content,
          { type: "text", text: `LifeOS read-back of ${JSON.stringify(readback.path)}:` },
          { type: "text", text: readback.text }];
        pendingShellReadbacks.set(event.toolCallId, readback);
        changed = true;
      }
    }
    return changed ? {
      content,
      ...(event.details !== undefined ? { details: redDetails.value } : {}),
      ...(event.structuredContent !== undefined ? { structuredContent: redStructured.value as JsonValue } : {}),
    } : undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    const startedAt = pendingToolStartedAt.get(event.toolCallId);
    pendingToolStartedAt.delete(event.toolCallId);
    if (NATIVE_POST_TOOL_HOOKS.size === 0) return undefined;
    const claimProbeOwned = NATIVE_POST_TOOL_HOOKS.has("ClaimProbe.hook.ts") &&
      WRITE_TOOLS.has(event.toolName) && !event.isError;
    const transcriptPath = ctx.sessionManager.getSessionFile?.();
    const feedback = await requestPostToolFeedback({
      sessionId: ctx.sessionManager.getSessionId(),
      cwd: ctx.cwd,
      toolName: claudeToolName(event.toolName),
      toolInput: claudeToolInput(event.toolName, event.input, ctx.cwd),
      toolResponse: claudeToolResponse(event.content, event.isError === true),
      isError: event.isError === true,
      toolCallId: event.toolCallId,
      nativeObserverVersion: 1,
      ...(transcriptPath ? { transcriptPath } : {}),
      ...(startedAt !== undefined
        ? { durationMs: Math.round(performance.now() - startedAt) }
        : {}),
    }, 1200, claimProbeOwned ? 150_000 : 8_000);
    pi.events?.emit("lifeos:surface-updated", { sessionId: ctx.sessionManager.getSessionId() });
    const text = event.parentToolCallId ? null : postToolFeedbackText(feedback, { primarySession: primarySession() });
    if (!text) return undefined;
    return { content: [...event.content, { type: "text" as const, text }] };
  });

  pi.on("tool_execution_end", (event, ctx) => {
    latestCtx = ctx;
    const toolInput = pendingToolArgs.get(event.toolCallId);
    pendingToolArgs.delete(event.toolCallId);
    if (event.toolName === "subagent" && event.parentToolCallId && !event.isError) {
      const details = (event.result as { details?: Record<string, unknown> })?.details;
      if (details?.status === "started" && typeof details.id === "string" &&
        typeof details.name === "string" && toolInput) {
        const parent = pendingToolArgs.get(event.parentToolCallId);
        if (parent) {
          const prompt = typeof parent.prompt === "string" ? parent.prompt : "";
          void emitPiEvent({
            type: "subagent.started",
            sessionId: ctx.sessionManager.getSessionId(), cwd: ctx.cwd,
            agentId: details.id, agentName: details.name,
            agentType: typeof toolInput.agent === "string" ? toolInput.agent : "worker",
            description: typeof parent.description === "string" && parent.description.trim()
              ? parent.description : details.name,
            promptChars: prompt.length,
            promptSha256: createHash("sha256").update(prompt).digest("hex").slice(0, 16),
            ...(typeof parent.model === "string" ? { model: parent.model } : {}),
            ...(typeof ctx.model?.id === "string" && ctx.model.id ? { sessionModel: ctx.model.id } : {}),
            agentsDir: join(agentDir, "agents"),
          });
        }
      }
    }
    if (!event.parentToolCallId) {
      void emitPiEvent({
        type: "tool.finished",
        sessionId: ctx.sessionManager.getSessionId(),
        cwd: ctx.cwd,
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        toolInput: toolInput ?? {},
        toolOutput: extractToolOutput(event.result),
        isError: event.isError,
        ...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
      });
    }
    const pendingAgent = pendingAgentLanes.get(event.toolCallId);
    pendingAgentLanes.delete(event.toolCallId);
    const agentDetails = (event.result as { details?: { status?: unknown; name?: unknown } })?.details;
    if (pendingAgent && !event.isError && agentDetails?.status === "started" &&
      typeof agentDetails.name === "string" && agentDetails.name.trim()) {
      const name = agentDetails.name.trim();
      const prior = agentLanes.get(name);
      agentLanes.set(name, prior === "PUBLIC" ? "PUBLIC" : pendingAgent);
    }
    const final = event.result as { content?: { type: string; text?: string }[] };
    const content = Array.isArray(final.content) ? final.content : [];
    const readback = pendingShellReadbacks.get(event.toolCallId);
    pendingShellReadbacks.delete(event.toolCallId);
    if (readback && !event.isError && !event.parentToolCallId &&
      content.some(block => block.type === "text" && block.text === readback.text))
      stale.acceptVisibleResult(readback.path, readback.digest, readback.text);
    const observed = new Set<string>();
    for (const { path, exact, window } of isaCandidates.get(event.toolCallId) ?? []) {
      if ((!event.isError || event.toolName !== "read") && isaReadProof(path, content, exact))
        observed.add(path);
      if (!event.parentToolCallId && !event.isError && event.toolName === "read" &&
        state?.secretShapes && exact)
        isaReadObserved(state, path, content, true, window);
    }
    isaCandidates.delete(event.toolCallId);
    for (const isa of pendingIsaReads.get(event.toolCallId) ?? [])
      if (isaReadProof(isa, content, false)) observed.add(isa);
    pendingIsaReads.delete(event.toolCallId);
    if (event.parentToolCallId) {
      if (observed.size) {
        const parent = pendingIsaReads.get(event.parentToolCallId) ?? new Set<string>();
        for (const isa of observed) parent.add(isa);
        pendingIsaReads.set(event.parentToolCallId, parent);
      }
    } else if (state?.secretShapes) {
      for (const isa of observed) isaReadObserved(state, isa, content, false);
    }
    const mutation = pendingIsaMutations.get(event.toolCallId);
    pendingIsaMutations.delete(event.toolCallId);
    if (mutation && !event.isError && !event.parentToolCallId && state?.secretShapes)
      isaMutationObserved(state, mutation.path, mutation.proof);
    const file = writePaths.get(event.toolCallId);
    writePaths.delete(event.toolCallId);
    if (file && event.durationMs !== undefined)
      stale.finish(
        event.toolCallId,
        event.toolName,
        event.isError,
        file,
        event.result.content,
      );
  });

  const skillsDir = resolveSkillsDir(install);
  pi.registerTool({
    name: "Skill",
    label: "Skill",
    description: `Search LifeOS skills by task with query, or load an exact skill by name and follow its instructions. Search returns purpose, USE WHEN and NOT FOR without loading. Load a skill only when the task benefits from its workflow; never load a skill based solely on keywords, superficial relevance, or availability. Available skills:\n${skillListing(skillsDir, readPrefs(agentDir))}`,
    promptSnippet:
      "Search LifeOS skills by task with query, or load an exact name when its workflow fits the task.",
    parameters: Type.Object({
      skill: Type.Optional(Type.String({ description: "Exact skill name, for example Assay" })),
      query: Type.Optional(Type.String({ description: "Task to find a fitting skill; returns metadata, not instructions" })),
      args: Type.Optional(
        Type.String({ description: "Arguments for the skill" }),
      ),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (params.query !== undefined) {
        if (params.skill !== undefined) throw new Error("Specify skill or query, not both.");
        return { content: [{ type: "text" as const, text: querySkills(skillsDir, params.query).text }], details: undefined };
      }
      if (!params.skill) throw new Error("Specify an exact skill name or a query.");
      const verdict = await callGuard(
        "skill-guard",
        "Skill",
        { skill: params.skill, args: params.args },
        ctx.sessionManager.getSessionId(),
      );
      if (verdict.blocked)
        throw new Error(
          `SkillGuard refused ${params.skill}: ${verdict.reason}`,
        );
      const result = loadSkill(skillsDir, params.skill, params.args);
      if (!result.ok) throw new Error(result.text);
      return {
        content: [{ type: "text", text: result.text }],
        details: undefined,
      };
    },
  });

  registerSkillDescriptions(pi, skillsDir, agentDir);
  registerThenRunRepos(pi, install);

  const agentsDir = join(agentDir, "agents");
  pi.registerTool({
    name: "Agent",
    label: "Agent",
    description:
      "Start a LifeOS subagent defined in agents/*.md. The profile's model and other frontmatter fields select its settings; without model, it inherits the current primary model. The return is only a launch acknowledgement, not the result; the subagent finishes on its own and wakes you with a message. Continue only independent work or parallel launches, then yield and stop working until the result arrives; do not poll.",
    promptSnippet:
      "Start a LifeOS agent by subagent_type; its profile owns its settings. Stop and yield after dependent launches; it wakes you when done.",
    parameters: Type.Object({
      prompt: Type.String({ description: "The complete brief" }),
      subagent_type: Type.Optional(
        Type.String({
          description: "Agent name from agents/*.md, for example Sonnet",
        }),
      ),
      description: Type.Optional(Type.String({ description: "A short label" })),
    }, { additionalProperties: false }),
    async execute(_id, params, _signal, _update, ctx) {
      if (Object.hasOwn(params, "model"))
        throw new Error("Agent model overrides are unavailable; set model in the agent profile.");
      const unknown = unknownAgentRefusal(agentsDir, params.subagent_type);
      if (unknown) throw new Error(unknown);
      const verdict = await callGuard(
        "agent-guard",
        "Agent",
        params,
        ctx.sessionManager.getSessionId(),
      );
      if (verdict.blocked)
        throw new Error(`AgentGuard refused: ${verdict.reason}`);
      const rulesDigest = await fetchSubagentRules(
        ctx.sessionManager.getSessionId(),
        ctx.cwd,
        1500,
        params.subagent_type,
      );
      const outcome = (await ctx.executeTool(
        "subagent",
        subagentArgs(params, agentsDir, rulesDigest),
      )) as unknown as AgentOutcome;
      return agentResult(outcome);
    },
    // Hide the raw `subagent` declaration; Agent stays the only declared dispatch path.
    prepareLoadout() {
      return { hiddenDeclarations: ["subagent"] };
    },
  });
}

export default async function lifeos(pi: ExtensionAPI): Promise<void> {
  await createLifeos(pi, INSTALL, AGENT_DIR);
}
