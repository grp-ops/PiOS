import { describe, expect, test } from "bun:test";
import { callMcp, McpError, parseMcpResponse, type McpCallResult } from "../mcp.ts";
import { EXA_URL, searchWeb, type WebSearchConfig, type WebSearchContext } from "../search.ts";
import { fetchWebContent } from "../fetch.ts";
import type { BoundedResponse } from "../transport.ts";

const context: WebSearchContext = { sessionId: "test", sessionKey: "test", userAgent: "pi/test" };
const exa: WebSearchConfig = { provider: "exa", enableExa: true, enableParallel: false };
const parallel: WebSearchConfig = { ...exa, provider: "parallel" };
const reply = (body: string, status = 200): BoundedResponse => ({
  requestedUrl: new URL(EXA_URL), finalUrl: new URL(EXA_URL), status, redirects: 0,
  headers: { "content-type": "application/json" }, body: new TextEncoder().encode(body),
});
const mcp = (body: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id: 1, result: body });
const run = (config: WebSearchConfig, result: McpCallResult) => searchWeb({ query: "pi" }, context, undefined, {
  config, callMcp: async () => result,
});

describe("approved web access improvements", () => {
  test("ISC-4 structured-only Parallel results yield citations", async () => {
    const result = await run(parallel, {
      status: 200, responseBytes: 100, redirects: 0, text: undefined,
      structuredContent: { results: [{ title: "Pi docs", url: "https://example.com/docs", excerpts: ["Useful guide"], publish_date: "2026-11-17" }] },
    });
    expect(result.text).toContain("1. Pi docs");
    expect(result.text).toContain("URL: https://example.com/docs");
    expect(result.text).toContain("Useful guide");
  });

  test("ISC-5 Parallel JSON text becomes a dated citation", async () => {
    const result = await run(parallel, {
      status: 200, responseBytes: 100, redirects: 0,
      text: JSON.stringify({ results: [{ title: "Guide", url: "https://example.com/guide", excerpts: ["Excerpt"], publish_date: "2026-10-01" }] }),
    });
    expect(result.text).toContain("1. Guide");
    expect(result.text).toContain("Published: 2026-10-01");
    expect(result.text).not.toContain('"results"');
  });

  test("ISC-6 Exa text becomes a dated citation", async () => {
    const result = await run(exa, {
      status: 200, responseBytes: 100, redirects: 0,
      text: "Title: Official docs\nURL: https://example.com/docs\nPublished Date: 2026-11-20\nText: Concise source text",
    });
    expect(result.text).toContain("1. Official docs");
    expect(result.text).toContain("Published: 2026-11-20");
    expect(result.text).toContain("Snippet: Concise source text");
  });

  test("ISC-7 malformed Parallel output fails, explicit empty results succeed", async () => {
    await expect(run(parallel, { status: 200, responseBytes: 8, redirects: 0, text: "{invalid" }))
      .rejects.toMatchObject({ code: "protocol" });
    const empty = await run(parallel, { status: 200, responseBytes: 16, redirects: 0, text: '{"results":[]}' });
    expect(empty.text).toContain("No search results");
  });

  test("ISC-8 and ISC-10 HTTP 429 retains bounded safe provider message, never retries", async () => {
    const secret = "TOP_SECRET_SENTINEL";
    let requests = 0;
    try {
      await callMcp({ url: EXA_URL, tool: "web_search_exa", arguments: {}, headers: { authorization: `Bearer ${secret}` } }, {
        request: async (input) => {
          requests += 1;
          expect(input.discardNonSuccessfulBody).toBe(false);
          return reply(JSON.stringify({ error: { message: `Rate limited: ${secret} ${"x".repeat(3000)}` } }), 429);
        },
      });
      throw new Error("expected provider rejection");
    } catch (error) {
      expect(error).toBeInstanceOf(McpError);
      const message = (error as Error).message;
      expect(message).toContain("Rate limited");
      expect(message).not.toContain(secret);
      expect(message.length).toBeLessThan(550);
    }
    expect(requests).toBe(1);
  });

  test("ISC-9 HTTP 200 provider errors report a safe reason", () => {
    expect(() => parseMcpResponse(JSON.stringify({ error: { message: "quota exhausted" } })))
      .toThrow("quota exhausted");
    expect(() => parseMcpResponse(mcp({ isError: true, content: [{ type: "text", text: "account disabled" }] })))
      .toThrow("account disabled");
  });

  test("ISC-11 HTML article retains blocks, links, data table and fallback body", async () => {
    const html = '<html><body><nav>Ignore menu</nav><main><article><h1>Useful article</h1><p>First block.</p><p>Second block <a href="/docs">Docs</a>.</p><table><tr><th>Key</th><th>Value</th></tr><tr><td>A</td><td>B</td></tr></table></article></main><footer>Ignore footer</footer></body></html>';
    const request = async () => ({ ...reply(html), finalUrl: new URL("https://example.com/article"), headers: { "content-type": "text/html" } });
    const markdown = await fetchWebContent({ url: "https://example.com/article", format: "markdown" }, undefined, { request });
    expect(markdown.output).toContain("Useful article");
    expect(markdown.output).toContain("https://example.com/docs");
    expect(markdown.output).toContain("Key");
    expect(markdown.output).toContain("B");
    expect(markdown.output).not.toContain("Ignore menu");
    const text = await fetchWebContent({ url: "https://example.com/article", format: "text" }, undefined, { request });
    expect(text.output).toMatch(/First block\.[\s\S]*\n[\s\S]*Second block/);
    const fallback = await fetchWebContent({ url: "https://example.com/article" }, undefined, {
      request: async () => ({ ...reply("<body><div>Unmarked body</div></body>"), finalUrl: new URL("https://example.com/article"), headers: { "content-type": "text/html" } }),
    });
    expect(fallback.output).toContain("Unmarked body");
  });
});
