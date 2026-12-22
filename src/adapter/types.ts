// Adapter contract version shared by health payloads and delegation parity checks.
export const ADAPTER_CONTRACT = 1;

// Package version reported by every health endpoint.
export const ADAPTER_VERSION = "0.1.0";

// Default upstream Pulse base URL (upstream PULSE_PORT default).
export const DEFAULT_PULSE_URL = "http://127.0.0.1:31337";

// Every capability the adapter provides; delegation requires upstream parity on all of them.
export const CAPABILITY_NAMES = [
  "events",
  "context",
  "prompt",
  "preTool",
  "postTool",
  "settle",
  "richFormat",
  "status",
  "voice",
  "secretValueShapes",
  "bashGuards",
  "piAgentEgress",
  "hookSkipList",
] as const;

export type CapabilityName = (typeof CAPABILITY_NAMES)[number];

// Capability map advertised by a health payload.
export type PiCapabilities = Record<CapabilityName, boolean>;

// Capabilities an upstream /hooks/pi/health must advertise before any plane is delegated.
export const REQUIRED_CAPABILITIES: readonly CapabilityName[] =
  CAPABILITY_NAMES;

// Plane names served under /hooks/pi-<plane>/health.
export const PLANE_NAMES = [
  "events",
  "context",
  "prompt",
  "pre-tool",
  "post-tool",
  "settle",
  "richformat",
  "status",
  "voice",
] as const;

export type PlaneName = (typeof PLANE_NAMES)[number];

// One functional route served by the adapter.
export interface PiRoute {
  id: string;
  method: "GET" | "POST";
  path: string;
  plane: PlaneName;
}

// The eleven functional Pi routes (health endpoints are listed separately).
export const PI_ROUTES = [
  { id: "events", method: "POST", path: "/hooks/pi-events", plane: "events" },
  {
    id: "context",
    method: "POST",
    path: "/hooks/pi-context",
    plane: "context",
  },
  { id: "prompt", method: "POST", path: "/hooks/pi-prompt", plane: "prompt" },
  {
    id: "preTool",
    method: "POST",
    path: "/hooks/pi-pre-tool",
    plane: "pre-tool",
  },
  {
    id: "postTool",
    method: "POST",
    path: "/hooks/pi-post-tool",
    plane: "post-tool",
  },
  { id: "settle", method: "POST", path: "/hooks/pi-settle", plane: "settle" },
  {
    id: "richformatState",
    method: "GET",
    path: "/hooks/pi-richformat/state",
    plane: "richformat",
  },
  {
    id: "richformatWorkflowCards",
    method: "POST",
    path: "/hooks/pi-richformat/workflow-cards",
    plane: "richformat",
  },
  {
    id: "richformatStamp",
    method: "POST",
    path: "/hooks/pi-richformat/stamp",
    plane: "richformat",
  },
  {
    id: "statusSnapshot",
    method: "GET",
    path: "/hooks/pi-status/snapshot",
    plane: "status",
  },
  { id: "voice", method: "POST", path: "/hooks/pi-voice", plane: "voice" },
] as const satisfies readonly PiRoute[];

export type PiRouteId = (typeof PI_ROUTES)[number]["id"];

// Aggregate health endpoint.
export const AGGREGATE_HEALTH_PATH = "/hooks/pi/health";

// Aggregate and per-plane health endpoints.
export const PI_HEALTH_ROUTES: readonly string[] = [
  AGGREGATE_HEALTH_PATH,
  ...PLANE_NAMES.map((p) => `/hooks/pi-${p}/health`),
];

// Allow or block verdict shared by guards.
export type Decision = "allow" | "block";

// Outcome of a single guard evaluation.
export interface GuardVerdict {
  decision: Decision;
  reason?: string;
  guard?: string;
}

// Minimal fetch signature the adapter calls.
export type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

// Optional voice sink the host wires in; absent means voice is a silent no-op.
export type VoiceSink = (
  text: string,
  opts: { sessionId: string; voiceId?: string },
) => Promise<void>;

// Options accepted by handlePiAdapterRequest and the client.
export interface AdapterOptions {
  // Upstream LifeOS install root, read only (normally ~/.claude).
  claudeDir: string;
  // piOS state directory; defaults to piosStateDir(agentDir).
  stateDir?: string;
  // Pi agent directory; defaults to PI_CODING_AGENT_DIR or ~/.pi/agent.
  agentDir?: string;
  // Working directory treated as a trusted instruction root.
  cwd?: string;
  // Upstream Pulse base URL for skill-guard and agent-guard reuse; loopback only; unset means local guards only.
  pulseUrl?: string;
  // Fetch implementation used for upstream Pulse calls.
  fetchImpl?: FetchLike;
  // Timeout for upstream Pulse calls in milliseconds.
  pulseTimeoutMs?: number;
  // Timeout for HookBridge subprocess calls in milliseconds.
  bridgeTimeoutMs?: number;
  // Optional voice sink.
  voice?: VoiceSink;
  // Timeout for the voice sink in milliseconds.
  voiceTimeoutMs?: number;
  // Clock override for tests.
  now?: () => number;
}

