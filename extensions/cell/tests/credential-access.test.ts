import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import cellExtension from "../index.ts";

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;

function harness() {
  const handlers: Record<string, Handler> = {};
  const pi = {
    on: (name: string, handler: Handler) => { handlers[name] = handler; },
    registerCommand() {}, sendMessage() {}, appendEntry() {},
  };
  const auditPath = join(mkdtempSync(join(tmpdir(), "cell-credential-")), "audit.jsonl");
  cellExtension(pi as never, { auditPath });
  return (toolName: string, input: Record<string, unknown>, ctx: unknown) => handlers.tool_call!({
    type: "tool_call",
    toolCallId: `credential-${Math.random()}`,
    toolName,
    input,
  }, ctx) as Promise<{ block?: boolean; reason?: string } | undefined>;
}

const context = (hasUI: boolean, confirm: () => Promise<boolean> = async () => false) => ({
  cwd: "/tmp",
  hasUI,
  mode: "interactive",
  ui: { notify() {}, confirm },
});

test("a credential file is held before a read while examples remain readable", async () => {
  const call = harness();
  expect((await call("read", { path: "/tmp/policy-test/.env" }, context(false)))?.block).toBe(true);
  expect((await call("read", { path: "/tmp/policy-test/auth.json" }, context(false)))?.block).toBe(true);
  expect((await call("read", { path: "/tmp/USER/CONFIG/CREDENTIALS/bridge.json" }, context(false)))?.block).toBe(true);
  expect(await call("read", { path: "/tmp/policy-test/.env.example" }, context(false))).toBeUndefined();
});

test("pass store, zsh secrets, MCP auth and any SSH key are held; public SSH files stay readable", async () => {
  const call = harness();
  for (const path of ["/tmp/h/.password-store/web/site.gpg", "/tmp/h/.zsh_secrets", "/tmp/h/.pi/agent/mcp-auth.json", "/tmp/h/.ssh/host_deploy"])
    expect((await call("read", { path }, context(false)))?.block).toBe(true);
  for (const path of ["/tmp/h/.ssh/config", "/tmp/h/.ssh/known_hosts", "/tmp/h/.ssh/host_deploy.pub"])
    expect(await call("read", { path }, context(false))).toBeUndefined();
});

test("main-session access asks, a child pane cannot approve", async () => {
  const call = harness();
  let asked = 0;
  const ui = context(true, async () => { asked++; return true; });
  expect(await call("read", { path: "/tmp/policy-test/.env" }, ui)).toBeUndefined();
  expect(asked).toBe(1);
  const before = process.env.PI_SUBAGENT_SESSION;
  try {
    process.env.PI_SUBAGENT_SESSION = "/tmp/synthetic-child-session";
    expect((await call("read", { path: "/tmp/policy-test/.env" }, ui))?.block).toBe(true);
    expect(asked).toBe(1);
  } finally {
    if (before === undefined) delete process.env.PI_SUBAGENT_SESSION;
    else process.env.PI_SUBAGENT_SESSION = before;
  }
});

test("a named shell credential path is held before Bash runs", async () => {
  const call = harness();
  expect((await call("bash", { command: "rg KEY /tmp/policy-test/.env" }, context(false)))?.block).toBe(true);
});

test("embedded credential paths in shell words are held", async () => {
  const call = harness();
  expect((await call("bash", { command: `python3 -c "open('/tmp/policy-test/.env').read()"` }, context(false)))?.block).toBe(true);
  expect((await call("bash", { command: `bash -c 'cat "$(printf %s/.env /tmp/policy-test)"'` }, context(false)))?.block).toBe(true);
  expect((await call("bash", { command: "cat /tmp/policy-test/.env*" }, context(false)))?.block).toBe(true);
});

test("glob patterns that could expand to a credential name are held", async () => {
  const call = harness();
  expect((await call("bash", { command: "cat /tmp/policy-test/.en*" }, context(false)))?.block).toBe(true);
  expect((await call("bash", { command: "cat /tmp/policy-test/auth.js*" }, context(false)))?.block).toBe(true);
  expect((await call("bash", { command: "cat /tmp/policy-test/*.env" }, context(false)))?.block).toBe(true);
  expect((await call("bash", { command: "cat /tmp/policy-test/cred*/leftover" }, context(false)))?.block).toBe(true);
  expect((await call("bash", { command: "find /tmp/policy-test -name 'credentials*' -exec cat {} \\" }, context(false)))?.block).toBe(true);
  expect((await call("bash", { command: `python3 -c "open(glob('/tmp/policy-test/.en*')[0]).read()"` }, context(false)))?.block).toBe(true);
  expect((await call("read", { path: "/tmp/policy-test/.en*" }, context(false)))?.block).toBe(true);
});

test("globs that cannot name a credential still run", async () => {
  const call = harness();
  expect(await call("bash", { command: "cat /tmp/policy-test/notes*" }, context(false))).toBeUndefined();
  expect(await call("bash", { command: "cat /tmp/policy-test/.env.example" }, context(false))).toBeUndefined();
  expect(await call("bash", { command: "cat /tmp/policy-test/.env.example" }, context(false))).toBeUndefined();
  expect(await call("read", { path: "/tmp/policy-test/*.log" }, context(false))).toBeUndefined();
});

test("ordinary commands with similar words still run", async () => {
  const call = harness();
  expect(await call("bash", { command: `rg '\\.env$' src/main.ts` }, context(false))).toBeUndefined();
  expect(await call("bash", { command: "cat /etc/hosts" }, context(false))).toBeUndefined();
  expect(await call("bash", { command: "cat /tmp/policy-test/*.log" }, context(false))).toBeUndefined();
  expect(await call("bash", { command: "find /tmp/policy-test -maxdepth 1 -name '*.txt' -exec cat {} \\" }, context(false))).toBeUndefined();
});
