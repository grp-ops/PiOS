import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const install = join(homedir(), ".claude");
const plugin = readFileSync(
  join(install, "skills/LifeOSHooks/hooks/LifeOSHooks.ts"),
  "utf8",
);
const map = readFileSync(
  join(install, "LIFEOS/MEMORY/WORK/20261109-pi-native-lifeoshooks/CAPABILITY_MAP.md"),
  "utf8",
);

test("ISC-1 every plugin registration has exactly one disposition and a probe", () => {
  const registrations = [...plugin.matchAll(/^\s*on\("([^"]+)"(?:,\s*\{\s*component:\s*"([^"]+)")?/gm)]
    .map((m) => m[2] ? `${m[1]} ${m[2]}` : m[1]!);
  const rows = [...map.matchAll(/^\| `([^`]+)`(?: \(([^)]+)\))? \| ([^|]+) \| ([^|]+) \|$/gm)]
    .map((m) => ({ name: m[2] ? `${m[1]} ${m[2]}` : m[1]!, owner: m[3]!, probe: m[4]! }));
  expect(registrations.length).toBeGreaterThan(0);
  expect(rows).toHaveLength(registrations.length);
  expect(rows.map((r) => r.name).sort()).toEqual(registrations.sort());
  for (const row of rows) {
    expect(row.owner.trim().length).toBeGreaterThan(12);
    expect(row.probe.trim().length).toBeGreaterThan(12);
  }
});

test("the outcome-gap inventory covers every registration without calling gaps passes", () => {
  const section = map.split(/^## Outcome gap assessment(?:, [^\n]+)?$/m)[1]?.split(/^## /m)[0];
  expect(section).toBeDefined();
  const registrations = [...plugin.matchAll(/^\s*on\("([^"]+)"(?:,\s*\{\s*component:\s*"([^"]+)")?/gm)]
    .map((m) => m[2] ? `${m[1]} ${m[2]}` : m[1]!);
  const rows = [...section!.matchAll(/^\| ([^|]+) \| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/gm)]
    .filter((m) => m[1] !== "User outcome");
  expect(rows.length).toBeGreaterThan(0);
  const covered = new Set<string>();
  for (const row of rows) {
    for (const [, registration] of row[2]!.matchAll(/`([^`]+)`/g)) covered.add(registration!);
    expect(row[1]!.trim().length).toBeGreaterThan(12);
    expect(row[3]!.trim().length).toBeGreaterThan(12);
    expect(row[4]!.trim().length).toBeGreaterThan(12);
  }
  expect([...covered].sort()).toEqual(registrations.sort());
});
