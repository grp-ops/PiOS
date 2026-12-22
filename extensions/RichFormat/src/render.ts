/** Pure synchronous Markdown transformer for pi's registerMarkdownTransformer hook. */

import type { BandState } from "./renderer/banner";
import { newStreamState, renderLines, workflowRunIds, type StreamContext } from "./renderer/stream";

export const DEFAULT_COLUMNS = 80;
export const MIN_COLUMNS = 24;

export interface RichRenderOptions {
  availableWidth?: number;
  isStreaming?: boolean;
  band?: BandState | null;
  agents?: string | null;
  cards?: ReadonlyMap<string, readonly string[]>;
  surface?: { memory?: string; health?: string; system?: string };
}

/** Normalizes pi's availableWidth into a safe column count for the RichFormat renderer. */
export function resolveColumns(availableWidth?: number): number {
  if (typeof availableWidth !== "number" || !Number.isFinite(availableWidth) || availableWidth <= 0) {
    return DEFAULT_COLUMNS;
  }
  return Math.max(MIN_COLUMNS, Math.floor(availableWidth));
}

/** Extracts any closed `workflow` fence run IDs present in a markdown message. */
export function extractWorkflowRunIds(markdown: string): string[] {
  if (!markdown || !markdown.includes("workflow")) return [];
  const state = newStreamState();
  const lines = markdown.split(/\r?\n/);
  return workflowRunIds(state, lines);
}

/** Renders assistant Markdown synchronously through RichFormat, returning raw text on error. */
export function transformRichMarkdown(markdown: string, options: RichRenderOptions = {}): string {
  if (!markdown || markdown.trim() === "") return markdown;
  try {
    let text = markdown;
    if (options.isStreaming !== true && /^◆\s*$/m.test(markdown) && /^🗣️\s+/mu.test(markdown)) {
      const surface = options.surface;
      const additions = [surface?.system, surface?.memory, surface?.health]
        .filter((line): line is string => typeof line === "string" && line.trim().length > 0)
        .filter((line) => !markdown.includes(line));
      if (additions.length > 0)
        text = markdown.replace(/^🗣️\s+/mu, `${additions.join("\n")}\n\n🗣️ `);
    }
    const lines = text.split(/\r?\n/);
    const state = newStreamState();
    const ctx: StreamContext = {
      columns: resolveColumns(options.availableWidth),
      band: options.band ?? null,
      agents: options.agents ?? null,
      ...(options.cards && options.cards.size > 0 ? { cards: options.cards } : {}),
    };
    const final = options.isStreaming !== true;
    const out = renderLines(state, lines, final, ctx);
    return out.join("\n");
  } catch {
    return markdown;
  }
}
