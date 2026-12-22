import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paintPiHerdrTab } from "../extensions/lifeos/src/herdr-tab-name.ts";
import { readPiPromptModel, readPiVoiceConfig } from "../extensions/lifeos/src/voice-config.ts";

describe("optional integrations stay silent no-ops when absent (ISC-29)", () => {
  test("herdr tab painting returns false cleanly when HERDR_ENV is unset", () => {
    const ok = paintPiHerdrTab("sample task", "main", undefined, { PATH: process.env.PATH ?? "" });
    expect(ok).toBe(false);
  });

  test("voice config and prompt model default to null/undefined on blank agent dir", () => {
    const dir = mkdtempSync(join(tmpdir(), "pios-opt-"));
    try {
      expect(readPiVoiceConfig(dir)).toEqual({
        voiceId: null,
        startupCatchphrase: undefined,
        startupSound: undefined,
      });
      expect(readPiPromptModel(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
