// End-to-end wiring: the tool_call handler as Pi actually invokes it.
//
// Covers the seams the unit tests cannot: the confirm dialog, degradation
// without a UI, retry suppression after a decline, and the rule that a failing
// audit sink never changes a decision.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, test } from "bun:test";

import cellExtension from "../index.ts";

type Handler = (event: any, ctx: any) => unknown;

const sandboxes: string[] = [];

afterAll(() => {
  for (const root of sandboxes) rmSync(root, { recursive: true, force: true });
});

function harness(options: { auditPath?: string } = {}) {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(name: string, handler: Handler) {
      const list = handlers.get(name) ?? [];
      list.push(handler);
      handlers.set(name, list);
    },
    registerCommand() {},
    sendMessage() {},
    appendEntry() {},
  } as never;

  cellExtension(pi, options);
  const toolCall = handlers.get("tool_call")?.[0];
  if (!toolCall) throw new Error("cell registered no tool_call handler");
  return { toolCall, handlers };
}

function auditSandbox(): string {
  const root = mkdtempSync(join(tmpdir(), "cell-audit-"));
  sandboxes.push(root);
  return join(root, "cell-log.jsonl");
}

function context(overrides: Record<string, unknown> = {}) {
  return {
    cwd: "/home/example/projects/x",
    mode: "interactive",
    hasUI: false,
    ui: { notify() {}, confirm: async () => false },
    ...overrides,
  };
}

const call = (command: string) => ({
  type: "tool_call" as const,
  toolCallId: `call-${Math.random().toString(36).slice(2)}`,
  toolName: "bash",
  input: { command },
});

describe("tool_call wiring", () => {
  test("an ordinary command passes through untouched", async () => {
    const { toolCall } = harness({ auditPath: auditSandbox() });
    const result = await toolCall(call("rg -n 'shutdown' src/"), context());
    expect(result).toBeUndefined();
  });

  test("shell read from /dev/zero blocks while other reads from it pass", async () => {
    const { toolCall } = harness({ auditPath: auditSandbox() });
    const blocked = (await toolCall(call("read -t 1 < /dev/zero"), context())) as { block: boolean; reason: string };
    expect(blocked.block).toBe(true);
    expect(blocked.reason).toContain("until-loop on the real condition");
    expect(await toolCall(call("head -c 10 < /dev/zero | xxd"), context())).toBeUndefined();
  });

  test("an unrecoverable command is blocked with an actionable reason", async () => {
    const { toolCall } = harness({ auditPath: auditSandbox() });
    const result = (await toolCall(call("sudo rm -rf /"), context())) as { block: boolean; reason: string };
    expect(result.block).toBe(true);
    expect(result.reason).toMatch(/do not retry/i);
    expect(result.reason).not.toMatch(/principal/i);
  });

  test("a failed shell parse blocks at the tool boundary and records the decision", async () => {
    const auditPath = auditSandbox();
    const { toolCall } = harness({ auditPath });
    const result = (await toolCall(call(`echo ok; rm -rf /etc${" ".repeat(200_000)}`), context())) as { block: boolean; reason: string };
    expect(result.block).toBe(true);
    expect(result.reason).toContain("could not parse");
    expect(readFileSync(auditPath, "utf8")).toContain('"rule":"policy-failure"');
  });

  test("a recoverable command blocks when there is no UI to ask", async () => {
    const { toolCall } = harness({ auditPath: auditSandbox() });
    const result = (await toolCall(call("git reset --hard HEAD~2"), context({ hasUI: false }))) as { block: boolean; reason: string };
    expect(result.block).toBe(true);
    expect(result.reason).toMatch(/do not retry/i);
  });

  test("a recoverable command runs once the user approves it", async () => {
    const { toolCall } = harness({ auditPath: auditSandbox() });
    const asked: string[] = [];
    const ctx = context({
      hasUI: true,
      ui: {
        notify() {},
        confirm: async (_title: string, body: string) => {
          asked.push(body);
          return true;
        },
      },
    });
    const result = await toolCall(call("rm -rf ./build"), ctx);
    expect(result).toBeUndefined();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("rm -rf ./build");
  });

  test("a declined command is blocked and stays blocked on immediate retry", async () => {
    const { toolCall } = harness({ auditPath: auditSandbox() });
    const prompts: string[] = [];
    const ctx = context({
      hasUI: true,
      ui: {
        notify() {},
        confirm: async (_title: string, body: string) => {
          prompts.push(body);
          return false;
        },
      },
    });

    const first = (await toolCall(call("rm -rf ./build"), ctx)) as { block: boolean; reason: string };
    expect(first.block).toBe(true);
    expect(first.reason).toMatch(/declined/i);

    const second = (await toolCall(call("rm -rf ./build"), ctx)) as { block: boolean };
    expect(second.block).toBe(true);
    // The retry is suppressed by the memo, so the user is not asked twice.
    expect(prompts).toHaveLength(1);
  });

  test("decisions are audited with the command subject", async () => {
    const auditPath = auditSandbox();
    const { toolCall } = harness({ auditPath });
    await toolCall(call("shred -u /tmp/pios-test/secret.txt"), context());

    const lines = readFileSync(auditPath, "utf8").trim().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(record.tier).toBe("block");
    expect(record.rule).toBe("secure-erase");
    expect(record.subject).toContain("shred");
  });

  test("allowed calls write no audit noise", async () => {
    const auditPath = auditSandbox();
    const { toolCall } = harness({ auditPath });
    await toolCall(call("ls -la"), context());
    await toolCall(call("git status --porcelain"), context());
    expect(existsSync(auditPath)).toBe(false);
  });

  test("an unwritable audit sink never turns an allowed call into a block", async () => {
    // /proc is read-only, so every append fails.
    const { toolCall } = harness({ auditPath: "/proc/cell-does-not-exist/audit.jsonl" });
    const allowed = await toolCall(call("echo hello"), context());
    expect(allowed).toBeUndefined();

    // And a block still blocks when its audit record cannot be written.
    const blocked = (await toolCall(call("mkfs.ext4 /dev/sdb1"), context())) as { block: boolean };
    expect(blocked.block).toBe(true);
  });
});
