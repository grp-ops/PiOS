import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

const HOST_PACKAGES = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];

describe("package.json Pi package manifest (ISC-10)", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
    name?: string;
    license?: string;
    private?: boolean;
    keywords?: string[];
    pi?: { extensions?: string[]; prompts?: string[]; themes?: string[] };
    peerDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };

  test("declares public pi-package metadata and MIT license", () => {
    expect(pkg.private).not.toBe(true);
    expect(pkg.license).toBe("MIT");
    expect(pkg.keywords).toContain("pi-package");
  });

  test("declares all five Pi host packages in peerDependencies only", () => {
    for (const host of HOST_PACKAGES) {
      expect(pkg.peerDependencies?.[host]).toBe("*");
      expect(pkg.dependencies?.[host]).toBeUndefined();
    }
  });

  test("pi manifest entries resolve to existing files or patterns", () => {
    expect(Array.isArray(pkg.pi?.extensions)).toBe(true);
    expect(pkg.pi!.extensions!.length).toBeGreaterThanOrEqual(10);
    for (const ext of pkg.pi!.extensions!) {
      expect(existsSync(join(ROOT, ext))).toBe(true);
    }
    expect(pkg.pi?.prompts).toContain("./prompts/*.md");
    expect(pkg.pi?.themes).toContain("./themes/*.json");
  });
});
