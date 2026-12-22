import { beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  bashGuard,
  loadSecretShapes,
  createPluginState,
  type PluginState,
} from "../src/plugin.ts";
import { redactSecrets, restoreSecrets } from "../src/secret-tags.ts";
import { isaReadObserved, isaStartRefusal } from "../src/isa-gate.ts";

const install = join(homedir(), ".claude");
let s: PluginState;
beforeAll(async () => {
  s = createPluginState(install, install, "test");
  expect(await loadSecretShapes(s)).toBe(true);
});

test("ISC-23 a secret is tagged and comes back for bash", async () => {
  const fixture = "sk-ant-api03-" + "A".repeat(44);
  const red = redactSecrets(s, `key ${fixture}`);
  expect(red.count).toBe(1);
  expect(red.text).not.toContain(fixture);
  const tagged = `echo ${red.text.split(" ")[1]}`;
  const guard = await bashGuard(s, tagged);
  expect(guard?.refusal).toBeNull();
  expect(guard?.rewritten).toBeNull();
  expect(restoreSecrets(s, guard!.rewritten ?? tagged)).toBe(
    `echo ${fixture}`,
  );
});
test("a synthetic PEM block is hidden whole and restored only through its session tag", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nSYNTHETIC_NOT_A_KEY\n-----END PRIVATE KEY-----";
  const red = redactSecrets(s, pem);
  expect(red.count).toBe(1);
  expect(red.text).not.toContain("SYNTHETIC_NOT_A_KEY");
  expect(restoreSecrets(s, red.text)).toBe(pem);
  expect(restoreSecrets(createPluginState(install, install, "fresh"), red.text)).toBe(red.text);
});
test("ISC-24 npm becomes bun", async () => {
  const guard = await bashGuard(s, "npm install left-pad");
  expect(guard?.refusal).toBeNull();
  expect(guard?.rewritten).toBe("bun add left-pad");
});
test("ISC-15 rm variable guard rewrites empty-variable rm and leaves safe commands unchanged", async () => {
  const guard = await bashGuard(s, "rm $S/*.png");
  expect(guard?.refusal).toBeNull();
  expect(guard?.rewritten).toBe('rm "${S:?}"/*.png');
  const safe = await bashGuard(s, "ls");
  expect(safe?.refusal).toBeNull();
  expect(safe?.rewritten).toBeNull();
});
test("wrapped recursive deletion and find exec are refused before the shell", async () => {
  for (const command of ["env rm -rf /tmp/example-output", "find . -execdir rm -r {} \\;"]) {
    expect((await bashGuard(s, command))?.refusal).toContain("recursive rm");
  }
  expect((await bashGuard(s, "echo 'rm -rf is inert text'"))?.refusal).toBeNull();
});
test("unterminated shell quoting is refused without executing the command", async () => {
  expect((await bashGuard(s, "bun -e 'console.log(1)"))?.refusal).toContain("quote");
  expect((await bashGuard(s, "bun -e 'console.log(1)'"))?.refusal).toBeNull();
});
test("Bash refuses inline legacy interpreters and prohibited language outputs", async () => {
  for (const command of [
    "env python3 -c 'print(1)'", "ruby -e 'puts 1'", "perl -e 'print 1'", "php -r 'echo 1;'",
    "echo example > module.php", "printf example | tee module.rb",
    "/usr/bin/env python3 -c 'print(1)'", "env -i python3 -c 'print(1)'",
    "command python3 -c 'print(1)'", "bash -c 'python3 -c \"print(1)\"'",
  ]) expect((await bashGuard(s, command))?.refusal).toContain("language policy");
  expect((await bashGuard(s, "uv run --script task.py"))?.refusal).toBeNull();
  expect((await bashGuard(s, "echo 'python3 -c example'"))?.refusal).toBeNull();
});

test("ISC-25 sweeping add and bare commit are refused in the private tree", async () => {
  const sweep = await bashGuard(s, "git add -A");
  expect(sweep?.refusal).toBeTruthy();
  const bare = await bashGuard(s, 'git commit -m "x"');
  expect(bare?.refusal).toBeTruthy();
  const plain = await bashGuard(s, "ls");
  expect(plain?.refusal).toBeNull();
  expect(plain?.rewritten).toBeNull();
});
test("bash-guards applies host-resolved private roots to the data home", async () => {
  const dataHome = join(homedir(), ".config", "LIFEOS");
  const st = createPluginState(install, dataHome, "private-root-test");
  expect((await bashGuard(st, "git add -A"))?.refusal).toBeTruthy();
  expect((await bashGuard(st, 'git commit -m "x"'))?.refusal).toBeTruthy();
});
test("bash-guards applies host-resolved private roots to the pi agent tree", async () => {
  const piAgent = join(homedir(), ".pi", "agent");
  const st = createPluginState(install, piAgent, "pi-root-test");
  expect((await bashGuard(st, "git add -A"))?.refusal).toBeTruthy();
  expect((await bashGuard(st, 'git commit -m "x"'))?.refusal).toBeTruthy();
});
test("the secret shape inventory cannot silently load from a missing bridge", async () => {
  const broken = { ...s, bridge: "/tmp/pi-nonexistent-shapes-bridge.ts", secretShapes: null };
  expect(await loadSecretShapes(broken)).toBe(false);
  expect(() => redactSecrets(broken, "some text")).toThrow("shapes unavailable");
});
test("a missing Bash bridge never produces an allow verdict", async () => {
  const broken = { ...s, bridge: "/tmp/pi-nonexistent-bash-bridge.ts" };
  expect(await bashGuard(broken, "git add -A")).toBeNull();
});
test("an unavailable ISA-governing bridge refuses edits without blocking reads", async () => {
  const root = "/tmp/pi-lifeos-isa-bridge-test";
  mkdirSync(`${root}/src`, { recursive: true });
  writeFileSync(`${root}/ISA.md`, "# Fixture ISA\n");
  const file = `${root}/src/a.ts`;
  try {
    const broken = { ...createPluginState(install, root, "bridge-test"), bridge: "/tmp/pi-nonexistent-isa-bridge.ts" };
    expect(await isaStartRefusal(broken, "Read", `${root}/ISA.md`)).toBeNull();
    expect(await isaStartRefusal(broken, "Edit", file)).toContain("unavailable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ISC-26 an edit under an unread governing ISA is refused until it is read", async () => {
  const root = "/tmp/pi-lifeos-isa-test";
  mkdirSync(`${root}/src`, { recursive: true });
  const isa = `${root}/ISA.md`;
  writeFileSync(isa, "# Fixture ISA\n");
  const file = `${root}/src/a.ts`;
  try {
    const st = createPluginState(install, root, "t2");
    expect(await isaStartRefusal(st, "Edit", file)).toContain(
      "start with the ISA",
    );
    await isaStartRefusal(st, "Read", isa);
    expect(await isaStartRefusal(st, "Edit", file)).toContain("start with the ISA");
    expect(isaReadObserved(st, isa, [{ type: "text", text: "# Fixture" }], true)).toBe(false);
    expect(isaReadObserved(st, isa, [{ type: "text", text: "# Fixture ISA\n" }], true)).toBe(true);
    expect(await isaStartRefusal(st, "Edit", file)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
