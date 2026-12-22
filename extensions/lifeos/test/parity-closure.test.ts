import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { hookCoverageProblems, hookManifest } from "../src/hooks-manifest.ts";

describe("Pi native parity closure probes (ISC-1, ISC-3, ISC-17, ISC-18)", () => {
  test("ISC-1 and ISC-18: live settings.json has zero orphan hooks and MicroIntegrity is native-only", () => {
    const claudeDir = join(homedir(), ".claude");
    const settings = JSON.parse(readFileSync(join(claudeDir, "settings.json"), "utf8"));
    const manifest = hookManifest(settings, homedir(), /(?!)/, {
      Write: ["ISASync", "CheckpointPerISC", "AtlasEventCapture", "KnowledgeWriteGuard"],
      Edit: ["ISASync", "CheckpointPerISC", "AtlasEventCapture", "KnowledgeWriteGuard"],
      MultiEdit: ["AtlasEventCapture", "KnowledgeWriteGuard"],
      Bash: ["AtlasEventCapture"],
    });
    const problems = hookCoverageProblems(settings, manifest, /(?!)/, {
      Write: ["ISASync", "CheckpointPerISC", "AtlasEventCapture", "KnowledgeWriteGuard"],
      Edit: ["ISASync", "CheckpointPerISC", "AtlasEventCapture", "KnowledgeWriteGuard"],
      MultiEdit: ["AtlasEventCapture", "KnowledgeWriteGuard"],
      Bash: ["AtlasEventCapture"],
    });
    expect(problems).toEqual([]);
    const stopHooks = (manifest.lifeosHooks?.Stop ?? []).flatMap((g) => g.hooks ?? []).map((h) => h.command ?? "");
    expect(stopHooks.some((c) => c.includes("MicroIntegrity.hook.ts"))).toBe(false);
  });

  test("ISC-3: lifeos:permission-prompt forwards permission.blocked to Pulse events", async () => {
    const { createLifeos } = await import("../index.ts");
    const received: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/hooks/pi-events") {
          received.push((await req.json()) as Record<string, unknown>);
          return new Response(JSON.stringify({ ok: true }), { status: 202 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const prevEnv: Record<string, string | undefined> = {
      LIFEOS_PULSE_URL: process.env.LIFEOS_PULSE_URL,
      PI_SUBAGENT_ID: process.env.PI_SUBAGENT_ID,
      PI_SUBAGENT_SESSION: process.env.PI_SUBAGENT_SESSION,
      PI_SUBAGENT_DEPTH: process.env.PI_SUBAGENT_DEPTH,
    };
    const busListeners = new Map<string, Array<(data: unknown) => void>>();
    try {
      process.env.LIFEOS_PULSE_URL = `http://127.0.0.1:${server.port}`;
      delete process.env.PI_SUBAGENT_ID;
      delete process.env.PI_SUBAGENT_SESSION;
      delete process.env.PI_SUBAGENT_DEPTH;
      await createLifeos({
        on() {},
        registerTool() {},
        registerCommand() {},
        registerShortcut() {},
        events: {
          emit(name: string, payload: unknown) {
            for (const fn of busListeners.get(name) ?? []) fn(payload);
          },
          on(name: string, fn: (data: unknown) => void) {
            (busListeners.get(name) ?? busListeners.set(name, []).get(name)!).push(fn);
          },
        },
      } as never, join(homedir(), ".claude"), join(homedir(), ".pi", "agent"));

      for (const fn of busListeners.get("lifeos:permission-prompt") ?? []) {
        fn({
          sessionId: "perm-sess-1",
          cwd: tmpdir(),
          operation: "git force push",
          detail: "git push --force origin main",
        });
      }
      await Bun.sleep(40);
      const match = received.find((e) => e.type === "permission.blocked");
      expect(match).toBeDefined();
      expect(match?.sessionId).toBe("perm-sess-1");
      expect(String(match?.message)).toContain("git force push");
    } finally {
      server.stop(true);
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("ISC-17: Pi child write sends scoped PostToolObserver record without injecting primary-only nudges", async () => {
    const { createLifeos } = await import("../index.ts");
    const postToolBodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/hooks/pi-post-tool") {
          postToolBodies.push((await req.json()) as Record<string, unknown>);
          return new Response(
            JSON.stringify({ ok: true, feedback: ["🧭 ALGO-NUDGE: primary-only reminder"], errors: [], totalMs: 1 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    const prevPulse = process.env.LIFEOS_PULSE_URL;
    const prevSub = process.env.PI_SUBAGENT_ID;
    const prevDepth = process.env.PI_SUBAGENT_DEPTH;
    const toolResultHandlers: Array<(event: Record<string, unknown>, ctx: unknown) => Promise<unknown>> = [];
    const handlers: Record<string, (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>> = {};
    try {
      process.env.LIFEOS_PULSE_URL = `http://127.0.0.1:${server.port}`;
      process.env.PI_SUBAGENT_ID = "child-post-tool";
      process.env.PI_SUBAGENT_DEPTH = "1";
      await createLifeos({
        on(name: string, fn: (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>) {
          if (name === "tool_result") toolResultHandlers.push(fn);
          handlers[name] = fn;
        },
        registerTool() {},
        registerCommand() {},
        registerShortcut() {},
      } as never, join(homedir(), ".claude"), join(homedir(), ".pi", "agent"));
      await handlers.session_start!({}, {
        cwd: tmpdir(),
        hasUI: false,
        sessionManager: { getSessionId: () => "child-pt-sess" },
      });
      let patched: unknown;
      for (const fn of toolResultHandlers) {
        patched = await fn({
          toolName: "write",
          toolCallId: "child-w-1",
          isError: false,
          input: { path: join(tmpdir(), "out.ts"), content: "export const ok = 1;\n" },
          content: [{ type: "text", text: "wrote file" }],
        }, {
          cwd: tmpdir(),
          hasUI: false,
          sessionManager: { getSessionId: () => "child-pt-sess" },
        });
      }
      expect(postToolBodies.length).toBeGreaterThanOrEqual(1);
      expect(postToolBodies[0]?.toolName).toBe("Write");
      expect(postToolBodies[0]?.nativeObserverVersion).toBe(1);
      expect(patched).toBeUndefined();
    } finally {
      server.stop(true);
      if (prevPulse === undefined) delete process.env.LIFEOS_PULSE_URL;
      else process.env.LIFEOS_PULSE_URL = prevPulse;
      if (prevSub === undefined) delete process.env.PI_SUBAGENT_ID;
      else process.env.PI_SUBAGENT_ID = prevSub;
      if (prevDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
      else process.env.PI_SUBAGENT_DEPTH = prevDepth;
    }
  });

  test("ISC-15: Agent tool forwards subagent_type to Pulse subagent_start context", async () => {
    const { fetchSubagentRules } = await import("../src/context-composer.ts");
    const bodies: Array<Record<string, unknown>> = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        bodies.push((await req.json()) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            ok: true,
            phase: "subagent_start",
            blocks: [{ source: "SubagentRules", text: "Turn budget: 20" }],
            errors: [],
            timingsMs: {},
            totalMs: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const prevPulse = process.env.LIFEOS_PULSE_URL;
    try {
      process.env.LIFEOS_PULSE_URL = `http://127.0.0.1:${server.port}`;
      const rules = await fetchSubagentRules("agent-sess", tmpdir(), 1500, "Fable");
      expect(rules).toContain("Turn budget: 20");
      expect(bodies[0]?.agentType).toBe("Fable");
    } finally {
      server.stop(true);
      if (prevPulse === undefined) delete process.env.LIFEOS_PULSE_URL;
      else process.env.LIFEOS_PULSE_URL = prevPulse;
    }
  });
});
