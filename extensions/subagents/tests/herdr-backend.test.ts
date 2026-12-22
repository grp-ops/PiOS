import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { isHerdrAvailable, muxSetupHint } from "../herdr.ts";

const originalEnv = {
  HERDR_ENV: process.env.HERDR_ENV,
  HERDR_PANE_ID: process.env.HERDR_PANE_ID,
};

function restore(name: "HERDR_ENV" | "HERDR_PANE_ID", value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

describe("Herdr backend availability", () => {
  before(() => {
    process.env.HERDR_ENV = "1";
    process.env.HERDR_PANE_ID = originalEnv.HERDR_PANE_ID ?? "w-test:p-test";
  });

  after(() => {
    restore("HERDR_ENV", originalEnv.HERDR_ENV);
    restore("HERDR_PANE_ID", originalEnv.HERDR_PANE_ID);
  });

  it("is available when the process is in a Herdr pane and the CLI resolves", () => {
    assert.equal(isHerdrAvailable(), true);
  });

  it("is unavailable without HERDR_ENV=1", () => {
    process.env.HERDR_ENV = "0";
    assert.equal(isHerdrAvailable(), false);
    process.env.HERDR_ENV = "1";
  });

  it("is unavailable without an opaque caller pane id", () => {
    delete process.env.HERDR_PANE_ID;
    assert.equal(isHerdrAvailable(), false);
    process.env.HERDR_PANE_ID = originalEnv.HERDR_PANE_ID ?? "w-test:p-test";
  });

  it("is unavailable when the Herdr CLI does not resolve", () => {
    const moduleUrl = new URL("../herdr.ts", import.meta.url).href;
    const probe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { isHerdrAvailable } = await import(${JSON.stringify(moduleUrl)}); process.exit(isHerdrAvailable() ? 1 : 0);`,
      ],
      {
        env: {
          ...process.env,
          HERDR_ENV: "1",
          HERDR_PANE_ID: "w-test:p-test",
          PATH: "/nonexistent",
        },
        encoding: "utf8",
      },
    );
    assert.equal(probe.status, 0, probe.stderr);
  });

  it("provides a Herdr-specific setup hint", () => {
    assert.match(muxSetupHint(), /Herdr/);
  });
});
