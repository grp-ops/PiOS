import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ENV_ALLOWLIST, buildSafeEnv } from "../src/adapter/index.ts";

const ROOT = join(import.meta.dir, "..");
const SCANNED = ["src", "bin"];

// Every .ts file under the scanned roots.
function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) out.push(p);
    }
  };
  for (const s of SCANNED) walk(join(ROOT, s));
  return out;
}

// Patterns that copy the whole parent environment.
const SPREAD_PATTERNS: readonly RegExp[] = [
  /\.\.\.\s*process\.env\b/,
  /Object\.assign\([^)]*process\.env\b/,
  /\benv\s*:\s*process\.env\b/,
  /\benv\s*:\s*Bun\.env\b/,
  /\.\.\.\s*Bun\.env\b/,
  /structuredClone\(\s*process\.env\s*\)/,
];

// Subprocess entry points.
const SPAWN_CALL = /(?:(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)|\bBun\.spawn(?:Sync)?)\s*\(/g;

describe("subprocess environment allowlist (ISC-5)", () => {
  test("no file in src/ or bin/ spreads or forwards the parent environment", () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const re of SPREAD_PATTERNS) if (re.test(text)) violations.push(`${relative(ROOT, file)}: ${re.source}`);
    }
    expect(violations).toEqual([]);
  });

  test("every subprocess call passes env: buildSafeEnv(...)", () => {
    const violations: string[] = [];
    let calls = 0;
    for (const file of sourceFiles()) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(SPAWN_CALL)) {
        calls++;
        const window = text.slice(m.index, m.index + 600);
        if (!/\benv\s*:\s*buildSafeEnv\(/.test(window)) violations.push(`${relative(ROOT, file)} at offset ${m.index}`);
      }
    }
    expect(calls).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });

  test("buildSafeEnv copies only the allowlist plus named extras", () => {
    process.env.PIOS_ENV_SENTINEL = "must-not-leak";
    try {
      const env = buildSafeEnv({ EXTRA_ONE: "1" });
      expect(env.PIOS_ENV_SENTINEL).toBeUndefined();
      expect(env.EXTRA_ONE).toBe("1");
      for (const k of Object.keys(env)) expect([...ENV_ALLOWLIST, "EXTRA_ONE"]).toContain(k);
      expect(typeof env.PATH).toBe("string");
    } finally {
      delete process.env.PIOS_ENV_SENTINEL;
    }
  });

  test("buildSafeEnv supplies a PATH when the parent has none", () => {
    const prior = process.env.PATH;
    delete process.env.PATH;
    try {
      expect(buildSafeEnv().PATH).toBe("/usr/local/bin:/usr/bin:/bin");
    } finally {
      process.env.PATH = prior;
    }
  });

  test("buildSafeEnv rejects invalid names and NUL values", () => {
    expect(() => buildSafeEnv({ "BAD NAME": "x" })).toThrow();
    expect(() => buildSafeEnv({ OK: "a\0b" })).toThrow();
  });
});
