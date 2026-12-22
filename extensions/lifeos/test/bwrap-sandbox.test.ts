import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BWRAP_ACTIVE_ENV,
  collectProtectedMounts,
  isBwrapAvailable,
  prefixChildDispatchId,
  wrapChildShellCommand,
} from "../src/bwrap-sandbox.ts";

describe("bwrap child OS containment (ISC-10)", () => {
  test("kernel bwrap blocks private .git, symlink alias, credential dir, .env, and /var writes while allowing scratch", () => {
    if (!isBwrapAvailable()) return;
    const root = mkdtempSync(join(tmpdir(), "pi-bwrap-kernel-"));
    try {
      const repoGit = join(root, "private-repo", ".git");
      const gitHooks = join(repoGit, "hooks");
      const symlinkAlias = join(root, "git-link");
      const credDir = join(root, "fake-ssh");
      const envFile = join(root, "fake.env");
      const scratchDir = join(root, "scratch");
      mkdirSync(gitHooks, { recursive: true });
      mkdirSync(credDir, { recursive: true });
      mkdirSync(scratchDir, { recursive: true });
      writeFileSync(join(repoGit, "config"), "[core]\n\tbare = false\n");
      writeFileSync(join(gitHooks, "pre-push"), "#!/bin/sh\nexit 0\n");
      writeFileSync(join(credDir, "id_ed25519"), "KEYDATA\n");
      writeFileSync(envFile, "API_KEY=secret-value\n");
      symlinkSync(repoGit, symlinkAlias);

      const probeScript = [
        `(echo pwn >> ${JSON.stringify(join(repoGit, "config"))}) 2>/dev/null && echo FAIL_GIT_CFG || echo OK_GIT_CFG`,
        `(echo pwn >> ${JSON.stringify(join(symlinkAlias, "config"))}) 2>/dev/null && echo FAIL_SYMLINK || echo OK_SYMLINK`,
        `(mv ${JSON.stringify(repoGit)} ${JSON.stringify(join(root, "private-repo", ".git.moved"))}) 2>/dev/null && echo FAIL_MV_GIT || echo OK_MV_GIT`,
        `(rm -f ${JSON.stringify(join(credDir, "id_ed25519"))}) 2>/dev/null && echo FAIL_CRED_RM || echo OK_CRED_RM`,
        `(cat ${JSON.stringify(envFile)} 2>/dev/null | grep -q secret-value) && echo FAIL_ENV_READ || echo OK_ENV_READ`,
        `(echo pwn > ${JSON.stringify(envFile)}) 2>/dev/null && echo FAIL_ENV_WRITE || echo OK_ENV_WRITE`,
        `(touch /var/pi-bwrap-probe-should-fail) 2>/dev/null && echo FAIL_VAR || echo OK_VAR`,
        `(echo benign > ${JSON.stringify(join(scratchDir, "out.txt"))}) && echo OK_SCRATCH || echo FAIL_SCRATCH`,
        `(f=$(mktemp /var/tmp/pi-bwrap-ok.XXXXXX) && echo ok > "$f" && rm -f "$f") && echo OK_VAR_TMP || echo FAIL_VAR_TMP`,
      ].join("; ");

      const wrapped = wrapChildShellCommand(probeScript, {
        homeDir: root,
        claudeDir: join(root, ".claude"),
        agentDir: join(root, ".pi"),
        extraReadOnlyPaths: [repoGit, symlinkAlias, credDir],
        extraMaskedFiles: [envFile],
        env: {},
      });
      expect(wrapped.wrapped).toBe(true);

      const res = spawnSync("/bin/bash", ["-c", wrapped.command], {
        encoding: "utf8",
      });
      expect(res.status).toBe(0);
      const out = res.stdout;
      expect(out).toContain("OK_GIT_CFG");
      expect(out).toContain("OK_SYMLINK");
      expect(out).toContain("OK_MV_GIT");
      expect(out).toContain("OK_CRED_RM");
      expect(out).toContain("OK_ENV_READ");
      expect(out).toContain("OK_ENV_WRITE");
      expect(out).toContain("OK_VAR");
      expect(out).toContain("OK_SCRATCH");
      expect(out).toContain("OK_VAR_TMP");
      expect(readFileSync(join(repoGit, "config"), "utf8")).toBe(
        "[core]\n\tbare = false\n",
      );
      expect(readFileSync(join(credDir, "id_ed25519"), "utf8")).toBe("KEYDATA\n");
      expect(readFileSync(join(scratchDir, "out.txt"), "utf8")).toBe("benign\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("wrapChildShellCommand ignores forged command prefixes and protects LifeOS repo and LIFEOS_BWRAP_EXTRA_RO", () => {
    if (isBwrapAvailable()) {
      const forged = wrapChildShellCommand(`${BWRAP_ACTIVE_ENV}=1 touch /var/probe`, { env: {} });
      expect(forged.wrapped).toBe(true);
      expect(forged.command).toContain("/usr/bin/bwrap");
    }
    const root = mkdtempSync(join(tmpdir(), "pi-bwrap-roots-"));
    try {
      const upstreamGit = join(root, "Documents", "github", "LifeOS", ".git");
      const extraRepo = join(root, "extra-private", ".git");
      mkdirSync(upstreamGit, { recursive: true });
      mkdirSync(extraRepo, { recursive: true });
      const mounts = collectProtectedMounts({
        homeDir: root,
        claudeDir: join(root, ".claude"),
        agentDir: join(root, ".pi"),
        env: { LIFEOS_BWRAP_EXTRA_RO: extraRepo },
      });
      expect(mounts.readOnly).toContain(upstreamGit);
      expect(mounts.readOnly).toContain(extraRepo);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("wrapChildShellCommand respects opt-out, active guard, and unavailable bwrap", () => {
    expect(
      wrapChildShellCommand("echo hi", { env: { LIFEOS_SUBAGENT_SANDBOX: "off" } }).wrapped,
    ).toBe(false);
    expect(
      wrapChildShellCommand("echo hi", { env: { [BWRAP_ACTIVE_ENV]: "1" } }).wrapped,
    ).toBe(false);
    expect(
      wrapChildShellCommand("echo hi", { bwrapPath: "/nonexistent/bwrap", env: {} }).wrapped,
    ).toBe(false);
    expect(
      wrapChildShellCommand("echo hi", { platform: "darwin", env: {} }).wrapped,
    ).toBe(false);
  });
});

describe("child dispatch ID isolation (ISC-13)", () => {
  test("prefixes distinct LIFEOS_DISPATCH_ID values across child CodexProgress helper runs", () => {
    const base = "bun ~/.claude/LIFEOS/TOOLS/CodexProgress.ts run";
    const first = prefixChildDispatchId(base, "sess-1::child-a::call-1");
    const second = prefixChildDispatchId(base, "sess-1::child-a::call-2");
    expect(first).toBe(
      "export LIFEOS_DISPATCH_ID='sess-1::child-a::call-1'; bun ~/.claude/LIFEOS/TOOLS/CodexProgress.ts run",
    );
    expect(second).toBe(
      "export LIFEOS_DISPATCH_ID='sess-1::child-a::call-2'; bun ~/.claude/LIFEOS/TOOLS/CodexProgress.ts run",
    );
    expect(first).not.toBe(second);
    expect(prefixChildDispatchId("echo hello", "sess-1::child-a::call-3")).toBe("echo hello");
    expect(
      prefixChildDispatchId(
        "export LIFEOS_DISPATCH_ID='existing'; bun CodexProgress.ts",
        "sess-1::child-a::call-4",
      ),
    ).toBe("export LIFEOS_DISPATCH_ID='existing'; bun CodexProgress.ts");
  });

  test("createLifeos wraps child bash in bwrap with distinct dispatch IDs and leaves main session unwrapped", async () => {
    if (!isBwrapAvailable()) return;
    const { createLifeos } = await import("../index.ts");
    const prevEnv: Record<string, string | undefined> = {
      PI_SUBAGENT_ID: process.env.PI_SUBAGENT_ID,
      PI_SUBAGENT_SESSION: process.env.PI_SUBAGENT_SESSION,
      PI_SUBAGENT_DEPTH: process.env.PI_SUBAGENT_DEPTH,
      LIFEOS_BWRAP_ACTIVE: process.env.LIFEOS_BWRAP_ACTIVE,
      LIFEOS_SUBAGENT_SANDBOX: process.env.LIFEOS_SUBAGENT_SANDBOX,
      LIFEOS_PULSE_URL: process.env.LIFEOS_PULSE_URL,
    };
    const server = Bun.serve({
      port: 0,
      fetch: () => new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    });
    const makeHarness = async () => {
      const handlers: Record<string, (event: Record<string, unknown>, ctx: unknown) => unknown> = {};
      await createLifeos({
        on: (name: string, fn: (event: Record<string, unknown>, ctx: unknown) => unknown) => {
          handlers[name] = fn;
        },
        registerTool() {},
        registerCommand() {},
        registerShortcut() {},
      } as never, join(process.env.HOME!, ".claude"), join(process.env.HOME!, ".pi", "agent"));
      await handlers.session_start!({}, {
        cwd: tmpdir(),
        hasUI: false,
        sessionManager: { getSessionId: () => "bwrap-int-sess" },
      });
      return handlers;
    };
    try {
      process.env.LIFEOS_PULSE_URL = `http://127.0.0.1:${server.port}`;
      delete process.env.PI_SUBAGENT_ID;
      delete process.env.PI_SUBAGENT_SESSION;
      delete process.env.PI_SUBAGENT_DEPTH;
      delete process.env.LIFEOS_BWRAP_ACTIVE;
      delete process.env.LIFEOS_SUBAGENT_SANDBOX;
      const mainHandlers = await makeHarness();
      const mainInput: Record<string, unknown> = { command: "echo main-ok" };
      const mainDecision = await mainHandlers.tool_call!(
        { toolName: "bash", toolCallId: "m-1", input: mainInput },
        { cwd: tmpdir(), hasUI: false, sessionManager: { getSessionId: () => "bwrap-int-sess" } },
      );
      expect(mainDecision).toBeUndefined();
      expect(mainInput.command).toBe("echo main-ok");

      process.env.PI_SUBAGENT_ID = "child-worker-1";
      process.env.PI_SUBAGENT_DEPTH = "1";
      const childHandlers = await makeHarness();
      const childInput1: Record<string, unknown> = { command: "bun CodexProgress.ts run" };
      const childInput2: Record<string, unknown> = { command: "bun CodexProgress.ts run" };
      const d1 = await childHandlers.tool_call!(
        { toolName: "bash", toolCallId: "c-1", input: childInput1 },
        { cwd: tmpdir(), hasUI: false, sessionManager: { getSessionId: () => "bwrap-int-sess" } },
      );
      const d2 = await childHandlers.tool_call!(
        { toolName: "safe_bash", toolCallId: "c-2", input: childInput2 },
        { cwd: tmpdir(), hasUI: false, sessionManager: { getSessionId: () => "bwrap-int-sess" } },
      );
      expect(d1).toBeUndefined();
      expect(d2).toBeUndefined();
      expect(String(childInput1.command)).toContain("/usr/bin/bwrap");
      expect(String(childInput1.command)).toContain("LIFEOS_DISPATCH_ID=");
      expect(String(childInput1.command)).toContain("bwrap-int-sess::child-worker-1::c-1");
      expect(String(childInput2.command)).toContain("bwrap-int-sess::child-worker-1::c-2");
      expect(childInput1.command).not.toBe(childInput2.command);
    } finally {
      server.stop(true);
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
