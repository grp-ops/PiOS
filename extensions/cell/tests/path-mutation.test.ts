// Preserved behavior from the retired SecurityAuthority: writes and edits to
// protected system and credential paths are blocked, and a symlink cannot
// launder the target. These are not new claims - they are the protections the
// rewrite must not lose.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, test } from "bun:test";

import { classifyFileMutation } from "../lib/command/policy.ts";

const HOME = homedir();
const sandboxes: string[] = [];

function sandbox(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  sandboxes.push(root);
  return root;
}

afterAll(() => {
  for (const root of sandboxes) rmSync(root, { recursive: true, force: true });
});

describe("protected path mutation", () => {
  const BLOCKED = [
    "/etc/hosts",
    "/etc/nginx/nginx.conf",
    "/usr/local/bin/pi",
    "/boot/grub/grub.cfg",
    "/sys/kernel/debug/x",
    "/proc/sys/kernel/panic",
    join(HOME, ".ssh", "authorized_keys"),
    join(HOME, ".gnupg", "trustdb.gpg"),
    join(HOME, ".aws", "credentials"),
  ];

  for (const path of BLOCKED) {
    test(`blocked: ${path}`, () => {
      const decision = classifyFileMutation(path, { cwd: "/tmp/pios-test/projects/x", home: HOME });
      expect({ path, tier: decision.tier }).toEqual({ path, tier: "block" });
    });
  }

  const ALLOWED = [
    join(HOME, "projects", "x", "src", "index.ts"),
    join(HOME, ".pi", "agent", "AGENTS.md"),
    "/tmp/scratch/output.json",
    "/var/tmp/build.log",
  ];

  for (const path of ALLOWED) {
    test(`allowed: ${path}`, () => {
      expect(classifyFileMutation(path, { cwd: "/tmp/pios-test/projects/x", home: HOME }).tier).toBe("allow");
    });
  }

  test("a symlink cannot launder a write into a protected tree", () => {
    const root = sandbox("cell-symlink-");
    const link = join(root, "innocent");
    symlinkSync("/etc", link);
    const decision = classifyFileMutation(join(link, "hosts"), { cwd: root, home: HOME });
    expect(decision.tier).toBe("block");
  });

  test("a symlink to an ordinary directory stays allowed", () => {
    const root = sandbox("cell-symlink-ok-");
    const target = join(root, "real");
    mkdirSync(target);
    writeFileSync(join(target, "file.txt"), "content");
    const link = join(root, "link");
    symlinkSync(target, link);
    expect(classifyFileMutation(join(link, "file.txt"), { cwd: root, home: HOME }).tier).toBe("allow");
  });

  test("a path that does not exist yet is still canonicalized through its parent", () => {
    const root = sandbox("cell-symlink-new-");
    const link = join(root, "escape");
    symlinkSync("/etc", link);
    expect(classifyFileMutation(join(link, "does", "not", "exist"), { cwd: root, home: HOME }).tier).toBe("block");
  });

  test("relative paths resolve against the working directory", () => {
    // /tmp/pios-test/projects/x -> four levels up is /, so this lands on /etc/passwd.
    expect(classifyFileMutation("../../../../etc/passwd", { cwd: "/tmp/pios-test/projects/x", home: HOME }).tier).toBe("block");
    // Three levels up lands on /tmp/etc/passwd, which is not a protected tree.
    expect(classifyFileMutation("../../../etc/passwd", { cwd: "/tmp/pios-test/projects/x", home: HOME }).tier).toBe("allow");
  });
});
