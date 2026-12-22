import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyPiTabName,
  composePiTabTitle,
  paintPiHerdrTab,
  piTabSessionKey,
  recordPiHerdrTabName,
} from "../src/herdr-tab-name.ts";

const ENV_KEYS = ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_BIN_PATH", "FAKE_TAB_LABEL", "FAKE_TABS_JSON", "FAKE_CALLS_FILE"];
let savedEnv: Record<string, string | undefined>;
let dir: string;
let fake: string;
let callsFile: string;
let stateDir: string;

const fakeHerdr = `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const callsFile = process.env.FAKE_CALLS_FILE;
if (callsFile) {
  let calls = [];
  try { calls = JSON.parse(readFileSync(callsFile, "utf8")); } catch {}
  calls.push(args);
  writeFileSync(callsFile, JSON.stringify(calls));
}
const label = process.env.FAKE_TAB_LABEL ?? "109";
const tabs = JSON.parse(process.env.FAKE_TABS_JSON ?? '[{"tab_id":"w18:t3D","workspace_id":"w18","number":109}]');
if (args[0] === "pane" && args[1] === "get") {
  console.log(JSON.stringify({ result: { pane: { pane_id: args[2], tab_id: "w18:t3D", workspace_id: "w18" } } }));
} else if (args[0] === "tab" && args[1] === "list") {
  console.log(JSON.stringify({ result: { tabs } }));
} else if (args[0] === "tab" && args[1] === "get") {
  console.log(JSON.stringify({ result: { tab: { tab_id: args[2], label } } }));
} else if (args[0] === "tab" && args[1] === "rename") {
  console.log(JSON.stringify({ result: { ok: true } }));
} else if (args[0] === "workspace" && args[1] === "rename") {
  console.log(JSON.stringify({ result: { ok: true } }));
} else {
  console.log(JSON.stringify({ result: {} }));
}
`;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  dir = mkdtempSync(join(tmpdir(), "pi-tab-name-"));
  fake = join(dir, "herdr");
  callsFile = join(dir, "calls.json");
  stateDir = join(dir, "state");
  writeFileSync(fake, fakeHerdr);
  chmodSync(fake, 0o755);
  writeFileSync(callsFile, "[]");
  process.env.FAKE_CALLS_FILE = callsFile;
  process.env.FAKE_TAB_LABEL = "109";
  process.env.FAKE_TABS_JSON = JSON.stringify([{ tab_id: "w18:t3D", workspace_id: "w18", number: 109 }]);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

const herdrEnv = (): NodeJS.ProcessEnv => ({
  HERDR_ENV: "1",
  HERDR_PANE_ID: "w18:pD9",
  HERDR_BIN_PATH: fake,
  HOME: dir,
});

const calls = (): string[][] => JSON.parse(readFileSync(callsFile, "utf8")) as string[][];

test("classifies with Claude-side TabName conventions", () => {
  expect(classifyPiTabName("Fix the pulse health page refresh")).toEqual({
    name: "pulse health", confidence: "high", source: "regex",
  });
  expect(classifyPiTabName("MEMORY/WORK/20261216-pi-compaction/ISA.md")).toEqual({
    name: "compaction", confidence: "high", source: "slug",
  });
  expect(classifyPiTabName("ffuf vhost sweep on the new scope")).toEqual({
    name: "ffuf vhost", confidence: "low", source: "fallback",
  });
});

test("first-prompt naming keys pi sessions under pi:, never Claude's claude: prefix", () => {
  const sessionId = "01a28202-9d8a-7729-848e-7b48d34d742e";
  const outcome = recordPiHerdrTabName({
    sessionId,
    prompt: "Fix the pulse health page refresh",
    paneId: "w18:pD9",
    stateDir,
    env: herdrEnv(),
  });
  expect(outcome).toMatchObject({ tab_id: "w18:t3D", name: "pulse health", source: "regex" });
  expect(piTabSessionKey(sessionId)).toBe(`pi:${sessionId}`);

  const prompted = JSON.parse(readFileSync(join(stateDir, "prompted.json"), "utf8")) as Record<string, string>;
  expect(prompted[`pi:${sessionId}`]).toBe("w18:t3D");
  expect(Object.keys(prompted).some((k) => k.startsWith("claude:"))).toBe(false);

  const names = JSON.parse(readFileSync(join(stateDir, "names.json"), "utf8")) as Record<string, string>;
  expect(names["w18:t3D"]).toBe("pulse health");
  expect(calls().some((c) => c[0] === "tab" && c[1] === "rename" && c[3] === "pulse health")).toBe(true);

  expect(recordPiHerdrTabName({
    sessionId,
    prompt: "second prompt",
    paneId: "w18:pD9",
    stateDir,
    env: herdrEnv(),
  })).toBeNull();
});

test("manual labels are never overwritten", () => {
  process.env.FAKE_TAB_LABEL = "My Manual Label";
  const outcome = recordPiHerdrTabName({
    sessionId: "01a28202-9d8a-7729-848e-7b48d34d742e",
    prompt: "Fix the pulse health page refresh",
    paneId: "w18:pD9",
    stateDir,
    env: herdrEnv(),
  });
  expect(outcome?.skipped).toBe('manual label "My Manual Label"');
  expect(calls().some((c) => c[0] === "tab" && c[1] === "rename")).toBe(false);
});

test("paints the composed Claude-style title onto the tab and owning workspace row", () => {
  expect(composePiTabTitle("🧗", "Ascending", "Review Issues Work Board")).toBe("🧗 REVIEW ISSUES WORK BOARD | Ascending");
  expect(composePiTabTitle("🥾", "Traverse", undefined)).toBe("🥾 Traverse");

  expect(paintPiHerdrTab("🧗 REVIEW ISSUES WORK BOARD | Ascending", "Review Issues Work Board", undefined, herdrEnv())).toBe(true);
  const recorded = calls();
  expect(recorded.some((c) => c[0] === "tab" && c[1] === "rename" && c[3] === "🧗 REVIEW ISSUES WORK BOARD | Ascending")).toBe(true);
  expect(recorded.some((c) => c[0] === "workspace" && c[1] === "rename" && c[3] === "\uf002 REVIEW ISSUES WORK BOARD")).toBe(true);
});

test("a pane that does not own its workspace keeps the full title on its tab only", () => {
  process.env.FAKE_TABS_JSON = JSON.stringify([
    { tab_id: "w18:t48", workspace_id: "w18", number: 100 },
    { tab_id: "w18:t3D", workspace_id: "w18", number: 109 },
  ]);
  expect(paintPiHerdrTab("🧗 REVIEW ISSUES WORK BOARD | Ascending", "Review Issues Work Board", undefined, herdrEnv())).toBe(true);
  const recorded = calls();
  expect(recorded.some((c) => c[0] === "tab" && c[1] === "rename")).toBe(true);
  expect(recorded.some((c) => c[0] === "workspace" && c[1] === "rename")).toBe(false);
});
