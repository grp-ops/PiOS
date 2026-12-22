import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";

import { boundModelText } from "../output.ts";

describe("external model output bounding", () => {
  test("preserves small output byte-for-byte", () => {
    const result = boundModelText("alpha\nbeta");
    expect(result).toEqual({
      text: "alpha\nbeta",
      truncated: false,
      totalBytes: 10,
      totalLines: 2,
      outputBytes: 10,
      outputLines: 2,
    });
  });

  test("bounds bytes, reports omission, and writes no full-output path", () => {
    const input = "x".repeat(DEFAULT_MAX_BYTES * 2);
    const result = boundModelText(input);
    expect(result.truncated).toBe(true);
    expect(result.totalBytes).toBe(DEFAULT_MAX_BYTES * 2);
    expect(result.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(result.text).toContain("External output truncated");
    expect(result.text).toContain("Omitted content was not saved");
    expect(result.text).not.toMatch(/(?:\/tmp\/|full output|saved to:)/i);
  });

  test("omits an oversized first line rather than hiding the following source", () => {
    const result = boundModelText("x".repeat(DEFAULT_MAX_BYTES * 2) + "\nuseful source");
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("useful source");
    expect(result.text).not.toContain("x".repeat(100));
    expect(result.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    const singleLine = boundModelText("z".repeat(DEFAULT_MAX_BYTES * 2));
    expect(singleLine.text).toContain("z".repeat(100));
    expect(singleLine.outputBytes).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
  });

  test("uses Pi line-count semantics for empty and trailing-newline output", () => {
    expect(boundModelText("").totalLines).toBe(0);
    expect(boundModelText("x\n").totalLines).toBe(1);
    const exact = Array.from(
      { length: DEFAULT_MAX_LINES },
      (_, index) => `line-${index}`,
    ).join("\n") + "\n";
    const result = boundModelText(exact);
    expect(result.totalLines).toBe(DEFAULT_MAX_LINES);
    expect(result.outputLines).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
  });

  test("bounds line count including the notice", () => {
    const input = Array.from({ length: DEFAULT_MAX_LINES * 2 }, (_, index) => `line-${index}`).join("\n");
    const result = boundModelText(input);
    expect(result.truncated).toBe(true);
    expect(result.outputLines).toBeLessThanOrEqual(DEFAULT_MAX_LINES);
    expect(result.totalLines).toBe(DEFAULT_MAX_LINES * 2);
  });
});
