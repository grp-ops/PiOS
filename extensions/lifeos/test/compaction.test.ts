import { expect, test, describe } from "bun:test";
import { shouldCompact } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync, realpathSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPACTION_STREAM,
  COMPACTION_WRITER,
  MAX_SUMMARY_CHARS,
  buildReplayArgs,
  buildReplayEnv,
  buildSummaryPrompt,
  compactionRowData,
  createCompactionRuntime,
  handleSessionBeforeCompact,
  handleSessionBeforeTree,
  handleSessionCompact,
  handleSessionCompactFailed,
  parseIsa,
  parseReplayStdout,
  registerCompaction,
  resolveSessionIsa,
  validateSummary,
  type CompactionDeps,
  type IsaSnapshot,
} from "../src/compaction.ts";
import { createPluginState, type PluginState } from "../src/plugin.ts";

const INSTALL = "/tmp/pios-test/.claude";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const ISA_TEXT = `---
slug: 20261216-pi-compaction
phase: climbing
progress: 3/20
principal_stated_goal: "Replace pi compaction with a LifeOS climb checkpoint."
---

## Ideal State

### L3 · One sentence
Compaction is a LifeOS climb checkpoint.

### L2 · One paragraph
It carries the ISA handover.

## Criteria

- [ ] ISC-1: Intercept session_before_compact. (after: ISC-0)
- [ ] ISC-2: Summary schema carries Direction.
- [x] ISC-3: Closed criterion.

## Anti-criteria

- [ ] A1: Never lose context silently.
`;

function makeIsaState(): { state: PluginState; path: string; text: string; isa: IsaSnapshot } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lifeos-compaction-")));
  const path = join(dir, "ISA.md");
  writeFileSync(path, ISA_TEXT, "utf8");
  const state = createPluginState(INSTALL, dir, "session-1");
  state.secretShapes = [/sk-[A-Za-z0-9]{20,}/g];
  state.isaSync.seen.set(path, sha256(ISA_TEXT));
  const isa = parseIsa(ISA_TEXT, path, sha256(ISA_TEXT), INSTALL);
  return { state, path, text: ISA_TEXT, isa };
}

function isaSummary(isa: IsaSnapshot, previousSummary = ""): string {
  return [
    "## Direction",
    `ISA path: ${isa.relPath}`,
    `ISA slug: ${isa.slug}`,
    `ISA phase: ${isa.phase}`,
    `ISA progress: ${isa.progress}`,
    `L3: ${isa.l3}`,
    `Principal goal: ${isa.principalGoal}`,
    "",
    "## Current state",
    "Phase 1 implemented.",
    "",
    "## Durable pointers",
    `- ISA path: ${isa.relPath}`,
    `- Open criteria: ${isa.openCriteria.join(", ")}`,
    `- Frontier: ${isa.frontier.map((f) => `${f.id} after: ${f.after.join(",")}`).join("; ")}`,
    `- Previous summary: ${previousSummary || "(none)"}`,
    "",
    "## Open loops",
    "None.",
    "",
    "## Next move",
    "Run tests.",
    "",
    "## Evidence",
    "- Verified: handler tests.",
    "- Unverified: live herdr reload.",
    "",
    "## Constraints",
    "No cross-repo imports.",
    "",
    "## Files",
    "- readFiles: (none)",
    "- modifiedFiles: extensions/lifeos/src/compaction.ts",
  ].join("\n");
}

function makeCtx(overrides: Partial<{
  sessionId: string;
  cwd: string;
  model: { id: string };
  complete: (model: unknown, context: unknown, options: unknown) => Promise<unknown>;
  usage: { tokens: number | null; contextWindow?: number; percent?: number | null };
}> = {}) {
  const notes: string[] = [];
  return {
    notes,
    ctx: {
      cwd: overrides.cwd ?? "/tmp/pios-test/project",
      hasUI: true,
      sessionManager: { getSessionId: () => overrides.sessionId ?? "session-1" },
      ui: { notify: (message: string, level?: string) => { notes.push(`${level ?? "info"}: ${message}`); } },
      model: overrides.model,
      modelRegistry: {
        find: () => undefined,
        complete: overrides.complete ?? (async () => ({ content: [], usage: {} })),
      },
      getContextUsage: () => overrides.usage ?? { tokens: 100, contextWindow: 1000, percent: 10 },
    },
  };
}

