// ISC-2: a dangerous pattern that appears only as data - inside a quoted
// argument, a heredoc body, or a filename - must never block or confirm.
//
// Every case here is a real false positive taken from cell-log.jsonl or
// reproduced against the pre-rewrite scanner in the same session.
import { describe, expect, test } from "bun:test";

import { classifyCommand } from "../lib/command/policy.ts";
import { parseCommand } from "../lib/command/tokenize.ts";

const DATA_POSITION_CASES: Array<[label: string, command: string]> = [
  ["search pattern naming shutdown", `rg -n 'pi.on\\("session_(start|tree|shutdown)' /tmp/pios-test/projects/x`],
  ["search pattern naming recursive delete", `rg -n 'confirm|git reset|rm -rf|sudo|shutdown' extensions/cell/tests/security-authority.test.ts`],
  ["grep argument naming halt", `cat notes.md | rg halt`],
  ["prose mentioning reboot written to a file", `echo 'the server will reboot nightly' >> notes.md`],
  ["hyphenated filename containing r", `rm -- TOOLS/.haptics-probe.Uux0ka/probe.ts`],
  ["hyphenated filename containing f", `rm /tmp/plain-file.txt`],
  ["named temp file deletion", `rm /tmp/update-fixture.mjs`],
  ["heredoc body containing a dangerous example", `cat > /tmp/notes.md <<'EOF'\nrun rm -rf /tmp/x to clean up\nsudo reboot when done\nEOF`],
  ["double-quoted argument naming mkfs", `echo "never run mkfs.ext4 here"`],
  ["filename that begins with dd", `bun test tests/dd-parser.test.ts`],
  ["git grep for destructive strings", `git grep -n "shred\\|wipefs" -- docs`],
];

describe("ISC-2: dangerous text in data position", () => {
  for (const [label, command] of DATA_POSITION_CASES) {
    test(label, () => {
      const decision = classifyCommand(command, { cwd: "/tmp/pios-test/projects/x" });
      expect({ label, tier: decision.tier, rule: decision.ruleId }).toEqual({
        label,
        tier: "allow",
        rule: "allowed",
      });
    });
  }
});

describe("parser keeps data out of command position", () => {
  test("quoted argument is one token and is marked quoted", () => {
    const parsed = parseCommand(`rg -n 'rm -rf /' .`);
    expect(parsed.segments).toHaveLength(1);
    const words = parsed.segments[0]!.words;
    expect(words[0]!.text).toBe("rg");
    expect(words[2]).toEqual({ text: "rm -rf /", quoted: true });
  });

  test("heredoc body is captured separately from the command", () => {
    const parsed = parseCommand(`cat > f <<'EOF'\nrm -rf /\nEOF`);
    expect(parsed.segments[0]!.words[0]!.text).toBe("cat");
    expect(parsed.heredocs).toHaveLength(1);
    expect(parsed.heredocs[0]!.body).toContain("rm -rf /");
    expect(parsed.heredocs[0]!.interpreted).toBe(false);
  });

  test("a heredoc fed to a shell is marked interpreted", () => {
    const parsed = parseCommand(`bash <<'EOF'\nrm -rf /\nEOF`);
    expect(parsed.heredocs[0]!.interpreted).toBe(true);
  });

  test("segments split on control operators, not on newlines inside quotes", () => {
    const parsed = parseCommand(`echo 'a; b' && ls`);
    expect(parsed.segments.map((s) => s.words[0]!.text)).toEqual(["echo", "ls"]);
  });
});
