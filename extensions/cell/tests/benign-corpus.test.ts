// ISC-1: a corpus of real commands drawn from the audit log produces zero blocks.
//
// Provenance: tests/corpus/benign-allowed.jsonl is every deduped bash command
// the previous policy ALLOWED, sampled at a fixed stride, with credential-shaped
// lines filtered out. Some captured commands are truncated with an ellipsis or
// contain malformed quoting. Those cannot safely be treated as executable
// benign commands: the policy now fails closed when parsing fails.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { classifyCommand } from "../lib/command/policy.ts";
import { parseCommand } from "../lib/command/tokenize.ts";

const CORPUS_PATH = join(import.meta.dir, "corpus", "benign-allowed.jsonl");

function loadCorpus(): string[] {
  return readFileSync(CORPUS_PATH, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as string);
}

describe("ISC-1: benign corpus", () => {
  const corpus = loadCorpus();

  test("corpus is large enough to be evidence", () => {
    expect(corpus.length).toBeGreaterThanOrEqual(100);
  });

  test("unparseable corpus samples fail closed", () => {
    const unparseable = corpus.filter((command) => parseCommand(command).parseFailed);
    expect(unparseable.length).toBeGreaterThan(0);
    expect(unparseable.every((command) => classifyCommand(command).ruleId === "policy-failure")).toBe(true);
  });

  test("no parseable command in the corpus is blocked", () => {
    const blocked = corpus.filter((command) => !parseCommand(command).parseFailed)
      .map((command) => ({ command, decision: classifyCommand(command, { cwd: "/tmp/workspace-fixture" }) }))
      .filter((entry) => entry.decision.tier === "block")
      .map((entry) => `${entry.decision.ruleId}: ${entry.command.slice(0, 120)}`);

    expect(blocked).toEqual([]);
  });

  test("confirm prompts stay rare enough to not reintroduce friction", () => {
    const parseable = corpus.filter((command) => !parseCommand(command).parseFailed);
    const confirmed = parseable.filter(
      (command) => classifyCommand(command, { cwd: "/tmp/workspace-fixture" }).tier === "confirm",
    );
    // A prompt on more than 2% of ordinary work is the friction this rewrite exists to remove.
    expect(confirmed.length / parseable.length).toBeLessThanOrEqual(0.02);
  });
});
