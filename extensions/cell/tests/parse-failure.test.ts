import { describe, expect, test } from "bun:test";

import { classifyCommand } from "../lib/command/policy.ts";
import { parseCommand } from "../lib/command/tokenize.ts";

const OPTIONS = { cwd: "/tmp/pios-test/projects/x", home: "/tmp/pios-test" };

const failedCommands: Array<[string, string]> = [
  ["oversized input", `echo ok; rm -rf /etc${" ".repeat(200_000)}`],
  ["unterminated quote", "echo 'unterminated"],
  ["unterminated substitution", "echo $(printf ok"],
  ["failed nested substitution", "echo $(echo 'unterminated)"],
  ["substitution deeper than the parser limit", `${"echo $(".repeat(6)}echo ok${")".repeat(6)}`],
  ["unterminated interpreted heredoc", "bash <<EOF\necho hello"],
];

describe("ISC-16: command parsing fails closed", () => {
  for (const [label, command] of failedCommands) {
    test(label, () => {
      expect(classifyCommand(command, OPTIONS).ruleId).toBe("policy-failure");
    });
  }

  test("successful benign commands remain allowed", () => {
    for (const command of ["echo ok", "echo $(printf ok)", "bash -c 'echo ok'"]) {
      expect(parseCommand(command).parseFailed).toBe(false);
      expect(classifyCommand(command, OPTIONS).tier).toBe("allow");
    }
  });
});
