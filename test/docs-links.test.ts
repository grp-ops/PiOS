import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

describe("README documentation and local links (ISC-14)", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");

  test("contains install, prerequisites, architecture, and checks sections", () => {
    expect(readme).toContain("## Install");
    expect(readme).toContain("## Prerequisites");
    expect(readme).toContain("## Architecture");
    expect(readme).toContain("## Checks");
    expect(readme).toContain("pi install");
  });

  test("every relative markdown link resolves to an existing file", () => {
    const linkRe = /\[[^\]]+\]\(([^)]+)\)/g;
    const missing: string[] = [];
    for (const match of readme.matchAll(linkRe)) {
      const target = match[1]!.split("#")[0]!.trim();
      if (!target || /^(?:https?:|mailto:|file:)/.test(target)) continue;
      if (!existsSync(join(ROOT, target))) missing.push(target);
    }
    expect(missing).toEqual([]);
  });
});
