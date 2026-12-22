import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isSubagentChild,
  resolveStartupCatchphrase,
  shouldGreetPi,
  speakStartupGreeting,
} from "../src/startup-greeting.ts";

function fixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "startup-greeting-"));
  mkdirSync(join(dir, "LIFEOS", "USER", "DIGITAL_ASSISTANT"), { recursive: true });
  return dir;
}

describe("isSubagentChild", () => {
  test("detects the launcher's unconditional child markers", () => {
    expect(isSubagentChild({})).toBe(false);
    expect(isSubagentChild({ PI_SUBAGENT_ID: "run-1" })).toBe(true);
    expect(isSubagentChild({ PI_SUBAGENT_SESSION: "/x/session.jsonl" })).toBe(true);
    expect(isSubagentChild({ PI_SUBAGENT_AUTO_EXIT: "1", PI_SUBAGENT_SURFACE: "pane" })).toBe(false);
  });
});

describe("shouldGreetPi", () => {
  test("greets startup and resume on desktop main sessions", () => {
    expect(shouldGreetPi("startup", { TERM: "xterm" })).toBe(true);
    expect(shouldGreetPi("resume", { TERM: "xterm" })).toBe(true);
  });

  test("skips headless, subagent and non-start sources", () => {
    expect(shouldGreetPi("startup", {})).toBe(false);
    expect(shouldGreetPi("resume", { TERM: "xterm", PI_SUBAGENT_ID: "run-1" })).toBe(false);
    expect(shouldGreetPi("startup", { TERM: "xterm", PI_SUBAGENT_SESSION: "/x" })).toBe(false);
    expect(shouldGreetPi("reload", { TERM: "xterm" })).toBe(false);
    expect(shouldGreetPi("new", { TERM: "xterm" })).toBe(false);
  });
});

