import { BlockList, isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";

export const DEFAULT_MAX_REDIRECTS = 5;

export type TransportErrorCode =
  | "invalid-url"
  | "blocked-address"
  | "dns"
  | "network"
  | "timeout"
  | "cancelled"
  | "response-too-large"
  | "redirect";

export class TransportError extends Error {
  readonly code: TransportErrorCode;

  constructor(code: TransportErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TransportError";
    this.code = code;
  }
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export type HostResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface OpenRequestInput {
  readonly url: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly signal: AbortSignal;
  readonly address: ResolvedAddress;
}

export interface OpenResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: AsyncIterable<Uint8Array>;
  cancel(): void;
}

export type RequestBackend = (input: OpenRequestInput) => Promise<OpenResponse>;

export interface TransportDependencies {
  readonly resolveHost?: HostResolver;
  readonly openRequest?: RequestBackend;
}

export interface BoundedRequestInput {
  readonly url: string | URL;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly maxRedirects?: number;
  /** Return status/headers without buffering bodies for non-2xx responses. */
  readonly discardNonSuccessfulBody?: boolean;
}

export interface BoundedResponse {
  readonly requestedUrl: URL;
  readonly finalUrl: URL;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly redirects: number;
}

const BLOCKED_ADDRESSES = new BlockList();
const GLOBAL_IPV6_UNICAST = new BlockList();
GLOBAL_IPV6_UNICAST.addSubnet("2000::", 3, "ipv6");

for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED_ADDRESSES.addSubnet(network, prefix, "ipv4");
}

for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
  ["5f00::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED_ADDRESSES.addSubnet(network, prefix, "ipv6");
}

function unbracket(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]")
    ? hostname.slice(1, -1)
    : hostname;
}

export function isPublicIpAddress(address: string): boolean {
  const normalized = unbracket(address.trim());
  const family = isIP(normalized);
  if (family === 4) return !BLOCKED_ADDRESSES.check(normalized, "ipv4");
  if (family === 6) {
    return (
      GLOBAL_IPV6_UNICAST.check(normalized, "ipv6") &&
      !BLOCKED_ADDRESSES.check(normalized, "ipv6")
    );
  }
  return false;
}

export function parseHttpUrl(input: string | URL): URL {
  let url: URL;
  try {
    url = input instanceof URL ? new URL(input) : new URL(input);
  } catch (error) {
    throw new TransportError("invalid-url", "URL is malformed", { cause: error });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TransportError("invalid-url", "URL must use HTTP or HTTPS");
  }
  if (url.username || url.password) {
    throw new TransportError("invalid-url", "URLs with embedded credentials are not allowed");
  }
  return url;
}

export function displayUrl(input: string | URL): string {
  const url = parseHttpUrl(input);
  url.search = "";
  url.hash = "";
  return url.toString();
}

export const defaultHostResolver: HostResolver = async (hostname) => {
  const normalized = unbracket(hostname);
  const literalFamily = isIP(normalized);
  if (literalFamily === 4 || literalFamily === 6) {
    return [{ address: normalized, family: literalFamily }];
  }
  const addresses: LookupAddress[] = await dnsLookup(normalized, {
    all: true,
    verbatim: true,
  });
  return addresses.map(({ address, family }) => ({
    address,
    family: family === 6 ? 6 : 4,
  }));
};

function normalizeHeaders(headers: IncomingHttpHeaders): Readonly<Record<string, string>> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === "string") normalized[name.toLowerCase()] = value;
    else if (Array.isArray(value)) normalized[name.toLowerCase()] = value.join(", ");
    else if (typeof value === "number") normalized[name.toLowerCase()] = String(value);
  }
  return Object.freeze(normalized);
}

export const defaultRequestBackend: RequestBackend = (input) =>
  new Promise((resolve, reject) => {
    const request = input.url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(
      input.url,
      {
        method: input.method,
        headers: input.headers,
        signal: input.signal,
        // Never share a pooled socket whose connection address was approved by
        // another request for the same URL origin.
        agent: false,
        lookup: (_hostname, options, callback) => {
          if (options.all) {
            callback(null, [input.address]);
            return;
          }
          callback(null, input.address.address, input.address.family);
        },
      },
      (response) => {
        resolve({
          status: response.statusCode ?? 0,
          headers: normalizeHeaders(response.headers),
          body: response,
          cancel() {
            response.destroy();
          },
        });
      },
    );
    req.once("error", reject);
    if (input.body && input.body.byteLength > 0) req.write(input.body);
    req.end();
  });

