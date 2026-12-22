import {
  boundedHttpRequest,
  TransportError,
  type BoundedRequestInput,
  type BoundedResponse,
  type TransportDependencies,
} from "./transport.ts";

export const WEBSEARCH_MAX_RESPONSE_BYTES = 256 * 1024;
export const WEBSEARCH_TIMEOUT_MS = 25_000;

export interface McpCallInput {
  readonly url: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export interface McpCallResult {
  readonly text: string | undefined;
  readonly structuredContent?: unknown;
  readonly status: number;
  readonly responseBytes: number;
  readonly redirects: number;
}

export type McpRequester = (input: BoundedRequestInput) => Promise<BoundedResponse>;

export interface McpDependencies {
  readonly request?: McpRequester;
  readonly transport?: TransportDependencies;
}

export type McpErrorCode =
  | "status"
  | "timeout"
  | "cancelled"
  | "too-large"
  | "blocked-destination"
  | "protocol"
  | "network";

export class McpError extends Error {
  readonly code: McpErrorCode;

  constructor(code: McpErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "McpError";
    this.code = code;
  }
}

interface McpContentItem {
  readonly type: string;
  readonly text: string;
}

interface ParsedMcpContent {
  readonly text: string | undefined;
  readonly structuredContent?: unknown;
}

function providerMessage(value: unknown, headers?: Readonly<Record<string, string>>): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  let message = value.trim();
  for (const [name, header] of Object.entries(headers ?? {})) {
    if (name.toLowerCase() !== "authorization" || !header) continue;
    const credential = header.replace(/^Bearer\s+/i, "");
    if (credential) message = message.replaceAll(credential, "[REDACTED]");
  }
  return message
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/\b(api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+/gi, "$1=[REDACTED]")
    .replace(/https?:\/\/[^\s/@]+@/gi, "https://[REDACTED]@")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .slice(0, 400);
}

function decodePayload(payload: string): ParsedMcpContent | undefined {
  const trimmed = payload.trim();
  if (!trimmed.startsWith("{")) return undefined;

  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch (error) {
    throw new McpError("protocol", "Search provider returned malformed JSON", {
      cause: error,
    });
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new McpError("protocol", "Search provider returned an invalid MCP payload");
  }
  const envelope = value as Record<string, unknown>;
  if (envelope.error !== undefined) {
    const error = envelope.error;
    const message = error && typeof error === "object" && !Array.isArray(error)
      ? providerMessage((error as Record<string, unknown>).message)
      : undefined;
    throw new McpError("protocol", message ?? "Search provider returned a JSON-RPC error");
  }
  const result = envelope.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new McpError("protocol", "Search provider returned an invalid MCP result");
  }
  const resultRecord = result as Record<string, unknown>;
  const content = resultRecord.content;
  if (!Array.isArray(content) && !(resultRecord.structuredContent && typeof resultRecord.structuredContent === "object")) {
    throw new McpError("protocol", "Search provider returned invalid MCP content");
  }
  const items: McpContentItem[] = [];
  for (const item of Array.isArray(content) ? content : []) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new McpError("protocol", "Search provider returned invalid MCP content");
    }
    const contentItem = item as Record<string, unknown>;
    if (typeof contentItem.type !== "string") {
      throw new McpError("protocol", "Search provider returned invalid MCP content");
    }
    if (contentItem.text === undefined) continue;
    if (typeof contentItem.text !== "string") {
      throw new McpError("protocol", "Search provider returned invalid MCP content");
    }
    items.push({ type: contentItem.type, text: contentItem.text });
  }
  const text = items.filter((item) => item.text.length > 0).map((item) => item.text).join("\n\n") || undefined;
  if (resultRecord.isError === true) {
    throw new McpError("protocol", providerMessage(text) ?? "Search provider returned an MCP tool error");
  }
  return { text, structuredContent: resultRecord.structuredContent };
}

