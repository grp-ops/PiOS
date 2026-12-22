// ISC-15: default cloak.json, unmodified, applies its path rules to
// bash-delivered content as well as read-delivered content.
//
// The rule set is loaded from the real config file. A non-secret sentinel
// proves its JSON rule masks content in both read and bash outputs.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { loadState } from "../lib/security/configurable-cloak.ts";
import { agentDir } from "../lib/paths.ts";
import { candidatePathsFromInput, redactSecrets, redactToolResult } from "../lib/security/secrets.ts";

const CWD = "/tmp/pios-test/projects/x";
const cloakState = loadState(join(agentDir(), "cloak.json"));

describe("ISC-15: cloak rules are source-agnostic", () => {
  // This key has a live cloak rule, but no generic secret-redaction rule.
  const CLOAK_VALUE = "FAKE-cloak-value-0123456789";
  const CONFIG_JSON = `{"CLOUDFLARE_ACCESS_AUD": "${CLOAK_VALUE}", "note": "keep"}`;
  const CONFIG_PATH = join(agentDir(), "config.json");

  test("the live config loaded with rules", () => {
    expect(cloakState.error).toBeUndefined();
    expect(cloakState.rules.length).toBeGreaterThan(0);
    expect(redactSecrets(CONFIG_JSON).modified).toBe(false);
  });

  test("read of config.json is cloaked by the live rule", () => {
    const result = redactToolResult(
      { toolName: "read", input: { path: CONFIG_PATH }, content: [{ type: "text", text: CONFIG_JSON }] } as never,
      { cwd: CWD, cloakState },
    );
    const text = result.content[0]!.type === "text" ? result.content[0]!.text : "";
    expect(result.kinds).toContain("cloak-rule");
    expect(text).not.toContain(CLOAK_VALUE);
    expect(text).toContain('"note": "keep"');
  });

  test("bash cat of config.json is cloaked identically", () => {
    const result = redactToolResult(
      { toolName: "bash", input: { command: `cat ${CONFIG_PATH}` }, content: [{ type: "text", text: CONFIG_JSON }] } as never,
      { cwd: CWD, cloakState },
    );
    const text = result.content[0]!.type === "text" ? result.content[0]!.text : "";
    expect(result.kinds).toContain("cloak-rule");
    expect(text).not.toContain(CLOAK_VALUE);
    expect(text).toContain('"note": "keep"');
  });

  test("a bash command naming no sensitive path leaves content alone", () => {
    const result = redactToolResult(
      { toolName: "bash", input: { command: "ls -la /tmp/pios-test/projects/x" }, content: [{ type: "text", text: "total 4\ndrwxr-xr-x 2 user user 4096 Jan 1 00:00 src" }] } as never,
      { cwd: CWD, cloakState },
    );
    expect(result.modified).toBe(false);
  });
});

describe("candidate path extraction", () => {
  test("paths come from parsed command words, not from a text scan", () => {
    const paths = candidatePathsFromInput("bash", { command: "cat ~/.pi/agent/auth.json | jq .token" });
    expect(paths.some((path) => path.endsWith("/.pi/agent/auth.json"))).toBe(true);
    expect(candidatePathsFromInput("monitor_bash", { command: "cat ~/.pi/agent/auth.json" })).toEqual(
      candidatePathsFromInput("bash", { command: "cat ~/.pi/agent/auth.json" }),
    );
  });

  test("a quoted mention inside a search pattern is still a candidate path, never a command", () => {
    const paths = candidatePathsFromInput("bash", { command: "rg -n 'auth.json' docs/notes.md" });
    expect(paths.some((path) => path.endsWith("docs/notes.md"))).toBe(true);
  });

  test("read uses its explicit path input", () => {
    expect(candidatePathsFromInput("read", { path: "/etc/hosts" })).toEqual(["/etc/hosts"]);
  });

  test("non-file tools contribute no paths", () => {
    expect(candidatePathsFromInput("webfetch", { url: "https://example.com" })).toEqual([]);
  });
});
