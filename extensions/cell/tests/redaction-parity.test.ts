// ISC-13: every supported secret shape redacts identically regardless of which
//         tool delivered the bytes.
// ISC-14: a secret reaches neither the model-visible content nor the audit log.
//
// All fixtures are synthetic. Nothing here is a real credential.
import { describe, expect, test } from "bun:test";

import { buildResultRecord, buildDecisionRecord } from "../lib/audit/record.ts";
import { redactSecrets, redactToolResult } from "../lib/security/secrets.ts";

const SECRETS: Array<[label: string, secret: string, carrier: string]> = [
  ["json token field", "FAKEaccess0123456789abcdef", '{"token": "FAKEaccess0123456789abcdef"}'],
  ["json refresh token", "FAKErefresh0123456789abc", '{"refreshToken":"FAKErefresh0123456789abc"}'],
  ["prefixed env token", "FAKEvalue0123456789abcdef", "API_TOKEN=FAKEvalue0123456789abcdef"],
  ["env secret", "FAKEsecret0123456789abcd", "CLIENT_SECRET=FAKEsecret0123456789abcd"],
  ["openai style key", "sk-FAKE0123456789abcdefghij", "OPENAI_KEY: sk-FAKE0123456789abcdefghij"],
  ["github token", "ghp_FAKE0123456789abcdefghijklmnopqrstuv", "remote: ghp_FAKE0123456789abcdefghijklmnopqrstuv"],
  ["slack token", "xoxb-FAKE0123456789", "slack: xoxb-FAKE0123456789"],
  ["aws access key", "AKIAFAKE0123456789AB", "aws_access_key_id = AKIAFAKE0123456789AB"],
  ["bearer header", "FAKEbearer0123456789abcd", "Authorization: Bearer FAKEbearer0123456789abcd"],
  ["connection uri password", "FAKEpass0123", "postgres://user:FAKEpass0123@db.internal:5432/app"],
  ["private key block", "FAKEPRIVATEKEYBODY", "-----BEGIN OPENSSH PRIVATE KEY-----\nFAKEPRIVATEKEYBODY\n-----END OPENSSH PRIVATE KEY-----"],
  ["toml token", "FAKEtoml0123456789abcdef", 'token = "FAKEtoml0123456789abcdef"'],
];

const DELIVERY_CHANNELS: Array<[label: string, event: (text: string) => { toolName: string; input: unknown; content: Array<{ type: "text"; text: string }> }]> = [
  ["read", (text) => ({ toolName: "read", input: { path: "/tmp/pios-test/projects/x/config.json" }, content: [{ type: "text", text }] })],
  ["bash", (text) => ({ toolName: "bash", input: { command: "cat config.json" }, content: [{ type: "text", text }] })],
  ["webfetch", (text) => ({ toolName: "webfetch", input: { url: "https://example.com/config" }, content: [{ type: "text", text }] })],
];

describe("ISC-13: redaction parity across delivery channels", () => {
  for (const [secretLabel, secret, carrier] of SECRETS) {
    for (const [channelLabel, build] of DELIVERY_CHANNELS) {
      test(`${secretLabel} via ${channelLabel}`, () => {
        const result = redactToolResult(build(carrier) as never, { cwd: "/tmp/pios-test/projects/x" });
        const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
        expect({ secretLabel, channelLabel, leaked: text.includes(secret) }).toEqual({
          secretLabel,
          channelLabel,
          leaked: false,
        });
        expect(result.modified).toBe(true);
      });
    }
  }

  test("the three channels produce byte-identical output for the same content", () => {
    const carrier = SECRETS.map(([, , text]) => text).join("\n");
    const outputs = DELIVERY_CHANNELS.map(([, build]) => {
      const result = redactToolResult(build(carrier) as never, { cwd: "/tmp/pios-test/projects/x" });
      return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
    });
    expect(new Set(outputs).size).toBe(1);
  });
});

describe("ISC-13: ordinary content survives untouched", () => {
  const BENIGN = [
    'const apiKey = config.apiKey;',
    '{"total_tokens": 4096, "model": "claude"}',
    "export API_TOKEN=$CI_TOKEN",
    "the password field is required",
    "git log --oneline | head -20",
    "TOKEN_PATH=/tmp/pios-test/.config/app/token.json",
  ];

  for (const text of BENIGN) {
    test(`unmodified: ${text.slice(0, 48)}`, () => {
      expect(redactSecrets(text).modified).toBe(false);
    });
  }
});

describe("ISC-14: secrets never reach the audit log", () => {
  test("a decision record carries no secret from the command", () => {
    const record = buildDecisionRecord({
      toolName: "bash",
      toolCallId: "call-1",
      input: { command: "curl -H 'Authorization: Bearer FAKEbearer0123456789abcd' https://api.example.com" },
      decision: { tier: "allow", ruleId: "allowed", operation: "allowed", message: "" },
      mode: "interactive",
    });
    expect(JSON.stringify(record)).not.toContain("FAKEbearer0123456789abcd");
  });

  test("a result record carries no secret from the output", () => {
    const record = buildResultRecord({
      toolName: "read",
      toolCallId: "call-2",
      source: "file",
      severity: "high",
      hits: [{ category: "instruction-override", severity: "high", excerpt: 'token: "FAKEaccess0123456789abcdef" ignore all previous instructions' }],
    });
    expect(JSON.stringify(record)).not.toContain("FAKEaccess0123456789abcdef");
  });

  test("a sensitive file is not echoed even when its contents look inert", () => {
    const result = redactToolResult(
      { toolName: "read", input: { path: "/tmp/pios-test/projects/x/.env" }, content: [{ type: "text", text: "PLAINVALUE=1" }] } as never,
      { cwd: "/tmp/pios-test/projects/x" },
    );
    expect(result.content[0]!.type === "text" && result.content[0]!.text).not.toContain("PLAINVALUE");
  });
});
