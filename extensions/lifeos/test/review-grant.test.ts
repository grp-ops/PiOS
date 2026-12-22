import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPluginState,
  recordPromptOrigin,
  reviewGrant,
} from "../src/plugin.ts";

describe("pi ReviewGrant composer", () => {
  test("typed y records composer origin and mints a grant; machine prompts approve nothing", async () => {
    const temp = mkdtempSync(join(tmpdir(), "pi-review-grant-"));
    const lifeosDir = join(temp, "lifeos");
    mkdirSync(join(lifeosDir, "MEMORY", "STATE", "prompt-origin"), { recursive: true });
    const sendgate = join(temp, "sendgate");
    mkdirSync(join(sendgate, "waivers", "requests"), { recursive: true });
    const session = "11111111-2222-3333-4444-555555555555";
    const subject = { repo: "r", scope: "deploy:x", base: "b", head: "h" };
    const sha = createHash("sha256")
      .update(JSON.stringify(["past-round-cap", Object.entries(subject).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)]))
      .digest("hex");
    writeFileSync(
      join(sendgate, "waivers", "requests", `${sha.slice(0, 16)}.json`),
      JSON.stringify({
        id: sha.slice(0, 16),
        sha,
        kind: "past-round-cap",
        subject,
        summary: "test",
        ts: new Date().toISOString(),
        session,
      }),
    );
    const piDir = join(temp, "pi-sessions");
    mkdirSync(piDir, { recursive: true });
    const transcript = join(piDir, `2026-12-18T00-00-00-000Z_${session}.jsonl`);
    writeFileSync(
      transcript,
      JSON.stringify({
        type: "message",
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: `Blocked. Waiver ${sha.slice(0, 8)}` }] },
      }) + "\n",
    );
    const old = {
      LIFEOS_DIR: process.env.LIFEOS_DIR,
      LIFEOS_SENDGATE_DIR: process.env.LIFEOS_SENDGATE_DIR,
      NODE_ENV: process.env.NODE_ENV,
    };
    process.env.LIFEOS_DIR = lifeosDir;
    process.env.LIFEOS_SENDGATE_DIR = sendgate;
    process.env.NODE_ENV = "production";
    try {
      const s = createPluginState(join(homedir(), ".claude"), temp, session);
      expect(await recordPromptOrigin(s, session, "composer", "y")).toBe(true);
      const line = await reviewGrant(s, {
        session_id: session,
        transcript_path: transcript,
        prompt: "y",
        channel: "desktop",
        subagent: false,
      });
      expect(line).toContain("approved");
      expect(existsSync(join(sendgate, "waivers", "grants", `${sha.slice(0, 16)}.json`))).toBe(true);

      expect(await recordPromptOrigin(s, session, "rpc", "y")).toBe(true);
      expect(await reviewGrant(s, {
        session_id: session,
        transcript_path: transcript,
        prompt: "y",
        channel: "desktop",
        subagent: false,
      })).toBeNull();
    } finally {
      for (const [k, v] of Object.entries(old)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
