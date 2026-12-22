import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createUpstreamPulseClient, handlePiAdapterRequest, localSkillGuard, parseLoopbackUrl } from "../src/adapter/index.ts";
import { makeClaudeFixture, post, type Fixture } from "./helpers/claude-fixture.ts";

// Synthetic stand-in for upstream Pulse's hooks module contract.
function upstreamHooksStub(blocked: string[]): (req: Request) => Promise<Response> {
  return async (req) => {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/api/pulse/health") return Response.json({ status: "ok" });
    if (req.method !== "POST") return new Response("not found", { status: 404 });
    let body: { tool_input?: Record<string, unknown> };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return new Response("", { status: 200 });
    }
    const ti = body.tool_input ?? {};
    if (path === "/hooks/skill-guard") {
      const name = String(ti.skill ?? "").toLowerCase().trim();
      if (blocked.includes(name)) {
        return Response.json({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `BLOCKED: "${name}" upstream` } });
      }
      return new Response("", { status: 200 });
    }
    if (path === "/hooks/agent-guard") {
      if (ti.subagent_type === "Explore") return new Response("", { status: 200 });
      if (ti.run_in_background === true) {
        return Response.json({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", additionalContext: "WATCHDOG: background agent" } });
      }
      return Response.json({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "Foreground agent warning", additionalContext: "WARNING: foreground agent" } });
    }
    return new Response("not found", { status: 404 });
  };
}

let fx: Fixture;
let pulse: ReturnType<typeof Bun.serve>;
let pulseUrl: string;
let closedUrl: string;

beforeAll(async () => {
  fx = makeClaudeFixture();
  pulse = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: upstreamHooksStub(["keybindings-help", "demo-blocked"]) });
  pulseUrl = `http://127.0.0.1:${pulse.port}`;
  const temp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  closedUrl = `http://127.0.0.1:${temp.port}`;
  await temp.stop(true);
});

afterAll(async () => {
  await pulse.stop(true);
  fx.cleanup();
});

describe("upstream Pulse reachable (ISC-17)", () => {
  test("skill-guard verdicts come from upstream, including upstream-only blocks", async () => {
    const client = createUpstreamPulseClient({ pulseUrl });
    expect(await client.skillGuard({ skill: "demo-blocked" })).toMatchObject({ decision: "deny", source: "upstream", reason: 'BLOCKED: "demo-blocked" upstream' });
    expect(await client.skillGuard({ skill: "Research" })).toEqual({ decision: "allow", source: "upstream" });
  });

  test("agent-guard context comes from upstream", async () => {
    const client = createUpstreamPulseClient({ pulseUrl });
    expect(await client.agentGuard({ subagent_type: "Engineer", run_in_background: true })).toMatchObject({ decision: "allow", source: "upstream", additionalContext: "WATCHDOG: background agent" });
    expect(await client.agentGuard({ subagent_type: "Engineer" })).toMatchObject({ decision: "allow", source: "upstream", additionalContext: "WARNING: foreground agent" });
    expect(await client.agentGuard({ subagent_type: "Explore" })).toEqual({ decision: "allow", source: "upstream" });
  });

  test("health reports reachable", async () => {
    expect(await createUpstreamPulseClient({ pulseUrl }).health()).toEqual({ reachable: true, status: 200 });
  });

  test("pre-tool plane reuses upstream skill-guard and agent-guard when pulseUrl is set", async () => {
    const opts = { claudeDir: fx.claudeDir, agentDir: fx.agentDir, cwd: fx.cwd, pulseUrl };
    const skill = await handlePiAdapterRequest(post("/hooks/pi-pre-tool", { toolName: "Skill", input: { skill: "demo-blocked" } }), opts);
    expect(await skill.json()).toMatchObject({ decision: "block", guard: "skill-guard:upstream" });
    const agent = await handlePiAdapterRequest(post("/hooks/pi-pre-tool", { toolName: "Agent", input: { prompt: "review", subagent_type: "Engineer" } }), opts);
    expect(await agent.json()).toMatchObject({ decision: "allow", notices: ["WARNING: foreground agent"] });
  });
});

describe("upstream Pulse unavailable (ISC-17)", () => {
  test("skill-guard fails closed to the local blocked list", async () => {
    const client = createUpstreamPulseClient({ pulseUrl: closedUrl });
    const denied = await client.skillGuard({ skill: "keybindings-help" });
    expect(denied).toMatchObject({ decision: "deny", source: "local" });
    expect(denied.upstreamError).toContain("unreachable");
    expect(await client.skillGuard({ skill: "Research" })).toMatchObject({ decision: "allow", source: "local" });
  });

  test("agent-guard fails open", async () => {
    const v = await createUpstreamPulseClient({ pulseUrl: closedUrl }).agentGuard({ subagent_type: "Engineer" });
    expect(v).toMatchObject({ decision: "allow", source: "local" });
    expect(v.upstreamError).toBeTruthy();
  });

  test("health reports unreachable", async () => {
    expect((await createUpstreamPulseClient({ pulseUrl: closedUrl }).health()).reachable).toBe(false);
  });

  test("malformed, failing, or hung upstream answers fall back per contract", async () => {
    const answers: Array<() => Promise<Response>> = [
      async () => new Response("oops", { status: 500 }),
      async () => new Response("{not json", { status: 200 }),
      async () => Response.json({ hookSpecificOutput: { permissionDecision: "maybe" } }),
      () => new Promise<Response>(() => {}),
    ];
    for (const answer of answers) {
      const hung = answer;
      const client = createUpstreamPulseClient({
        pulseUrl,
        timeoutMs: 100,
        fetchImpl: (_input, init) =>
          Promise.race([
            hung(),
            new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))),
          ]),
      });
      expect(await client.skillGuard({ skill: "keybindings-help" })).toMatchObject({ decision: "deny", source: "local" });
      expect(await client.agentGuard({})).toMatchObject({ decision: "allow", source: "local" });
    }
  });

  test("pre-tool plane keeps local skill-guard when Pulse is offline", async () => {
    const opts = { claudeDir: fx.claudeDir, agentDir: fx.agentDir, cwd: fx.cwd, pulseUrl: closedUrl };
    const res = await handlePiAdapterRequest(post("/hooks/pi-pre-tool", { toolName: "Skill", input: { skill: "keybindings-help" } }), opts);
    expect(await res.json()).toMatchObject({ decision: "block", guard: "skill-guard:local" });
  });
});

describe("Pulse URL policy", () => {
  test("only http loopback URLs are accepted", () => {
    expect(parseLoopbackUrl("http://127.0.0.1:31337").hostname).toBe("127.0.0.1");
    expect(parseLoopbackUrl("http://localhost:1").hostname).toBe("localhost");
    expect(() => parseLoopbackUrl("http://192.0.2.10:31337")).toThrow();
    expect(() => parseLoopbackUrl("https://127.0.0.1:31337")).toThrow();
    expect(() => parseLoopbackUrl("not a url")).toThrow();
    expect(() => createUpstreamPulseClient({ pulseUrl: "http://example.com" })).toThrow();
  });

  test("pre-tool fails closed on a non-loopback Pulse URL", async () => {
    const opts = { claudeDir: fx.claudeDir, agentDir: fx.agentDir, cwd: fx.cwd, pulseUrl: "http://192.0.2.10:31337" };
    const res = await handlePiAdapterRequest(post("/hooks/pi-pre-tool", { toolName: "Skill", input: { skill: "Research" } }), opts);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, decision: "block" });
  });

  test("local skill guard matches case-insensitively", () => {
    expect(localSkillGuard("  KeyBindings-Help ").decision).toBe("deny");
  });
});
