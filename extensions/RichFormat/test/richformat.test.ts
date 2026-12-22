import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import richFormatExtension from "../index";
import { RICHFORMAT_PROMPT_MARKER } from "../src/prompt";
import { extractWorkflowRunIds, resolveColumns, transformRichMarkdown } from "../src/render";
import { RichPulseCache } from "../src/pulse-cache";

const EXT_ROOT = join(import.meta.dir, "..");
const PI_TUI_ENTRY = "@earendil-works/pi-tui";

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "test") continue;
      out.push(...walkTs(full));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

describe("extensions/RichFormat", () => {
  test("answer-state-core stays byte-identical to the LifeOS source copy when present", () => {
    const source = join(process.env.HOME ?? "", ".claude", "hooks", "lib", "answer-state-core.ts");
    if (!existsSync(source)) return;
    const copy = join(EXT_ROOT, "src", "renderer", "answer-state-core.ts");
    expect(readFileSync(copy, "utf8")).toBe(readFileSync(source, "utf8"));
  });

  test("never imports code from ~/.claude across repos", () => {
    const files = walkTs(EXT_ROOT);
    expect(files.length).toBeGreaterThanOrEqual(15);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text).not.toMatch(/from\s+["'][^"']*\.claude/);
      expect(text).not.toMatch(/from\s+["']claude-code["']/);
    }
  });

  test("renders flow, bar, spark, tree, timeline, diff, table, VERIFY chips, banner, agents, and closer", () => {
    const md = [
      "◆",
      "",
      "✅ Shipped RichFormat natively.",
      "",
      "| Plane | Status |",
      "| --- | --- |",
      "| RichFormat | live |",
      "",
      "```flow",
      "Input ->|parse| Core -> Terminal:::green",
      "```",
      "",
      "```bar",
      "Build: 80",
      "Test: 100",
      "```",
      "",
      "```spark",
      "latency: 10 8 6 4 2",
      "```",
      "",
      "```tree",
      "RichFormat",
      "  index.ts",
      "  src",
      "```",
      "",
      "```timeline",
      "12-10: four-plane migration",
      "12-14: RichFormat port",
      "```",
      "",
      "```diff",
      "@@ -4,3 +4,3 @@",
      " const key = id",
      "-const page = cache[key]",
      "+const page = cache[key + build]",
      " return page",
      "```",
      "",
      "✅ VERIFY:",
      "- ✓ Unit tests pass.",
      "- ✗ Live check pending.",
      "",
      "🗣️ assistant: [excited] RichFormat is live!",
    ].join("\n");

    const rendered = transformRichMarkdown(md, {
      availableWidth: 80,
      isStreaming: false,
      band: { slug: "pi-richformat", progress: "5/5" },
      agents: "Sonnet ✓",
    });

    expect(rendered).toContain("◆ LifeOS");
    expect(rendered).toContain("pi-richformat 5/5");
    expect(rendered).toContain("╭");
    expect(rendered).toContain("─▶");
    expect(rendered).toContain("█");
    expect(rendered).toContain("min 2 · max 10 · last 2");
    expect(rendered).toContain("├─");
    expect(rendered).toContain("\u25cf");
    expect(rendered).toContain("+const page = cache[key + build]");
    expect(rendered).toContain("✓");
    expect(rendered).toContain("✗");
    expect(rendered).toContain("AGENTS: Sonnet ✓");
    expect(rendered).toContain("assistant");
    expect(rendered).not.toContain("[excited]");
  });

  test("stamped memory, health and system lines are drawn once above the closer", () => {
    const md = "◆\n\n✅ Done.\n\n🗣️ assistant: Ready.";
    const surface = { memory: "🧠 MEMORY: two facts", health: "🩺 MEMORY HEALTH: fresh", system: "⚙️ SYSTEM: ISA changed" };
    const drawn = transformRichMarkdown(md, { isStreaming: false, surface });
    for (const line of [surface.memory, surface.health, "SYSTEM: ISA changed"]) {
      expect(drawn.split(line)).toHaveLength(2);
      expect(drawn.indexOf(line)).toBeLessThan(drawn.indexOf("Ready."));
    }
    expect(transformRichMarkdown(md, { isStreaming: true, surface })).not.toContain(surface.memory);
    expect(transformRichMarkdown(md, { isStreaming: false, surface: {} })).not.toContain("🧠 MEMORY:");
  });

  test("Pulse cache carries the session's hook-fed surface into the renderer", async () => {
    const original = globalThis.fetch;
    try {
      globalThis.fetch = (async () => Response.json({ ok: true, band: null, agents: null, surface: { memory: "🧠 MEMORY: cached" } })) as unknown as typeof fetch;
      const cache = new RichPulseCache();
      await cache.refreshState("test-surface-cache");
      expect(cache.getSnapshot("test-surface-cache")?.surface?.memory).toBe("🧠 MEMORY: cached");
    } finally { globalThis.fetch = original; }
  });

  test("renders workflow fence using cached cards and extracts run IDs", () => {
    const md = ["```workflow", "wf_abc123 Development: 4/4 done", "```"].join("\n");
    expect(extractWorkflowRunIds(md)).toEqual(["wf_abc123"]);

    const cards = new Map<string, readonly string[]>([["wf_abc123", ["\x1b[36mwf_abc123 · 4/4 done\x1b[39m"]]]);
    const rendered = transformRichMarkdown(md, { availableWidth: 80, isStreaming: false, cards });
    expect(rendered).toContain("wf_abc123 · 4/4 done");
    expect(rendered).not.toContain("```workflow");
  });

  test("holds unclosed fences while streaming and flushes cleanly when settled", () => {
    const partial = ["Intro line.", "", "```flow", "A -> B"].join("\n");
    const streaming = transformRichMarkdown(partial, { availableWidth: 80, isStreaming: true });
    expect(streaming).toContain("Intro line.");
    expect(streaming).not.toContain("```flow");

    const settled = transformRichMarkdown(partial, { availableWidth: 80, isStreaming: false });
    expect(settled).toContain("```flow");
    expect(settled).toContain("A -> B");
  });

  test("preserves non-drawn code fences and adapts cleanly to terminal width", () => {
    const md = ["```ts", "const x = 1;", "```"].join("\n");
    const rendered = transformRichMarkdown(md, { availableWidth: 60, isStreaming: false });
    expect(rendered).toBe(md);
    expect(resolveColumns(undefined)).toBe(80);
    expect(resolveColumns(10)).toBe(24);
    expect(resolveColumns(112.9)).toBe(112);
  });

  test("output survives pi-tui Markdown component with ANSI intact", async () => {
    const { Markdown } = await import(PI_TUI_ENTRY);
    const theme = {
      heading: (s: string) => s,
      link: (s: string) => s,
      linkUrl: (s: string) => s,
      code: (s: string) => s,
      codeBlock: (s: string) => s,
      codeBlockBorder: (s: string) => s,
      quote: (s: string) => s,
      quoteBorder: (s: string) => s,
      hr: (s: string) => s,
      listBullet: (s: string) => s,
      bold: (s: string) => s,
      italic: (s: string) => s,
      strikethrough: (s: string) => s,
      underline: (s: string) => s,
    };
    const md = ["```flow", "Input -> Output", "```"].join("\n");
    const transformed = transformRichMarkdown(md, { availableWidth: 72, isStreaming: false });
    const lines = new Markdown(transformed, 0, 0, theme).render(72);
    const joined = lines.join("\n");
    expect(joined).toContain("\x1b[36m");
    expect(joined).toContain("─▶");
    expect(lines.length).toBeGreaterThanOrEqual(3);
  });

  test("registers markdown transformer, interactive-only prompt hook, and /richformat command", async () => {
    let transformer:
      | ((md: string, ctx: { messageType: string; isStreaming: boolean; availableWidth?: number }) => string)
      | undefined;
    let transformerOpts: { messageTypes?: string[] } | undefined;
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let commandHandler: ((args: string, ctx: { ui: { notify: (m: string, t?: string) => void } }) => Promise<void>) | undefined;

    const fakePi = {
      registerMarkdownTransformer(fn: typeof transformer, opts?: typeof transformerOpts) {
        transformer = fn;
        transformerOpts = opts;
      },
      on(event: string, fn: (...args: unknown[]) => unknown) {
        handlers.set(event, fn);
      },
      registerCommand(name: string, def: { handler: typeof commandHandler }) {
        if (name === "richformat") commandHandler = def.handler;
      },
    };

    richFormatExtension(fakePi as never);
    expect(transformer).toBeDefined();
    expect(transformerOpts).toEqual({ messageTypes: ["assistant"] });
    expect(handlers.has("before_agent_start")).toBe(true);
    expect(commandHandler).toBeDefined();

    // Non-UI runs get no RichFormat prompt instructions.
    const beforeStart = handlers.get("before_agent_start")!;
    const noUi = beforeStart({ systemPrompt: "BASE" }, { hasUI: false });
    expect(noUi).toBeUndefined();

    // Interactive UI runs receive the RichFormat prompt instructions once.
    const withUi = beforeStart({ systemPrompt: "BASE" }, { hasUI: true }) as { systemPrompt: string };
    expect(withUi.systemPrompt).toContain(RICHFORMAT_PROMPT_MARKER);
    const second = beforeStart({ systemPrompt: withUi.systemPrompt }, { hasUI: true });
    expect(second).toBeUndefined();

    // Toggle off and back on via /richformat command.
    const notices: string[] = [];
    const uiCtx = { ui: { notify: (m: string) => notices.push(m) } };
    const flowMd = "```flow\nA -> B\n```";
    expect(transformer!(flowMd, { messageType: "assistant", isStreaming: false, availableWidth: 80 })).toContain("─▶");

    await commandHandler!("off", uiCtx);
    expect(transformer!(flowMd, { messageType: "assistant", isStreaming: false, availableWidth: 80 })).toBe(flowMd);

    await commandHandler!("on", uiCtx);
    expect(transformer!(flowMd, { messageType: "assistant", isStreaming: false, availableWidth: 80 })).toContain("─▶");

    await commandHandler!("", uiCtx);
    expect(transformer!(flowMd, { messageType: "assistant", isStreaming: false, availableWidth: 80 })).toBe(flowMd);
    expect(notices.at(-1)).toContain("disabled");

    await commandHandler!("status", uiCtx);
    expect(transformer!(flowMd, { messageType: "assistant", isStreaming: false, availableWidth: 80 })).toBe(flowMd);
    expect(notices.at(-1)).toContain("RichFormat: off");

    await commandHandler!("unknown", uiCtx);
    expect(transformer!(flowMd, { messageType: "assistant", isStreaming: false, availableWidth: 80 })).toBe(flowMd);
    expect(notices.at(-1)).toContain("Usage: /richformat");

    await commandHandler!("", uiCtx);
    expect(transformer!(flowMd, { messageType: "assistant", isStreaming: false, availableWidth: 80 })).toContain("─▶");
    expect(notices.at(-1)).toContain("enabled");
    expect(notices.length).toBe(6);
  });

  test("stamps interactive sessions on start and toggle, never in subagent or non-UI runs", async () => {
    const stamps: Array<{ sessionId: string; active: boolean }> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const pathname = new URL(req.url).pathname;
        if (pathname === "/hooks/pi-richformat/stamp") {
          stamps.push((await req.json()) as { sessionId: string; active: boolean });
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true, band: null, agents: null });
      },
    });
    const prevUrl = process.env.LIFEOS_PULSE_URL;
    const prevSub = process.env.LIFEOS_SUBAGENT;
    process.env.LIFEOS_PULSE_URL = `http://127.0.0.1:${server.port}`;
    delete process.env.LIFEOS_SUBAGENT;
    try {
      const handlers = new Map<string, (ev: unknown, ctx: unknown) => unknown>();
      let commandHandler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
      const fakePi = {
        registerMarkdownTransformer: () => {},
        on: (event: string, fn: (ev: unknown, ctx: unknown) => unknown) => {
          handlers.set(event, fn);
        },
        registerCommand: (name: string, def: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
          if (name === "richformat") commandHandler = def.handler;
        },
      };
      richFormatExtension(fakePi as never);

      const mkCtx = (hasUI: boolean, sid: string) => ({
        hasUI,
        sessionManager: { getSessionId: () => sid },
        ui: { notify: () => {} },
      });

      handlers.get("session_start")!({}, mkCtx(false, "no-ui"));
      process.env.LIFEOS_SUBAGENT = "1";
      handlers.get("session_start")!({}, mkCtx(true, "sub-1"));
      delete process.env.LIFEOS_SUBAGENT;
      await new Promise((r) => setTimeout(r, 30));
      expect(stamps).toEqual([]);

      const uiCtx = mkCtx(true, "interactive-1");
      handlers.get("session_start")!({}, uiCtx);
      await new Promise((r) => setTimeout(r, 30));
      expect(stamps).toEqual([{ sessionId: "interactive-1", active: true }]);

      await commandHandler!("off", uiCtx);
      await new Promise((r) => setTimeout(r, 30));
      expect(stamps.at(-1)).toEqual({ sessionId: "interactive-1", active: false });

      await commandHandler!("on", uiCtx);
      await new Promise((r) => setTimeout(r, 30));
      expect(stamps.at(-1)).toEqual({ sessionId: "interactive-1", active: true });
    } finally {
      if (prevUrl === undefined) delete process.env.LIFEOS_PULSE_URL;
      else process.env.LIFEOS_PULSE_URL = prevUrl;
      if (prevSub === undefined) delete process.env.LIFEOS_SUBAGENT;
      else process.env.LIFEOS_SUBAGENT = prevSub;
      server.stop(true);
    }
  });
});
