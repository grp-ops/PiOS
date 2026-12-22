import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fingerprintRequest,
  fingerprintUsage,
  openProbe,
  readProbe,
  report,
} from "../src/request-probe.ts";

const secret = "sk-example-sensitive-contents-never-persist";
const payload = {
  system: [{ text: `private ${secret}` }],
  messages: [
    {
      role: "user",
      content: [
        { text: `ask ${secret}`, cache_control: { type: "ephemeral" } },
      ],
    },
  ],
  tools: [{ name: "read", description: `private ${secret}` }],
};

test("ISC-44 opt-in output persists only fingerprints with owner-only permissions", () => {
  const path = join(
    mkdtempSync(join(tmpdir(), "request-probe-")),
    "report.jsonl",
  );
  const probe = openProbe(path);
  probe.record(fingerprintRequest(payload));
  probe.record(fingerprintUsage({ cacheRead: 0, cacheWrite: 12 }));
  probe.close();
  const stored = readFileSync(path, "utf8");
  expect(stored).not.toContain(secret);
  expect(stored).not.toContain("description");
  expect(stored).not.toContain("content");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readProbe(path)).toHaveLength(2);
  expect(() => openProbe(path)).toThrow();
});

test("ISC-45 identical requests pass despite relocated cache breakpoints", () => {
  const first = fingerprintRequest(payload);
  const second = fingerprintRequest({
    ...payload,
    messages: [{ role: "user", content: [{ text: `ask ${secret}` }] }],
  });
  expect(
    report([
      first,
      fingerprintUsage({ cacheRead: 0, cacheWrite: 10 }),
      second,
      fingerprintUsage({ cacheRead: 10, cacheWrite: 0 }),
    ]),
  ).toEqual({
    ok: true,
    text: "PASS: initial prompt, first user message, eager tools and conversation history stable across 2 requests; cache read/write: 0/10, 10/0.",
  });
});

test("ISC-45 missing, incomplete and drifting observations never pass", () => {
  const first = fingerprintRequest(payload);
  expect(report([first]).ok).toBe(false);
  expect(
    report([first, fingerprintRequest({ ...payload, tools: undefined })]).ok,
  ).toBe(false);
  expect(
    report([first, fingerprintRequest({ ...payload, system: "changed" })]).text,
  ).toContain("DRIFT: initial prompt");
  expect(report([first, first]).text).toContain("cache usage: unavailable");
  const empty = fingerprintRequest({
    system: "",
    messages: [{ role: "user", content: "" }],
    tools: [],
  });
  expect(report([empty, empty]).ok).toBe(false);
});

test("ISC-45 a changed message history invalidates an unchanged first message", () => {
  const first = fingerprintRequest({
    ...payload,
    messages: [...payload.messages, { role: "assistant", content: "one" }],
  });
  const changed = fingerprintRequest({
    ...payload,
    messages: [...payload.messages, { role: "assistant", content: "two" }],
  });
  expect(report([first, changed]).ok).toBe(false);
});

test("ISC-45 report CLI exits nonzero on incomplete capture", () => {
  const path = join(
    mkdtempSync(join(tmpdir(), "request-probe-")),
    "incomplete.jsonl",
  );
  const probe = openProbe(path);
  probe.record(fingerprintRequest(payload));
  probe.close();
  const cli = join(import.meta.dir, "..", "tools", "request-probe-report.ts");
  const child = spawnSync(process.execPath, [cli, path], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
  });
  expect(child.status).toBe(1);
  expect(child.stdout).toContain("INCONCLUSIVE");
});

test("ISC-45 a schema property called cache_control remains in the tool hash", () => {
  const first = fingerprintRequest({
    ...payload,
    tools: [
      {
        name: "read",
        input_schema: { properties: { cache_control: { type: "string" } } },
      },
    ],
  });
  const changed = fingerprintRequest({
    ...payload,
    tools: [
      {
        name: "read",
        input_schema: { properties: { cache_control: { type: "number" } } },
      },
    ],
  });
  expect(report([first, changed]).ok).toBe(false);
});
