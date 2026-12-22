// ISC-8: recoverable destructive work prompts rather than dying.
// ISC-9: an aborted command is suppressed for 60s so the model cannot retry-loop.
import { describe, expect, test } from "bun:test";

import { AbortMemo, classifyCommand } from "../lib/command/policy.ts";

const CWD = "/home/example/projects/x";

describe("ISC-8: confirm tier", () => {
  const CONFIRM_CASES: Array<[label: string, command: string]> = [
    ["recursive delete inside the project", "rm -rf ./build"],
    ["glob delete inside the project", "rm -f renders/*.png"],
    ["hard reset", "git reset --hard HEAD~3"],
    ["untracked file removal", "git clean -fd"],
    ["discarding a tracked file", "git checkout -- agents/worker.md"],
    ["force branch deletion", "git branch -D feature/old"],
    ["force push", "git push --force origin main"],
    ["kubernetes deletion", "kubectl delete deploy/api"],
    ["infrastructure teardown", "terraform destroy -auto-approve"],
    ["bulk object deletion", "aws s3 rm s3://bucket/prefix --recursive"],
    ["recursive permission change in the project", "chmod -R 755 ./dist"],
    ["service stop", "systemctl --user stop pi-observer"],
    ["process kill by name", "pkill -f pi-observer"],
    ["package publish", "npm publish"],
  ];

  for (const [label, command] of CONFIRM_CASES) {
    test(label, () => {
      const decision = classifyCommand(command, { cwd: CWD });
      expect({ label, tier: decision.tier }).toEqual({ label, tier: "confirm" });
    });
  }

  test("temp-directory scratch work is allowed outright", () => {
    for (const command of [
      "rm -rf /tmp/scratch-probe",
      "rm -rf /tmp/claude-prof/root-test && mkdir -p /tmp/claude-prof/root-test",
      "rm -f /tmp/update-fixture.mjs /tmp/probe-live.ts",
    ]) {
      expect(classifyCommand(command, { cwd: CWD }).tier).toBe("allow");
    }
  });

  test("deleting the temp root itself is not scratch work", () => {
    expect(classifyCommand("rm -rf /tmp", { cwd: CWD }).tier).not.toBe("allow");
    expect(classifyCommand("rm -rf /tmp/*", { cwd: CWD }).tier).not.toBe("allow");
  });
});

describe("ISC-9: abort memo", () => {
  test("an aborted command is blocked on immediate retry and released after the window", () => {
    let now = 1_000_000;
    const memo = new AbortMemo({ windowMs: 60_000, now: () => now });
    const command = "rm -rf ./build";

    expect(memo.isSuppressed(command)).toBe(false);
    memo.remember(command);
    expect(memo.isSuppressed(command)).toBe(true);

    now += 59_000;
    expect(memo.isSuppressed(command)).toBe(true);

    now += 2_000;
    expect(memo.isSuppressed(command)).toBe(false);
  });

  test("the memo is keyed on the exact command, not a prefix", () => {
    const memo = new AbortMemo();
    memo.remember("rm -rf ./build");
    expect(memo.isSuppressed("rm -rf ./build2")).toBe(false);
  });
});