function makeEvent(overrides: Record<string, unknown> = {}) {
  const { preparation: prepOverrides, ...rest } = overrides;
  const prep = {
    firstKeptEntryId: "entry-keep-1",
    messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "old turn" }], timestamp: 1 }],
    turnPrefixMessages: [] as unknown[],
    isSplitTurn: false,
    tokensBefore: 250000,
    previousSummary: "",
    fileOps: { read: new Set<string>(["src/a.ts"]), written: new Set<string>(["extensions/lifeos/src/compaction.ts"]), edited: new Set<string>() },
    settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    ...((prepOverrides as object) ?? {}),
  };
  return {
    type: "session_before_compact",
    preparation: prep,
    branchEntries: [],
    reason: "manual",
    willRetry: false,
    signal: new AbortController().signal,
    ...rest,
  } as never;
}

function makeDeps(overrides: Partial<CompactionDeps> = {}): CompactionDeps {
  return {
    install: INSTALL,
    agentDir: "/tmp/empty-agent-dir",
    getState: () => null,
    getSessionIsaPath: () => null,
    ...overrides,
  };
}

describe("parseIsa", () => {
  test("reads frontmatter, L3, open criteria and frontier", () => {
    const isa = parseIsa(ISA_TEXT, "/x/LIFEOS/MEMORY/WORK/20261216-pi-compaction/ISA.md", "abc", "/x");
    expect(isa.slug).toBe("20261216-pi-compaction");
    expect(isa.phase).toBe("climbing");
    expect(isa.progress).toBe("3/20");
    expect(isa.principalGoal).toContain("LifeOS climb checkpoint");
    expect(isa.l3).toBe("Compaction is a LifeOS climb checkpoint.");
    expect(isa.openCriteria).toEqual(["ISC-1", "ISC-2", "A1"]);
    expect(isa.frontier).toEqual([{ id: "ISC-1", after: ["ISC-0"] }]);
    expect(isa.relPath).toBe("LIFEOS/MEMORY/WORK/20261216-pi-compaction/ISA.md");
  });

  test("reads ISAFormat id forms beyond ISC-N", () => {
    const text = "---\nslug: s\nphase: climbing\nprogress: 1/2\n---\n## Criteria\n- [ ] ISC-2.1: sub criterion.\n- [ ] C4: chain criterion. (after: C11)\n- [ ] H-AVAIL: hyphen id.\n";
    const isa = parseIsa(text, "/x/ISA.md", "abc", "/x");
    expect(isa.openCriteria).toEqual(["ISC-2.1", "C4", "H-AVAIL"]);
    expect(isa.frontier).toEqual([{ id: "C4", after: ["C11"] }]);
  });
});

describe("validateSummary", () => {
  test("rejects empty and over-long summaries", () => {
    expect(validateSummary("   ", "generic", null, { readFiles: [], modifiedFiles: [] }, "")).toBe("summary is empty");
    const long = "## Goal\n" + "x".repeat(MAX_SUMMARY_CHARS);
    expect(validateSummary(long, "generic", null, { readFiles: [], modifiedFiles: [] }, "")).toContain("exceeds");
  });

  test("rejects a missing heading", () => {
    const { isa } = makeIsaState();
    const summary = isaSummary(isa).replace("## Next move", "## Removed");
    const err = validateSummary(summary, "isa", null, { readFiles: [], modifiedFiles: [] }, "");
    expect(err).toContain("missing heading Next move");
  });

  test("rejects an ISA summary missing open criterion ids", () => {
    const { isa } = makeIsaState();
    const summary = isaSummary(isa).replaceAll("ISC-2", "ISC-99");
    expect(validateSummary(summary, "isa", isa, { readFiles: [], modifiedFiles: [] }, "")).toContain("ISC-2");
  });

  test("rejects an ISA summary missing the Evidence unverified line", () => {
    const { isa } = makeIsaState();
    const summary = isaSummary(isa).replace("- Unverified: live herdr reload.", "- nothing to report");
    expect(validateSummary(summary, "isa", isa, { readFiles: [], modifiedFiles: [] }, "")).toContain("Evidence missing unverified");
  });

  test("accepts a well-formed ISA summary", () => {
    const { isa } = makeIsaState();
    const summary = isaSummary(isa, "prior summary text");
    expect(validateSummary(summary, "isa", isa, { readFiles: [], modifiedFiles: ["extensions/lifeos/src/compaction.ts"] }, "prior summary text")).toBeNull();
  });

  test("rejects a summary that drops the previous summary", () => {
    const { isa } = makeIsaState();
    const summary = isaSummary(isa, "(none)");
    expect(validateSummary(summary, "isa", isa, { readFiles: [], modifiedFiles: [] }, "prior summary text")).toContain("previous summary");
  });

  test("summary quality carries direction, open ids, frontier and evidence", () => {
    const { isa } = makeIsaState();
    const summary = isaSummary(isa, "prior summary text");
    expect(validateSummary(summary, "isa", isa, { readFiles: [], modifiedFiles: ["extensions/lifeos/src/compaction.ts"] }, "prior summary text")).toBeNull();
    expect(summary).toContain("## Direction");
    expect(summary).toContain("ISC-1");
    expect(summary).toContain("ISC-1 after: ISC-0");
    expect(summary).toContain("Unverified");
  });
});

