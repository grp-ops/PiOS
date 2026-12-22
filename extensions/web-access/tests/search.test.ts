import { describe, expect, test } from "bun:test";

import {
  callMcp,
  McpError,
  parseMcpResponse,
  WEBSEARCH_MAX_RESPONSE_BYTES,
  WEBSEARCH_TIMEOUT_MS,
  type McpCallInput,
} from "../mcp.ts";
import {
  buildExaUrl,
  EXA_URL,
  PARALLEL_URL,
  readWebSearchConfig,
  searchWeb,
  selectWebSearchProvider,
  validateWebSearchInput,
  WEBSEARCH_NO_RESULTS,
  WebSearchError,
  webSearchFailureMessage,
  type McpCaller,
  type WebSearchConfig,
  type WebSearchContext,
} from "../search.ts";
import type { BoundedResponse } from "../transport.ts";

const context: WebSearchContext = {
  sessionKey: "session-key",
  sessionId: "session-id",
  userAgent: "pi/test",
};

function mcpBody(text: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text }] },
  });
}

function response(body: string, status = 200): BoundedResponse {
  return {
    requestedUrl: new URL(EXA_URL),
    finalUrl: new URL(EXA_URL),
    status,
    headers: { "content-type": "application/json" },
    body: new TextEncoder().encode(body),
    redirects: 0,
  };
}

const exaConfig: WebSearchConfig = {
  provider: "exa",
  enableExa: false,
  enableParallel: false,
};

describe("websearch response protocol", () => {
  test("parses direct JSON and SSE data frames", () => {
    expect(parseMcpResponse(mcpBody("direct result"))).toBe("direct result");
    const sse = [
      ": keepalive",
      "data: [DONE]",
      `data:${mcpBody("streamed result")}`,
      "",
    ].join("\n");
    expect(parseMcpResponse(sse)).toBe("streamed result");
  });

  test("returns undefined for valid empty or textless responses", () => {
    expect(
      parseMcpResponse(
        JSON.stringify({ result: { content: [{ type: "text", text: "" }] } }),
      ),
    ).toBeUndefined();
    expect(parseMcpResponse("data: [DONE]\n")).toBeUndefined();
  });

  test("accepts mixed MCP content but rejects malformed and error envelopes", () => {
    expect(
      parseMcpResponse(
        JSON.stringify({
          result: {
            content: [
              { type: "image", data: "base64" },
              { type: "text", text: "usable text" },
            ],
          },
        }),
      ),
    ).toBe("usable text");
    expect(() => parseMcpResponse("{bad json")).toThrow(McpError);
    for (const invalid of ["", "<html>error</html>", "data: nonsense\n"]) {
      expect(() => parseMcpResponse(invalid)).toThrow(McpError);
    }
    expect(() => parseMcpResponse(JSON.stringify({ result: {} }))).toThrow(McpError);
    expect(() =>
      parseMcpResponse(JSON.stringify({ error: { code: -32000, message: "failed" } })),
    ).toThrow(McpError);
    expect(() =>
      parseMcpResponse(
        JSON.stringify({
          result: { isError: true, content: [{ type: "text", text: "provider failed" }] },
        }),
      ),
    ).toThrow(McpError);
    const laterValid = `data: {bad json\ndata: ${mcpBody("must not fall through")}`;
    expect(() => parseMcpResponse(laterValid)).toThrow(McpError);
  });

  test("ISC-17 provider error reason is capped at 400 characters", () => {
    try {
      parseMcpResponse(JSON.stringify({ error: { message: "a".repeat(2_000) } }));
      throw new Error("expected provider error");
    } catch (error) {
      expect(error).toBeInstanceOf(McpError);
      expect((error as Error).message.length).toBe(400);
    }
  });

  test("ISC-12 Exa retains citations split across MCP content items", async () => {
    const body = JSON.stringify({ result: { content: [
      { type: "text", text: "Title: First\nURL: https://example.com/first\nText: First source" },
      { type: "text", text: "Title: Second\nURL: https://example.com/second\nText: Second source" },
    ] } });
    const result = await searchWeb({ query: "sources" }, context, undefined, {
      config: exaConfig,
      mcp: { request: async () => response(body) },
    });
    expect(result.text).toContain("1. First");
    expect(result.text).toContain("2. Second");
  });

  test("builds a bounded JSON-RPC POST and rejects non-OK status", async () => {
    const calls: unknown[] = [];
    const result = await callMcp(
      {
        url: EXA_URL,
        tool: "web_search_exa",
        arguments: { query: "pi" },
      },
      {
        request: async (input) => {
          calls.push(input);
          return response(mcpBody("ok"));
        },
      },
    );
    const request = calls[0] as {
      method: string;
      maxBytes: number;
      timeoutMs: number;
      body: string;
    };
    expect(request.method).toBe("POST");
    expect(request.maxBytes).toBe(WEBSEARCH_MAX_RESPONSE_BYTES);
    expect(request.timeoutMs).toBe(WEBSEARCH_TIMEOUT_MS);
    expect(JSON.parse(request.body)).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "web_search_exa", arguments: { query: "pi" } },
    });
    expect(result.text).toBe("ok");
    await expect(
      callMcp(
        { url: EXA_URL, tool: "web_search_exa", arguments: {} },
        { request: async () => response("") },
      ),
    ).rejects.toMatchObject({ code: "protocol" });

    await expect(
      callMcp(
        { url: EXA_URL, tool: "web_search_exa", arguments: {} },
        { request: async () => response("failure", 503) },
      ),
    ).rejects.toMatchObject({ code: "status" });

    await expect(
      callMcp(
        { url: EXA_URL, tool: "web_search_exa", arguments: {} },
        {
          request: async () => ({
            ...response("<html>not MCP</html>"),
            headers: { "content-type": "text/html" },
          }),
        },
      ),
    ).rejects.toMatchObject({ code: "protocol" });
  });
});

