import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadSnapshotSecretShapes, portableBashGuard } from "./portable.ts";

export type BridgeState = {
  bridge: string;
  claudeDir: string;
  cwd: string;
  sessionId: string;
};

export type IsaCoverage = {
  digest: string;
  intervals: Array<[number, number]>;
};

/** Native session state: secret tags, observed ISA bytes, and the bridge path. */
export type PluginState = BridgeState & {
  secrets: Map<string, string>;
  secretsByValue: Map<string, string>;
  secretSources: Map<string, Set<string>>;
  secretOrigin: Map<string, "prompt" | "result">;
  namedHosts: Set<string>;
  secretShapes: RegExp[] | null;
  portableMode?: boolean;
  isaSync: {
    seen: Map<string, string>;
    coverage: Map<string, IsaCoverage>;
  };
  logged: Set<string>;
};

function run(
  argv: string[],
  options: { cwd?: string; stdin?: string; timeoutMs?: number },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 10_000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({ exitCode: code ?? 1, stdout, stderr }),
    );
    child.stdin.end(options.stdin ?? "");
  });
}

export function createBridgeState(
  install: string,
  cwd: string,
  sessionId: string,
): BridgeState {
  return {
    bridge: join(install, "LIFEOS", "TOOLS", "HookBridge.ts"),
    claudeDir: install,
    cwd,
    sessionId,
  };
}

export function createPluginState(
  install: string,
  cwd: string,
  sessionId: string,
): PluginState {
  return {
    ...createBridgeState(install, cwd, sessionId),
    secrets: new Map(),
    secretsByValue: new Map(),
    secretSources: new Map(),
    secretOrigin: new Map(),
    namedHosts: new Set(),
    secretShapes: null,
    isaSync: { seen: new Map(), coverage: new Map() },
    logged: new Set(),
  };
}

/**
 * The four command guards run through the bridge's `bash-guards` verb over the
 * sanctioned subprocess (the load-time plugin import is gone). A missing or
 * malformed verdict refuses: a Bash call cannot run without its guard.
 */
export async function loadSecretShapes(s: PluginState): Promise<boolean> {
  const response = await bridgeCall(s, "secret-value-shapes");
  if (Array.isArray(response?.shapes) && response.shapes.length > 0) {
    try {
      const shapes = response.shapes.map((item: unknown) => {
        if (!item || typeof item !== "object") throw new Error("invalid shape");
        const row = item as { source?: unknown; flags?: unknown };
        if (typeof row.source !== "string" || typeof row.flags !== "string") throw new Error("invalid shape");
        return new RegExp(row.source, row.flags.includes("g") ? row.flags : row.flags + "g");
      });
      s.secretShapes = shapes;
      return true;
    } catch {
      return false;
    }
  }
  if (!existsSync(s.bridge)) {
    const portableShapes = loadSnapshotSecretShapes();
    if (portableShapes && portableShapes.length > 0) {
      s.secretShapes = portableShapes;
      s.portableMode = true;
      return true;
    }
  }
  return false;
}

export async function bashGuard(
  s: PluginState,
  command: string,
): Promise<{ refusal: string | null; rewritten: string | null } | null> {
  if (s.portableMode && !existsSync(s.bridge)) {
    return portableBashGuard(command);
  }
  const verdict = await bridgeCall(
    s,
    "bash-guards",
    [],
    JSON.stringify({ command, cwd: s.cwd }),
  );
  if (
    !verdict ||
    !(verdict.refusal === null || typeof verdict.refusal === "string") ||
    !(verdict.rewritten === null || typeof verdict.rewritten === "string")
  ) return null;
  return {
    refusal: typeof verdict.refusal === "string" ? verdict.refusal : null,
    rewritten:
      typeof verdict.rewritten === "string" ? verdict.rewritten : null,
  };
}

export async function recordPromptOrigin(
  s: PluginState,
  sessionId: string,
  kind: string,
  prompt: string,
): Promise<boolean> {
  const verdict = await bridgeCall(
    s,
    "prompt-origin",
    [],
    JSON.stringify({ session_id: sessionId, kind, prompt }),
  );
  return verdict?.ok === true && verdict.recorded === true;
}

export async function reviewGrant(
  s: PluginState,
  input: {
    session_id: string;
    transcript_path: string;
    prompt: string;
    channel?: string;
    subagent?: boolean;
  },
): Promise<string | null> {
  const verdict = await bridgeCall(
    s,
    "review-grant",
    [],
    JSON.stringify(input),
  );
  if (verdict?.ok !== true) return null;
  return typeof verdict.line === "string" && verdict.line ? verdict.line : null;
}

export async function bridgeCall(
  s: BridgeState,
  verb: string,
  args: string[] = [],
  stdin?: string,
): Promise<Record<string, unknown> | null> {
  try {
    const r = await run(["bun", s.bridge, verb, ...args], {
      cwd: s.claudeDir,
      stdin,
      timeoutMs: 10_000,
    });
    const line = r.stdout.trim().split("\n").pop();
    return line ? (JSON.parse(line) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
