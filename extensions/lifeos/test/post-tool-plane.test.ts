import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  claudeToolInput,
  claudeToolName,
  claudeToolResponse,
  postToolFeedbackText,
  requestPostToolFeedback,
} from "../src/post-tool-plane.ts";

let server: ReturnType<typeof Bun.serve>;
let mode: "ok" | "malformed" | "httpError" | "delay" | "longDelay" | "streamNative" = "ok";
let posts = 0;
let lastBody: unknown = null;
const priorPulseUrl = process.env.PULSE_URL;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/hooks/pi-post-tool") {
        return new Response("not found", { status: 404 });
      }
      posts++;
      lastBody = await req.json();
      if (mode === "streamNative") {
        return new Response(new ReadableStream({
          start(controller) {
            const encode = (row: unknown) => controller.enqueue(new TextEncoder().encode(JSON.stringify(row) + "\n"));
            encode({ accepted: true });
            const heartbeat = setInterval(() => encode({ heartbeat: true }), 500);
            setTimeout(() => { clearInterval(heartbeat); encode({ ok: true, feedback: ["native observer result"] }); controller.close(); }, 1350);
          },
        }), { headers: { "content-type": "application/x-ndjson" } });
      }
      if (mode === "httpError") return new Response("nope", { status: 500 });
      if (mode === "malformed") return Response.json({ ok: true, feedback: "not-an-array" });
      if (mode === "delay") await new Promise((resolve) => setTimeout(resolve, 300));
      if (mode === "longDelay") await new Promise((resolve) => setTimeout(resolve, 1350));
      return Response.json({ ok: true, feedback: ["ALGO: probe", "", 42], errors: [], totalMs: 2 });
    },
  });
  process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
  if (priorPulseUrl === undefined) delete process.env.PULSE_URL;
  else process.env.PULSE_URL = priorPulseUrl;
});

const payload = {
  sessionId: "s1",
  cwd: "/tmp",
  toolName: "Bash",
  toolInput: { command: "true" },
  toolResponse: { output: "ok", content: [{ type: "text", text: "ok" }], is_error: false },
  isError: false,
};

describe("requestPostToolFeedback", () => {
  test("returns trimmed feedback lines and posts the normalized payload", async () => {
    mode = "ok";
    const feedback = await requestPostToolFeedback(payload);
    expect(feedback).toEqual(["ALGO: probe"]);
    const sent = lastBody as Record<string, unknown>;
    expect(sent.sessionId).toBe("s1");
    expect(sent.toolName).toBe("Bash");
    expect(sent.isError).toBe(false);
    expect(sent.toolResponse).toMatchObject({ output: "ok", is_error: false });
  });

  test("fails open on a malformed answer", async () => {
    mode = "malformed";
    expect(await requestPostToolFeedback(payload)).toEqual([]);
  });

  test("fails open on a non-ok status", async () => {
    mode = "httpError";
    expect(await requestPostToolFeedback(payload)).toEqual([]);
  });

  test("fails open on a short timeout", async () => {
    mode = "delay";
    expect(await requestPostToolFeedback(payload, 50)).toEqual([]);
    mode = "ok";
  });

  test("a matched >1.2s response is lost with today's default; a longer per-request deadline delivers it", async () => {
    mode = "longDelay";
    expect(await requestPostToolFeedback(payload)).toEqual([]);
    expect(await requestPostToolFeedback(payload, 3000)).toEqual(["ALGO: probe"]);
    mode = "ok";
  });

  test("a native observer's acknowledged stream survives 1.2s without a long outage timeout", async () => {
    mode = "streamNative";
    try {
      expect(await requestPostToolFeedback({ ...payload, nativeObserverVersion: 1 }, 1200, 8000))
        .toEqual(["native observer result"]);
    } finally { mode = "ok"; }
  });

  test("fails open when Pulse is unreachable", async () => {
    process.env.PULSE_URL = "http://127.0.0.1:1";
    expect(await requestPostToolFeedback(payload, 100)).toEqual([]);
    process.env.PULSE_URL = `http://127.0.0.1:${server.port}`;
    expect(posts).toBeGreaterThan(0);
  });
});

describe("Claude-shaped payload helpers", () => {
  test("maps pi tool names and inputs to Claude hook names", () => {
    expect(claudeToolName("bash")).toBe("Bash");
    expect(claudeToolName("monitor_bash")).toBe("Bash");
    expect(claudeToolName("powershell")).toBe("Bash");
    expect(claudeToolName("read")).toBe("Read");
    expect(claudeToolName("custom")).toBe("custom");
    expect(claudeToolInput("read", { path: "/tmp/a.txt" }, "/cwd")).toMatchObject({ file_path: "/tmp/a.txt" });
    expect(claudeToolInput("read", { path: "sub/a.txt" }, "/work/proj"))
      .toMatchObject({ file_path: "/work/proj/sub/a.txt" });
    expect(claudeToolInput("write", { path: "./ISA.md", content: "x" }, "/work/proj"))
      .toMatchObject({ file_path: "/work/proj/ISA.md" });
    expect(claudeToolInput("edit", { path: "/tmp/a.txt", edits: [{ oldText: "a", newText: "b" }] }, "/cwd"))
      .toMatchObject({ file_path: "/tmp/a.txt", old_string: "a", new_string: "b" });
    expect(claudeToolInput("grep", { pattern: "x", ignoreCase: true }, "/cwd")).toMatchObject({ "-i": true });
  });

  test("renders tool response text and the feedback block", () => {
    const response = claudeToolResponse([{ type: "text", text: "one" }, { type: "text", text: "two" }], true);
    expect(response).toMatchObject({ output: "one\ntwo", is_error: true });
    expect(postToolFeedbackText([])).toBeNull();
    expect(postToolFeedbackText(["ALGO: probe"])).toBe("\n\n[PostToolUse hook feedback]\nALGO: probe");
  });

  test("a child session drops primary-only Algorithm nudges and keeps hygiene feedback", () => {
    const lines = ["🧭 ALGO-NUDGE: scaffold the ISA now", "[comment lint] shorten this comment"];
    expect(postToolFeedbackText(lines, { primarySession: true })).toContain("ALGO-NUDGE");
    const child = postToolFeedbackText(lines, { primarySession: false });
    expect(child).not.toContain("ALGO-NUDGE");
    expect(child).toContain("[comment lint]");
    expect(postToolFeedbackText(["🧭 ALGO-NUDGE: only this"], { primarySession: false })).toBeNull();
  });
});