describe("websearch provider configuration", () => {
  test("reads only exact supported override and truthy flag values", () => {
    expect(
      readWebSearchConfig({
        OPENCODE_WEBSEARCH_PROVIDER: "parallel",
        OPENCODE_ENABLE_EXA: "1",
        OPENCODE_ENABLE_PARALLEL: "true",
        EXA_API_KEY: "exa-key",
        PARALLEL_API_KEY: "parallel-key",
      }),
    ).toEqual({
      provider: "parallel",
      enableExa: true,
      enableParallel: true,
      exaApiKey: "exa-key",
      parallelApiKey: "parallel-key",
    });
    expect(
      readWebSearchConfig({
        OPENCODE_WEBSEARCH_PROVIDER: "other",
        OPENCODE_ENABLE_EXA: "TRUE",
      }),
    ).toMatchObject({ provider: undefined, enableExa: false });
  });

  test("uses override, Parallel flag, Exa flag, then defaults to Parallel", () => {
    expect(
      selectWebSearchProvider("same", { enableExa: true, enableParallel: true }, "exa"),
    ).toBe("exa");
    expect(
      selectWebSearchProvider("same", { enableExa: true, enableParallel: true }),
    ).toBe("parallel");
    expect(
      selectWebSearchProvider("same", { enableExa: true, enableParallel: false }),
    ).toBe("exa");
    expect(selectWebSearchProvider("unconfigured-session")).toBe("parallel");
  });

  test("never includes the Exa credential in its endpoint URL", () => {
    const secret = "a key&with=special?characters";
    expect(buildExaUrl(secret)).toBe(EXA_URL);
    expect(buildExaUrl(undefined)).toBe(EXA_URL);
  });
});

