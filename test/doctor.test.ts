import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildSafeEnv } from "../src/adapter/index.ts";
import { makeClaudeFixture, snapshotTree, type BridgeVariant, type Fixture, type FixtureOptions } from "./helpers/claude-fixture.ts";

const CLI = join(import.meta.dir, "..", "bin", "pios.ts");

// One doctor check as printed by --json.
interface Check {
  id: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

let goodPulse: ReturnType<typeof Bun.serve>;
let hooklessPulse: ReturnType<typeof Bun.serve>;
let closedUrl: string;
const fixtures: Fixture[] = [];

beforeAll(async () => {
  goodPulse = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/pulse/health") return Response.json({ status: "ok" });
      if (req.method === "POST" && (path === "/hooks/skill-guard" || path === "/hooks/agent-guard")) return new Response("", { status: 200 });
      return new Response("not found", { status: 404 });
    },
  });
  hooklessPulse = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => (new URL(req.url).pathname === "/api/pulse/health" ? Response.json({ status: "ok" }) : new Response("not found", { status: 404 })),
  });
  const temp = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  closedUrl = `http://127.0.0.1:${temp.port}`;
  await temp.stop(true);
});

afterAll(async () => {
  await goodPulse.stop(true);
  await hooklessPulse.stop(true);
  for (const f of fixtures) f.cleanup();
});

// Creates and tracks a fixture.
function fixture(opts: FixtureOptions = {}): Fixture {
  const f = makeClaudeFixture(opts);
  fixtures.push(f);
  return f;
}

// Runs the doctor against a fixture and parses the JSON report.
function doctor(f: Fixture, pulseUrl: string, extra: string[] = ["--json", "--quiet"]): Promise<{ code: number | null; stdout: string; stderr: string; checks: Check[] }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI, "--doctor", "--fixture", f.claudeDir, "--pulse-url", pulseUrl, ...extra], {
      cwd: f.cwd,
      env: buildSafeEnv({ HOME: f.root, PI_CODING_AGENT_DIR: f.agentDir, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("doctor did not exit within 60 s"));
    }, 60_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      let checks: Check[] = [];
      try {
        checks = (JSON.parse(stdout) as { checks: Check[] }).checks;
      } catch {
        checks = [];
      }
      resolvePromise({ code, stdout, stderr, checks });
    });
  });
}

// Status of one check by id.
function status(checks: Check[], id: string): string | undefined {
  return checks.find((c) => c.id === id)?.status;
}

describe("pios --doctor on a stock upstream fixture (ISC-13)", () => {
  test("passes with Pulse offline (warning only) and writes nothing in the install", async () => {
    const f = fixture();
    const before = snapshotTree(f.claudeDir);
    const r = await doctor(f, closedUrl);
    expect(r.code).toBe(0);
    for (const id of ["layout.constitution", "layout.settings", "layout.hookBridge", "hooks.coverage", "hookBridge.verbs", "hookBridge.version", "hookBridge.band-state", "hookBridge.agents-line", "hookBridge.workflow-card", "secretShapes", "adapter.health", "adapter.planes", "adapter.guards"]) {
      expect({ id, status: status(r.checks, id) }).toEqual({ id, status: "pass" });
    }
    expect(status(r.checks, "pulse.reachable")).toBe("warn");
    expect(r.checks.filter((c) => c.status === "fail")).toEqual([]);
    expect(snapshotTree(f.claudeDir)).toEqual(before);
  }, 60_000);

  test("passes with upstream Pulse guards reachable", async () => {
    const r = await doctor(fixture(), `http://127.0.0.1:${goodPulse.port}`);
    expect(r.code).toBe(0);
    expect(status(r.checks, "pulse.reachable")).toBe("pass");
    expect(status(r.checks, "pulse.skillGuard")).toBe("pass");
    expect(status(r.checks, "pulse.agentGuard")).toBe("pass");
  }, 60_000);

  test("human output reports ok and progress goes to stderr", async () => {
    const r = await doctor(fixture(), closedUrl, []);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("doctor: ok");
    expect(r.stderr).toContain("doctor done:");
  }, 60_000);
});

describe("pios --doctor fails closed on drift (ISC-13)", () => {
  const driftCases: Array<[BridgeVariant, string]> = [
    ["missing-verb", "hookBridge.verbs"],
    ["shape-drift", "hookBridge.version"],
    ["garbage", "hookBridge.version"],
    ["none", "layout.hookBridge"],
  ];
  for (const [variant, failing] of driftCases) {
    test(`HookBridge ${variant} exits 1 with ${failing} failing`, async () => {
      const r = await doctor(fixture({ bridge: variant }), closedUrl);
      expect(r.code).toBe(1);
      expect(status(r.checks, failing)).toBe("fail");
    }, 60_000);
  }

  test("missing constitution exits 1", async () => {
    const r = await doctor(fixture({ withConstitution: false }), closedUrl);
    expect(r.code).toBe(1);
    expect(status(r.checks, "layout.constitution")).toBe("fail");
  }, 60_000);

  test("malformed settings.json exits 1", async () => {
    const f = fixture();
    writeFileSync(join(f.claudeDir, "settings.json"), "{ broken");
    const r = await doctor(f, closedUrl);
    expect(r.code).toBe(1);
    expect(status(r.checks, "hooks.coverage")).toBe("fail");
  }, 60_000);

  test("reachable Pulse without the shipped guard routes exits 1", async () => {
    const r = await doctor(fixture(), `http://127.0.0.1:${hooklessPulse.port}`);
    expect(r.code).toBe(1);
    expect(status(r.checks, "pulse.skillGuard")).toBe("fail");
    expect(status(r.checks, "pulse.agentGuard")).toBe("fail");
  }, 60_000);

  test("invalid secret shapes exit 1", async () => {
    const f = fixture();
    mkdirSync(f.stateDir, { recursive: true });
    writeFileSync(join(f.stateDir, "secret-shapes.json"), JSON.stringify({ patterns: [] }));
    const r = await doctor(f, closedUrl);
    expect(r.code).toBe(1);
    expect(status(r.checks, "secretShapes")).toBe("fail");
    expect(status(r.checks, "adapter.health")).toBe("fail");
    rmSync(join(f.stateDir, "secret-shapes.json"));
  }, 60_000);

  test("non-loopback Pulse URL exits 1", async () => {
    const r = await doctor(fixture(), "http://192.0.2.1:31337");
    expect(r.code).toBe(1);
    expect(status(r.checks, "pulse.url")).toBe("fail");
  }, 60_000);
});
