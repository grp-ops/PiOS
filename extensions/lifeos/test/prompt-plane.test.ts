import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchPiPrompt, resolvePiTranscriptSource } from "../src/prompt-plane.ts";

describe("resolvePiTranscriptSource", () => {
  test("returns real file size for persisted session, pending ENOENT for first prompt, and marker for --no-session", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-prompt-source-"));
    try {
      const existing = join(dir, "persisted.jsonl");
      writeFileSync(existing, '{"type":"session","id":"s1"}\n');
      expect(resolvePiTranscriptSource({ getSessionId: () => "s1", getSessionFile: () => existing })).toEqual({
        transcriptPath: existing,
        piTranscriptOffset: 29,
        sessionFile: existing,
        transcriptPending: false,
        noSession: false,
      });

      const pending = join(dir, "pending.jsonl");
      expect(resolvePiTranscriptSource({ getSessionId: () => "s2", getSessionFile: () => pending })).toEqual({
        transcriptPath: pending,
        piTranscriptOffset: 0,
        sessionFile: pending,
        transcriptPending: true,
        noSession: false,
      });

      expect(resolvePiTranscriptSource({ getSessionId: () => "s3", getSessionFile: () => undefined })).toEqual({
        transcriptPath: "pi://no-session/s3",
        piTranscriptOffset: 0,
        transcriptPending: false,
        noSession: true,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dispatchPiPrompt", () => {
  let received: Record<string, unknown> | null = null;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/hooks/pi-prompt") {
        received = (await req.json()) as Record<string, unknown>;
        return Response.json({ ok: true, started: ["TurnRecord"], errors: [], totalMs: 1.2 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  beforeEach(() => {
    received = null;
  });

  afterAll(() => {
    server.stop(true);
  });

  test("POSTs native prompt payload to /hooks/pi-prompt and fails open when unreachable", async () => {
    process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
    try {
      const res = await dispatchPiPrompt({
        sessionId: "s1",
        cwd: "/tmp",
        prompt: "ship it",
        model: "gemini-4-neon",
        transcriptPath: "pi://no-session/s1",
        piTranscriptOffset: 0,
        agentDir: "/tmp/pi",
        transcriptPending: false,
        noSession: true,
        channel: "desktop",
        voiceId: "jean",
        promptModel: "local-fast",
        nativePromptVersion: 1,
      });
      expect(res).toEqual({ ok: true });
      expect(received).toMatchObject({
        sessionId: "s1",
        prompt: "ship it",
        transcriptPath: "pi://no-session/s1",
        noSession: true,
        channel: "desktop",
        voiceId: "jean",
        promptModel: "local-fast",
        nativePromptVersion: 1,
      });
    } finally {
      delete process.env.PULSE_URL;
    }

    process.env.PULSE_URL = "http://127.0.0.1:1";
    try {
      const failed = await dispatchPiPrompt(
        {
          sessionId: "s1",
          prompt: "hi",
          transcriptPath: "pi://no-session/s1",
          piTranscriptOffset: 0,
          agentDir: "/tmp/pi",
          transcriptPending: false,
          noSession: true,
          nativePromptVersion: 1,
        },
        300,
      );
      expect(failed.ok).toBe(false);
    } finally {
      delete process.env.PULSE_URL;
    }
  });
});
