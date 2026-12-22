import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ReliableIO } from "../lib/reliability/io.ts";

describe("non-throwing degraded I/O", () => {
  test("reports failure without throwing and exposes degraded state", async () => {
    const warnings: string[] = [];
    const io = new ReliableIO({ now: () => 100, warn: (message) => warnings.push(message) });
    const result = await io.run("audit", async () => {
      throw new Error("disk unavailable");
    });

    expect(result.ok).toBe(false);
    expect(io.snapshot()).toEqual({
      degraded: true,
      failureCount: 1,
      lastFailure: {
        operation: "audit",
        message: "Error: disk unavailable",
        at: 100,
      },
    });
    expect(warnings).toHaveLength(1);
  });

  test("rate-limits warnings while recording every failure", async () => {
    const warnings: string[] = [];
    const times = [0, 1_000, 31_000];
    const io = new ReliableIO({
      warningIntervalMs: 30_000,
      now: () => times.shift() ?? 31_000,
      warn: (message) => warnings.push(message),
    });
    for (let index = 0; index < 3; index += 1) {
      await io.run(`failure-${index}`, async () => {
        throw new Error("no I/O");
      });
    }
    expect(io.snapshot().failureCount).toBe(3);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("failure-0");
    expect(warnings[1]).toContain("failure-2");
  });

  test("a broken warning sink still never escapes", async () => {
    const io = new ReliableIO({
      warn: () => {
        throw new Error("stderr unavailable");
      },
    });
    const result = await io.run("write", async () => {
      throw new Error("filesystem unavailable");
    });
    expect(result.ok).toBe(false);
    expect(io.snapshot().degraded).toBe(true);
  });

  test("successful later I/O does not erase degraded-state evidence", async () => {
    const io = new ReliableIO({ warn: () => undefined });
    await io.run("first", async () => {
      throw new Error("first failure");
    });
    const success = await io.run("second", async () => "ok");
    expect(success).toMatchObject({ ok: true, value: "ok" });
    expect(success.state.degraded).toBe(true);
    expect(success.state.failureCount).toBe(1);
  });

  test("rotates at the byte bound and prunes old archives", async () => {
    const root = mkdtempSync(join(tmpdir(), "reliable-rotation-"));
    const path = join(root, "audit.jsonl");
    const io = new ReliableIO({ warn: () => undefined });
    for (let index = 0; index < 6; index++) {
      const result = await io.appendTextRotating(path, `${index}`.repeat(12), { maxBytes: 20, maxArchives: 2 });
      expect(result.ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const archives = readdirSync(root).filter((name) => name.startsWith("audit.jsonl."));
    expect(archives.length).toBeLessThanOrEqual(2);
    expect(readFileSync(path, "utf8").length).toBeLessThanOrEqual(20);
  });
});

// Cell 3.0 no longer fails closed on audit failure. A full or read-only disk
// used to block every subsequent tool call, which is a worse outcome than an
// incomplete log: the decisions themselves are unaffected and still surface to
// the user. The integration proof lives in tests/extension-wiring.test.ts
// ("an unwritable audit sink never turns an allowed call into a block").
test("a failed audit append reports failure instead of throwing", async () => {
  const io = new ReliableIO({ warn: () => undefined });
  const result = await io.appendTextRotating(
    "/proc/cell-does-not-exist/audit.jsonl",
    "{}\n",
    { maxBytes: 1_024, maxArchives: 2 },
  );
  expect(result.ok).toBe(false);
  expect(io.snapshot().degraded).toBe(true);
});
