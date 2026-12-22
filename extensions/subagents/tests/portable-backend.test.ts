import { describe, expect, test } from "bun:test";
import {
  activeBackend,
  closeSurface,
  createSurface,
  isHerdrAvailable,
  isMuxAvailable,
  pollForExit,
  readScreen,
  sendCommand,
} from "../herdr.ts";

describe("portable subagent backend (ISC-27)", () => {
  test("selects portable backend when herdr env is absent and runs a command to completion", async () => {
    const prevEnv = process.env.HERDR_ENV;
    const prevPane = process.env.HERDR_PANE_ID;
    delete process.env.HERDR_ENV;
    delete process.env.HERDR_PANE_ID;
    try {
      expect(isHerdrAvailable()).toBe(false);
      expect(activeBackend()).toBe("portable");
      expect(isMuxAvailable()).toBe(true);

      const surface = createSurface("probe");
      expect(surface.startsWith("proc:")).toBe(true);

      sendCommand(surface, "echo portable-ok");
      const controller = new AbortController();
      const result = await pollForExit(surface, controller.signal, { interval: 25 });
      expect(result.reason).toBe("sentinel");
      expect(result.exitCode).toBe(0);
      expect(readScreen(surface, 20)).toContain("portable-ok");

      closeSurface(surface);
      expect(() => readScreen(surface, 5)).toThrow();
    } finally {
      if (prevEnv !== undefined) process.env.HERDR_ENV = prevEnv;
      if (prevPane !== undefined) process.env.HERDR_PANE_ID = prevPane;
    }
  });
});
