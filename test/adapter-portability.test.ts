import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildSafeEnv, handlePiAdapterRequest, type AdapterOptions } from "../src/adapter/index.ts";
import { makeClaudeFixture, type Fixture } from "./helpers/claude-fixture.ts";

const ADAPTER_DIR = join(import.meta.dir, "..", "src", "adapter");

let fx: Fixture;
let opts: AdapterOptions;

beforeAll(() => {
  fx = makeClaudeFixture();
  opts = { claudeDir: fx.claudeDir, agentDir: fx.agentDir, cwd: fx.cwd };
});

afterAll(() => fx.cleanup());

// Every adapter source file with its text.
function sources(): Array<[string, string]> {
  return readdirSync(ADAPTER_DIR).filter((f) => f.endsWith(".ts")).map((f) => [f, readFileSync(join(ADAPTER_DIR, f), "utf8")]);
}

describe("adapter portability (ISC-19)", () => {
  test("imports only node: builtins and sibling adapter modules", () => {
    const bad: string[] = [];
    for (const [file, text] of sources()) {
      for (const m of text.matchAll(/(?:^|\n)\s*(?:import|export)[^;]*?from\s+["']([^"']+)["']/g)) {
        const spec = m[1]!;
        if (!spec.startsWith("node:") && !/^\.\/[\w-]+\.ts$/.test(spec)) bad.push(`${file}: ${spec}`);
      }
      for (const m of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)) bad.push(`${file}: dynamic ${m[1]}`);
      for (const m of text.matchAll(/\brequire\s*\(/g)) bad.push(`${file}: require ${m.index}`);
    }
    expect(bad).toEqual([]);
  });

  test("references no Pi runtime globals or host packages", () => {
    const markers = [/@earendil-works\//, /\bExtensionAPI\b/, /\bExtensionContext\b/, /\bregisterTool\s*\(/, /\bpi\.on\s*\(/, /globalThis\.(?:pi|__pi)/i, /pi-coding-agent/];
    const hits: string[] = [];
    for (const [file, text] of sources()) for (const re of markers) if (re.test(text)) hits.push(`${file}: ${re.source}`);
    expect(hits).toEqual([]);
  });

  test("handler is a pure Request -> Response function", async () => {
    expect(handlePiAdapterRequest.length).toBe(2);
    const res = await handlePiAdapterRequest(new Request("http://any-host.example/hooks/pi/health"), opts);
    expect(res).toBeInstanceOf(Response);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
  });

  test("mounts directly as a Bun.serve fetch handler without rewriting", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => handlePiAdapterRequest(req, opts) });
    try {
      const health = await fetch(`http://127.0.0.1:${server.port}/hooks/pi-settle/health`);
      expect(health.status).toBe(200);
      const settle = await fetch(`http://127.0.0.1:${server.port}/hooks/pi-settle`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: "port", answer: "ok" }) });
      expect(await settle.json()).toMatchObject({ ok: true, decision: "allow" });
    } finally {
      await server.stop(true);
    }
  });

  test("runs in a bare bun process with no Pi host loaded", () => {
    const planes = join(ADAPTER_DIR, "planes.ts");
    const script = `const { handlePiAdapterRequest } = await import(${JSON.stringify(planes)});
const res = await handlePiAdapterRequest(new Request("http://x/hooks/pi/health"), { claudeDir: ${JSON.stringify(fx.claudeDir)}, agentDir: ${JSON.stringify(fx.agentDir)} });
const body = await res.json();
process.stdout.write(JSON.stringify({ status: res.status, ok: body.ok, pi: typeof globalThis.pi }));`;
    const r = spawnSync(process.execPath, ["-e", script], { cwd: fx.root, env: buildSafeEnv(), encoding: "utf8", timeout: 20_000 });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ status: 200, ok: true, pi: "undefined" });
  });
});
