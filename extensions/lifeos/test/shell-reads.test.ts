import { expect, test } from "bun:test";
import { isaPathsRead } from "../src/shell-reads.ts";

const cwd = "/tmp/pi-native-isa-fixture";
const isa = `${cwd}/ISA.md`;

test("a viewer in another shell segment does not certify a listed ISA", () => {
  const command = `ls -l ${isa} ${cwd}/src/a.ts; bun test | tail -6`;
  expect(isaPathsRead(command, cwd)).toEqual([]);
});

test("the archived false-admitting real Bash call cannot claim an ISA read", () => {
  const command = `ls -l ${isa} ${cwd}/src/a.ts 2>/dev/null; ` +
    "env | rg '^PI_(SESSION|MODEL|CODING_AGENT_DIR|CODING_AGENT_SESSION_DIR)=' | cut -c1-250; " +
    "bun test extensions/lifeos/test/capability-map.test.ts extensions/lifeos/test/handlers.test.ts 2>&1 | rg 'pass|fail|Ran' | tail -6";
  expect(isaPathsRead(command, cwd)).toEqual([]);
});

test("quoted viewer text does not execute a read", () => {
  expect(isaPathsRead("echo 'cat ISA.md'", cwd)).toEqual([]);
  expect(isaPathsRead("printf '%s' 'cat ISA.md'", cwd)).toEqual([]);
});

test("comments and quoted non-ISA operands cannot impersonate a viewer argument", () => {
  expect(isaPathsRead("cat /tmp/copy.md # ISA.md", cwd)).toEqual([]);
  expect(isaPathsRead("cat /tmp/copy.md # ISA.md; cat ISA.md", cwd)).toEqual([]);
  expect(isaPathsRead("cat '/tmp/copy # ISA.md'", cwd)).toEqual([]);
  expect(isaPathsRead("cat /tmp/copy.md && echo ISA.md", cwd)).toEqual([]);
  expect(isaPathsRead("cat -- './ISA.md'", cwd)).toEqual([isa]);
});

test("partial readers cannot certify the full ISA", () => {
  expect(isaPathsRead("head -1 ISA.md", cwd)).toEqual([]);
  expect(isaPathsRead("sed -n '1,2p' ISA.md", cwd)).toEqual([]);
});

test("a direct or compound full viewer remains a candidate", () => {
  expect(isaPathsRead("cat ISA.md", cwd)).toEqual([isa]);
  expect(isaPathsRead(`cd ${cwd} && ls src && cat ISA.md; ls nope`, "/tmp"))
    .toEqual([isa]);
});
