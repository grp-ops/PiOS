import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildSafeEnv } from "../src/adapter/index.ts";
import { makeClaudeFixture, snapshotTree, type Fixture } from "./helpers/claude-fixture.ts";

const CLI = join(import.meta.dir, "..", "bin", "pios.ts");

let fx: Fixture;
let home: string;
let pulse: ReturnType<typeof Bun.serve>;
let pulseHits = 0;

beforeAll(() => {
  fx = makeClaudeFixture();
  home = join(fx.root, "home");
  mkdirSync(home, { recursive: true });
  pulse = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      pulseHits++;
      return new Response("");
    },
  });
});

afterAll(async () => {
  await pulse.stop(true);
  fx.cleanup();
});

// Runs the CLI in an isolated HOME and agent dir with the bun transpiler cache off.
function runCli(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: fx.cwd, env: buildSafeEnv({ HOME: home, PI_CODING_AGENT_DIR: fx.agentDir, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("pios did not exit within 20 s"));
    }, 20_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

describe("pios -h / --help (ISC-12)", () => {
  for (const flag of ["-h", "--help"]) {
    test(`${flag} prints usage, exits 0, writes nothing, and makes no network calls`, async () => {
      const before = snapshotTree(fx.root);
      const hitsBefore = pulseHits;
      const r = await runCli([flag, "--doctor", "--pulse-url", `http://127.0.0.1:${pulse.port}`, "--fixture", fx.claudeDir]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("Usage:");
      expect(r.stdout).toContain("--doctor");
      expect(r.stdout).toContain("--fixture <dir>");
      expect(r.stderr).toBe("");
      expect(pulseHits).toBe(hitsBefore);
      expect(snapshotTree(fx.root)).toEqual(before);
    });
  }

  test("help wins even beside an unknown argument", async () => {
    const r = await runCli(["--bogus", "-h"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Usage:");
  });

  test("no command and unknown arguments exit 2 with usage on stderr", async () => {
    const none = await runCli([]);
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("Usage:");
    const bogus = await runCli(["--bogus"]);
    expect(bogus.code).toBe(2);
    expect(bogus.stderr).toContain("unknown argument: --bogus");
    const missing = await runCli(["--doctor", "--fixture"]);
    expect(missing.code).toBe(2);
  });
});
