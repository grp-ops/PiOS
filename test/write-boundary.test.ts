import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { InvariantError, StateStore, handlePiAdapterRequest, piosStateDir, type AdapterOptions } from "../src/adapter/index.ts";
import { SYNTHETIC_SECRETS, chmodTree, get, makeClaudeFixture, post, snapshotTree, type Fixture } from "./helpers/claude-fixture.ts";

let fx: Fixture;
let opts: AdapterOptions;
let before: Map<string, string>;

// Every adapter route, exercised once.
function everyRoute(f: Fixture): Request[] {
  return [
    get("/hooks/pi/health"),
    get("/hooks/pi-events/health"),
    get("/hooks/pi-context/health"),
    get("/hooks/pi-prompt/health"),
    get("/hooks/pi-pre-tool/health"),
    get("/hooks/pi-post-tool/health"),
    get("/hooks/pi-settle/health"),
    get("/hooks/pi-richformat/health"),
    get("/hooks/pi-status/health"),
    get("/hooks/pi-voice/health"),
    post("/hooks/pi-events", { events: [{ type: "turn.start", sessionId: "wb" }] }),
    post("/hooks/pi-context", { sessionId: "wb" }),
    post("/hooks/pi-prompt", { sessionId: "wb", prompt: `hello ${SYNTHETIC_SECRETS.aws}` }),
    post("/hooks/pi-pre-tool", { toolName: "bash", input: { command: "ls" }, cwd: f.cwd }),
    post("/hooks/pi-pre-tool", { toolName: "read", input: { path: join(f.claudeDir, "skills", "Demo", "SKILL.md") }, cwd: f.cwd }),
    post("/hooks/pi-pre-tool", { toolName: "write", input: { path: join(f.claudeDir, "x.md"), content: "a \u2014 b" }, cwd: f.cwd }),
    post("/hooks/pi-pre-tool", { toolName: "Skill", input: { skill: "Demo" }, cwd: f.cwd }),
    post("/hooks/pi-pre-tool", { toolName: "Agent", input: { prompt: "review" }, cwd: f.cwd }),
    post("/hooks/pi-post-tool", { toolName: "bash", output: "ok" }),
    post("/hooks/pi-settle", { sessionId: "wb", answer: "done" }),
    get("/hooks/pi-richformat/state?session=wb"),
    post("/hooks/pi-richformat/stamp", { sessionId: "wb", mark: "answer" }),
    post("/hooks/pi-richformat/workflow-cards", { sessionId: "wb", runIds: ["known-run"], columns: 80 }),
    get("/hooks/pi-status/snapshot?session=wb&band=1"),
    post("/hooks/pi-voice", { sessionId: "wb", text: "done" }),
  ];
}

beforeAll(() => {
  fx = makeClaudeFixture({ withUser: true });
  chmodTree(fx.claudeDir, true);
  before = snapshotTree(fx.claudeDir);
  opts = { claudeDir: fx.claudeDir, agentDir: fx.agentDir, cwd: fx.cwd, voice: async () => {} };
});

afterAll(() => fx.cleanup());

describe("write boundary (ISC-4)", () => {
  test("every route succeeds against a 0555 read-only upstream install and writes nothing inside it", async () => {
    for (const req of everyRoute(fx)) {
      const res = await handlePiAdapterRequest(req, opts);
      expect({ path: new URL(req.url).pathname, status: res.status }).toEqual({ path: new URL(req.url).pathname, status: 200 });
    }
    expect(snapshotTree(fx.claudeDir)).toEqual(before);
  });

  test("runtime state lands only under <agentDir>/state/pios", () => {
    expect(fx.stateDir).toBe(piosStateDir(fx.agentDir));
    const written = readdirSync(fx.stateDir).sort();
    expect(written).toEqual(["events.jsonl", "post-tool.jsonl", "prompts.jsonl", "richformat", "settle.jsonl"]);
    expect(readdirSync(fx.agentDir)).toEqual(["state"]);
  });

  test("PI_CODING_AGENT_DIR drives the default state dir", () => {
    const prior = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = fx.agentDir;
    try {
      expect(piosStateDir()).toBe(join(fx.agentDir, "state", "pios"));
    } finally {
      if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prior;
    }
  });

  test("a state dir inside the upstream install is refused before any write", () => {
    expect(() => new StateStore(join(fx.claudeDir, "state", "pios"), [fx.claudeDir])).toThrow(InvariantError);
  });

  test("a state dir symlinked into the upstream install is refused", () => {
    const link = join(fx.root, "sneaky-state");
    symlinkSync(fx.claudeDir, link);
    expect(() => new StateStore(join(link, "pios"), [fx.claudeDir])).toThrow(InvariantError);
    expect(existsSync(join(fx.claudeDir, "pios"))).toBe(false);
  });

  test("relative state paths cannot escape the state dir", () => {
    const dir = join(fx.root, "store");
    mkdirSync(dir, { recursive: true });
    const store = new StateStore(dir, [fx.claudeDir]);
    expect(() => store.writeJsonAtomic("../escape.json", {})).toThrow(InvariantError);
    expect(() => store.appendJsonl("/abs.jsonl", [{}])).toThrow(InvariantError);
    expect(store.writeJsonAtomic("nested/ok.json", { a: 1 })).toBe(join(dir, "nested", "ok.json"));
    expect(store.readJson("nested/ok.json")).toEqual({ a: 1 });
    expect(store.appendJsonl("log.jsonl", [{ a: 1 }, { b: 2 }])).toBe(2);
  });
});
