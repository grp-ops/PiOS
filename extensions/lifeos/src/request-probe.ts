import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { isAbsolute } from "node:path";

const sha = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

// Removes movable cache markers from message blocks and top-level tools.
function withoutCacheMarkers(value: unknown, atBlock = false): unknown {
  if (Array.isArray(value))
    return value.map((item) => withoutCacheMarkers(item, atBlock));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "cache_control" || !atBlock)
        .map(([key, item]) => [
          key,
          withoutCacheMarkers(item, key === "content"),
        ]),
    );
  }
  return value;
}

function meaningful(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some(meaningful);
  if (value && typeof value === "object") {
    const block = value as Record<string, unknown>;
    if (typeof block.text === "string") return meaningful(block.text);
    if ("content" in block) return meaningful(block.content);
    return Object.keys(block).length > 0;
  }
  return false;
}

export type RequestFingerprint = {
  type: "request";
  system: string | null;
  firstUser: string | null;
  eagerTools: string | null;
  eagerToolCount: number | null;
  history: string[] | null;
};

export function fingerprintRequest(payload: unknown): RequestFingerprint {
  const p = payload as Record<string, unknown> | null;
  const messages = Array.isArray(p?.messages)
    ? p.messages
    : Array.isArray(p?.input)
      ? p.input
      : null;
  const system =
    p?.system ??
    p?.instructions ??
    messages?.find(
      (m: { role?: string }) => m?.role === "system" || m?.role === "developer",
    );
  const firstUser = messages?.find(
    (m: { role?: string }) => m?.role === "user",
  );
  const tools = Array.isArray(p?.tools) ? p.tools : null;
  const eager = tools?.filter(
    (t: { defer_loading?: boolean }) => !t?.defer_loading,
  );
  return {
    type: "request",
    system: meaningful(system) ? sha(withoutCacheMarkers(system, true)) : null,
    firstUser:
      firstUser && meaningful(firstUser.content)
        ? sha(withoutCacheMarkers(firstUser, true))
        : null,
    eagerTools: eager?.length ? sha(withoutCacheMarkers(eager, true)) : null,
    eagerToolCount: eager?.length ?? null,
    history: messages?.length
      ? messages.map((m: unknown) => sha(withoutCacheMarkers(m, true)))
      : null,
  };
}

export type UsageFingerprint = {
  type: "usage";
  cacheRead: number | null;
  cacheWrite: number | null;
};

export function fingerprintUsage(usage: unknown): UsageFingerprint {
  const u = usage as Record<string, unknown> | null;
  return {
    type: "usage",
    cacheRead: typeof u?.cacheRead === "number" ? u.cacheRead : null,
    cacheWrite: typeof u?.cacheWrite === "number" ? u.cacheWrite : null,
  };
}

export type ProbeRow = RequestFingerprint | UsageFingerprint;

export function report(rows: ProbeRow[]): { ok: boolean; text: string } {
  const requests = rows.filter(
    (r): r is RequestFingerprint => r.type === "request",
  );
  const usage = rows.filter((r): r is UsageFingerprint => r.type === "usage");
  if (requests.length < 2)
    return {
      ok: false,
      text: `INCONCLUSIVE: ${requests.length} provider request(s); need at least two.`,
    };
  if (
    requests.some(
      (r) => !r.system || !r.firstUser || !r.eagerTools || !r.history?.length,
    )
  )
    return {
      ok: false,
      text: "INCONCLUSIVE: provider did not expose a nonempty system prompt, first user message, history, and eager tools on every request.",
    };
  const head = requests[0]!;
  const comparisons: Array<[string, keyof RequestFingerprint]> = [
    ["initial prompt", "system"],
    ["first user message", "firstUser"],
    ["eager tools", "eagerTools"],
  ];
  const drift = comparisons
    .filter(([, key]) => requests.some((r) => r[key] !== head[key]))
    .map(([label]) => label);
  for (let i = 1; i < requests.length; i++) {
    const previous = requests[i - 1]!.history!;
    const current = requests[i]!.history!;
    if (
      current.length < previous.length ||
      previous.some((hash, j) => current[j] !== hash)
    ) {
      drift.push("conversation history");
      break;
    }
  }
  const cache =
    usage.length === requests.length &&
    usage.every((r) => r.cacheRead !== null && r.cacheWrite !== null)
      ? `cache read/write: ${usage.map((r) => `${r.cacheRead}/${r.cacheWrite}`).join(", ")}`
      : "cache usage: unavailable (not counted as a hit)";
  return {
    ok: drift.length === 0,
    text: `${drift.length ? "DRIFT: " + drift.join(", ") : "PASS: initial prompt, first user message, eager tools and conversation history stable"} across ${requests.length} requests; ${cache}.`,
  };
}

export function openProbe(path: string): {
  record(row: ProbeRow): void;
  close(): void;
} {
  if (!isAbsolute(path)) throw new Error("Probe path must be absolute");
  const fd = openSync(path, "wx", 0o600);
  return {
    record: (row) => writeSync(fd, `${JSON.stringify(row)}\n`),
    close: () => closeSync(fd),
  };
}

export function readProbe(path: string): ProbeRow[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ProbeRow);
}