describe("buildSummaryPrompt", () => {
  test("carries custom instructions, previous summary, file ops and split-turn context", () => {
    const prompt = buildSummaryPrompt({
      schema: "isa",
      isa: null,
      conversationText: "CONV",
      turnPrefixText: "PREFIX",
      previousSummary: "PREV",
      customInstructions: "FOCUS",
      fileOps: { readFiles: ["src/a.ts"], modifiedFiles: ["src/b.ts"] },
      maxChars: 8000,
    });
    expect(prompt).toContain("FOCUS");
    expect(prompt).toContain("PREV");
    expect(prompt).toContain("src/a.ts");
    expect(prompt).toContain("src/b.ts");
    expect(prompt).toContain("PREFIX");
    expect(prompt).toContain("under 8000 characters");
  });
});

describe("resolveSessionIsa", () => {
  test("resolves an admitted ISA from the session's seen set", async () => {
    const { state, path } = makeIsaState();
    const resolution = await resolveSessionIsa(state, null, "/tmp/pios-test/project", INSTALL, async () => ({ isa: null }));
    expect(resolution.status).toBe("found");
    if (resolution.status === "found") expect(resolution.isa.slug).toBe("20261216-pi-compaction");
  });

  test("uses an explicit session ISA path when admitted", async () => {
    const { state, path } = makeIsaState();
    const resolution = await resolveSessionIsa(state, path, "/cwd", INSTALL, async () => ({ isa: null }));
    expect(resolution.status).toBe("found");
  });

  test("errors when the explicit ISA is not admitted", async () => {
    const state = createPluginState(INSTALL, "/cwd", "s");
    state.secretShapes = [/x/g];
    const resolution = await resolveSessionIsa(state, "/nowhere/ISA.md", "/cwd", INSTALL, async () => ({ isa: null }));
    expect(resolution.status).toBe("error");
  });

  test("falls back to the governing ISA bridge", async () => {
    const { state, path } = makeIsaState();
    state.isaSync.seen.clear();
    const resolution = await resolveSessionIsa(state, null, "/cwd", INSTALL, async () => ({ isa: path }));
    expect(resolution.status).toBe("found");
  });

  test("returns none when no ISA governs", async () => {
    const { state } = makeIsaState();
    state.isaSync.seen.clear();
    const resolution = await resolveSessionIsa(state, null, "/cwd", INSTALL, async () => ({ isa: null }));
    expect(resolution.status).toBe("none");
  });
});