// Error body returned by every route on failure.
export interface ErrorBody {
  ok: false;
  error: string;
}

// One observability event accepted by POST /hooks/pi-events.
export interface PiEvent {
  type: string;
  sessionId?: string;
  ts?: number;
  data?: Record<string, unknown>;
}

// POST /hooks/pi-events request.
export interface EventsRequest {
  events: PiEvent[];
}

// POST /hooks/pi-events response.
export interface EventsResponse {
  ok: true;
  appended: number;
}

// POST /hooks/pi-context request.
export interface ContextRequest {
  sessionId?: string;
  cwd?: string;
}

// One context block read from the upstream install.
export interface ContextBlock {
  text: string;
  source: string;
  present: boolean;
  truncated: boolean;
}

// Names of the context blocks.
export type ContextBlockName =
  | "constitution"
  | "securityProtocol"
  | "principalIdentity"
  | "daIdentity"
  | "preferences";

// POST /hooks/pi-context response.
export interface ContextResponse {
  ok: true;
  blocks: Record<ContextBlockName, ContextBlock>;
}

// POST /hooks/pi-prompt request.
export interface PromptRequest {
  sessionId: string;
  prompt: string;
  cwd?: string;
}

// POST /hooks/pi-prompt response.
export interface PromptResponse {
  ok: true;
  entries: string[];
  secretShapes: string[];
}

// POST /hooks/pi-pre-tool request.
export interface PreToolRequest {
  sessionId?: string;
  toolName: string;
  input: Record<string, unknown>;
  cwd?: string;
}

// POST /hooks/pi-pre-tool response.
export interface PreToolResponse {
  ok: boolean;
  decision: Decision;
  reason?: string;
  guard?: string;
  input?: Record<string, unknown>;
  notices: string[];
}

// One tool result row accepted by POST /hooks/pi-post-tool.
export interface PostToolRecord {
  sessionId?: string;
  toolName: string;
  isError?: boolean;
  durationMs?: number;
  output?: string;
}

// POST /hooks/pi-post-tool response.
export interface PostToolResponse {
  ok: true;
  feedback: string[];
}

// POST /hooks/pi-settle request.
export interface SettleRequest {
  sessionId: string;
  answer?: string;
}

// POST /hooks/pi-settle response.
export interface SettleResponse {
  ok: boolean;
  decision: Decision;
  reason?: string;
  totalMs: number;
}

// Stamp persisted by POST /hooks/pi-richformat/stamp.
export interface RichFormatStamp {
  sessionId: string;
  mark: string;
  columns?: number;
  ts: number;
}

// GET /hooks/pi-richformat/state response.
export interface RichFormatStateResponse {
  ok: true;
  sessionId: string;
  stamp: RichFormatStamp | null;
}

// POST /hooks/pi-richformat/workflow-cards request.
export interface WorkflowCardsRequest {
  sessionId: string;
  runIds: string[];
  columns: number;
}

// One rendered workflow card.
export interface WorkflowCard {
  runId: string;
  lines: string[];
}

// POST /hooks/pi-richformat/workflow-cards response.
export interface WorkflowCardsResponse {
  ok: true;
  cards: WorkflowCard[];
  degraded?: string;
}

// GET /hooks/pi-status/snapshot response.
export interface StatusSnapshotResponse {
  ok: true;
  sessionId: string;
  adapter: { version: string; contract: number; inProcess: true };
  upstream: { constitution: boolean; settings: boolean; hookBridge: boolean };
  secretShapes: { ok: boolean; count: number };
  band: Record<string, unknown> | null;
  bandError?: string;
}

// POST /hooks/pi-voice request.
export interface VoiceRequest {
  sessionId: string;
  text: string;
  voiceId?: string;
}

// POST /hooks/pi-voice response.
export interface VoiceResponse {
  ok: true;
  spoken: boolean;
  reason?: string;
}

// GET /hooks/pi-<plane>/health response.
export interface PlaneHealth {
  ok: boolean;
  plane: PlaneName;
  version: string;
  contract: number;
  error?: string;
}

// GET /hooks/pi/health response.
export interface AdapterHealth {
  ok: boolean;
  adapter: "pios";
  version: string;
  contract: number;
  inProcess: boolean;
  capabilities: PiCapabilities;
  routes: string[];
  errors: string[];
}
