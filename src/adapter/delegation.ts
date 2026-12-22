import { randomBytes, timingSafeEqual } from "node:crypto";
import { handlePiAdapterRequest } from "./planes.ts";
import {
  ADAPTER_CONTRACT,
  AGGREGATE_HEALTH_PATH,
  DEFAULT_PULSE_URL,
  REQUIRED_CAPABILITIES,
  type AdapterOptions,
  type CapabilityName,
  type FetchLike,
} from "./types.ts";
import { parseLoopbackUrl } from "./upstream-pulse.ts";

export const DEFAULT_PROBE_TIMEOUT_MS = 1000;
export const DEFAULT_PROBE_TTL_MS = 60_000;
export const DEFAULT_DELEGATE_TIMEOUT_MS = 5000;
const LOCAL_ORIGIN = "http://pios.invalid";

export interface PiAdapterClientOptions extends AdapterOptions {
  // Upstream base URL probed for a native /hooks/pi/health; defaults to pulseUrl or the upstream Pulse default.
  upstreamUrl?: string;
  // False disables probing and delegation entirely.
  delegate?: boolean;
  probeTimeoutMs?: number;
  probeTtlMs?: number;
  delegateTimeoutMs?: number;
}

// Request accepted by the client; bodies are strings so they can be replayed locally.
export interface ClientRequestInit {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

// Outcome of evaluating an upstream health payload.
export interface ParityResult {
  delegate: boolean;
  reason: string;
  missing: CapabilityName[];
}

// Where a request was served.
export type ServedBy = "upstream" | "local";

// In-process adapter client with parity-gated upstream delegation.
export interface PiAdapterClient {
  request(path: string, init?: ClientRequestInit): Promise<Response>;
  mode(): Promise<ServedBy>;
  probe(): Promise<ParityResult>;
  lastServedBy(): ServedBy | null;
}

export function evaluateParity(payload: unknown): ParityResult {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return {
      delegate: false,
      reason: "upstream health is not a JSON object",
      missing: [...REQUIRED_CAPABILITIES],
    };
  const p = payload as {
    ok?: unknown;
    contract?: unknown;
    capabilities?: unknown;
  };
  if (p.ok !== true)
    return {
      delegate: false,
      reason: "upstream health is not ok",
      missing: [...REQUIRED_CAPABILITIES],
    };
  if (p.contract !== ADAPTER_CONTRACT)
    return {
      delegate: false,
      reason: `upstream contract ${String(p.contract)} does not match ${ADAPTER_CONTRACT}`,
      missing: [...REQUIRED_CAPABILITIES],
    };
  const caps =
    p.capabilities &&
    typeof p.capabilities === "object" &&
    !Array.isArray(p.capabilities)
      ? (p.capabilities as Record<string, unknown>)
      : {};
  const missing = REQUIRED_CAPABILITIES.filter((c) => caps[c] !== true);
  if (missing.length)
    return {
      delegate: false,
      reason: `upstream lacks capabilities: ${missing.join(", ")}`,
      missing,
    };
  return {
    delegate: true,
    reason: "upstream advertises full capability parity",
    missing: [],
  };
}

// Paths whose upstream answer must carry an allow or block decision.
const DECISION_PATHS = new Set(["/hooks/pi-pre-tool", "/hooks/pi-settle"]);

// True when an upstream body is a JSON object and decision routes carry a valid decision.
export function upstreamBodyValid(path: string, text: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return false;
  if (!DECISION_PATHS.has(path.split("?")[0]!)) return true;
  const decision = (parsed as { decision?: unknown }).decision;
  return decision === "allow" || decision === "block";
}

// Creates the client; it opens no listening sockets.
export function createPiAdapterClient(
  opts: PiAdapterClientOptions,
): PiAdapterClient {
  const delegateEnabled = opts.delegate !== false;
  const upstream = delegateEnabled
    ? parseLoopbackUrl(opts.upstreamUrl ?? opts.pulseUrl ?? DEFAULT_PULSE_URL)
        .origin
    : null;
  const doFetch: FetchLike =
    opts.fetchImpl ?? ((input, init) => fetch(input, init));
  const probeTimeoutMs = opts.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probeTtlMs = opts.probeTtlMs ?? DEFAULT_PROBE_TTL_MS;
  const delegateTimeoutMs =
    opts.delegateTimeoutMs ?? DEFAULT_DELEGATE_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  let cached: { at: number; result: Promise<ParityResult> } | null = null;
  let servedBy: ServedBy | null = null;

  const runProbe = async (): Promise<ParityResult> => {
    if (!upstream)
      return {
        delegate: false,
        reason: "delegation disabled",
        missing: [...REQUIRED_CAPABILITIES],
      };
    try {
      const res = await doFetch(`${upstream}${AGGREGATE_HEALTH_PATH}`, {
        signal: AbortSignal.timeout(probeTimeoutMs),
      });
      if (res.status !== 200) {
        await res.body?.cancel();
        return {
          delegate: false,
          reason: `upstream health answered HTTP ${res.status}`,
          missing: [...REQUIRED_CAPABILITIES],
        };
      }
      let payload: unknown;
      try {
        payload = await res.json();
      } catch {
        return {
          delegate: false,
          reason: "upstream health is not JSON",
          missing: [...REQUIRED_CAPABILITIES],
        };
      }
      return evaluateParity(payload);
    } catch (err) {
      return {
        delegate: false,
        reason: `upstream unreachable: ${err instanceof Error ? err.message : String(err)}`,
        missing: [...REQUIRED_CAPABILITIES],
      };
    }
  };

  const probe = (): Promise<ParityResult> => {
    if (!cached || now() - cached.at > probeTtlMs)
      cached = { at: now(), result: runProbe() };
    return cached.result;
  };

  const local = (path: string, init: ClientRequestInit): Promise<Response> => {
    servedBy = "local";
    return handlePiAdapterRequest(
      new Request(`${LOCAL_ORIGIN}${path}`, {
        method: init.method ?? "GET",
        headers: init.headers,
        body: init.body,
      }),
      opts,
    );
  };

  return {
    probe,
    lastServedBy: () => servedBy,
    async mode() {
      return (await probe()).delegate ? "upstream" : "local";
    },
    async request(path, init = {}) {
      if (!path.startsWith("/hooks/pi"))
        throw new Error(`not a Pi adapter path: ${path}`);
      const parity = await probe();
      if (!parity.delegate || !upstream) return local(path, init);
      try {
        const res = await doFetch(`${upstream}${path}`, {
          method: init.method ?? "GET",
          headers: init.headers,
          body: init.body,
          signal: AbortSignal.timeout(delegateTimeoutMs),
        });
        if (res.status >= 500) {
          await res.body?.cancel();
          cached = null;
          return local(path, init);
        }
        const text = await res.text();
        if (!upstreamBodyValid(path, text)) {
          cached = null;
          return local(path, init);
        }
        servedBy = "upstream";
        return new Response(text, {
          status: res.status,
          headers: {
            "content-type": "application/json",
            "cache-control": "no-store",
          },
        });
      } catch {
        cached = null;
        return local(path, init);
      }
    },
  };
}

// Running optional loopback listener.
export interface LoopbackServer {
  url: string;
  hostname: "127.0.0.1";
  port: number;
  token: string;
  stop(): Promise<void>;
}

// Constant-time Bearer token check.
function bearerMatches(header: string | null, token: string): boolean {
  if (!header || !header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice("Bearer ".length).trim(), "utf8");
  const want = Buffer.from(token, "utf8");
  return given.length === want.length && timingSafeEqual(given, want);
}

// Starts the optional listener on 127.0.0.1 guarded by a per-process random Bearer token.
export function startLoopbackServer(
  opts: AdapterOptions & { port?: number },
): LoopbackServer {
  const token = randomBytes(32).toString("hex");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port ?? 0,
    fetch(req) {
      if (!bearerMatches(req.headers.get("authorization"), token)) {
        return Response.json(
          { ok: false, error: "unauthorized" },
          { status: 401, headers: { "www-authenticate": "Bearer" } },
        );
      }
      return handlePiAdapterRequest(req, opts);
    },
  });
  const port = server.port;
  if (typeof port !== "number") {
    void server.stop(true);
    throw new Error("loopback server did not bind a TCP port");
  }
  return {
    url: `http://127.0.0.1:${port}`,
    hostname: "127.0.0.1",
    port,
    token,
    stop: () => server.stop(true),
  };
}
