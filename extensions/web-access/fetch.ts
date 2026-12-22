import { convertHtmlToMarkdown, extractTextFromHtml } from "./html.ts";
export { convertHtmlToMarkdown, extractTextFromHtml } from "./html.ts";

import {
  boundedHttpRequest,
  displayUrl,
  parseHttpUrl,
  TransportError,
  type BoundedRequestInput,
  type BoundedResponse,
  type TransportDependencies,
} from "./transport.ts";

export const WEBFETCH_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
export const WEBFETCH_DEFAULT_TIMEOUT_SECONDS = 30;
export const WEBFETCH_MAX_TIMEOUT_SECONDS = 120;

export type WebFetchFormat = "text" | "markdown" | "html";

export interface WebFetchInput {
  readonly url: string;
  readonly format?: WebFetchFormat;
  readonly timeout?: number;
}

export interface WebFetchResult {
  readonly output: string;
  readonly url: string;
  readonly finalUrl: string;
  readonly contentType: string;
  readonly format: WebFetchFormat;
  readonly status: number;
  readonly responseBytes: number;
  readonly redirects: number;
}

export type FetchRequester = (input: BoundedRequestInput) => Promise<BoundedResponse>;

export interface WebFetchDependencies {
  readonly request?: FetchRequester;
  readonly transport?: TransportDependencies;
}

export type WebFetchErrorCode =
  | "invalid-input"
  | "blocked-destination"
  | "timeout"
  | "cancelled"
  | "too-large"
  | "status"
  | "unsupported-content"
  | "network"
  | "conversion";

export class WebFetchError extends Error {
  readonly code: WebFetchErrorCode;

  constructor(code: WebFetchErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WebFetchError";
    this.code = code;
  }
}

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

function acceptHeader(format: WebFetchFormat): string {
  switch (format) {
    case "markdown":
      return "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1";
    case "text":
      return "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1";
    case "html":
      return "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1";
  }
}

function requestHeaders(format: WebFetchFormat, userAgent: string) {
  return {
    "user-agent": userAgent,
    accept: acceptHeader(format),
    "accept-language": "en-US,en;q=0.9",
  };
}

function normalizeInput(input: WebFetchInput) {
  if (!input || typeof input !== "object" || typeof input.url !== "string") {
    throw new WebFetchError("invalid-input", "A URL is required");
  }
  try {
    parseHttpUrl(input.url);
  } catch (error) {
    throw new WebFetchError("invalid-input", "URL must be credential-free HTTP or HTTPS", {
      cause: error,
    });
  }
  const format = input.format ?? "markdown";
  if (format !== "text" && format !== "markdown" && format !== "html") {
    throw new WebFetchError("invalid-input", "Format must be text, markdown, or html");
  }
  const timeout = input.timeout ?? WEBFETCH_DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > WEBFETCH_MAX_TIMEOUT_SECONDS) {
    throw new WebFetchError(
      "invalid-input",
      `Timeout must be greater than 0 and at most ${WEBFETCH_MAX_TIMEOUT_SECONDS} seconds`,
    );
  }
  return { format, timeout };
}

