import { describe, expect, test } from "bun:test";
import { classifyCommand } from "../lib/command/policy.ts";

const blocked = [
  "read -t 0.25 < /dev/zero",
  "read -t 1 x </dev/zero",
  "while read -r l; do echo $l; done < /dev/zero",
  "for x in 1; do read -t 1 < /dev/zero; done",
  "for i in 1 2; do read -t 0.25 </dev/zero; done",
  "IFS= read -t1 line <  /dev/zero",
  "{ read -t 1; } < /dev/zero",
  "(read -t 1 < /dev/zero)",
  "if read -t 1 < /dev/zero; then echo yes; fi",
  "zsh -fc 'read -t 1 < /dev/zero'",
];

const allowed = [
  "head -c 10 < /dev/zero | xxd",
  "cat < /dev/zero | head -c1",
  "while read -r l; do echo $l; done < file.txt",
  "read -t 1 x < /dev/zero_lookalike",
  "echo 'read -t 1 < /dev/zero'",
  "< file.txt",
];

describe("read from /dev/zero admission", () => {
  for (const command of blocked) {
    test(`blocks ${command}`, () => {
      const result = classifyCommand(command);
      expect(result.ruleId).toBe("read-dev-zero");
      expect(result.message).toContain("until-loop on the real condition");
    });
  }
  for (const command of allowed) {
    test(`allows ${command}`, () => expect(classifyCommand(command).tier).toBe("allow"));
  }
  test("dd is not caught by this guard (existing bulk-overwrite confirmation applies)", () => {
    expect(classifyCommand("dd if=/dev/zero of=x bs=1 count=1").ruleId).toBe("bulk-overwrite");
  });
});
