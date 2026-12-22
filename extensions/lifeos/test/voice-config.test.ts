import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePromptModel, parseVoiceId, readPiPromptModel, readPiVoiceConfig, syncPiVoiceEnv } from "../src/voice-config.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-voice-config-"));
}

describe("parseVoiceId", () => {
  test("accepts safe pocket-tts voice identifiers", () => {
    expect(parseVoiceId("samantha")).toBe("samantha");
    expect(parseVoiceId("  alt-mk3.wav  ")).toBe("alt-mk3.wav");
    expect(parseVoiceId("assistant_01")).toBe("assistant_01");
  });

  test("rejects empty, non-string, and path-traversal values", () => {
    expect(parseVoiceId("")).toBeNull();
    expect(parseVoiceId("   ")).toBeNull();
    expect(parseVoiceId(null)).toBeNull();
    expect(parseVoiceId(42)).toBeNull();
    expect(parseVoiceId("../escape")).toBeNull();
    expect(parseVoiceId("foo..bar")).toBeNull();
    expect(parseVoiceId("bad voice")).toBeNull();
    expect(parseVoiceId("/etc/passwd")).toBeNull();
  });
});

describe("readPiVoiceConfig", () => {
  test("reads voiceId and startupCatchphrase from settings.json lifeos block", () => {
    const dir = tempDir();
    try {
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify({
          theme: "dark",
          lifeos: { voiceId: "samantha", startupCatchphrase: "{name} ready on pi" },
        }),
      );
      expect(readPiVoiceConfig(dir)).toEqual({
        voiceId: "samantha",
        startupCatchphrase: "{name} ready on pi",
        startupSound: undefined,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns empty string when startupCatchphrase is empty or false to mute", () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ lifeos: { startupCatchphrase: "" } }));
      expect(readPiVoiceConfig(dir).startupCatchphrase).toBe("");
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ lifeos: { startupCatchphrase: "   " } }));
      expect(readPiVoiceConfig(dir).startupCatchphrase).toBe("");
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ lifeos: { startupCatchphrase: false } }));
      expect(readPiVoiceConfig(dir).startupCatchphrase).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns defaults when settings.json is missing, malformed, or has no lifeos block", () => {
    const dir = tempDir();
    try {
      expect(readPiVoiceConfig(dir)).toEqual({ voiceId: null, startupCatchphrase: undefined, startupSound: undefined });
      writeFileSync(join(dir, "settings.json"), "{ invalid");
      expect(readPiVoiceConfig(dir)).toEqual({ voiceId: null, startupCatchphrase: undefined, startupSound: undefined });
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark" }));
      expect(readPiVoiceConfig(dir)).toEqual({ voiceId: null, startupCatchphrase: undefined, startupSound: undefined });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readPiVoiceConfig startupCatchphrase as a list", () => {
  test("keeps string entries and drops non-string or blank ones", () => {
    const dir = tempDir();
    try {
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify({ lifeos: { startupCatchphrase: ["yo man", 42, null, "  ", "pi online"] } }),
      );
      expect(readPiVoiceConfig(dir).startupCatchphrase).toEqual(["yo man", "pi online"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parses an empty array to an empty list", () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ lifeos: { startupCatchphrase: [] } }));
      expect(readPiVoiceConfig(dir).startupCatchphrase).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("syncPiVoiceEnv", () => {
  test("sets LIFEOS_VOICE_ID when configured and clears it when removed", () => {
    const dir = tempDir();
    const env: NodeJS.ProcessEnv = {};
    try {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ lifeos: { voiceId: "samantha" } }));
      expect(syncPiVoiceEnv(dir, env)).toBe("samantha");
      expect(env.LIFEOS_VOICE_ID).toBe("samantha");

      writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark" }));
      expect(syncPiVoiceEnv(dir, env)).toBeNull();
      expect(env.LIFEOS_VOICE_ID).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readPiPromptModel", () => {
  test("validates and reads lifeos.promptModel from settings.json", () => {
    expect(parsePromptModel("local-fast")).toBe("local-fast");
    expect(parsePromptModel("gemma4:e2b")).toBe("gemma4:e2b");
    expect(parsePromptModel("../bad")).toBeNull();
    expect(parsePromptModel("bad model")).toBeNull();
    expect(parsePromptModel("")).toBeNull();

    const dir = tempDir();
    try {
      expect(readPiPromptModel(dir)).toBeNull();
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ lifeos: { promptModel: "local-fast" } }));
      expect(readPiPromptModel(dir)).toBe("local-fast");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readPiVoiceConfig startupSound", () => {
  test("reads an optional startupSound path and trims it", () => {
    const dir = tempDir();
    try {
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify({ lifeos: { startupSound: "  ~/assets/fart.mp3  " } }),
      );
      expect(readPiVoiceConfig(dir).startupSound).toBe("~/assets/fart.mp3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startupSound is undefined when absent, blank, or not a string", () => {
    const dir = tempDir();
    try {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ lifeos: {} }));
      expect(readPiVoiceConfig(dir).startupSound).toBeUndefined();
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ lifeos: { startupSound: "   " } }));
      expect(readPiVoiceConfig(dir).startupSound).toBeUndefined();
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ lifeos: { startupSound: 42 } }));
      expect(readPiVoiceConfig(dir).startupSound).toBeUndefined();
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ lifeos: { startupSound: false } }));
      expect(readPiVoiceConfig(dir).startupSound).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
