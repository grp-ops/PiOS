import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloakText, loadState } from "../configurable-cloak.ts";

function state() {
  const dir = mkdtempSync(join(tmpdir(), "cloak-test-"));
  const path = join(dir, "cloak.json");
  writeFileSync(path, JSON.stringify({
    enabled: true, cloakCharacter: "*", tryAllPatterns: true,
    patterns: [{ filePattern: "**/*.json", cloakPattern: "(\\\"apiKey\\\"\\s*:\\s*\\\")[^\\\"]+", replace: "$1" }],
  }));
  return loadState(path);
}

describe("Cell configurable cloak policy", () => {
  const VALUE = "FAKE-cloak-value-0123456789";
  const INPUT = `{"apiKey":"${VALUE}"}`;

  test("masks configured fields while preserving shape", () => {
    const result = cloakText(INPUT, "config.json", "/project", state());
    expect(result).not.toContain(VALUE);
    expect(result).toContain('"apiKey":"');
    expect(result).not.toBe(INPUT);
  });
  test("does not alter unmatched paths", () => {
    expect(cloakText(INPUT, "config.txt", "/project", state())).toBe(INPUT);
  });
  test("missing config is safe and reports degraded state", () => {
    const missing = loadState(join(tmpdir(), "definitely-missing-cloak.json"));
    expect(missing.error).toContain("not found");
    expect(cloakText("unchanged", "x.json", "/project", missing)).toBe("unchanged");
  });
});
