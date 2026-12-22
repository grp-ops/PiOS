import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createLifeos } from "../index.ts";
import { NATIVE_POST_TOOL_HOOKS } from "../src/hooks-manifest.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-claim-delivery-"));
const work = join(dir, "WORK");
const project = join(dir, "project");
const file = join(project, "src", "a.ts");
const isa = join(work, "proof", "ISA.md");
const workJson = join(dir, "work.json");
const ledger = join(dir, "ledger.jsonl");
const outcomes = join(dir, "outcomes");
const install = process.env.LIFEOS_INSTALL ?? join(homedir(), ".claude");
const previous = process.env.PULSE_URL;
let pulse: ReturnType<typeof spawn>;
const handlers: Record<string, ((event: any, ctx: any) => any)[]> = {};
const ctx = {
  cwd: project, hasUI: false,
  sessionManager: { getSessionId: () => "slow-session" },
  ui: { notify() {}, setStatus() {} },
};

async function toolResult(event: Record<string, unknown>) {
  let current = event;
  for (const handler of handlers.tool_result ?? []) {
    current = { ...current, ...(await handler(current, ctx) ?? {}) };
  }
  return current as { content: { type: string; text?: string }[] };
}
const edit = (name: string, path: string) => toolResult({
  toolName: "edit", toolCallId: name, input: { path, oldText: "old", newText: "new" },
  isError: false, content: [{ type: "text", text: "edit completed" }],
});
const textOf = (result: Awaited<ReturnType<typeof edit>>) => result.content.map(b => b.text ?? "").join("\n");

beforeAll(async () => {
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(work, "proof"), { recursive: true });
  writeFileSync(file, "export const a = 1;\n");
  writeFileSync(isa, `---\ntask: slow delivery\nprobe_root: ${project}\n---\n\n## Criteria\n\n- [ ] C1: watched file exists.\n\n## Test Strategy\n\n| isc | type | check | threshold | tool | anchors_to |\n|---|---|---|---|---|---|\n| C1 | bash | watched file exists | exit 0 | \`$ sleep 1.35; test -f src/a.ts\` | literal |\n`);
  writeFileSync(workJson, JSON.stringify({ sessions: { proof: { sessionUUID: "slow-session", phase: "climbing", isa } } }));
  // Child owns the LifeOS imports; pi's extension and tests import no executable code across trees.
  const child = `
    const {existsSync} = await import('node:fs');
    const dir = existsSync('./LIFEOS/PULSE/Pi/post-tool.ts') ? './LIFEOS/PULSE/Pi/' : './LIFEOS/PULSE/modules/pi-';
    const {createPiPostToolHandler} = await import(dir + 'post-tool.ts');
    const {claimProbeObserver} = await import(dir + 'claim-probe.ts');
    const {emdashAuditObserver} = await import(dir + 'emdash-audit.ts');
    const {commentLintObserver} = await import(dir + 'comment-lint.ts');
    const handler = createPiPostToolHandler({observers:[emdashAuditObserver, claimProbeObserver, commentLintObserver]});
    const server = Bun.serve({hostname:'127.0.0.1',port:0,fetch(req) {
      return handler.handleRequest(req,new URL(req.url).pathname);
    }});
    console.log(server.port);
  `;
  pulse = spawn(process.execPath, ["-e", child], {
    cwd: install,
    env: { ...process.env, CLAIM_PROBE_WORK_JSON: workJson, CLAIM_PROBE_WORK_ROOT: work,
      ISAGATE_LEDGER_PATH: ledger, CLAIM_PROBE_OUTCOMES_DIR: outcomes, CLAIM_PROBE_TIMEOUT_MS: "5000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const port = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error("test Pulse server did not start")), 5000);
    pulse.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes("\n")) { clearTimeout(timeout); resolve(output.split("\n")[0]!); }
    });
    pulse.once("exit", code => { clearTimeout(timeout); reject(new Error(`test Pulse server exited ${code}`)); });
  });
  process.env.PULSE_URL = `http://127.0.0.1:${port}`;
  (NATIVE_POST_TOOL_HOOKS as Set<string>).add("ClaimProbe.hook.ts");
  await createLifeos({
    on: (name: string, handler: (event: any, ctx: any) => any) => { (handlers[name] ??= []).push(handler); },
    registerTool() {}, registerCommand() {}, registerShortcut() {},
  } as never, install, join(dir, "agent"));
  await handlers.session_start?.[0]?.({}, ctx);
});

afterAll(() => {
  (NATIVE_POST_TOOL_HOOKS as Set<string>).delete("ClaimProbe.hook.ts");
  pulse?.kill("SIGTERM");
  if (previous === undefined) delete process.env.PULSE_URL;
  else process.env.PULSE_URL = previous;
  rmSync(dir, { recursive: true, force: true });
});

test("real pi tool_result delivers matched ClaimProbe feedback after 1.2 seconds exactly once", async () => {
  const started = performance.now();
  const result = await edit("slow-edit", file);
  expect(performance.now() - started).toBeGreaterThan(1200);
  expect(textOf(result)).toContain("[then_run:succeeded] C1 exit 0 · watched file exists · sleep 1.35; test -f src/a.ts");
  const { readFileSync } = await import("node:fs");
  const rows = readFileSync(ledger, "utf8").trim().split("\n");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0]!).claim).toBe("C1");
  expect(readFileSync(join(outcomes, `then-run-outcomes-${new Date().toISOString().slice(0, 7)}.jsonl`), "utf8").trim().split("\n")).toHaveLength(1);
});

test("real pi tool_result returns quickly for unmatched, unreachable, and unresponsive Pulse", async () => {
  let started = performance.now();
  expect(textOf(await edit("unmatched", join(project, "src", "unmatched.ts")))).not.toContain("[then_run:");
  expect(performance.now() - started).toBeLessThan(1200);
  const available = process.env.PULSE_URL;
  process.env.PULSE_URL = "http://127.0.0.1:1";
  started = performance.now();
  expect(textOf(await edit("unreachable", file))).not.toContain("[then_run:");
  expect(performance.now() - started).toBeLessThan(1200);
  const stalled = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
    await Bun.sleep(4000);
    return Response.json({ ok: true, feedback: ["too late"] });
  } });
  process.env.PULSE_URL = `http://127.0.0.1:${stalled.port}`;
  try {
    started = performance.now();
    expect(textOf(await edit("stalled", file))).not.toContain("too late");
    expect(performance.now() - started).toBeLessThan(2400);
  } finally { stalled.stop(true); process.env.PULSE_URL = available; }
});


test("accepted then unresponsive Pulse fails open after the short idle deadline", async () => {
  const stalled = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ accepted: true }) + "\n"));
    } }), { headers: { "Content-Type": "application/x-ndjson" } });
  } });
  const available = process.env.PULSE_URL;
  process.env.PULSE_URL = "http://127.0.0.1:" + stalled.port;
  try {
    const started = performance.now();
    expect(textOf(await edit("accepted-stalled", file))).not.toContain("[then_run:");
    expect(performance.now() - started).toBeLessThan(2400);
  } finally { stalled.stop(true); process.env.PULSE_URL = available; }
});