describe("handleSessionBeforeCompact", () => {
  test("cancels when secret shapes are unavailable", async () => {
    const { ctx, notes } = makeCtx();
    const runtime = createCompactionRuntime();
    const result = await handleSessionBeforeCompact(makeEvent(), ctx as never, makeDeps(), runtime);
    expect(result).toEqual({ cancel: true });
    expect(notes.join("\n")).toContain("redaction unavailable");
    expect(runtime.pendingMeta.get("session-1")?.outcome).toBe("cancelled");
  });

  test("returns a custom compaction on a valid ISA summary", async () => {
    const { state, path, isa } = makeIsaState();
    const summary = isaSummary(isa);
    const { ctx } = makeCtx({
      model: { id: "qwen4-35b-a3b" },
      complete: async () => ({ content: [{ type: "text", text: summary }], usage: { input: 10, output: 20 } }),
    });
    const runtime = createCompactionRuntime();
    const result = await handleSessionBeforeCompact(
      makeEvent(),
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result && "compaction" in result && result.compaction).toBeTruthy();
    const compaction = (result as { compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number; details: Record<string, unknown> } }).compaction;
    expect(compaction.firstKeptEntryId).toBe("entry-keep-1");
    expect(compaction.tokensBefore).toBe(250000);
    expect(compaction.details.isaSlug).toBe("20261216-pi-compaction");
    expect(compaction.details.summarySha256).toBe(sha256(summary));
    expect(runtime.pendingMeta.get("session-1")?.outcome).toBe("custom");
  });

  test("falls back to the default when the summarizer throws", async () => {
    const { state, path } = makeIsaState();
    const { ctx, notes } = makeCtx({
      model: { id: "qwen4" },
      complete: async () => { throw new Error("model down"); },
    });
    const runtime = createCompactionRuntime();
    const result = await handleSessionBeforeCompact(
      makeEvent(),
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result).toBeUndefined();
    expect(notes.join("\n")).toContain("summarizer failed");
    expect(runtime.pendingMeta.get("session-1")?.outcome).toBe("fallback");
  });

  test("falls back when the summary fails validation", async () => {
    const { state, path } = makeIsaState();
    const { ctx, notes } = makeCtx({
      model: { id: "qwen4" },
      complete: async () => ({ content: [{ type: "text", text: "## Goal\nrambling with no headings" }], usage: {} }),
    });
    const runtime = createCompactionRuntime();
    const result = await handleSessionBeforeCompact(
      makeEvent(),
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result).toBeUndefined();
    expect(notes.join("\n")).toContain("validation failed");
  });

  test("falls back when the summary is empty", async () => {
    const { state, path } = makeIsaState();
    const { ctx } = makeCtx({
      model: { id: "qwen4" },
      complete: async () => ({ content: [{ type: "text", text: "   " }], usage: {} }),
    });
    const runtime = createCompactionRuntime();
    const result = await handleSessionBeforeCompact(
      makeEvent(),
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result).toBeUndefined();
    expect(runtime.pendingMeta.get("session-1")?.failureReason).toBe("summary is empty");
  });

  test("falls back when the summarizer times out", async () => {
    const { state, path } = makeIsaState();
    const { ctx, notes } = makeCtx({
      model: { id: "qwen4" },
      complete: async (_model, _context, options) => {
        const signal = (options as { signal: AbortSignal }).signal;
        await new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("summarizer timeout")), { once: true });
        });
      },
    });
    const runtime = createCompactionRuntime();
    const result = await handleSessionBeforeCompact(
      makeEvent(),
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path, summaryTimeoutMs: 5 }),
      runtime,
    );
    expect(result).toBeUndefined();
    expect(runtime.pendingMeta.get("session-1")?.outcome).toBe("fallback");
    expect(notes.join("\n")).toContain("summarizer failed");
  });

  test("does not compact trivial sessions", async () => {
    const { state, path } = makeIsaState();
    const { ctx } = makeCtx();
    const runtime = createCompactionRuntime();
    const event = makeEvent({ preparation: { messagesToSummarize: [], turnPrefixMessages: [] } });
    const result = await handleSessionBeforeCompact(
      event,
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result).toBeUndefined();
    expect(runtime.pendingMeta.has("session-1")).toBe(false);
  });

  test("redacts secret shapes before the model call and before storage", async () => {
    const { state, path, isa } = makeIsaState();
    const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";
    let seenPrompt = "";
    const summaryWithSecret = isaSummary(isa).replace("Phase 1 implemented.", `Phase 1 implemented ${secret}.`);
    const { ctx } = makeCtx({
      model: { id: "qwen4" },
      complete: async (_model, context) => {
        const messages = (context as { messages: Array<{ content: Array<{ text: string }> }> }).messages;
        seenPrompt = messages[0]!.content[0]!.text;
        return { content: [{ type: "text", text: summaryWithSecret }], usage: {} };
      },
    });
    const runtime = createCompactionRuntime();
    const event = makeEvent({
      preparation: {
        messagesToSummarize: [{ role: "user", content: [{ type: "text", text: `old turn ${secret}` }], timestamp: 1 }],
      },
    });
    const result = await handleSessionBeforeCompact(
      event,
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result && "compaction" in result).toBe(true);
    expect(seenPrompt).not.toContain(secret);
    expect(seenPrompt).toContain("[REDACTED-SECRET-");
    const compaction = (result as { compaction: { summary: string } }).compaction;
    expect(compaction.summary).not.toContain(secret);
    expect(compaction.summary).toContain("[REDACTED-SECRET-");
    const row = compactionRowData(
      runtime.pendingMeta.get("session-1") as never,
      { id: "entry-1", type: "compaction", parentId: null, timestamp: "t", summary: compaction.summary, firstKeptEntryId: "keep", tokensBefore: 100 } as never,
      ctx as never,
    );
    expect(JSON.stringify(row)).not.toContain(secret);
  });

  test("honors custom instructions in the summary prompt", async () => {
    const { state, path, isa } = makeIsaState();
    let seenPrompt = "";
    const { ctx } = makeCtx({
      model: { id: "qwen4" },
      complete: async (_model, context) => {
        const messages = (context as { messages: Array<{ content: Array<{ text: string }> }> }).messages;
        seenPrompt = messages[0]!.content[0]!.text;
        return { content: [{ type: "text", text: isaSummary(isa) }], usage: {} };
      },
    });
    const runtime = createCompactionRuntime();
    const result = await handleSessionBeforeCompact(
      makeEvent({ customInstructions: "FOCUS-ON-PHASE-2" }),
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result && "compaction" in result).toBe(true);
    expect(seenPrompt).toContain("FOCUS-ON-PHASE-2");
  });

  test("overflow event returns a custom compaction without duplicate", async () => {
    const { state, path, isa } = makeIsaState();
    const { ctx } = makeCtx({
      model: { id: "qwen4" },
      complete: async () => ({ content: [{ type: "text", text: isaSummary(isa) }], usage: {} }),
    });
    const runtime = createCompactionRuntime();
    const result = await handleSessionBeforeCompact(
      makeEvent({ reason: "overflow", willRetry: true }),
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result && "compaction" in result).toBe(true);
    expect(runtime.pendingMeta.get("session-1")?.reason).toBe("overflow");
  });

  test("Pi automatic threshold routes through the LifeOS summary handler", async () => {
    const { state, path, isa } = makeIsaState();
    const { ctx } = makeCtx({
      model: { id: "qwen4" },
      complete: async () => ({ content: [{ type: "text", text: isaSummary(isa) }], usage: {} }),
    });
    const runtime = createCompactionRuntime();
    const result = await handleSessionBeforeCompact(
      makeEvent({ reason: "threshold" }),
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result && "compaction" in result).toBe(true);
    expect(runtime.pendingMeta.get("session-1")?.reason).toBe("threshold");
  });

  test("Pi automatic threshold keeps overflow enabled and crosses at custom 90% reserve", () => {
    const contextWindow = 131072;
    const reserveTokens = Math.ceil(contextWindow / 10);
    const resolved = { enabled: true, reserveTokens, keepRecentTokens: 20000 };
    expect(shouldCompact(Math.floor(contextWindow * 0.9), contextWindow, resolved)).toBe(false);
    expect(shouldCompact(contextWindow - reserveTokens + 1, contextWindow, resolved)).toBe(true);
  });

  test("uses the generic schema and echoes the cut contract when no ISA governs", async () => {
    const { state } = makeIsaState();
    state.isaSync.seen.clear();
    let seenPrompt = "";
    const { ctx } = makeCtx({
      model: { id: "qwen4" },
      complete: async (_model, context) => {
        const messages = (context as { messages: Array<{ content: Array<{ text: string }> }> }).messages;
        seenPrompt = messages[0]!.content[0]!.text;
        return { content: [{ type: "text", text: "## Goal\nG\n\n## Progress\nP\n\n## Decisions\nD\n\n## Next steps\nN\n\n## Critical context\nC\n\n## Files\n- readFiles: (none)\n- modifiedFiles: (none)" }], usage: {} };
      },
    });
    const runtime = createCompactionRuntime();
    const result = await handleSessionBeforeCompact(
      makeEvent(),
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => null, governingIsaFn: async () => ({ isa: null }) }),
      runtime,
    );
    expect(result && "compaction" in result).toBe(true);
    expect(seenPrompt).toContain("## Goal");
    expect(seenPrompt).not.toContain("## Direction");
    expect((result as { compaction: { details: { schema: string } } }).compaction.details.schema).toBe("generic");
  });

  test("preserves Pi split-turn cut for an oversized active span", async () => {
    const { state, path, isa } = makeIsaState();
    let seenPrompt = "";
    const { ctx } = makeCtx({
      model: { id: "qwen4" },
      complete: async (_model, context) => {
        const messages = (context as { messages: Array<{ content: Array<{ text: string }> }> }).messages;
        seenPrompt = messages[0]!.content[0]!.text;
        return { content: [{ type: "text", text: isaSummary(isa) }], usage: {} };
      },
    });
    const runtime = createCompactionRuntime();
    const event = makeEvent({
      preparation: {
        firstKeptEntryId: "a3",
        messagesToSummarize: [
          { role: "user", content: [{ type: "text", text: "OLD USER" }], timestamp: 1 },
          { role: "assistant", content: [{ type: "text", text: "OLD ASSISTANT" }], timestamp: 2 },
        ],
        turnPrefixMessages: [
          { role: "user", content: [{ type: "text", text: "CURRENT USER" }], timestamp: 3 },
          { role: "assistant", content: [{ type: "text", text: "CURRENT ASSISTANT" }], timestamp: 4 },
          { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "CURRENT TOOL RESULT" }], timestamp: 5 },
        ],
        isSplitTurn: true,
      },
      branchEntries: [
        { type: "message", id: "u1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "OLD USER" }], timestamp: 1 } },
        { type: "message", id: "a1", parentId: "u1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "OLD ASSISTANT" }], timestamp: 2 } },
        { type: "message", id: "u2", parentId: "a1", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "CURRENT USER" }], timestamp: 3 } },
        { type: "message", id: "a3", parentId: "u2", timestamp: "t6", message: { role: "assistant", content: [{ type: "text", text: "KEPT ASSISTANT" }], timestamp: 6 } },
      ],
    });
    const result = await handleSessionBeforeCompact(
      event,
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result && "compaction" in result).toBe(true);
    expect((result as { compaction: { firstKeptEntryId: string } }).compaction.firstKeptEntryId).toBe("a3");
    expect(seenPrompt).toContain("OLD USER");
    expect(seenPrompt).toContain("OLD ASSISTANT");
    expect(seenPrompt).toContain("CURRENT USER");
    expect(seenPrompt).toContain("CURRENT ASSISTANT");
    expect(seenPrompt).toContain("CURRENT TOOL RESULT");
  });

  test("overflow keeps current prompt and omits failed assistant", async () => {
    const { state, path, isa } = makeIsaState();
    let seenPrompt = "";
    const { ctx } = makeCtx({
      model: { id: "qwen4" },
      complete: async (_model, context) => {
        const messages = (context as { messages: Array<{ content: Array<{ text: string }> }> }).messages;
        seenPrompt = messages[0]!.content[0]!.text;
        return { content: [{ type: "text", text: isaSummary(isa) }], usage: {} };
      },
    });
    const runtime = createCompactionRuntime();
    const branchEntries = [
      { type: "message", id: "u1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "EARLIER USER" }], timestamp: 1 } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "t2", message: { role: "assistant", content: [{ type: "text", text: "EARLIER ASSISTANT" }], timestamp: 2 } },
      { type: "message", id: "u2", parentId: "a1", timestamp: "t3", message: { role: "user", content: [{ type: "text", text: "CURRENT PROMPT" }], timestamp: 3 } },
      { type: "message", id: "a2", parentId: "u2", timestamp: "t4", message: { role: "assistant", content: [{ type: "text", text: "FAILED ASSISTANT" }], timestamp: 4, stopReason: "error" } },
      { type: "context_edit", id: "ce1", parentId: "a2", timestamp: "t5", targetId: "a2", replacement: null },
      { type: "message", id: "tr1", parentId: "ce1", timestamp: "t6", message: { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "RETRY TOOL RESULT" }], timestamp: 6 } },
    ];
    const event = makeEvent({
      reason: "overflow",
      willRetry: true,
      branchEntries,
      preparation: {
        firstKeptEntryId: "u2",
        messagesToSummarize: [
          { role: "user", content: [{ type: "text", text: "EARLIER USER" }], timestamp: 1 },
          { role: "assistant", content: [{ type: "text", text: "EARLIER ASSISTANT" }], timestamp: 2 },
        ],
      },
    });
    const result = await handleSessionBeforeCompact(
      event,
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result && "compaction" in result).toBe(true);
    expect((result as { compaction: { firstKeptEntryId: string } }).compaction.firstKeptEntryId).toBe("u2");
    expect(seenPrompt).toContain("EARLIER USER");
    expect(seenPrompt).not.toContain("FAILED ASSISTANT");
    expect(seenPrompt).not.toContain("CURRENT PROMPT");
    expect(seenPrompt).not.toContain("RETRY TOOL RESULT");
  });

  test("includes split-turn prefix messages in the prompt", async () => {
    const { state, path, isa } = makeIsaState();
    let seenPrompt = "";
    const { ctx } = makeCtx({
      model: { id: "qwen4" },
      complete: async (_model, context) => {
        const messages = (context as { messages: Array<{ content: Array<{ text: string }> }> }).messages;
        seenPrompt = messages[0]!.content[0]!.text;
        return { content: [{ type: "text", text: isaSummary(isa) }], usage: {} };
      },
    });
    const runtime = createCompactionRuntime();
    const event = makeEvent({
      preparation: {
        isSplitTurn: true,
        turnPrefixMessages: [{ role: "user", content: [{ type: "text", text: "SPLIT-TURN-TEXT" }], timestamp: 2 }],
      },
    });
    const result = await handleSessionBeforeCompact(
      event,
      ctx as never,
      makeDeps({ getState: () => state, getSessionIsaPath: () => path }),
      runtime,
    );
    expect(result && "compaction" in result).toBe(true);
    expect(seenPrompt).toContain("Turn context (split turn)");
  });
});

