import { expect, test } from "bun:test";
import { parseVoiceAction, piVoiceMode } from "../src/voice-mode";

test("slash command accepts only toggle, on, off or status", () => {
  expect(parseVoiceAction("")).toBe("toggle");
  expect(parseVoiceAction(" on ")).toBe("on");
  expect(parseVoiceAction("status")).toBe("status");
  expect(parseVoiceAction("off more")).toBeNull();
});

test("pi voice sends session and action to loopback owner", async () => {
  let request: Request | undefined;
  const on = await piVoiceMode("session-1", "toggle", async (input, init) => {
    request = new Request(input, init);
    return Response.json({ on: true });
  });
  expect(on).toBe(true);
  expect(request!.url).toBe("http://127.0.0.1:31337/hooks/pi-voice");
  expect(await request!.json()).toEqual({ sessionId: "session-1", action: "toggle" });
});

test("pi voice refuses an outbound Pulse URL", async () => {
  await expect(piVoiceMode("session-1", "on", async () => Response.json({ on: true }), "https://example.org"))
    .rejects.toThrow("loopback");
});
