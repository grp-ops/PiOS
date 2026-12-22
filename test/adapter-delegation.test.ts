import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CAPABILITY_NAMES, REQUIRED_CAPABILITIES, createPiAdapterClient, evaluateParity, type AdapterOptions, type FetchLike } from "../src/adapter/index.ts";
import { makeClaudeFixture, type Fixture } from "./helpers/claude-fixture.ts";

let fx: Fixture;
let base: AdapterOptions;

beforeAll(() => {
  fx = makeClaudeFixture();
  base = { claudeDir: fx.claudeDir, agentDir: fx.agentDir, cwd: fx.cwd, pulseUrl: "http://127.0.0.1:31337" };
});

afterAll(() => fx.cleanup());

// Full capability map with optional overrides.
function caps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...Object.fromEntries(CAPABILITY_NAMES.map((c) => [c, true])), ...overrides };
}

// Upstream stub: health payload plus a recorder for delegated plane calls.
function upstream(health: unknown, plane: () => Promise<Response> = async () => Response.json({ ok: true, decision: "allow", servedBy: "upstream", notices: [] })): { fetchImpl: FetchLike; planeCalls: string[]; probes: number } {
  const state = { planeCalls: [] as string[], probes: 0 };
  const fetchImpl: FetchLike = async (input) => {
    const path = new URL(input).pathname;
    if (path === "/hooks/pi/health") {
      state.probes++;
      if (health instanceof Response) return health.clone();
      return Response.json(health);
    }
    state.planeCalls.push(path);
    return plane();
  };
  return {
    fetchImpl,
    get planeCalls() {
      return state.planeCalls;
    },
    get probes() {
      return state.probes;
    },
  };
}

const destructive = { method: "POST" as const, headers: { "content-type": "application/json" }, body: JSON.stringify({ toolName: "bash", input: { command: "rm -rf /" } }) };

describe("evaluateParity (ISC-18)", () => {
  test("requires ok, matching contract, and every capability strictly true", () => {
    expect(REQUIRED_CAPABILITIES.length).toBe(13);
    expect(evaluateParity({ ok: true, contract: 1, capabilities: caps() }).delegate).toBe(true);
    expect(evaluateParity({ ok: true, contract: 1, capabilities: caps({ bashGuards: false }) })).toMatchObject({ delegate: false, missing: ["bashGuards"] });
    expect(evaluateParity({ ok: true, contract: 1, capabilities: caps({ secretValueShapes: "true" }) }).delegate).toBe(false);
    const partial = Object.fromEntries(CAPABILITY_NAMES.slice(0, 9).map((c) => [c, true]));
    expect(evaluateParity({ ok: true, contract: 1, capabilities: partial })).toMatchObject({ delegate: false, missing: ["secretValueShapes", "bashGuards", "piAgentEgress", "hookSkipList"] });
    expect(evaluateParity({ ok: true, contract: 2, capabilities: caps() }).delegate).toBe(false);
    expect(evaluateParity({ ok: false, contract: 1, capabilities: caps() }).delegate).toBe(false);
    expect(evaluateParity(null).delegate).toBe(false);
    expect(evaluateParity([]).delegate).toBe(false);
  });
});

describe("partial upstream keeps local fail closed guards (ISC-18)", () => {
  test("missing guard capabilities run every plane locally", async () => {
    const up = upstream({ ok: true, contract: 1, capabilities: caps({ bashGuards: false, piAgentEgress: false }) });
    const client = createPiAdapterClient({ ...base, fetchImpl: up.fetchImpl });
    expect(await client.mode()).toBe("local");
    const res = await client.request("/hooks/pi-pre-tool", destructive);
    expect(((await res.json()) as { decision: string }).decision).toBe("block");
    expect(client.lastServedBy()).toBe("local");
    expect(up.planeCalls).toEqual([]);
  });

  test("unreachable, 404, non-JSON, and mismatched-contract upstreams stay local", async () => {
    const variants: FetchLike[] = [
      async () => {
        throw new Error("connection refused");
      },
      async () => new Response("not found", { status: 404 }),
      async () => new Response("<html>", { status: 200 }),
      upstream({ ok: true, contract: 99, capabilities: caps() }).fetchImpl,
    ];
    for (const fetchImpl of variants) {
      const client = createPiAdapterClient({ ...base, fetchImpl });
      expect(await client.mode()).toBe("local");
      const res = await client.request("/hooks/pi-pre-tool", destructive);
      expect(((await res.json()) as { decision: string }).decision).toBe("block");
    }
  });

  test("delegate: false never probes", async () => {
    const up = upstream({ ok: true, contract: 1, capabilities: caps() });
    const client = createPiAdapterClient({ ...base, delegate: false, fetchImpl: up.fetchImpl });
    expect(await client.mode()).toBe("local");
    expect(up.probes).toBe(0);
  });
});

describe("full parity delegates (ISC-18)", () => {
  test("requests go upstream only when every capability is advertised", async () => {
    const up = upstream({ ok: true, contract: 1, capabilities: caps() });
    const client = createPiAdapterClient({ ...base, fetchImpl: up.fetchImpl });
    expect(await client.mode()).toBe("upstream");
    const res = await client.request("/hooks/pi-pre-tool", destructive);
    expect(((await res.json()) as { servedBy: string }).servedBy).toBe("upstream");
    expect(client.lastServedBy()).toBe("upstream");
    expect(up.planeCalls).toEqual(["/hooks/pi-pre-tool"]);
  });

  test("an upstream failure or malformed answer mid-delegation falls back to local guards", async () => {
    const planes: Array<() => Promise<Response>> = [
      async () => new Response("boom", { status: 503 }),
      async () => {
        throw new Error("reset");
      },
      async () => new Response("<html>", { status: 200 }),
      async () => Response.json({ ok: true, decision: "maybe" }),
      async () => Response.json([]),
    ];
    for (const plane of planes) {
      const up = upstream({ ok: true, contract: 1, capabilities: caps() }, plane);
      const client = createPiAdapterClient({ ...base, fetchImpl: up.fetchImpl });
      const res = await client.request("/hooks/pi-pre-tool", destructive);
      expect(((await res.json()) as { decision: string }).decision).toBe("block");
      expect(client.lastServedBy()).toBe("local");
    }
  });

  test("parity probe is cached for its TTL and re-probed after", async () => {
    let clock = 0;
    const up = upstream({ ok: true, contract: 1, capabilities: caps() });
    const client = createPiAdapterClient({ ...base, fetchImpl: up.fetchImpl, now: () => clock, probeTtlMs: 1000 });
    await client.mode();
    await client.mode();
    expect(up.probes).toBe(1);
    clock = 5000;
    await client.mode();
    expect(up.probes).toBe(2);
  });

  test("non-adapter paths and non-loopback upstreams are refused", async () => {
    const client = createPiAdapterClient({ ...base, delegate: false });
    await expect(client.request("/api/other")).rejects.toThrow();
    expect(() => createPiAdapterClient({ ...base, upstreamUrl: "http://192.0.2.5:31337" })).toThrow();
  });
});
