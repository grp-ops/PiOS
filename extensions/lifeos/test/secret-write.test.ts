import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPluginState } from "../src/plugin.ts";
import { redactSecrets, restoreFileSecrets } from "../src/secret-tags.ts";

test("tagged read can restore only to its original file or canonical credential file", () => {
  const state = createPluginState("/tmp/example-lifeos", "/tmp/example-project", "secret-test");
  state.secretShapes = [/synthetic-secret-[a-z]+/g];
  const tagged = redactSecrets(state, "synthetic-secret-example", undefined, "/tmp/example-project/config.txt").text;
  expect(tagged).toContain("[REDACTED-SECRET-");
  expect(restoreFileSecrets(state, "/tmp/example-project/config.txt", tagged))
    .toEqual({ text: "synthetic-secret-example", refusal: null });
  expect(restoreFileSecrets(state, "/tmp/example-project/other.txt", tagged).refusal)
    .toContain("secret tag");
  expect(restoreFileSecrets(state, "/tmp/example-project/other.txt", tagged).text)
    .toBe(tagged);
  expect(restoreFileSecrets(state, "/tmp/example-lifeos/.env", tagged).refusal).toBeNull();
});

test("a symlink alias to the credential file is not an authorized destination", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-secret-alias-"));
  try {
    const env = join(root, ".env");
    const alias = join(root, "alias.txt");
    writeFileSync(env, "synthetic-credential-file\n");
    symlinkSync(env, alias);
    const state = createPluginState(root, root, "alias-test");
    state.secretShapes = [/synthetic-secret-[a-z]+/g];
    const tagged = redactSecrets(state, "synthetic-secret-example", undefined, join(root, "source.txt")).text;
    expect(restoreFileSecrets(state, alias, tagged).refusal).toContain("secret tag");
    expect(restoreFileSecrets(state, env, tagged).refusal).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unknown tag stays literal, and a same-value read from two files adds both origins", () => {
  const state = createPluginState("/tmp/example-lifeos", "/tmp/example-project", "secret-test");
  state.secretShapes = [/synthetic-secret-[a-z]+/g];
  const value = "synthetic-secret-example";
  const tagged = redactSecrets(state, value, undefined, "/tmp/example-project/first.txt").text;
  redactSecrets(state, value, undefined, "/tmp/example-project/second.txt");
  expect(restoreFileSecrets(state, "/tmp/example-project/second.txt", tagged).text).toBe(value);
  expect(restoreFileSecrets(state, "/tmp/example-project/first.txt", "[REDACTED-SECRET-ffffffff]").text)
    .toBe("[REDACTED-SECRET-ffffffff]");
});
