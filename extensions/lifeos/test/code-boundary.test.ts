import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const files = ["bin", "extensions"].flatMap((dir) =>
  readdirSync(join(root, dir), { recursive: true })
    .map(String)
    .filter((path) => path.endsWith(".ts") && !path.includes("/test/") && !path.includes("/tests/") && !path.endsWith(".test.ts") && !path.includes("node_modules/"))
    .map((path) => join(root, dir, path)),
);

test("ISC-7 pi runtime imports are static and do not reach executable LifeOS code", () => {
  expect(files.length).toBeGreaterThan(30);
  for (const path of files) {
    const code = readFileSync(path, "utf8");
    const imports = [...code.matchAll(/\b(?:import|require)\s*\(\s*([^\s)]*)/g)];
    for (const match of imports)
      expect([path, match[0]], `Computed module import in ${path}`).toSatisfy(
        ([, call]: string[]) => /^[\w]+\s*\(\s*["']/.test(call),
      );
    for (const match of code.matchAll(/(?:\bfrom\s*|\bimport\s*\(|\brequire\s*\()\s*["']([^"']+)/g))
      expect(match[1], `Cross-repo import in ${path}`).not.toMatch(/(?:^|\/)\.claude\/|LIFEOS\/|skills\/LifeOSHooks\/|^\//);
  }
});