describe("resolveStartupCatchphrase", () => {
  test("reads settings.daidentity.startupCatchphrase and substitutes {name}", () => {
    const dir = fixture();
    try {
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify({ daidentity: { name: "assistant", startupCatchphrase: "{name} booted up" } }),
      );
      expect(resolveStartupCatchphrase(dir)).toBe("assistant booted up");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prefers pi settings.json lifeos.startupCatchphrase over install settings", () => {
    const install = fixture();
    const agentDir = fixture();
    try {
      writeFileSync(
        join(install, "settings.json"),
        JSON.stringify({ daidentity: { name: "assistant", startupCatchphrase: "install phrase" } }),
      );
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ lifeos: { startupCatchphrase: "{name} ready on pi" } }),
      );
      expect(resolveStartupCatchphrase(install, agentDir)).toBe("assistant ready on pi");
    } finally {
      rmSync(install, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test("mutes startup greeting when pi sets lifeos.startupCatchphrase to empty string or false", () => {
    const install = fixture();
    const agentDir = fixture();
    try {
      writeFileSync(
        join(install, "settings.json"),
        JSON.stringify({ daidentity: { name: "assistant", startupCatchphrase: "install phrase" } }),
      );
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ lifeos: { startupCatchphrase: "" } }));
      expect(resolveStartupCatchphrase(install, agentDir)).toBeNull();

      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ lifeos: { startupCatchphrase: false } }));
      expect(resolveStartupCatchphrase(install, agentDir)).toBeNull();
    } finally {
      rmSync(install, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test("falls back to install catchphrase when pi omits startupCatchphrase", () => {
    const install = fixture();
    const agentDir = fixture();
    try {
      writeFileSync(
        join(install, "settings.json"),
        JSON.stringify({ daidentity: { name: "assistant", startupCatchphrase: "booted up" } }),
      );
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ lifeos: { voiceId: "samantha" } }));
      expect(resolveStartupCatchphrase(install, agentDir)).toBe("booted up");
    } finally {
      rmSync(install, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test("falls back to DA_IDENTITY.md frontmatter core.startup_catchphrase", () => {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ daidentity: { name: "assistant" } }));
      writeFileSync(
        join(dir, "LIFEOS", "USER", "DIGITAL_ASSISTANT", "DA_IDENTITY.md"),
        "---\nversion: 1\ncore:\n  startup_catchphrase: \"online and ready\"\n---\n\n# DA Identity\n\n- **Name:** assistant\n",
      );
      expect(resolveStartupCatchphrase(dir)).toBe("online and ready");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns null when nothing is configured or settings are unreadable", () => {
    const dir = fixture();
    try {
      expect(resolveStartupCatchphrase(dir)).toBeNull();
      writeFileSync(join(dir, "settings.json"), "{ not json");
      expect(resolveStartupCatchphrase(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("empty or whitespace-only catchphrase does not greet", () => {
    const dir = fixture();
    try {
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify({ daidentity: { name: "assistant", startupCatchphrase: "   " } }),
      );
      expect(resolveStartupCatchphrase(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("picks one phrase from a startupCatchphrase list and substitutes {name}", () => {
    const install = fixture();
    const agentDir = fixture();
    const origRandom = Math.random;
    try {
      writeFileSync(join(install, "settings.json"), JSON.stringify({ daidentity: { name: "assistant" } }));
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ lifeos: { startupCatchphrase: ["{name} online", "yo man"] } }),
      );
      Math.random = () => 0;
      expect(resolveStartupCatchphrase(install, agentDir)).toBe("assistant online");
      Math.random = () => 0.999;
      expect(resolveStartupCatchphrase(install, agentDir)).toBe("yo man");
    } finally {
      Math.random = origRandom;
      rmSync(install, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test("mutes the greeting when startupCatchphrase is an empty list", () => {
    const install = fixture();
    const agentDir = fixture();
    try {
      writeFileSync(
        join(install, "settings.json"),
        JSON.stringify({ daidentity: { name: "assistant", startupCatchphrase: "install phrase" } }),
      );
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ lifeos: { startupCatchphrase: [] } }));
      expect(resolveStartupCatchphrase(install, agentDir)).toBeNull();
    } finally {
      rmSync(install, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

describe("speakStartupGreeting", () => {
  let received: Array<{ url: string; body: Record<string, unknown> }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      received.push({ url: new URL(req.url).pathname, body: (await req.json()) as Record<string, unknown> });
      return new Response("ok");
    },
  });

  beforeEach(() => {
    received = [];
  });

  afterAll(() => {
    server.stop(true);
  });

  test("POSTs phrase and pi voice_id to Pulse /notify when configured", async () => {
    const install = fixture();
    const agentDir = fixture();
    try {
      writeFileSync(
        join(install, "settings.json"),
        JSON.stringify({ daidentity: { name: "assistant", startupCatchphrase: "booted up" } }),
      );
      const soundFile = join(agentDir, "chime.mp3");
      writeFileSync(soundFile, "fake audio");
      writeFileSync(
        join(agentDir, "settings.json"),
        JSON.stringify({ lifeos: { voiceId: "samantha", startupCatchphrase: "{name} on pi", startupSound: soundFile } }),
      );
      process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
      const ok = await speakStartupGreeting(install, agentDir);
      expect(ok).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0].url).toBe("/notify");
      expect(received[0].body).toEqual({
        title: "assistant ready",
        message: "assistant on pi",
        voice_enabled: true,
        voice_id: "samantha",
        startup_sound: Buffer.from("fake audio").toString("base64"),
      });
    } finally {
      delete process.env.PULSE_URL;
      rmSync(install, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test("omits voice_id when pi settings.json does not specify one", async () => {
    const install = fixture();
    const agentDir = fixture();
    try {
      writeFileSync(
        join(install, "settings.json"),
        JSON.stringify({ daidentity: { name: "assistant", startupCatchphrase: "booted up" } }),
      );
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
      process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
      const ok = await speakStartupGreeting(install, agentDir);
      expect(ok).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0].url).toBe("/notify");
      expect(received[0].body).toEqual({
        title: "assistant ready",
        message: "booted up",
        voice_enabled: true,
      });
    } finally {
      delete process.env.PULSE_URL;
      rmSync(install, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test("returns false without any fetch when no catchphrase is configured", async () => {
    const dir = fixture();
    try {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({}));
      process.env.PULSE_URL = "http://127.0.0.1:1";
      expect(await speakStartupGreeting(dir)).toBe(false);
    } finally {
      delete process.env.PULSE_URL;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("returns false when the voice server is unreachable", async () => {
    const dir = fixture();
    try {
      writeFileSync(
        join(dir, "settings.json"),
        JSON.stringify({ daidentity: { name: "assistant", startupCatchphrase: "booted up" } }),
      );
      process.env.PULSE_URL = "http://127.0.0.1:1";
      expect(await speakStartupGreeting(dir)).toBe(false);
    } finally {
      delete process.env.PULSE_URL;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