function createDeadline(parent: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const abortFromParent = () => controller.abort(parent?.reason);
  if (parent?.aborted) abortFromParent();
  else parent?.addEventListener("abort", abortFromParent, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("request timeout"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    get timedOut() {
      return timedOut;
    },
    dispose() {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abortFromParent);
    },
  };
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason ?? new Error("aborted");
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function resolveApprovedAddress(
  url: URL,
  resolver: HostResolver,
  signal: AbortSignal,
): Promise<ResolvedAddress> {
  let addresses: readonly ResolvedAddress[];
  try {
    addresses = await abortable(resolver(url.hostname), signal);
  } catch (error) {
    throw new TransportError("dns", "Unable to resolve destination", { cause: error });
  }
  if (addresses.length === 0) {
    throw new TransportError("dns", "Destination resolved to no addresses");
  }
  if (addresses.some(({ address }) => !isPublicIpAddress(address))) {
    throw new TransportError(
      "blocked-address",
      "Destination resolves to a non-public address",
    );
  }
  const selected = addresses[0];
  if (!selected || (selected.family !== 4 && selected.family !== 6)) {
    throw new TransportError("dns", "Destination returned an invalid address");
  }
  if (isIP(unbracket(selected.address)) !== selected.family) {
    throw new TransportError("dns", "Destination returned an invalid address family");
  }
  return selected;
}

function parseContentLength(headers: Readonly<Record<string, string>>): number | undefined {
  const value = headers["content-length"];
  if (!value || !/^\d+$/.test(value.trim())) return undefined;
  const length = Number(value);
  return Number.isSafeInteger(length) ? length : undefined;
}

async function collectBoundedBody(
  response: OpenResponse,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const declared = parseContentLength(response.headers);
  if (declared !== undefined && declared > maxBytes) {
    response.cancel();
    throw new TransportError(
      "response-too-large",
      `Response exceeds the ${maxBytes} byte limit`,
    );
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  const iterator = response.body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await abortable(iterator.next(), signal);
      if (next.done) break;
      const rawChunk = next.value;
      const chunk = rawChunk instanceof Uint8Array ? rawChunk : new Uint8Array(rawChunk);
      total += chunk.byteLength;
      if (total > maxBytes) {
        response.cancel();
        throw new TransportError(
          "response-too-large",
          `Response exceeds the ${maxBytes} byte limit`,
        );
      }
      chunks.push(chunk);
    }
  } catch (error) {
    response.cancel();
    throw error;
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function redirectTarget(current: URL, location: string): URL {
  let next: URL;
  try {
    next = parseHttpUrl(new URL(location, current));
  } catch (error) {
    if (error instanceof TransportError) throw error;
    throw new TransportError("redirect", "Redirect location is malformed", {
      cause: error,
    });
  }
  if (current.protocol === "https:" && next.protocol === "http:") {
    throw new TransportError("redirect", "HTTPS-to-HTTP redirect is not allowed");
  }
  return next;
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function redirectedRequest(
  status: number,
  method: string,
  headers: Readonly<Record<string, string>>,
  body: Uint8Array | undefined,
  current: URL,
  next: URL,
) {
  let nextMethod = method;
  let nextBody = body;
  const nextHeaders: Record<string, string> = { ...headers };
  if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
    nextMethod = "GET";
    nextBody = undefined;
    delete nextHeaders["content-type"];
    delete nextHeaders["content-length"];
  }
  if (current.origin !== next.origin) {
    delete nextHeaders.authorization;
    delete nextHeaders["proxy-authorization"];
    delete nextHeaders.cookie;
  }
  return { method: nextMethod, headers: nextHeaders, body: nextBody };
}

export async function boundedHttpRequest(
  input: BoundedRequestInput,
  dependencies: TransportDependencies = {},
): Promise<BoundedResponse> {
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) {
    throw new TransportError("response-too-large", "Response byte limit is invalid");
  }
  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
    throw new TransportError("timeout", "Request timeout is invalid");
  }
  const maxRedirects = input.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  if (!Number.isSafeInteger(maxRedirects) || maxRedirects < 0) {
    throw new TransportError("redirect", "Redirect limit is invalid");
  }

  const requestedUrl = parseHttpUrl(input.url);
  let currentUrl = requestedUrl;
  let method = (input.method ?? "GET").toUpperCase();
  let headers: Readonly<Record<string, string>> = Object.fromEntries(
    Object.entries(input.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
  let body =
    typeof input.body === "string"
      ? new TextEncoder().encode(input.body)
      : input.body;
  const resolver = dependencies.resolveHost ?? defaultHostResolver;
  const backend = dependencies.openRequest ?? defaultRequestBackend;
  const deadline = createDeadline(input.signal, input.timeoutMs);

  try {
    for (let redirects = 0; ; redirects += 1) {
      const address = await resolveApprovedAddress(currentUrl, resolver, deadline.signal);
      const response = await abortable(
        backend({
          url: currentUrl,
          method,
          headers,
          body,
          signal: deadline.signal,
          address,
        }),
        deadline.signal,
      );

      if (isRedirect(response.status) && response.headers.location) {
        // Redirect bodies are never consumed. Close first so every rejection
        // path (limit, malformed target, credentials, downgrade) releases it.
        response.cancel();
        if (redirects >= maxRedirects) {
          throw new TransportError("redirect", "Redirect limit exceeded");
        }
        const nextUrl = redirectTarget(currentUrl, response.headers.location);
        const redirected = redirectedRequest(
          response.status,
          method,
          headers,
          body,
          currentUrl,
          nextUrl,
        );
        currentUrl = nextUrl;
        method = redirected.method;
        headers = redirected.headers;
        body = redirected.body;
        continue;
      }

      const responseBody =
        input.discardNonSuccessfulBody &&
        (response.status < 200 || response.status >= 300)
          ? (response.cancel(), new Uint8Array())
          : await collectBoundedBody(response, input.maxBytes, deadline.signal);
      return {
        requestedUrl,
        finalUrl: currentUrl,
        status: response.status,
        headers: response.headers,
        body: responseBody,
        redirects,
      };
    }
  } catch (error) {
    if (deadline.timedOut) {
      throw new TransportError("timeout", "Request timed out", { cause: error });
    }
    if (input.signal?.aborted) {
      throw new TransportError("cancelled", "Request was cancelled", { cause: error });
    }
    if (error instanceof TransportError) throw error;
    throw new TransportError("network", "Network request failed", { cause: error });
  } finally {
    deadline.dispose();
  }
}
