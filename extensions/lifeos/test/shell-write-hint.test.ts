import { beforeAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { forbiddenLanguageFile, shellWriteHint, shellWriteSuspect } from "../src/shell-writes.ts";

const { createLifeos } = await import("../index.ts");

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
const handlerLists: Record<string, Handler[]> = {};
const handlers: Record<string, Handler> = {};
createLifeos({
  on: (name: string, handler: Handler) => {
    (handlerLists[name] ??= []).push(handler);
    // tool_result handlers chain in pi: each sees the previous handler's patch.
    handlers[name] = name === "tool_result"
      ? async (event, ctx) => {
          let current: Record<string, unknown> = { ...event };
          let patched = false;
          for (const h of handlerLists.tool_result!) {
            const patch = await h(current, ctx);
            if (patch && typeof patch === "object") {
              current = { ...current, ...(patch as Record<string, unknown>) };
              patched = true;
            }
          }
          return patched ? current : undefined;
        }
      : handler;
  },
  registerTool() {},
  registerCommand() {},
  registerShortcut() {},
} as never, join(homedir(), ".claude"), "/tmp/shell-write-dir");

const repo = mkdtempSync(join(tmpdir(), "pi-shell-write-hint-"));
mkdirSync(join(repo, "src"));
writeFileSync(join(repo, "ISA.md"), "# Governing ISA\n\n## Features\n\n- [ ] ISC-1: x\n");
writeFileSync(join(repo, "src/a.ts"), "export const probeState = \"BEFORE\";\n");

beforeAll(async () => {
  await handlers.session_start!({}, {
    cwd: repo, hasUI: false, sessionManager: { getSessionId: () => "shell-write-hint" },
  });
});

test("a symlink alias cannot hide a prohibited language file", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-language-alias-"));
  try {
    const file = join(dir, "module.php");
    const alias = join(dir, "alias.txt");
    writeFileSync(file, "example");
    symlinkSync(file, alias);
    expect(forbiddenLanguageFile("edit", alias, dir)).toContain("prohibited");
    expect(forbiddenLanguageFile("write", join(dir, "task.py"), dir)).toBeNull();
    expect(forbiddenLanguageFile("read", file, dir)).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the detector flags in-place, redirected and interpreter writes", () => {
  for (const command of [
    "sed -i s/BEFORE/AFTER/ src/a.ts",
    "echo x > src/a.ts",
    "python3 -c 'open(\"src/a.ts\",\"a\").write(\"m\")'",
    "git apply p.diff",
    "printf x | tee src/a.ts",
    "cp backup.ts src/a.ts",
  ]) expect(shellWriteSuspect(command)).toBe(true);
});

test("the detector stays quiet on reads and /dev/null redirection", () => {
  for (const command of [
    "cat src/a.ts", "grep -n ISA README.md", "ls -la", "bun test",
    "bun test 2>/dev/null", "find . -name '*.ts' | head",
  ]) expect(shellWriteSuspect(command)).toBe(false);
});

test("a shell write in a governed repo without its ISA read carries an advisory hint", async () => {
  const r = await handlers.tool_result!({
    toolName: "bash", toolCallId: "hint-1", isError: false,
    input: { command: "sed -i s/BEFORE/AFTER/ src/a.ts" },
    content: [{ type: "text", text: "" }],
  }, { cwd: repo, hasUI: false, sessionManager: { getSessionId: () => "shell-write-hint" } }) as
    { content?: { type: string; text?: string }[] } | undefined;
  expect(r?.content?.at(-1)?.text).toContain(join(repo, "ISA.md"));
  expect(r?.content?.at(-1)?.text).toContain("not blocked");
});

test("the same command outside a governed tree carries no hint", async () => {
  const r = await handlers.tool_result!({
    toolName: "bash", toolCallId: "hint-2", isError: false,
    input: { command: "sed -i s/a/b/ src/a.ts" },
    content: [{ type: "text", text: "" }],
  }, { cwd: "/tmp", hasUI: false, sessionManager: { getSessionId: () => "shell-write-hint" } });
  expect(r).toBeUndefined();
});

test("the hint names the governing ISA rather than claiming enforcement", () => {
  const hint = shellWriteHint("/x/ISA.md");
  expect(hint).toContain("/x/ISA.md");
  expect(hint).toContain("not blocked");
});