describe("Replay row", () => {
  test("parses spooled and refused CLI output", () => {
    expect(parseReplayStdout('{"ok":false,"spooled":true,"reason":"queued behind spool"}')).toEqual({ ok: false, spooled: true, reason: "queued behind spool" });
    expect(parseReplayStdout('{"ok":false,"refused":"stream not registered"}')).toEqual({ ok: false, refused: "stream not registered" });
    expect(parseReplayStdout('{"ok":true,"id":"row-1","hlc":"h"}')).toEqual({ ok: true, id: "row-1", hlc: "h" });
  });

  test("builds allowlisted args and env", () => {
    const args = buildReplayArgs(
      { sessionId: "s1", kind: "compaction", title: "Compaction manual", ref: "entry-1", data: { a: 1 } },
      INSTALL,
    );
    expect(args[0]).toBe(join(INSTALL, "LIFEOS", "REPLAY", "Replay.ts"));
    expect(args).toContain("append");
    expect(args).toContain("--writer");
    expect(args).toContain(COMPACTION_WRITER);
    expect(args).toContain("--stream");
    expect(args).toContain(COMPACTION_STREAM);
    expect(args).toContain("--class");
    expect(args).toContain("personal");
    expect(args).toContain("--ref");
    expect(args).toContain("entry-1");
    const env = buildReplayEnv(INSTALL, "/tmp/statvs");
    expect(env.LIFEOS_DIR).toBe(join(INSTALL, "LIFEOS"));
    expect(env.CLAUDE_CONFIG_DIR).toBe(INSTALL);
    expect(env.STATVS_DIR).toBe("/tmp/statvs");
    expect(env.PATH).toBeDefined();
    expect(Object.keys(env).sort()).toEqual(["CLAUDE_CONFIG_DIR", "HOME", "LANG", "LIFEOS_DIR", "PATH", "STATVS_DIR", "TERM"]);
  });

  test("row data carries ids, counts and hashes but never the raw summary", () => {
    const { ctx } = makeCtx();
    const meta = {
      sessionId: "s1",
      reason: "manual" as const,
      outcome: "custom" as const,
      model: "qwen4",
      isaSlug: "20261216-pi-compaction",
      isaPath: "LIFEOS/MEMORY/WORK/20261216-pi-compaction/ISA.md",
      failureReason: null,
    };
    const entry = {
      id: "entry-1",
      type: "compaction",
      parentId: null,
      timestamp: "2026-12-17T00:00:00.000Z",
      summary: "RAW SUMMARY MUST NOT LEAK",
      firstKeptEntryId: "entry-keep",
      tokensBefore: 250000,
    };
    const data = compactionRowData(meta as never, entry as never, ctx as never);
    expect(JSON.stringify(data)).not.toContain("RAW SUMMARY MUST NOT LEAK");
    expect(data.summarySha256).toBe(sha256("RAW SUMMARY MUST NOT LEAK"));
    expect(data.summaryChars).toBe("RAW SUMMARY MUST NOT LEAK".length);
    expect(data.compactionEntryId).toBe("entry-1");
    expect(data.tokensBefore).toBe(250000);
    expect(data.outcome).toBe("custom");
  });

  test("handleSessionCompact writes exactly one row and clears pending meta", async () => {
    const { ctx } = makeCtx();
    const runtime = createCompactionRuntime();
    runtime.pendingMeta.set("session-1", {
      sessionId: "session-1", reason: "manual", outcome: "custom", model: "qwen4",
      isaSlug: "slug", isaPath: "path", failureReason: null,
    });
    const rows: unknown[] = [];
    const deps = makeDeps({
      replayRunner: async (input) => { rows.push(input); return { ok: true, id: "row-1" }; },
    });
    const event = {
      type: "session_compact",
      compactionEntry: {
        id: "entry-1", type: "compaction", parentId: null, timestamp: "t",
        summary: "s", firstKeptEntryId: "keep", tokensBefore: 100,
      },
      fromExtension: true,
      reason: "manual",
      willRetry: false,
    };
    const result = await handleSessionCompact(event as never, ctx as never, deps, runtime);
    expect(result).toEqual({ ok: true, id: "row-1" });
    expect(rows).toHaveLength(1);
    expect((rows[0] as { kind: string }).kind).toBe("compaction");
    expect(runtime.pendingMeta.has("session-1")).toBe(false);
  });

  test("handleSessionCompactFailed writes a failed row", async () => {
    const { ctx } = makeCtx();
    const { state } = makeIsaState();
    const runtime = createCompactionRuntime();
    const rows: unknown[] = [];
    const deps = makeDeps({
      getState: () => state,
      replayRunner: async (input) => { rows.push(input); return { ok: true }; },
    });
    const event = {
      type: "session_compact_failed",
      reason: "overflow",
      errorMessage: "boom",
      aborted: false,
      willRetry: true,
      fromExtension: false,
    };
    const result = await handleSessionCompactFailed(event as never, ctx as never, deps, runtime);
    expect(result.ok).toBe(true);
    expect(rows).toHaveLength(1);
    const row = rows[0] as { kind: string; data: { outcome: string; failureReason: string } };
    expect(row.kind).toBe("failed");
    expect(row.data.outcome).toBe("failed");
    expect(row.data.failureReason).toBe("boom");
  });

  test("handleSessionCompact surfaces a refused row without claiming it recorded", async () => {
    const { ctx, notes } = makeCtx();
    const runtime = createCompactionRuntime();
    const deps = makeDeps({
      replayRunner: async () => ({ ok: false, refused: "stream not registered" }),
    });
    const event = {
      type: "session_compact",
      compactionEntry: {
        id: "entry-1", type: "compaction", parentId: null, timestamp: "t",
        summary: "s", firstKeptEntryId: "keep", tokensBefore: 100,
      },
      fromExtension: true,
      reason: "manual",
      willRetry: false,
    };
    const result = await handleSessionCompact(event as never, ctx as never, deps, runtime);
    expect(result.ok).toBe(false);
    expect(notes.join("\n")).toContain("not recorded");
    expect(notes.join("\n")).toContain("stream not registered");
  });

  test("handleSessionCompact surfaces a spooled row without claiming it recorded", async () => {
    const { ctx, notes } = makeCtx();
    const runtime = createCompactionRuntime();
    const deps = makeDeps({
      replayRunner: async () => ({ ok: false, spooled: true, reason: "queued behind spool" }),
    });
    const event = {
      type: "session_compact",
      compactionEntry: {
        id: "entry-1", type: "compaction", parentId: null, timestamp: "t",
        summary: "s", firstKeptEntryId: "keep", tokensBefore: 100,
      },
      fromExtension: true,
      reason: "manual",
      willRetry: false,
    };
    const result = await handleSessionCompact(event as never, ctx as never, deps, runtime);
    expect(result.ok).toBe(false);
    expect(notes.join("\n")).toContain("not recorded");
    expect(notes.join("\n")).toContain("queued behind spool");
  });
});

