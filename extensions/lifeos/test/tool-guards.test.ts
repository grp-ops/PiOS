import { afterAll, expect, test } from "bun:test";
import {
  guardedPreTool,
  preToolPayload,
  requestPreToolGuard,
} from "../src/tool-guards.ts";

let server: ReturnType<typeof Bun.serve> | undefined;
const prevPulse = process.env.LIFEOS_PULSE_URL;
const prevPulseUrl = process.env.PULSE_URL;

const startMock = (handler: (req: Request) => Response | Promise<Response>) => {
  server?.stop(true);
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
  delete process.env.PULSE_URL;
  process.env.LIFEOS_PULSE_URL = `http://127.0.0.1:${server.port}`;
};

afterAll(() => {
  server?.stop(true);
  if (prevPulse === undefined) delete process.env.LIFEOS_PULSE_URL;
  else process.env.LIFEOS_PULSE_URL = prevPulse;
  if (prevPulseUrl === undefined) delete process.env.PULSE_URL;
  else process.env.PULSE_URL = prevPulseUrl;
});

test("guardedPreTool maps pi tools to the Claude guard set", () => {
  expect(guardedPreTool("bash")).toBe(true);
  expect(guardedPreTool("bg_run")).toBe(true);
  expect(guardedPreTool("safe_bash")).toBe(true);
  expect(guardedPreTool("read")).toBe(true);
  expect(guardedPreTool("write")).toBe(true);
  expect(guardedPreTool("edit")).toBe(true);
  expect(guardedPreTool("grep")).toBe(false);
  expect(guardedPreTool("subagent")).toBe(false);
});

test("preToolPayload speaks the Claude hook shape", () => {
  const payload = preToolPayload("s1", "/cwd", "edit", { path: "/abs/a.ts", edits: [] });
  expect(payload.toolName).toBe("Edit");
  expect(payload.toolInput.file_path).toBe("/abs/a.ts");
  const bash = preToolPayload("s1", "/cwd", "bg_run", { command: "ls" });
  expect(bash.toolName).toBe("Bash");
  expect(bash.toolInput.command).toBe("ls");
  expect(preToolPayload("s1", "/cwd", "safe_bash", { command: "ls" }).toolName).toBe("Bash");
});

/** A relative path must not be screened against Pulse's own cwd. */
test("preToolPayload resolves a relative path against the session cwd", () => {
  const rel = preToolPayload("s1", "/work/proj", "read", { path: "src/a.ts" });
  expect(rel.toolInput.file_path).toBe("/work/proj/src/a.ts");
  const dot = preToolPayload("s1", "/work/proj", "edit", { path: "./AGENTS.md", edits: [] });
  expect(dot.toolInput.file_path).toBe("/work/proj/AGENTS.md");
  const abs = preToolPayload("s1", "/work/proj", "write", { path: "/etc/x.md" });
  expect(abs.toolInput.file_path).toBe("/etc/x.md");
  const home = preToolPayload("s1", "/work/proj", "read", { path: "~/notes.md" });
  expect(home.toolInput.file_path?.toString().startsWith("/")).toBe(true);
  expect(home.toolInput.file_path).not.toContain("~");
  const bash = preToolPayload("s1", "/work/proj", "bash", { command: "ls" });
  expect(bash.toolInput.command).toBe("ls");
  expect(bash.toolInput.file_path).toBeUndefined();
});

test("a block verdict reaches the caller", async () => {
  startMock(() =>
    Response.json({ ok: true, block: { reason: "[ShellGuards] blocked" }, totalMs: 1 }),
  );
  const verdict = await requestPreToolGuard({ sessionId: "s", toolName: "Bash", toolInput: { command: "x" } });
  expect(verdict.block?.reason).toContain("ShellGuards");
  expect(verdict.nudge).toBeNull();
});

test("a nudge verdict reaches the caller", async () => {
  startMock(() => Response.json({ ok: true, nudge: "Contract probe advisory", totalMs: 1 }));
  const verdict = await requestPreToolGuard({ sessionId: "s", toolName: "Edit", toolInput: {} });
  expect(verdict.nudge).toBe("Contract probe advisory");
  expect(verdict.block).toBeNull();
});

test("Pulse updatedInput reaches pi unchanged, including exact-match edit text", async () => {
  const updatedInput = {
    path: "/tmp/a.md", file_path: "/tmp/a.md",
    edits: [{ oldText: "before \u2014 here", newText: "after - here" }],
    old_string: "before \u2014 here", new_string: "after - here",
  };
  startMock(() => Response.json({ ok: true, updatedInput }));
  expect((await requestPreToolGuard({ sessionId: "s", toolName: "Edit" })).updatedInput)
    .toEqual(updatedInput);
});

test("an empty verdict carries nothing", async () => {
  startMock(() => Response.json({ ok: true, totalMs: 1 }));
  const verdict = await requestPreToolGuard({ sessionId: "s", toolName: "Bash", toolInput: {} });
  expect(verdict.block).toBeNull();
  expect(verdict.nudge).toBeNull();
});

test("HTTP failures, malformed bodies and dead servers refuse guarded operations", async () => {
  const request = { sessionId: "s", toolName: "Bash", toolInput: { command: "ls" } };
  startMock(() => new Response("nope", { status: 500 }));
  expect((await requestPreToolGuard(request)).block?.reason).toContain("unavailable");
  startMock(() => new Response("not json", { status: 200 }));
  expect((await requestPreToolGuard(request)).block?.reason).toContain("unavailable");
  startMock(() => Response.json({ ok: false, error: "invalid" }));
  expect((await requestPreToolGuard(request)).block?.reason).toContain("unavailable");
  server?.stop(true);
  process.env.LIFEOS_PULSE_URL = "http://127.0.0.1:1";
  expect((await requestPreToolGuard(request, 300)).block?.reason).toContain("unavailable");
});

test("a slow Pulse refuses the operation before the deadline", async () => {
  startMock(() => new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json({ ok: true })), 2000)));
  const started = performance.now();
  const verdict = await requestPreToolGuard({ sessionId: "s", toolName: "Read" }, 150);
  expect(verdict.block?.reason).toContain("unavailable");
  expect(performance.now() - started).toBeLessThan(1500);
});
