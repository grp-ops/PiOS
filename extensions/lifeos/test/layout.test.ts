import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../..");

test("ISC-13 nothing reads permission rules from the install's settings.json", () => {
  const files = readdirSync(resolve(ROOT, "extensions/lifeos"), {
    recursive: true,
  })
    .map(String)
    .filter((f) => f.endsWith(".ts") && !f.startsWith("test"));
  for (const f of files)
    expect(
      readFileSync(resolve(ROOT, "extensions/lifeos", f), "utf8"),
    ).not.toMatch(/\.permissions\b/);
});