function mimeFrom(contentType: string): string {
  return contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function isTextualMime(mime: string): boolean {
  return (
    !mime ||
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime.endsWith("+json") ||
    mime === "application/xml" ||
    mime.endsWith("+xml") ||
    mime === "application/javascript" ||
    mime === "application/x-javascript"
  );
}

function convert(content: string, contentType: string, format: WebFetchFormat, baseUrl: string): string {
  const mime = mimeFrom(contentType);
  if (mime !== "text/html" && mime !== "application/xhtml+xml") return content;
  try {
    if (format === "markdown") return convertHtmlToMarkdown(content, baseUrl);
    if (format === "text") return extractTextFromHtml(content, baseUrl);
    return content;
  } catch (error) {
    throw new WebFetchError("conversion", "Unable to convert fetched HTML", {
      cause: error,
    });
  }
}

export function decodeTextBody(body: Uint8Array, contentType: string): string {
  const match = contentType.match(/;\s*charset\s*=\s*["']?([^;\s"']+)/i);
  const charset = match?.[1]?.trim();
  if (charset) {
    try {
      type DecoderEncoding = NonNullable<ConstructorParameters<typeof TextDecoder>[0]>;
      return new TextDecoder(charset as DecoderEncoding).decode(body);
    } catch {
      // Unknown labels fall back to UTF-8, matching ordinary TextDecoder behavior.
    }
  }
  return new TextDecoder().decode(body);
}

function mapTransportError(error: TransportError): WebFetchError {
  switch (error.code) {
    case "invalid-url":
      return new WebFetchError("invalid-input", error.message, { cause: error });
    case "blocked-address":
    case "redirect":
      return new WebFetchError("blocked-destination", error.message, { cause: error });
    case "timeout":
      return new WebFetchError("timeout", "Request timed out", { cause: error });
    case "cancelled":
      return new WebFetchError("cancelled", "Request was cancelled", { cause: error });
    case "response-too-large":
      return new WebFetchError(
        "too-large",
        `Response exceeds the ${WEBFETCH_MAX_RESPONSE_BYTES} byte limit`,
        { cause: error },
      );
    default:
      return new WebFetchError("network", "Network request failed", { cause: error });
  }
}

export function webFetchFailureMessage(error: unknown): string {
  if (!(error instanceof WebFetchError)) return "Unable to fetch URL";
  switch (error.code) {
    case "blocked-destination":
      return `Unable to fetch URL: blocked destination (${error.message})`;
    case "timeout":
      return "Unable to fetch URL: request timed out";
    case "cancelled":
      return "Unable to fetch URL: request cancelled";
    case "too-large":
      return `Unable to fetch URL: response exceeds ${WEBFETCH_MAX_RESPONSE_BYTES} bytes`;
    case "status":
      return `Unable to fetch URL: ${error.message}`;
    case "unsupported-content":
      return `Unable to fetch URL: ${error.message}`;
    case "invalid-input":
      return `Unable to fetch URL: ${error.message}`;
    default:
      return "Unable to fetch URL";
  }
}

export async function fetchWebContent(
  input: WebFetchInput,
  signal?: AbortSignal,
  dependencies: WebFetchDependencies = {},
): Promise<WebFetchResult> {
  const { format, timeout } = normalizeInput(input);
  const timeoutMs = timeout * 1000;
  const startedAt = performance.now();
  const requester: FetchRequester =
    dependencies.request ?? ((requestInput) => boundedHttpRequest(requestInput, dependencies.transport));

  const execute = async (userAgent: string) => {
    const elapsed = performance.now() - startedAt;
    const remaining = Math.max(1, timeoutMs - elapsed);
    if (remaining <= 1 && elapsed >= timeoutMs) {
      throw new WebFetchError("timeout", "Request timed out");
    }
    try {
      return await requester({
        url: input.url,
        method: "GET",
        headers: requestHeaders(format, userAgent),
        maxBytes: WEBFETCH_MAX_RESPONSE_BYTES,
        timeoutMs: remaining,
        signal,
        discardNonSuccessfulBody: true,
      });
    } catch (error) {
      if (error instanceof WebFetchError) throw error;
      if (error instanceof TransportError) throw mapTransportError(error);
      throw new WebFetchError("network", "Network request failed", { cause: error });
    }
  };

  let response = await execute(BROWSER_USER_AGENT);
  if (response.status === 403 && response.headers["cf-mitigated"] === "challenge") {
    response = await execute("opencode");
  }
  if (response.status < 200 || response.status >= 300) {
    throw new WebFetchError("status", `HTTP status ${response.status}`);
  }

  const contentType = response.headers["content-type"] ?? "";
  const mime = mimeFrom(contentType);
  if (!isTextualMime(mime)) {
    const kind = mime.startsWith("image/") ? "image" : "file";
    throw new WebFetchError(
      "unsupported-content",
      `unsupported fetched ${kind} content type: ${mime || "unknown"}`,
    );
  }

  const content = decodeTextBody(response.body, contentType);
  const output = convert(content, contentType, format, response.finalUrl.toString());
  return {
    output,
    url: displayUrl(response.requestedUrl),
    finalUrl: displayUrl(response.finalUrl),
    contentType,
    format,
    status: response.status,
    responseBytes: response.body.byteLength,
    redirects: response.redirects,
  };
}
