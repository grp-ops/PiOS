// ISC-10: with no UI there is no principal to ask, so confirm degrades to
// block - never to allow, and never to an await that hangs a headless run.
import { describe, expect, test } from "bun:test";

import { classifyCommand, resolveForContext } from "../lib/command/policy.ts";

const CWD = "/home/example/projects/x";

describe("ISC-10: no-UI degradation", () => {
  const CONFIRM_COMMANDS = [
    "rm -rf ./build",
    "git reset --hard HEAD~3",
    "kubectl delete deploy/api",
    "npm publish",
  ];

  for (const command of CONFIRM_COMMANDS) {
    test(`confirm becomes block without a UI: ${command}`, () => {
      const base = classifyCommand(command, { cwd: CWD });
      expect(base.tier).toBe("confirm");

      const degraded = resolveForContext(base, { interactive: false });
      expect(degraded.tier).toBe("block");
      expect(degraded.message).toMatch(/do not retry/i);
    });
  }

  test("allow is never escalated by the absence of a UI", () => {
    const base = classifyCommand("ls -la", { cwd: CWD });
    expect(resolveForContext(base, { interactive: false }).tier).toBe("allow");
  });

  test("degradation preserves the originating rule for the audit trail", () => {
    const base = classifyCommand("git reset --hard HEAD~3", { cwd: CWD });
    const degraded = resolveForContext(base, { interactive: false });
    expect(degraded.ruleId).toBe(base.ruleId);
    expect(degraded.degradedFrom).toBe("confirm");
  });

  test("an interactive context leaves the confirm tier intact", () => {
    const base = classifyCommand("git reset --hard HEAD~3", { cwd: CWD });
    expect(resolveForContext(base, { interactive: true }).tier).toBe("confirm");
  });
});
