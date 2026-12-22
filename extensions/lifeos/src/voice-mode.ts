import { resolvePulseBase } from "./portable.ts";

export type VoiceAction = "toggle" | "on" | "off" | "status";

/** Pi asks the loopback LifeOS voice owner to change or read its session state. */
export async function piVoiceMode(
  sessionId: string,
  action: VoiceAction,
  fetcher: (url: URL, init?: RequestInit) => Promise<Response> = fetch,
  base: string = resolvePulseBase(),
): Promise<boolean> {
  const url = new URL("/hooks/pi-voice", base);
  if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("voice mode requires a loopback Pulse server");
  }
  const response = await fetcher(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, action }),
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error(`voice mode unavailable (${response.status})`);
  const data = (await response.json()) as { on?: unknown };
  if (typeof data.on !== "boolean") throw new Error("voice mode returned no state");
  return data.on;
}

export function parseVoiceAction(input: string): VoiceAction | null {
  const action = input.trim() || "toggle";
  return action === "toggle" || action === "on" || action === "off" || action === "status" ? action : null;
}