describe("websearch execution", () => {
  test("validates every V2 control before provider invocation", async () => {
    for (const input of [
      { query: "" },
      { query: "   \n" },
      { query: "x", numResults: 0 },
      { query: "x", numResults: 21 },
      { query: "x", numResults: 1.5 },
      { query: "x", contextMaxCharacters: 50_001 },
      { query: "x", livecrawl: "always" as never },
      { query: "x", type: "slow" as never },
    ]) {
      expect(() => validateWebSearchInput(input)).toThrow(WebSearchError);
    }

    let calls = 0;
    await expect(
      searchWeb(
        { query: "x", numResults: 0 },
        context,
        undefined,
        {
          config: exaConfig,
          callMcp: async () => {
            calls += 1;
            return { text: "unexpected", status: 200, responseBytes: 1, redirects: 0 };
          },
        },
      ),
    ).rejects.toMatchObject({ code: "invalid-input" });
    expect(calls).toBe(0);
  });

  test("builds the exact Exa request and keeps its secret out of results", async () => {
    const sentinel = "EXA_SENTINEL_SECRET";
    const calls: McpCallInput[] = [];
    const caller: McpCaller = async (input) => {
      calls.push(input);
      return { text: "Title: Exa result\nURL: https://example.com/exa\nText: Relevant source", status: 200, responseBytes: 80, redirects: 0 };
    };
    const result = await searchWeb(
      {
        query: "current pi release",
        numResults: 4,
        livecrawl: "preferred",
        type: "deep",
        contextMaxCharacters: 12_000,
      },
      context,
      undefined,
      {
        config: { ...exaConfig, exaApiKey: sentinel },
        callMcp: caller,
      },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.tool).toBe("web_search_exa");
    expect(calls[0]?.url).toBe(EXA_URL);
    expect(calls[0]?.headers?.authorization).toBe(`Bearer ${sentinel}`);
    expect(calls[0]?.arguments).toEqual({
      query: "current pi release",
      type: "deep",
      numResults: 4,
      livecrawl: "preferred",
      contextMaxCharacters: 12_000,
    });
    expect(result).toMatchObject({ provider: "exa" });
    expect(result.text).toContain("URL: https://example.com/exa");
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  test("builds the exact Parallel request and authorization header", async () => {
    const sentinel = "PARALLEL_SENTINEL_SECRET";
    const calls: McpCallInput[] = [];
    const result = await searchWeb(
      { query: "pi architecture" },
      context,
      undefined,
      {
        config: {
          provider: "parallel",
          enableExa: false,
          enableParallel: false,
          parallelApiKey: sentinel,
        },
        callMcp: async (input) => {
          calls.push(input);
          return { text: undefined, structuredContent: { results: [{ title: "Parallel result", url: "https://example.com/parallel", excerpts: ["Relevant source"] }] }, status: 200, responseBytes: 120, redirects: 0 };
        },
      },
    );
    expect(calls[0]).toMatchObject({
      url: PARALLEL_URL,
      tool: "web_search",
      arguments: {
        objective: "pi architecture",
        search_queries: ["pi architecture"],
        session_id: "session-id",
      },
      headers: {
        "user-agent": "pi/test",
        authorization: `Bearer ${sentinel}`,
      },
    });
    expect(JSON.stringify(result)).not.toContain(sentinel);
  });

  test("reports provider rate limiting without retrying a search POST", async () => {
    let calls = 0;
    let failure: unknown;
    try {
      await searchWeb({ query: "test" }, context, undefined, {
        config: exaConfig,
        callMcp: async () => {
          calls += 1;
          throw new McpError("status", "Search provider returned HTTP status 429");
        },
      });
    } catch (error) {
      failure = error;
    }
    expect(webSearchFailureMessage(failure)).toContain("try again later");
    expect(calls).toBe(1);
  });

  test("ISC-7 empty MCP result is a protocol error, not an empty search", async () => {
    await expect(searchWeb({ query: "nothing" }, context, undefined, {
      config: exaConfig,
      mcp: { request: async () => response(mcpBody("")) },
    })).rejects.toMatchObject({ code: "protocol" });
  });

  test("returns stable no-results text and never falls back after failure", async () => {
    const noResults = await searchWeb(
      { query: "nothing" },
      context,
      undefined,
      {
        config: exaConfig,
        callMcp: async () => ({ text: "No results found", status: 200, responseBytes: 16, redirects: 0 }),
      },
    );
    expect(noResults.text).toBe(WEBSEARCH_NO_RESULTS);

    let calls = 0;
    const sentinel = "MUST_NOT_LEAK";
    let failure: unknown;
    try {
      await searchWeb(
        { query: "failure" },
        context,
        undefined,
        {
          config: { ...exaConfig, exaApiKey: sentinel },
          callMcp: async () => {
            calls += 1;
            throw new Error(`backend failed with ${sentinel}`);
          },
        },
      );
    } catch (error) {
      failure = error;
    }
    expect(calls).toBe(1);
    const publicMessage = webSearchFailureMessage(failure);
    expect(publicMessage).toBe("Unable to search the web");
    expect(publicMessage).not.toContain(sentinel);
  });
});
