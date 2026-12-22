/** Async loopback cache fetching RichFormat band, agents line, and workflow cards from Pulse. */

import type { BandState } from "./renderer/banner";
import type { RichRenderOptions } from "./render";

const DEFAULT_PULSE_URL = "http://127.0.0.1:31337";
const FETCH_TIMEOUT_MS = 400;
const MAX_CARDS = 64;

export interface RichSessionSnapshot {
  band: BandState | null;
  agents: string | null;
  surface: RichRenderOptions["surface"];
  fetchedAt: number;
}

export class RichPulseCache {
  private readonly pulseUrl: string;
  private readonly snapshots = new Map<string, RichSessionSnapshot>();
  private readonly cards = new Map<string, readonly string[]>();

  constructor(pulseUrl = process.env.LIFEOS_PULSE_URL?.trim() || DEFAULT_PULSE_URL) {
    this.pulseUrl = pulseUrl.replace(/\/+$/, "");
  }

  /** Synchronous, 0ms read used inside pi.registerMarkdownTransformer. */
  getSnapshot(sessionId: string | undefined): RichSessionSnapshot | null {
    if (!sessionId) return null;
    return this.snapshots.get(sessionId) ?? null;
  }

  /** Synchronous, 0ms lookup of cached workflow cards at the requested width. */
  getCardsForWidth(columns: number): Map<string, readonly string[]> | undefined {
    const suffix = `@${Math.floor(columns)}`;
    const out = new Map<string, readonly string[]>();
    for (const [key, lines] of this.cards) {
      if (key.endsWith(suffix)) {
        out.set(key.slice(0, -suffix.length), lines);
      }
    }
    return out.size > 0 ? out : undefined;
  }

  /** Non-blocking refresh of band and agents state for a session. Fails open silently. */
  async refreshState(sessionId: string | undefined): Promise<void> {
    if (!sessionId) return;
    try {
      const url = `${this.pulseUrl}/hooks/pi-richformat/state?sessionId=${encodeURIComponent(sessionId)}`;
      const resp = await fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!resp.ok) return;
      const body = (await resp.json()) as {
        band?: { slug?: unknown; progress?: unknown } | null;
        agents?: unknown;
        surface?: Record<string, unknown>;
      };
      const band =
        body.band && typeof body.band.slug === "string" && typeof body.band.progress === "string"
          ? { slug: body.band.slug, progress: body.band.progress }
          : null;
      const agents = typeof body.agents === "string" && body.agents.trim() !== "" ? body.agents : null;
      const surface = body.surface && typeof body.surface === "object" ? {
        memory: typeof body.surface.memory === "string" && body.surface.memory.startsWith("🧠") ? body.surface.memory : undefined,
        health: typeof body.surface.health === "string" && body.surface.health.startsWith("🩺") ? body.surface.health : undefined,
        system: typeof body.surface.system === "string" && body.surface.system.startsWith("⚙️ SYSTEM:") ? body.surface.system : undefined,
      } : undefined;
      this.snapshots.set(sessionId, { band, agents, surface, fetchedAt: Date.now() });
    } catch {
      // Fail open: offline local drawing still works without Pulse.
    }
  }

  /** Non-blocking prefetch of workflow cards for a set of run IDs at a given width. */
  async refreshWorkflowCards(
    sessionId: string | undefined,
    runIds: readonly string[],
    columns: number,
  ): Promise<void> {
    if (!sessionId || runIds.length === 0) return;
    const width = Math.floor(columns);
    const missing = runIds.filter((id) => !this.cards.has(`${id}@${width}`));
    if (missing.length === 0) return;
    try {
      const resp = await fetch(`${this.pulseUrl}/hooks/pi-richformat/workflow-cards`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, runIds: missing, columns: width }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!resp.ok) return;
      const body = (await resp.json()) as { cards?: Record<string, unknown> };
      if (!body.cards || typeof body.cards !== "object") return;
      for (const [runId, rawLines] of Object.entries(body.cards)) {
        if (Array.isArray(rawLines) && rawLines.every((l) => typeof l === "string") && rawLines.length > 0) {
          const key = `${runId}@${width}`;
          this.cards.delete(key);
          this.cards.set(key, rawLines);
          while (this.cards.size > MAX_CARDS) {
            const oldest = this.cards.keys().next().value;
            if (oldest === undefined) break;
            this.cards.delete(oldest);
          }
        }
      }
    } catch {
      // Fail open: workflow fence stays as plain text.
    }
  }

  /** Syncs the session's function-hooks RichFormat drawing stamp with Pulse. Fails open silently. */
  async syncStamp(sessionId: string | undefined, active: boolean): Promise<void> {
    if (!sessionId) return;
    try {
      await fetch(`${this.pulseUrl}/hooks/pi-richformat/stamp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, active }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      // Fail open: offline drawing stays local and hooks fall back cleanly.
    }
  }
}
