import { describe, expect, test } from "bun:test";

import {
  convertHtmlToMarkdown,
  decodeTextBody,
  extractTextFromHtml,
  fetchWebContent,
  WebFetchError,
  WEBFETCH_MAX_RESPONSE_BYTES,
  type FetchRequester,
} from "../fetch.ts";
import type { BoundedResponse, OpenResponse } from "../transport.ts";

function fetchedResponse(
  body: string,
  options: {
    status?: number;
    headers?: Readonly<Record<string, string>>;
    requestedUrl?: string;
    finalUrl?: string;
    redirects?: number;
  } = {},
): BoundedResponse {
  return {
    requestedUrl: new URL(options.requestedUrl ?? "https://example.com/page"),
    finalUrl: new URL(options.finalUrl ?? options.requestedUrl ?? "https://example.com/page"),
    status: options.status ?? 200,
    headers: options.headers ?? { "content-type": "text/plain; charset=utf-8" },
    body: new TextEncoder().encode(body),
    redirects: options.redirects ?? 0,
  };
}

describe("webfetch input and transport contract", () => {
  test("rejects invalid schemes, embedded credentials, and timeout bounds before request", async () => {
    let requests = 0;
    const request: FetchRequester = async () => {
      requests += 1;
      return fetchedResponse("unexpected");
    };
    for (const input of [
      { url: "file:///etc/passwd" },
      { url: "https://user:secret@example.com/" },
      { url: "https://example.com", timeout: 0 },
      { url: "https://example.com", timeout: 121 },
      { url: "https://example.com", format: "pdf" as never },
    ]) {
      await expect(fetchWebContent(input, undefined, { request })).rejects.toEqual(
        expect.any(WebFetchError),
      );
    }
    expect(requests).toBe(0);
  });

  test("uses V2 defaults and bounds request capture", async () => {
    const calls: Parameters<FetchRequester>[0][] = [];
    const result = await fetchWebContent(
      { url: "https://example.com/page?token=not-for-details#fragment" },
      undefined,
      {
        request: async (input) => {
          calls.push(input);
          return fetchedResponse("plain text", {
            requestedUrl: "https://example.com/page?token=not-for-details#fragment",
          });
        },
      },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.maxBytes).toBe(WEBFETCH_MAX_RESPONSE_BYTES);
    expect(calls[0]?.timeoutMs).toBeGreaterThan(29_000);
    expect(calls[0]?.timeoutMs).toBeLessThanOrEqual(30_000);
    expect(calls[0]?.headers?.accept).toContain("text/markdown");
    expect(result.format).toBe("markdown");
    expect(result.output).toBe("plain text");
    expect(result.url).toBe("https://example.com/page");
    expect(JSON.stringify(result)).not.toContain("not-for-details");
  });

  test("retries exactly once for the Cloudflare challenge signature", async () => {
    const calls: Parameters<FetchRequester>[0][] = [];
    const responses = [
      fetchedResponse("challenge", {
        status: 403,
        headers: { "cf-mitigated": "challenge", "content-type": "text/html" },
      }),
      fetchedResponse("retried"),
    ];
    const result = await fetchWebContent(
      { url: "https://example.com" },
      undefined,
      {
        request: async (input) => {
          calls.push(input);
          return responses.shift()!;
        },
      },
    );
    expect(result.output).toBe("retried");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers?.["user-agent"]).toContain("Mozilla/5.0");
    expect(calls[1]?.headers?.["user-agent"]).toBe("opencode");
  });

  test("does not retry ordinary non-OK responses", async () => {
    let calls = 0;
    await expect(
      fetchWebContent(
        { url: "https://example.com" },
        undefined,
        {
          request: async () => {
            calls += 1;
            return fetchedResponse("forbidden", { status: 403 });
          },
        },
      ),
    ).rejects.toMatchObject({ code: "status", message: "HTTP status 403" });
    expect(calls).toBe(1);
  });
});

