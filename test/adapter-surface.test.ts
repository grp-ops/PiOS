import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { createPiAdapterClient, startLoopbackServer, type AdapterOptions } from "../src/adapter/index.ts";
import { makeClaudeFixture, type Fixture } from "./helpers/claude-fixture.ts";

let fx: Fixture;
let opts: AdapterOptions;

beforeAll(() => {
  fx = makeClaudeFixture();
  opts = { claudeDir: fx.claudeDir, agentDir: fx.agentDir, cwd: fx.cwd };
});

afterAll(() => fx.cleanup());

// Listening TCP sockets owned by this process (Linux only), or null elsewhere.
function ownListeningSockets(): number | null {
  if (process.platform !== "linux" || !existsSync("/proc/self/fd")) return null;
  const listening = new Set<string>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    if (!existsSync(table)) continue;
    for (const line of readFileSync(table, "utf8").split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols[3] === "0A" && cols[9]) listening.add(cols[9]);
    }
  }
  let count = 0;
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      const m = readlinkSync(join("/proc/self/fd", fd)).match(/^socket:\[(\d+)\]$/);
      if (m && listening.has(m[1]!)) count++;
    } catch {
      // fd closed between readdir and readlink
    }
  }
  return count;
}

// Every .ts file under src/adapter.
function adapterSources(): Array<[string, string]> {
  const dir = join(import.meta.dir, "..", "src", "adapter");
  return readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => [f, readFileSync(join(dir, f), "utf8")]);
}

describe("default surface opens no listening sockets (ISC-6)", () => {
  test("listener APIs appear only inside startLoopbackServer", () => {
    const hits: string[] = [];
    for (const [file, text] of adapterSources()) {
      for (const m of text.matchAll(/Bun\.serve\s*\(|createServer\s*\(|\.listen\s*\(/g)) hits.push(`${file}:${m[0]}`);
    }
    expect(hits).toEqual(["delegation.ts:Bun.serve("]);
    const delegation = adapterSources().find(([f]) => f === "delegation.ts")![1];
    const fnStart = delegation.indexOf("export function startLoopbackServer");
    expect(fnStart).toBeGreaterThan(0);
    expect(delegation.indexOf("Bun.serve(")).toBeGreaterThan(fnStart);
  });

  test("client requests run in process without calling Bun.serve or adding listeners", async () => {
    const baseline = ownListeningSockets();
    const bun = Bun as unknown as { serve: (...args: unknown[]) => unknown };
    const original = bun.serve;
    let serveCalls = 0;
    bun.serve = (...args: unknown[]) => {
      serveCalls++;
      return original.apply(Bun, args);
    };
    try {
      const fetchCalls: string[] = [];
      const client = createPiAdapterClient({
        ...opts,
        fetchImpl: async (input) => {
          fetchCalls.push(input);
          return new Response("not found", { status: 404 });
        },
      });
      const health = await client.request("/hooks/pi/health");
      expect(health.status).toBe(200);
      const pre = await client.request("/hooks/pi-pre-tool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ toolName: "bash", input: { command: "ls" } }) });
      expect(((await pre.json()) as { decision: string }).decision).toBe("allow");
      expect(client.lastServedBy()).toBe("local");
      expect(fetchCalls.every((u) => u.startsWith("http://127.0.0.1:"))).toBe(true);
      const offline = createPiAdapterClient({ ...opts, delegate: false });
      expect(await offline.mode()).toBe("local");
      expect((await offline.request("/hooks/pi-events/health")).status).toBe(200);
    } finally {
      bun.serve = original;
    }
    expect(serveCalls).toBe(0);
    if (baseline !== null) expect(ownListeningSockets()).toBe(baseline);
  });
});

describe("optional loopback server (ISC-6)", () => {
  test("binds 127.0.0.1 and requires the per-process Bearer token", async () => {
    const baseline = ownListeningSockets();
    if (process.platform === "linux") expect(baseline).not.toBeNull();
    const server = startLoopbackServer(opts);
    const second = startLoopbackServer(opts);
    try {
      expect(server.hostname).toBe("127.0.0.1");
      expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
      expect(server.token).toMatch(/^[0-9a-f]{64}$/);
      expect(second.token).not.toBe(server.token);
      if (baseline !== null) expect(ownListeningSockets()).toBe(baseline + 2);

      const none = await fetch(`${server.url}/hooks/pi/health`);
      expect(none.status).toBe(401);
      const wrong = await fetch(`${server.url}/hooks/pi/health`, { headers: { authorization: `Bearer ${"0".repeat(64)}` } });
      expect(wrong.status).toBe(401);
      const otherToken = await fetch(`${server.url}/hooks/pi/health`, { headers: { authorization: `Bearer ${second.token}` } });
      expect(otherToken.status).toBe(401);
      const basic = await fetch(`${server.url}/hooks/pi/health`, { headers: { authorization: `Basic ${server.token}` } });
      expect(basic.status).toBe(401);
      const ok = await fetch(`${server.url}/hooks/pi/health`, { headers: { authorization: `Bearer ${server.token}` } });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { ok: boolean }).ok).toBe(true);
    } finally {
      await server.stop();
      await second.stop();
    }
    if (baseline !== null) expect(ownListeningSockets()).toBe(baseline);
  });
});
