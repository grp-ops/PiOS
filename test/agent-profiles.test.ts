import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

describe("generic agent profiles (ISC-28)", () => {
  const dirs = [
    join(ROOT, "agents"),
    join(ROOT, "extensions", "subagents", "agents"),
  ];

  test("agent markdown profiles contain zero personal servers, hardware notes, or custom voice IDs", () => {
    let checked = 0;
    for (const dir of dirs) {
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".md")) continue;
        checked++;
        const content = readFileSync(join(dir, file), "utf8");
        expect(content).not.toMatch(/voiceId:\s*\S+/i);
        expect(content).not.toMatch(/model:\s*local-/i);
        expect(content).not.toMatch(/4090|vram/i);
      }
    }
    expect(checked).toBeGreaterThanOrEqual(7);
  });
});
