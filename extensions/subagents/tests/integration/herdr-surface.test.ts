/**
 * Integration tests for the Herdr surface layer.
 *
 * These tests exercise real Herdr operations: creating panes,
 * sending commands, reading screen output, and closing panes.
 * No LLM calls - fast and free. Run inside a Herdr-managed pane.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import {
  getAvailableBackends,
  createTestEnv,
  cleanupTestEnv,
  createTrackedSurface,
  getFocusedSurface,
  surfaceExists,
  untrackSurface,
  sendCommand,
  sendLongCommand,
  readScreen,
  readScreenAsync,
  closeSurface,
  sleep,
  uniqueId,
  waitForFile,
  waitForScreen,
  screenContainsLiteral,
  type TestEnv,
} from "./harness.ts";

const backends = getAvailableBackends();
const SHELL_READY_DELAY_MS = Number(process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS ?? "500");

if (backends.length === 0) {
  console.log("⚠️  Herdr is not available - skipping Herdr surface integration tests");
  console.log("   Run inside a Herdr-managed pane to enable these tests.");
}

for (const backend of backends) {
  describe(`herdr-surface [${backend}]`, { timeout: 60_000 }, () => {
    let env: TestEnv;

    before(() => {
      env = createTestEnv();
    });

    after(() => {
      cleanupTestEnv(env);
    });

    it("keeps the currently focused pane unchanged while creating subagent surfaces", async () => {
      const focusedBefore = getFocusedSurface();
      assert.ok(focusedBefore, "Expected one focused pane in the Herdr workspace");

      const childA = createTrackedSurface(env, "focus-child-a");
      await sleep(SHELL_READY_DELAY_MS);
      assert.equal(getFocusedSurface(), focusedBefore);

      const childB = createTrackedSurface(env, "focus-child-b");
      await sleep(SHELL_READY_DELAY_MS);
      assert.equal(getFocusedSurface(), focusedBefore);

      const markerA = uniqueId();
      const markerB = uniqueId();
      sendCommand(childA, `echo "FOCUS_A_${markerA}"`);
      sendCommand(childB, `echo "FOCUS_B_${markerB}"`);

      await Promise.all([
        waitForScreen(childA, new RegExp(`FOCUS_A_${markerA}`), 20_000, 50),
        waitForScreen(childB, new RegExp(`FOCUS_B_${markerB}`), 20_000, 50),
      ]);
      assert.equal(getFocusedSurface(), focusedBefore);
    });

    it("creates a surface, sends a command, reads output, and closes only that surface", async () => {
      const surface = createTrackedSurface(env, "echo-test");
      await sleep(SHELL_READY_DELAY_MS);

      const marker = uniqueId();
      sendCommand(surface, `echo "MARKER_${marker}"`);
      await waitForScreen(surface, new RegExp(`MARKER_${marker}`), 10_000, 50);

      const screen = readScreen(surface, 50);
      assert.ok(
        screenContainsLiteral(screen, `MARKER_${marker}`),
        `Expected screen to contain MARKER_${marker}. Got:\n${screen}`,
      );

      const focusedBeforeClose = getFocusedSurface();
      closeSurface(surface);
      untrackSurface(env, surface);
      assert.equal(surfaceExists(surface), false);
      assert.equal(getFocusedSurface(), focusedBeforeClose);
    });

    it("preserves shell special characters in echo output", async () => {
      const surface = createTrackedSurface(env, "escape-test");
      await sleep(SHELL_READY_DELAY_MS);

      const marker = uniqueId();
      sendCommand(surface, `echo 'SPEC_${marker}_$HOME_"quotes"_done'`);
      const screen = await waitForScreen(surface, new RegExp(`SPEC_${marker}`), 10_000, 50);

      assert.ok(screenContainsLiteral(screen, "$HOME"), `Expected literal $HOME in output. Got:\n${screen}`);
    });

    it("sends a long command via script file without truncation", async () => {
      const surface = createTrackedSurface(env, "long-cmd-test");
      await sleep(SHELL_READY_DELAY_MS);

      const marker = uniqueId();
      const longValue = "X".repeat(500);
      const filePath = `/tmp/pi-herdr-long-${marker}.txt`;
      const command = `printf '%s' '${longValue}' > ${filePath} && echo "LONG_${marker}_END"`;

      sendLongCommand(surface, command);
      await waitForScreen(surface, new RegExp(`LONG_${marker}_END`), 10_000, 50);
      const content = await waitForFile(filePath, 10_000);
      assert.equal(content, longValue, "Expected the script-backed command to preserve all bytes");
      try {
        unlinkSync(filePath);
      } catch {}
    });

    it("reads screen asynchronously", async () => {
      const surface = createTrackedSurface(env, "async-read-test");
      await sleep(SHELL_READY_DELAY_MS);

      const marker = uniqueId();
      sendCommand(surface, `echo "ASYNC_${marker}"`);
      await waitForScreen(surface, new RegExp(`ASYNC_${marker}`), 10_000, 50);

      const screen = await readScreenAsync(surface, 50);
      assert.ok(screenContainsLiteral(screen, `ASYNC_${marker}`), `Async read should find marker. Got:\n${screen}`);
    });

    it("manages multiple surfaces concurrently", async () => {
      const s1 = createTrackedSurface(env, "multi-1");
      const s2 = createTrackedSurface(env, "multi-2");
      await sleep(SHELL_READY_DELAY_MS);

      const m1 = uniqueId();
      const m2 = uniqueId();
      sendCommand(s1, `echo "S1_${m1}"`);
      sendCommand(s2, `echo "S2_${m2}"`);
      await Promise.all([
        waitForScreen(s1, new RegExp(`S1_${m1}`), 10_000, 50),
        waitForScreen(s2, new RegExp(`S2_${m2}`), 10_000, 50),
      ]);

      const screen1 = readScreen(s1, 50);
      const screen2 = readScreen(s2, 50);
      assert.ok(screenContainsLiteral(screen1, `S1_${m1}`), `Surface 1 missing marker. Got:\n${screen1}`);
      assert.ok(screenContainsLiteral(screen2, `S2_${m2}`), `Surface 2 missing marker. Got:\n${screen2}`);
    });

    it("writes output to a file and verifies via surface", async () => {
      const surface = createTrackedSurface(env, "file-test");
      await sleep(SHELL_READY_DELAY_MS);

      const marker = uniqueId();
      const filePath = `/tmp/pi-herdr-test-${marker}.txt`;

      sendCommand(surface, `echo "FILE_${marker}" > ${filePath} && echo "WRITTEN_${marker}"`);

      await waitForScreen(surface, new RegExp(`WRITTEN_${marker}`), 10_000, 50);
      const content = await waitForFile(filePath, 10_000, new RegExp(`FILE_${marker}`));
      assert.ok(content.includes(`FILE_${marker}`), `File content wrong. Got: ${content}`);

      try {
        unlinkSync(filePath);
      } catch {}
    });
  });
}