function parseMcpContent(body: string): ParsedMcpContent {
  const trimmed = body.trim();
  if (trimmed.startsWith("{")) return decodePayload(trimmed) ?? { text: undefined };

  let sawFrame = false;
  for (const line of body.split("\n")) {
    const match = line.match(/^data: ?(.*)\r?$/);
    if (!match) continue;
    const data = match[1] ?? "";
    if (data === "[DONE]") {
      sawFrame = true;
      continue;
    }
    if (!data.trim().startsWith("{")) {
      throw new McpError("protocol", "Search provider returned an invalid SSE frame");
    }
    sawFrame = true;
    const parsed = decodePayload(data);
    if (parsed?.text || parsed?.structuredContent) return parsed;
  }
  if (!sawFrame) {
    throw new McpError("protocol", "Search provider returned no MCP response");
  }
  return { text: undefined };
}

export function parseMcpResponse(body: string): string | undefined {
  return parseMcpContent(body).text;
}

function mapTransportError(error: TransportError): McpError {
  switch (error.code) {
    case "timeout":
      return new McpError("timeout", "Search request timed out", { cause: error });
    case "cancelled":
      return new McpError("cancelled", "Search request was cancelled", { cause: error });
    case "response-too-large":
      return new McpError(
        "too-large",
        `Search response exceeds ${WEBSEARCH_MAX_RESPONSE_BYTES} bytes`,
        { cause: error },
      );
    case "blocked-address":
    case "redirect":
    case "invalid-url":
      return new McpError("blocked-destination", "Search endpoint was blocked", {
        cause: error,
      });
    default:
      return new McpError("network", "Search provider request failed", {
        cause: error,
      });
  }
}

export async function callMcp(
  input: McpCallInput,
  dependencies: McpDependencies = {},
): Promise<McpCallResult> {
  const requester: McpRequester =
    dependencies.request ?? ((requestInput) => boundedHttpRequest(requestInput, dependencies.transport));
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: input.tool,
      arguments: input.arguments,
    },
  });

  let response: BoundedResponse;
  try {
    response = await requester({
      url: input.url,
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(input.headers ?? {}),
      },
      body: payload,
      maxBytes: WEBSEARCH_MAX_RESPONSE_BYTES,
      timeoutMs: WEBSEARCH_TIMEOUT_MS,
      signal: input.signal,
      discardNonSuccessfulBody: false,
    });
  } catch (error) {
    if (error instanceof McpError) throw error;
    if (error instanceof TransportError) throw mapTransportError(error);
    throw new McpError("network", "Search provider request failed", { cause: error });
  }

  if (response.status < 200 || response.status >= 300) {
    let message: string | undefined;
    try {
      const payload: unknown = JSON.parse(new TextDecoder().decode(response.body));
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const record = payload as Record<string, unknown>;
        const error = record.error;
        message = providerMessage(
          error && typeof error === "object" && !Array.isArray(error)
            ? (error as Record<string, unknown>).message : record.message,
          input.headers,
        );
      }
    } catch { /* Non-JSON errors keep the safe status. */ }
    throw new McpError("status", `Search provider returned HTTP status ${response.status}${message ? `: ${message}` : ""}`);
  }

  const contentType = response.headers["content-type"] ?? "";
  const mime = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (
    mime &&
    mime !== "application/json" &&
    !mime.endsWith("+json") &&
    mime !== "text/event-stream" &&
    mime !== "text/plain"
  ) {
    throw new McpError("protocol", "Search provider returned an unsupported content type");
  }

  let parsed: ParsedMcpContent;
  try {
    parsed = parseMcpContent(new TextDecoder().decode(response.body));
  } catch (error) {
    if (error instanceof McpError) {
      throw new McpError(error.code, providerMessage(error.message, input.headers) ?? "Search provider returned an invalid response");
    }
    throw new McpError("protocol", "Search provider response could not be parsed", {
      cause: error,
    });
  }
  return {
    text: parsed.text,
    structuredContent: parsed.structuredContent,
    status: response.status,
    responseBytes: response.body.byteLength,
    redirects: response.redirects,
  };
}
