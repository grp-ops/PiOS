import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { COMMAND_RULES, classifyCommand } from "../extensions/cell/lib/command/policy.ts";

const ROOT = resolve(import.meta.dir, "..");

describe("principal-neutral fail closed guards (ISC-22)", () => {
  test("cell COMMAND_RULES use principal-neutral escalation text", () => {
    for (const rule of COMMAND_RULES) {
      expect(rule.message).not.toMatch(/\btell [A-Z][a-z]+ what you need\b/);
      if (rule.prompt) expect(rule.prompt).not.toMatch(/\btell [A-Z][a-z]+ what you need\b/);
    }
  });

  test("cell blocks destructive root rm with neutral message", () => {
    const decision = classifyCommand("rm -rf /", { cwd: "/tmp/workspace" });
    expect(decision.tier).toBe("block");
    expect(decision.message).toContain("tell the user");
  });

  test("isa-gate refusal message is principal-neutral", () => {
    const src = readFileSync(join(ROOT, "extensions", "lifeos", "src", "isa-gate.ts"), "utf8");
    expect(src).toContain("LifeOS: start with the ISA.");
    expect(src).not.toMatch(/Code sync,\s*[A-Z][a-z]+/);
  });

  test("ProcessGuard hook source has zero hardcoded home paths", () => {
    const src = readFileSync(join(ROOT, "extensions", "ProcessGuard.hook.ts"), "utf8");
    expect(src).not.toMatch(/\/(?:home|Users)\/(?!<user>|example\b)[A-Za-z0-9._-]+/);
  });
});
