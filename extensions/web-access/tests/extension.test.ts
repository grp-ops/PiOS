import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import webAccessExtension, {
  createWebFetchTool,
  createWebSearchTool,
  webFetchParameters,
  webSearchParameters,
} from "../index.ts";

const context = {
  cwd: "/project",
  sessionManager: {
    getSessionId: () => "session-id",
    getSessionFile: () => "/sessions/session.jsonl",
  },
};

describe("web-access Pi registration", () => {
  test("ISC-15 README describes the tools without a missing documentation pointer", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    expect(readme).toContain("webfetch");
    expect(readme).toContain("websearch");
    expect(readme).not.toContain("LIFEOS/DOCUMENTATION/extensions/web-access.md");
  });

  test("registers exactly one webfetch and one websearch without custom renderers", () => {
    const tools: any[] = [];
    webAccessExtension({ registerTool: (tool: unknown) => tools.push(tool) } as any);
    expect(tools.map((tool) => tool.name)).toEqual(["webfetch", "websearch"]);
    for (const tool of tools) {
      expect(tool.renderCall).toBeUndefined();
      expect(tool.renderResult).toBeUndefined();
    }
  });

  test("publishes strict V2-compatible schema bounds", () => {
    const fetchProperties = (webFetchParameters as any).properties;
    expect(fetchProperties.url.type).toBe("string");
    expect(fetchProperties.timeout.exclusiveMinimum).toBe(0);
    expect(fetchProperties.timeout.maximum).toBe(120);

    const searchProperties = (webSearchParameters as any).properties;
    expect(searchProperties.query.minLength).toBe(1);
    expect(searchProperties.numResults.minimum).toBe(1);
    expect(searchProperties.numResults.maximum).toBe(20);
    expect(searchProperties.contextMaxCharacters.minimum).toBe(1);
    expect(searchProperties.contextMaxCharacters.maximum).toBe(50_000);
  });

  test("returns bounded fetch text with safe details", async () => {
    const tool = createWebFetchTool({
      fetch: async () => ({
        output: "fetched text",
        url: "https://example.com/page",
        finalUrl: "https://example.com/final",
        contentType: "text/plain",
        format: "markdown",
        status: 200,
        responseBytes: 12,
        redirects: 1,
      }),
    });
    const result = await tool.execute(
      "call-1",
      { url: "https://example.com/page" },
      new AbortController().signal,
      undefined,
      context as any,
    );
    expect(result.content).toEqual([{ type: "text", text: "fetched text" }]);
    expect(result.details).toMatchObject({
      url: "https://example.com/page",
      finalUrl: "https://example.com/final",
      truncated: false,
      status: 200,
    });
    expect(JSON.stringify(result.details)).not.toContain("authorization");
  });

  test("derives stable session context and returns provider-only search details", async () => {
    let receivedContext: unknown;
    const tool = createWebSearchTool({
      userAgent: "pi/test",
      search: async (_input, searchContext) => {
        receivedContext = searchContext;
        return {
          provider: "exa",
          text: "search text",
          status: 200,
          responseBytes: 11,
          redirects: 0,
        };
      },
    });
    const result = await tool.execute(
      "call-2",
      { query: "pi" },
      new AbortController().signal,
      undefined,
      context as any,
    );
    expect(receivedContext).toEqual({
      sessionId: "session-id",
      sessionKey: "/sessions/session.jsonl\0/project",
      userAgent: "pi/test",
    });
    expect(result.content).toEqual([{ type: "text", text: "search text" }]);
    expect(result.details).toMatchObject({ provider: "exa", truncated: false });
    expect(JSON.stringify(result.details)).not.toContain("query");
  });
});