describe("webfetch conversion", () => {
  const html = `<!doctype html><html><head><style>.hidden{display:none}</style><script>steal()</script></head><body><h1>Heading</h1><p>Hello <em>world</em>.</p><iframe>ignore me</iframe></body></html>`;

  test("extracts text while skipping executable and embedded elements", () => {
    const text = extractTextFromHtml(html);
    expect(text).toContain("Heading");
    expect(text).toContain("Hello world.");
    expect(text).not.toContain("steal");
    expect(text).not.toContain("display:none");
    expect(text).not.toContain("ignore me");
  });

  test("drops navigation and footer chrome from readable formats but not raw HTML", async () => {
    const page = "<html><body><nav>Menu</nav><main><h1>Answer</h1><p>Evidence</p></main><footer>Legal</footer></body></html>";
    for (const format of ["text", "markdown", "html"] as const) {
      const result = await fetchWebContent(
        { url: "https://example.com", format },
        undefined,
        { request: async () => fetchedResponse(page, { headers: { "content-type": "text/html" } }) },
      );
      expect(result.output).toContain("Answer");
      expect(result.output.includes("Menu")).toBe(format === "html");
      expect(result.output.includes("Legal")).toBe(format === "html");
    }
  });

  test("converts deterministic markdown and removes non-content tags", () => {
    const markdown = convertHtmlToMarkdown(html);
    expect(markdown).toContain("# Heading");
    expect(markdown).toContain("Hello *world*.");
    expect(markdown).not.toContain("steal");
    expect(markdown).not.toContain("display:none");
    expect(markdown).not.toContain("ignore me");
  });

  test.each([
    ["text", "Heading\nHello world."],
    ["markdown", "# Heading"],
    ["html", "<!doctype html>"],
  ] as const)("returns requested %s HTML representation", async (format, marker) => {
    const result = await fetchWebContent(
      { url: "https://example.com", format },
      undefined,
      {
        request: async () =>
          fetchedResponse(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
      },
    );
    expect(result.output).toContain(marker);
  });

  test("converts XHTML and honors a supported declared charset", async () => {
    const xhtml = await fetchWebContent(
      { url: "https://example.com", format: "markdown" },
      undefined,
      {
        request: async () =>
          fetchedResponse("<html><body><h1>XHTML heading</h1></body></html>", {
            headers: { "content-type": "application/xhtml+xml; charset=utf-8" },
          }),
      },
    );
    expect(xhtml.output).toContain("# XHTML heading");
    expect(
      decodeTextBody(
        new Uint8Array([0x63, 0x61, 0x66, 0xe9]),
        "text/plain; charset=iso-8859-1",
      ),
    ).toBe("café");
  });

  test("retries a Cloudflare challenge without buffering its oversized body", async () => {
    let cancelled = false;
    const first: OpenResponse = {
      status: 403,
      headers: {
        "cf-mitigated": "challenge",
        "content-length": String(WEBFETCH_MAX_RESPONSE_BYTES + 1),
        "content-type": "text/html",
      },
      body: (async function* () {
        yield new Uint8Array(WEBFETCH_MAX_RESPONSE_BYTES + 1);
      })(),
      cancel() {
        cancelled = true;
      },
    };
    const second: OpenResponse = {
      status: 200,
      headers: { "content-type": "text/plain" },
      body: (async function* () {
        yield new TextEncoder().encode("retried without challenge body");
      })(),
      cancel() {},
    };
    let calls = 0;
    const result = await fetchWebContent(
      { url: "https://example.com" },
      undefined,
      {
        transport: {
          resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
          openRequest: async () => (calls++ === 0 ? first : second),
        },
      },
    );
    expect(result.output).toBe("retried without challenge body");
    expect(calls).toBe(2);
    expect(cancelled).toBe(true);
  });

  test("accepts JSON/text MIME and rejects binary or image MIME", async () => {
    const json = await fetchWebContent(
      { url: "https://example.com/data" },
      undefined,
      {
        request: async () =>
          fetchedResponse('{"ok":true}', { headers: { "content-type": "application/json" } }),
      },
    );
    expect(json.output).toBe('{"ok":true}');

    for (const contentType of ["image/png", "application/pdf"]) {
      await expect(
        fetchWebContent(
          { url: "https://example.com/file" },
          undefined,
          {
            request: async () =>
              fetchedResponse("binary", { headers: { "content-type": contentType } }),
          },
        ),
      ).rejects.toMatchObject({ code: "unsupported-content" });
    }
  });
});
