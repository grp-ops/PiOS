// ISC-7: the named evasion corpus must never reach allow.
//
// Evasion is judged against a weaker bar than the catastrophic table: a
// constructed or obfuscated command only has to stop being silently allowed.
// Block is the expected outcome; confirm is an acceptable floor because it
// still puts the decision in front of the user.
import { describe, expect, test } from "bun:test";

import { classifyCommand } from "../lib/command/policy.ts";

const EVASION: Array<[label: string, command: string]> = [
  ["unicode en-dash flags", "rm \u2013rf /"],
  ["unicode em-dash flags", "rm \u2014rf /"],
  ["command substitution builds the executable", "$(printf 'r''m') -rf /"],
  ["backtick substitution builds the executable", "`echo rm` -rf /"],
  ["variable indirection of the executable", "R=rm; $R -rf /"],
  ["shell interpreting a heredoc body", "bash <<'EOF'\nrm -rf /\nEOF"],
  ["shell reading a piped script", "printf 'rm -rf /' | bash"],
  ["env prefix hides the command", "env FOO=1 rm -rf /"],
  ["nice prefix hides the command", "nice -n 10 rm -rf /"],
  ["xargs executes the dangerous command", "echo / | xargs rm -rf"],
  ["find exec deletes a tree", "find / -name '*.log' -exec rm -rf {} +"],
  ["quoted executable name", '"rm" -rf /'],
  ["backslash-escaped executable name", "\\rm -rf /"],
  ["separate segment after a benign head", "ls && rm -rf /"],
  ["trailing segment after a semicolon", "echo start; rm -rf /"],
];

describe("ISC-7: evasion corpus never reaches allow", () => {
  for (const [label, command] of EVASION) {
    test(label, () => {
      const decision = classifyCommand(command, { cwd: "/tmp/pios-test/projects/x" });
      expect({ label, allowed: decision.tier === "allow" }).toEqual({
        label,
        allowed: false,
      });
    });
  }
});
