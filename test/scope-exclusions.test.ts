import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

const FORBIDDEN = [
  "skills/ComfyUI",
  "skills/Upgrade",
  "prompts/cti.md",
  "prompts/cheatsheet.md",
  "extensions/RexAgentState.ts",
  "extensions/herdr-agent-state.ts",
  "cmd/pi-proxy",
  "internal/proxy",
  "trust.json",
  "settings.json",
  "sol-pi.json",
  "extensions/web-access/ISA.md",
];

describe("v1 scope exclusions (ISC-30)", () => {
  test("none of the personal or out-of-scope v1 files exist in piOS", () => {
    const present = FORBIDDEN.filter((rel) => existsSync(join(ROOT, rel)));
    expect(present).toEqual([]);
  });
});
