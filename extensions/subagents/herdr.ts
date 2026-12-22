/**
 * Herdr surface layer - the only terminal workspace backend this extension supports.
 *
 * Everything the extension does to a pane goes through the small API in this
 * file: create/split a pane, type a command into it, read its screen, close
 * it, and poll for exit. Keeping the Herdr calls isolated here means index.ts
 * stays testable without a live workspace.
 *
 * Panes are identified by opaque Herdr pane ids (for example `w1:p1`). Splits
 * always target the parent pi pane (`$HERDR_PANE_ID`) so they follow the agent
 * rather than another client's focused pane.
 */
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { accessSync, constants, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const execFileAsync = promisify(execFile);
const HERDR_MAX_BUFFER = 1024 * 1024;
const PORTABLE_PREFIX = "proc:";

interface PortableSurface {
  id: string;
  lines: string[];
  child: ChildProcess | null;
}

const portableSurfaces = new Map<string, PortableSurface>();
let portableSeq = 0;

function isPortableSurface(surface: string): boolean {
  return surface.startsWith(PORTABLE_PREFIX);
}

function buildPortableEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  const allow = [
    "PATH",
    "HOME",
    "LANG",
    "LC_ALL",
    "TERM",
    "USER",
    "SHELL",
    "TMPDIR",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
    "PI_CODING_AGENT_DIR",
    "LIFEOS_INSTALL",
    "LIFEOS_PULSE_URL",
    "PULSE_URL",
  ];
  for (const key of allow) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return env;
}

// ── Availability ──

function hasCommand(command: string): boolean {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, command), constants.X_OK);
      return true;
    } catch {}
  }
  return false;
}

/** True when running inside a Herdr-managed pane with the CLI on PATH. */
export function isHerdrAvailable(): boolean {
  return (
    process.env.HERDR_ENV === "1" &&
    !!process.env.HERDR_PANE_ID &&
    hasCommand("herdr")
  );
}

/** Active backend: herdr when inside a herdr pane, portable child process otherwise. */
export function activeBackend(): "herdr" | "portable" {
  return isHerdrAvailable() ? "herdr" : "portable";
}

export function isMuxAvailable(): boolean {
  return true;
}

export function muxSetupHint(): string {
  return "Running with the built-in portable subagent backend; run inside Herdr (`herdr`) for live panes.";
}

function requireHerdr(): void {
  if (!isHerdrAvailable()) {
    throw new Error(`Herdr is required for subagents. ${muxSetupHint()}`);
  }
}

// ── Shell helpers ──

export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ── Surface primitives ──

interface HerdrPaneResponse {
  result?: {
    pane?: {
      pane_id?: string;
    };
  };
}

function parseCreatedPane(output: string): string {
  let response: HerdrPaneResponse;
  try {
    response = JSON.parse(output) as HerdrPaneResponse;
  } catch (error: any) {
    throw new Error(`Herdr returned invalid pane JSON: ${error?.message ?? String(error)}`);
  }

  const pane = response.result?.pane?.pane_id;
  if (!pane) {
    throw new Error(`Unexpected Herdr pane split output: ${output.trim()}`);
  }
  return pane;
}

/**
 * Create a new pane for a subagent: a right split off the parent pi pane.
 * Herdr keeps keyboard focus unchanged because `--no-focus` is explicit.
 */
export function createSurface(name: string): string {
  void name; // The pi process inside reports its own title and agent identity.
  return createSurfaceSplit(name, "right", process.env.HERDR_PANE_ID);
}

/** Create a new right or down split from an optional source pane, or a portable surface when herdr is absent. */
export function createSurfaceSplit(
  name: string,
  direction: "right" | "down",
  fromSurface?: string,
): string {
  if (!isHerdrAvailable()) {
    const id = `${PORTABLE_PREFIX}${++portableSeq}-${name.replace(/[^a-zA-Z0-9_-]/g, "_") || "agent"}`;
    portableSurfaces.set(id, { id, lines: [], child: null });
    return id;
  }
  void name;
  requireHerdr();

  const source = fromSurface ?? process.env.HERDR_PANE_ID;
  if (!source) {
    throw new Error("HERDR_PANE_ID is required to create a subagent pane");
  }

  const output = execFileSync(
    "herdr",
    [
      "pane",
      "split",
      "--pane",
      source,
      "--direction",
      direction,
      "--cwd",
      process.cwd(),
      "--no-focus",
    ],
    { encoding: "utf8", maxBuffer: HERDR_MAX_BUFFER },
  );

  return parseCreatedPane(output);
}