describe("branch summary", () => {
  test("honors custom instructions and uses the generic contract", async () => {
    const { state } = makeIsaState();
    let seenPrompt = "";
    const { ctx } = makeCtx({
      model: { id: "qwen4" },
      complete: async (_model, context) => {
        const messages = (context as { messages: Array<{ content: Array<{ text: string }> }> }).messages;
        seenPrompt = messages[0]!.content[0]!.text;
        return { content: [{ type: "text", text: "## Goal\nG\n\n## Progress\nP\n\n## Decisions\nD\n\n## Next steps\nN\n\n## Critical context\nC\n\n## Files\n- readFiles: (none)\n- modifiedFiles: (none)" }], usage: {} };
      },
    });
    const event = {
      type: "session_before_tree",
      preparation: {
        targetId: "target-1",
        oldLeafId: "leaf-1",
        commonAncestorId: "anc-1",
        entriesToSummarize: [
          { type: "message", id: "u1", parentId: null, timestamp: "t1", message: { role: "user", content: [{ type: "text", text: "BRANCH USER" }], timestamp: 1 } },
        ],
        userWantsSummary: true,
        customInstructions: "BRANCH-FOCUS",
      },
      signal: new AbortController().signal,
    };
    const result = await handleSessionBeforeTree(event as never, ctx as never, makeDeps({ getState: () => state }));
    expect(result && "summary" in result).toBe(true);
    expect(seenPrompt).toContain("BRANCH-FOCUS");
    expect(seenPrompt).toContain("## Goal");
    expect((result as { summary: { summary: string } }).summary.summary).toContain("## Goal");
  });
});

describe("registerCompaction", () => {
  test("registers compaction and branch handlers without turn_end", () => {
    const registered: string[] = [];
    const pi = {
      on: (name: string) => { registered.push(name); },
    };
    registerCompaction(pi as never, makeDeps());
    expect(registered).toEqual(["session_before_compact", "session_compact", "session_compact_failed", "session_before_tree"]);
  });
});
