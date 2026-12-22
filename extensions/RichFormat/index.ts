/** RichFormat pi extension: native terminal drawing for flows, charts, diffs, tables, and LifeOS marks. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RICHFORMAT_PROMPT_MARKER, RICHFORMAT_PROMPT_SECTION } from "./src/prompt";
import { RichPulseCache } from "./src/pulse-cache";
import { extractWorkflowRunIds, resolveColumns, transformRichMarkdown } from "./src/render";

function isSubagentRun(): boolean {
  return process.env.LIFEOS_SUBAGENT === "1" || process.env.PI_SUBAGENT === "1";
}

function getSessionId(ctx: ExtensionContext | undefined): string | undefined {
  try {
    return ctx?.sessionManager?.getSessionId?.();
  } catch {
    return undefined;
  }
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === "object"))
    .map((b) => (b.type === "text" && typeof b.text === "string" ? b.text : ""))
    .join("\n");
}

export default function richFormatExtension(pi: ExtensionAPI): void {
  let enabled = process.env.PI_RICHFORMAT !== "0";
  let activeSessionId: string | undefined;
  let stampedSessionKey: string | undefined;
  let lastWidth = 80;
  const cache = new RichPulseCache();

  function syncInteractiveStamp(ctx: ExtensionContext | undefined, force = false): void {
    const sid = getSessionId(ctx);
    if (!sid || !ctx?.hasUI || isSubagentRun()) return;
    const key = `${sid}:${enabled ? "1" : "0"}`;
    if (!force && stampedSessionKey === key) return;
    stampedSessionKey = key;
    void cache.syncStamp(sid, enabled);
  }

  pi.registerMarkdownTransformer(
    (markdown, { messageType, isStreaming, availableWidth }) => {
      if (!enabled || messageType !== "assistant") return markdown;
      const columns = resolveColumns(availableWidth);
      lastWidth = columns;
      const snap = cache.getSnapshot(activeSessionId);
      const cards = cache.getCardsForWidth(columns);

      // Opportunistic non-blocking prefetch if a closed workflow fence appears.
      if (!isStreaming && activeSessionId && markdown.includes("```workflow")) {
        const runIds = extractWorkflowRunIds(markdown);
        if (runIds.length > 0) {
          void cache.refreshWorkflowCards(activeSessionId, runIds, columns);
        }
      }

      return transformRichMarkdown(markdown, {
        availableWidth: columns,
        isStreaming,
        band: snap?.band ?? null,
        agents: snap?.agents ?? null,
        surface: snap?.surface,
        cards,
      });
    },
    { messageTypes: ["assistant"] },
  );

  pi.on("session_start", (_event, ctx) => {
    activeSessionId = getSessionId(ctx);
    syncInteractiveStamp(ctx, true);
    void cache.refreshState(activeSessionId);
  });

  pi.on("before_agent_start", (event, ctx) => {
    activeSessionId = getSessionId(ctx);
    syncInteractiveStamp(ctx);
    void cache.refreshState(activeSessionId);

    // Only teach drawable fences in interactive terminal sessions (never print/subagent runs).
    if (!enabled || !ctx.hasUI || isSubagentRun()) return;
    if (event.systemPrompt.includes(RICHFORMAT_PROMPT_MARKER)) return;
    return {
      systemPrompt: `${event.systemPrompt}\n\n${RICHFORMAT_PROMPT_SECTION}`,
    };
  });

  pi.on("turn_start", (_event, ctx) => {
    activeSessionId = getSessionId(ctx);
    void cache.refreshState(activeSessionId);
  });

  pi.events?.on("lifeos:surface-updated", (raw: unknown) => {
    const id = raw && typeof raw === "object" ? (raw as { sessionId?: unknown }).sessionId : null;
    if (typeof id === "string" && id === activeSessionId) void cache.refreshState(id);
  });

  pi.on("turn_end", (event, ctx) => {
    activeSessionId = getSessionId(ctx);
    void cache.refreshState(activeSessionId);
    const text = extractText((event as { message?: { content?: unknown } })?.message?.content);
    if (activeSessionId && text.includes("```workflow")) {
      const runIds = extractWorkflowRunIds(text);
      if (runIds.length > 0) {
        void cache.refreshWorkflowCards(activeSessionId, runIds, lastWidth);
      }
    }
  });

  pi.on("agent_end", (_event, ctx) => {
    activeSessionId = getSessionId(ctx);
    void cache.refreshState(activeSessionId);
  });

  pi.registerCommand("richformat", {
    description: "Toggle RichFormat (no argument), or use on | off | status",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();
      if (arg === "" || arg === "toggle" || arg === "off" || arg === "disable" || arg === "on" || arg === "enable") {
        enabled = arg === "" || arg === "toggle" ? !enabled : arg === "on" || arg === "enable";
        syncInteractiveStamp(ctx, true);
        if (enabled) void cache.refreshState(getSessionId(ctx));
        ctx.ui.notify(enabled ? "RichFormat enabled" : "RichFormat disabled (plain Markdown)", "info");
        return;
      }
      if (arg !== "status") {
        ctx.ui.notify("Usage: /richformat [on | off | status]", "warning");
        return;
      }
      const snap = cache.getSnapshot(getSessionId(ctx));
      const bandText = snap?.band ? `${snap.band.slug} ${snap.band.progress}` : "none";
      const agentsText = snap?.agents ?? "none";
      ctx.ui.notify(
        `RichFormat: ${enabled ? "on" : "off"} | band: ${bandText} | agents: ${agentsText}`,
        "info",
      );
    },
  });
}
