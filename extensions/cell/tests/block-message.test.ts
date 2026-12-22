// ISC-11: every block names the operation, forbids the retry, and gives a next action.
// ISC-12: no message implies an approval path reachable from inside the tool call.
import { describe, expect, test } from "bun:test";

import { COMMAND_RULES, classifyCommand, resolveForContext } from "../lib/command/policy.ts";

const CWD = "/tmp/pios-test/projects/x";

describe("ISC-11: block messages carry operation, prohibition, and next action", () => {
  for (const rule of COMMAND_RULES) {
    test(`${rule.id} message is actionable`, () => {
      const message = rule.message;
      expect(message.length).toBeGreaterThan(0);
      // names the operation
      expect(message.toLowerCase()).toContain(rule.operation.toLowerCase());
      // forbids the retry explicitly
      expect(message).toMatch(/do not retry/i);
      // offers a concrete alternative or an escalation to the user
      expect(message).toMatch(/instead:|tell the user|ask the user/i);
    });
  }

  test("a real block carries the rule message verbatim", () => {
    const decision = classifyCommand("rm -rf /", { cwd: CWD });
    expect(decision.tier).toBe("block");
    expect(decision.message).toMatch(/do not retry/i);
    expect(decision.message).toMatch(/instead:|tell the user/i);
  });
});

describe("ISC-12: no unreachable approval path", () => {
  const FORBIDDEN = /principal|ask for confirmation|request approval|confirm with the user/i;

  for (const rule of COMMAND_RULES) {
    test(`${rule.id} names no in-call approval path`, () => {
      expect(rule.message).not.toMatch(FORBIDDEN);
    });
  }

  test("degraded confirm messages also name no in-call approval path", () => {
    const degraded = resolveForContext(
      classifyCommand("git reset --hard HEAD~3", { cwd: CWD }),
      { interactive: false },
    );
    expect(degraded.message).not.toMatch(FORBIDDEN);
    expect(degraded.message).toMatch(/do not retry/i);
  });
});