/** Type literal text into a pane and submit it with Enter, or launch in a portable child process. */
export function sendCommand(surface: string, command: string): void {
  if (isPortableSurface(surface)) {
    const entry = portableSurfaces.get(surface);
    if (!entry) throw new Error(`Unknown portable subagent surface: ${surface}`);
    const child = spawn("bash", ["-c", command], {
      cwd: process.cwd(),
      env: buildPortableEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    entry.child = child;
    const append = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const line of text.split(/\r?\n/)) {
        if (line.length > 0) entry.lines.push(line);
      }
      if (entry.lines.length > 2000) entry.lines.splice(0, entry.lines.length - 2000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("close", (code) => {
      entry.lines.push(`__SUBAGENT_DONE_${code ?? 1}__`);
      entry.child = null;
    });
    return;
  }
  requireHerdr();
  execFileSync("herdr", ["pane", "send-text", surface, command], {
    encoding: "utf8",
    maxBuffer: HERDR_MAX_BUFFER,
  });
  execFileSync("herdr", ["pane", "send-keys", surface, "enter"], {
    encoding: "utf8",
    maxBuffer: HERDR_MAX_BUFFER,
  });
}

/**
 * Send a long command to a pane by writing it to a script file first.
 * This avoids terminal line-wrapping and paste handling changing the command.
 */
export function sendLongCommand(
  surface: string,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  const scriptPath =
    options?.scriptPath ??
    join(
      tmpdir(),
      "pi-subagent-scripts",
      `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`,
    );
  mkdirSync(dirname(scriptPath), { recursive: true });

  const scriptParts = ["#!/bin/bash"];
  if (options?.scriptPreamble) {
    scriptParts.push(options.scriptPreamble.trimEnd());
  }
  scriptParts.push(command);

  writeFileSync(scriptPath, scriptParts.join("\n") + "\n", {
    mode: 0o755,
  });
  sendCommand(surface, `bash ${shellEscape(scriptPath)}`);
  return scriptPath;
}

function readArgs(surface: string, source: "recent-unwrapped" | "detection", lines: number): string[] {
  return [
    "pane",
    "read",
    surface,
    "--source",
    source,
    "--lines",
    String(Math.max(1, lines)),
  ];
}

function combineScreenSources(recent: string, visible: string): string {
  return [recent.trimEnd(), visible.trimEnd()].filter(Boolean).join("\n");
}

/** Read scrollback plus the currently visible screen from a pane (sync). */
export function readScreen(surface: string, lines = 50): string {
  if (isPortableSurface(surface)) {
    const entry = portableSurfaces.get(surface);
    if (!entry) throw new Error(`Portable subagent surface closed: ${surface}`);
    return entry.lines.slice(-Math.max(1, lines)).join("\n");
  }
  requireHerdr();
  const options = { encoding: "utf8" as const, maxBuffer: HERDR_MAX_BUFFER };
  const recent = execFileSync("herdr", readArgs(surface, "recent-unwrapped", lines), options);
  // Herdr's recent source contains scrollback only. Detection captures output
  // that is still visible and has not yet scrolled into the recent buffer.
  const visible = execFileSync("herdr", readArgs(surface, "detection", lines), options);
  return combineScreenSources(recent, visible);
}

/** Read scrollback plus the currently visible screen from a pane (async). */
export async function readScreenAsync(surface: string, lines = 50): Promise<string> {
  if (isPortableSurface(surface)) {
    return readScreen(surface, lines);
  }
  requireHerdr();
  const options = { encoding: "utf8" as const, maxBuffer: HERDR_MAX_BUFFER };
  const [recent, visible] = await Promise.all([
    execFileAsync("herdr", readArgs(surface, "recent-unwrapped", lines), options),
    execFileAsync("herdr", readArgs(surface, "detection", lines), options),
  ]);
  return combineScreenSources(recent.stdout, visible.stdout);
}

/** Close a pane by its opaque Herdr pane id or stop a portable child process. */
export function closeSurface(surface: string): void {
  if (isPortableSurface(surface)) {
    const entry = portableSurfaces.get(surface);
    if (entry?.child && !entry.child.killed) {
      try {
        entry.child.kill("SIGTERM");
      } catch {}
    }
    portableSurfaces.delete(surface);
    return;
  }
  requireHerdr();
  execFileSync("herdr", ["pane", "close", surface], {
    encoding: "utf8",
    maxBuffer: HERDR_MAX_BUFFER,
  });
}

// ── Exit polling ──

export interface PollResult {
  /** How the subagent exited */
  reason: "done" | "sentinel" | "error";
  /** Shell exit code (from sentinel). 0 for file-based exits. */
  exitCode: number;
  /** Error message if reason is "error" (auto-retry exhausted, provider overload, etc.) */
  errorMessage?: string;
}

/**
 * Interpret an `.exit` sidecar payload (written by the error path in
 * subagent-done.ts). Centralized so both the fast and slow paths in
 * pollForExit decode the payload the same way. Clean completions write no
 * sidecar and are detected via the terminal sentinel instead.
 */
function interpretExitSidecar(data: any): PollResult {
  if (data?.type === "error") {
    const errorMessage =
      typeof data.errorMessage === "string" && data.errorMessage.trim() !== ""
        ? data.errorMessage
        : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return { reason: "error", exitCode: 1, errorMessage };
  }
  return { reason: "done", exitCode: 0 };
}

function interpretTerminalSentinel(screen: string): PollResult | null {
  const compact = screen.replace(/\s+/g, "");
  const match = compact.match(/__SUBAGENT_DONE_(\d+)__/);
  return match ? { reason: "sentinel", exitCode: Number.parseInt(match[1]!, 10) } : null;
}

function interpretProcessExitCode(data: string): PollResult {
  const raw = data.trim();
  if (!/^\d+$/.test(raw)) {
    return {
      reason: "error",
      exitCode: 1,
      errorMessage: `Invalid durable subagent exit code: ${JSON.stringify(raw)}`,
    };
  }
  return { reason: "sentinel", exitCode: Number.parseInt(raw, 10) };
}

export const MAX_CONSECUTIVE_SCREEN_READ_FAILURES = 3;

export const __pollForExitTest__ = {
  interpretExitSidecar,
  interpretProcessExitCode,
  interpretTerminalSentinel,
};

/**
 * Poll until the subagent exits. Checks for a `.exit` error sidecar first,
 * then a durable shell-written process-exit file. Terminal text is diagnostic
 * fallback only: Herdr may wrap or discard a sentinel line based on geometry.
 */
export async function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: {
    interval: number;
    sessionFile?: string;
    sentinelFile?: string;
    processExitFile?: string;
    onTick?: (elapsed: number) => void;
  },
): Promise<PollResult> {
  const start = Date.now();
  let consecutiveScreenReadFailures = 0;

  for (;;) {
    if (signal.aborted) {
      throw new Error("Aborted while waiting for subagent to finish");
    }

    if (options.sessionFile) {
      try {
        const exitFile = `${options.sessionFile}.exit`;
        if (existsSync(exitFile)) {
          const data = JSON.parse(readFileSync(exitFile, "utf-8"));
          rmSync(exitFile, { force: true });
          return interpretExitSidecar(data);
        }
      } catch {}
    }

    if (options.processExitFile) {
      try {
        if (existsSync(options.processExitFile)) {
          const result = interpretProcessExitCode(readFileSync(options.processExitFile, "utf8"));
          rmSync(options.processExitFile, { force: true });
          return result;
        }
      } catch {}
    }

    if (options.sentinelFile) {
      try {
        if (existsSync(options.sentinelFile)) {
          return { reason: "sentinel", exitCode: 0 };
        }
      } catch {}
    }

    try {
      const screen = await readScreenAsync(surface, 50);
      consecutiveScreenReadFailures = 0;
      const terminalResult = interpretTerminalSentinel(screen);
      if (terminalResult) return terminalResult;
    } catch {
      if (options.sessionFile) {
        try {
          const exitFile = `${options.sessionFile}.exit`;
          if (existsSync(exitFile)) {
            const data = JSON.parse(readFileSync(exitFile, "utf-8"));
            rmSync(exitFile, { force: true });
            return interpretExitSidecar(data);
          }
        } catch {}
      }
      if (options.processExitFile) {
        try {
          if (existsSync(options.processExitFile)) {
            const result = interpretProcessExitCode(readFileSync(options.processExitFile, "utf8"));
            rmSync(options.processExitFile, { force: true });
            return result;
          }
        } catch {}
      }

      consecutiveScreenReadFailures += 1;
      if (consecutiveScreenReadFailures >= MAX_CONSECUTIVE_SCREEN_READ_FAILURES) {
        return {
          reason: "error",
          exitCode: 1,
          errorMessage:
            `Subagent pane ${surface} could not be read ` +
            `${consecutiveScreenReadFailures} consecutive times before a durable exit signal appeared.`,
        };
      }
    }

    const elapsed = Math.floor((Date.now() - start) / 1000);
    options.onTick?.(elapsed);

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("Aborted"));
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, options.interval);
      function onAbort() {
        clearTimeout(timer);
        reject(new Error("Aborted"));
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
