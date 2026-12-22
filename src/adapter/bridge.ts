import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { buildSafeEnv } from "./env.ts";
import type { GuardVerdict } from "./types.ts";

// ---------- secret value shapes ----------

export interface SecretShape {
  name: string;
  pattern: RegExp;
}

export type SecretShapesResult =
  | { ok: true; shapes: SecretShape[]; custom: number }
  | { ok: false; error: string };

export interface SecretShapeSource {
  name: string;
  pattern: string;
  flags?: string;
}

export const BUILTIN_SECRET_SHAPES: readonly SecretShapeSource[] = [
  { name: "aws-access-key-id", pattern: "\\b(?:AKIA|ASIA)[0-9A-Z]{16}\\b" },
  { name: "github-token", pattern: "\\bgh[pousr]_[A-Za-z0-9]{36,255}\\b" },
  {
    name: "github-fine-grained-pat",
    pattern: "\\bgithub_pat_[A-Za-z0-9_]{22,255}\\b",
  },
  { name: "anthropic-api-key", pattern: "\\bsk-ant-[A-Za-z0-9_-]{20,}" },
  {
    name: "openai-api-key",
    pattern: "\\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}",
  },
  { name: "slack-token", pattern: "\\bxox[abprs]-[A-Za-z0-9-]{10,}" },
  {
    name: "google-api-key",
    pattern: "\\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])",
  },
  { name: "stripe-secret-key", pattern: "\\b(?:sk|rk)_live_[0-9A-Za-z]{20,}" },
  { name: "huggingface-token", pattern: "\\bhf_[A-Za-z0-9]{30,}\\b" },
  {
    name: "private-key-block",
    pattern: "-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----",
  },
  {
    name: "jwt",
    pattern:
      "\\beyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}",
  },
  {
    name: "url-credentials",
    pattern: "\\b[a-z][a-z0-9+.-]*://[^\\s:/@]+:[^\\s:/@]{6,}@",
  },
];

// File name for supplied extra shapes inside the state dir.
export const SECRET_SHAPES_FILE = "secret-shapes.json";

// Limits for supplied shapes.
const MAX_CUSTOM_SHAPES = 256;
const MAX_PATTERN_LENGTH = 512;
const SHAPE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const SHAPE_FLAGS = /^[imsu]*$/;

function compileShape(src: unknown, label: string): SecretShape | string {
  if (!src || typeof src !== "object" || Array.isArray(src))
    return `${label}: not an object`;
  const { name, pattern, flags } = src as Record<string, unknown>;
  if (typeof name !== "string" || !SHAPE_NAME.test(name))
    return `${label}: invalid name`;
  if (
    typeof pattern !== "string" ||
    pattern.length === 0 ||
    pattern.length > MAX_PATTERN_LENGTH
  )
    return `${label}: invalid pattern`;
  if (
    flags !== undefined &&
    (typeof flags !== "string" || !SHAPE_FLAGS.test(flags))
  )
    return `${label}: invalid flags`;
  let re: RegExp;
  try {
    re = new RegExp(pattern, flags ?? "");
  } catch (err) {
    return `${label}: pattern does not compile (${err instanceof Error ? err.message : String(err)})`;
  }
  if (re.test("")) return `${label}: pattern matches the empty string`;
  return { name, pattern: re };
}

export function loadSecretValueShapes(stateDir: string): SecretShapesResult {
  const shapes: SecretShape[] = [];
  for (const [i, src] of BUILTIN_SECRET_SHAPES.entries()) {
    const compiled = compileShape(src, `builtin[${i}]`);
    if (typeof compiled === "string") return { ok: false, error: compiled };
    shapes.push(compiled);
  }
  const file = join(stateDir, SECRET_SHAPES_FILE);
  if (!existsSync(file)) {
    if (shapes.length === 0)
      return { ok: false, error: "no secret shapes available" };
    return { ok: true, shapes, custom: 0 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return {
      ok: false,
      error: `${SECRET_SHAPES_FILE} is unreadable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const patterns =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as { patterns?: unknown }).patterns
      : undefined;
  if (!Array.isArray(patterns))
    return {
      ok: false,
      error: `${SECRET_SHAPES_FILE} must hold { "patterns": [...] }`,
    };
  if (patterns.length === 0)
    return {
      ok: false,
      error: `${SECRET_SHAPES_FILE} has an empty patterns list`,
    };
  if (patterns.length > MAX_CUSTOM_SHAPES)
    return {
      ok: false,
      error: `${SECRET_SHAPES_FILE} has more than ${MAX_CUSTOM_SHAPES} patterns`,
    };
  for (const [i, src] of patterns.entries()) {
    const compiled = compileShape(src, `${SECRET_SHAPES_FILE} patterns[${i}]`);
    if (typeof compiled === "string") return { ok: false, error: compiled };
    shapes.push(compiled);
  }
  return { ok: true, shapes, custom: patterns.length };
}

export function matchSecretShapes(
  text: string,
  shapes: readonly SecretShape[],
): string[] {
  const hits: string[] = [];
  for (const s of shapes) if (s.pattern.test(text)) hits.push(s.name);
  return hits;
}

// ---------- pi agent egress ----------

export type EgressKind = "brief" | "message" | "payload" | "bash";

// Credential file references that must never travel in a brief, message, or payload.
const CREDENTIAL_REFERENCES: ReadonlyArray<{ name: string; pattern: RegExp }> =
  [
    { name: "auth.json", pattern: /(?:^|[^\w.-])(?:mcp-)?auth\.json\b/ },
    {
      name: ".env file",
      pattern:
        /(?:^|[\s/"'=:(])\.env(?:\.(?!example\b|sample\b|template\b)[\w-]+)?(?=$|[\s"'/;,)])/,
    },
    {
      name: "ssh private key",
      pattern: /\bid_(?:rsa|dsa|ecdsa|ed25519)\b(?!\.pub)/,
    },
    {
      name: "ssh directory",
      pattern: /(?:^|[\s"'=:(])~?\/?(?:[\w.-]+\/)*\.ssh\//,
    },
    { name: "private key file", pattern: /\b[\w.-]+\.(?:pem|p12|pfx)\b/ },
  ];

const NETWORK_COMMAND =
  /(?:^|[\s;&|(`$])(?:curl|wget|scp|sftp|ftp|rsync|nc|ncat|netcat|socat|ssh|xh|http|https|aria2c)(?=$|\s)/;

function piAgentSecretTarget(command: string, agentDir: string): string | null {
  if (/(?:^|[^\w.-])(?:mcp-)?auth\.json\b/.test(command)) return "auth.json";
  const roots = [
    agentDir.replace(/\/+$/, ""),
    "~/.pi/agent",
    "$HOME/.pi/agent",
    "${HOME}/.pi/agent",
    ".pi/agent",
  ];
  for (const root of roots) {
    for (const sub of ["sessions", "state"]) {
      if (command.includes(`${root}/${sub}`)) return `${root}/${sub}`;
    }
  }
  return null;
}

export interface EgressContext {
  agentDir: string;
}

export function checkPiAgentEgress(
  input: { kind: EgressKind; text: string },
  shapes: SecretShapesResult,
  ctx: EgressContext,
): GuardVerdict {
  if (typeof input.text !== "string")
    return {
      decision: "block",
      guard: "pi-agent-egress",
      reason: "egress text is missing",
    };
  if (input.kind === "bash") {
    if (!NETWORK_COMMAND.test(input.text)) return { decision: "allow" };
    const target = piAgentSecretTarget(input.text, ctx.agentDir);
    if (target)
      return {
        decision: "block",
        guard: "pi-agent-egress",
        reason: `network command targets Pi agent secrets (${target})`,
      };
    return { decision: "allow" };
  }
  if (!shapes.ok)
    return {
      decision: "block",
      guard: "pi-agent-egress",
      reason: `secret shapes unavailable, refusing ${input.kind}: ${shapes.error}`,
    };
  const hits = matchSecretShapes(input.text, shapes.shapes);
  if (hits.length)
    return {
      decision: "block",
      guard: "pi-agent-egress",
      reason: `${input.kind} carries secret-shaped values (${hits.join(", ")})`,
    };
  for (const ref of CREDENTIAL_REFERENCES) {
    if (ref.pattern.test(input.text))
      return {
        decision: "block",
        guard: "pi-agent-egress",
        reason: `${input.kind} references a credential file (${ref.name})`,
      };
  }
  return { decision: "allow" };
}

// ---------- bash guards ----------

// splits a shell command into segments on control ops.
function shellSegments(command: string): string[][] {
  return command
    .split(/\|\||&&|[;|&\n]/)
    .map((seg) =>
      seg
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((t) => t.replace(/^["']|["']$/g, "")),
    )
    .filter((tokens) => tokens.length > 0);
}

// strips wrappers like sudo, command, env assignments, and path prefixes from a segment head.
function commandHead(tokens: string[]): { name: string; args: string[] } {
  let i = 0;
  while (
    i < tokens.length &&
    (/^(?:sudo|command|exec|nohup|time|doas)$/.test(tokens[i]!) ||
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!))
  )
    i++;
  const raw = tokens[i] ?? "";
  return { name: basename(raw.replace(/^\\/, "")), args: tokens.slice(i + 1) };
}

// delete targets that would wipe the system or the home directory.
const CATASTROPHIC_TARGETS = new Set([
  "/",
  "/*",
  "~",
  "~/",
  "~/*",
  "$HOME",
  "$HOME/",
  "$HOME/*",
  "${HOME}",
  "${HOME}/",
  "${HOME}/*",
  "/home",
  "/Users",
  "/etc",
  "/usr",
  "/var",
  "/bin",
  "/sbin",
  "/lib",
  "/boot",
  "/opt",
  "/System",
]);

// recursive delete of the root, home, or a system directory.
function catastrophicRm(command: string): string | null {
  for (const tokens of shellSegments(command)) {
    const { name, args } = commandHead(tokens);
    if (name !== "rm") continue;
    const recursive = args.some(
      (a) => a === "--recursive" || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a),
    );
    if (!recursive) continue;
    const target = args.find(
      (a) =>
        !a.startsWith("-") &&
        CATASTROPHIC_TARGETS.has(a.replace(/\/+$/, "") || "/"),
    );
    if (target) return `recursive delete of ${target}`;
  }
  return null;
}

// recursive permission or owner change on the filesystem root.
function rootPermissionChange(command: string): string | null {
  for (const tokens of shellSegments(command)) {
    const { name, args } = commandHead(tokens);
    if (name !== "chmod" && name !== "chown") continue;
    const recursive = args.some(
      (a) => a === "--recursive" || /^-[a-zA-Z]*R[a-zA-Z]*$/.test(a),
    );
    if (recursive && args.some((a) => a === "/" || a === "/*"))
      return `recursive ${name} of /`;
  }
  return null;
}

// force push that rewrites remote history.
function forcePush(command: string): string | null {
  for (const tokens of shellSegments(command)) {
    const { name, args } = commandHead(tokens);
    if (name !== "git") continue;
    const pushAt = args.indexOf("push");
    if (pushAt < 0) continue;
    const rest = args.slice(pushAt + 1);
    if (
      rest.some(
        (a) =>
          a === "--force" ||
          a === "-f" ||
          (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) && !a.startsWith("--")),
      )
    )
      return "git push --force rewrites remote history (use --force-with-lease)";
  }
  return null;
}

// reads or copies of .env secret files.
function envFileReference(command: string): string | null {
  for (const tokens of shellSegments(command)) {
    for (const t of tokens) {
      const leaf = basename(t.replace(/^[<>]+/, ""));
      if (
        /^\.env(?:\.[\w-]+)?$/.test(leaf) &&
        !/^\.env\.(?:example|sample|template)$/.test(leaf)
      )
        return `command references the secrets file ${leaf}`;
    }
  }
  return null;
}

// Regex guards over the whole command string.
const PATTERN_GUARDS: ReadonlyArray<{
  name: string;
  pattern: RegExp;
  reason: string;
}> = [
  {
    name: "disk-wipe",
    pattern: /(?:^|[\s;&|])mkfs(?:\.\w+)?(?=\s|$)/,
    reason: "filesystem format (mkfs)",
  },
  {
    name: "disk-wipe",
    pattern: /\bdd\b[^;&|]*\bof=\/dev\/(?:sd|hd|vd|nvme|disk|mmcblk|xvd)/,
    reason: "raw write to a block device (dd)",
  },
  {
    name: "disk-wipe",
    pattern: />\s*\/dev\/(?:sd|hd|vd|nvme|disk|mmcblk|xvd)/,
    reason: "redirect onto a block device",
  },
  {
    name: "disk-wipe",
    pattern: /(?:^|[\s;&|])wipefs(?=\s|$)/,
    reason: "filesystem signature wipe (wipefs)",
  },
  {
    name: "fork-bomb",
    pattern: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "fork bomb",
  },
  {
    name: "pipe-to-shell",
    pattern: /\b(?:curl|wget)\b[^;&]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|fi)?sh\b/,
    reason: "downloaded script piped into a shell",
  },
  {
    name: "pipe-to-shell",
    pattern: /\b(?:ba|z|da|k)?sh\s+<\(\s*(?:curl|wget)\b/,
    reason: "downloaded script run through process substitution",
  },
];

// Context for bash guards.
export interface BashGuardContext {
  agentDir: string;
}

// Evaluates destructive, exfiltration and secret-file guards over one shell command.
export function evaluateBashGuards(
  command: unknown,
  ctx: BashGuardContext,
): GuardVerdict {
  if (typeof command !== "string" || command.trim().length === 0)
    return {
      decision: "block",
      guard: "bash-guards",
      reason: "bash command is missing or empty",
    };
  const checks: Array<[string, (c: string) => string | null]> = [
    ["catastrophic-rm", catastrophicRm],
    ["root-permissions", rootPermissionChange],
    ["force-push", forcePush],
    ["env-file", envFileReference],
  ];
  for (const [name, check] of checks) {
    const reason = check(command);
    if (reason)
      return { decision: "block", guard: `bash-guards:${name}`, reason };
  }
  for (const g of PATTERN_GUARDS) {
    if (g.pattern.test(command))
      return {
        decision: "block",
        guard: `bash-guards:${g.name}`,
        reason: g.reason,
      };
  }
  const egress = checkPiAgentEgress(
    { kind: "bash", text: command },
    { ok: false, error: "not used for bash" },
    ctx,
  );
  if (egress.decision === "block") return egress;
  return { decision: "allow" };
}

// ---------- hook skip list ----------

// Upstream hooks whose work piOS performs natively in process.
export const COVERED_HOOKS: readonly string[] = [
  "LoadContext",
  "TimeContext",
  "EventLogger",
  "PostToolObserver",
  "StopGates",
  "VoiceCompletion",
  "skill-guard",
  "agent-guard",
];

// Upstream hooks that are deliberately inert under Pi.
export const INERT_HOOKS: readonly string[] = [
  "SettingsWatch",
  "AccountSwitchNotice",
  "KittyEnvPersist",
  "TabState",
];

// Classification of upstream settings.json hooks.
export interface HookSkipList {
  source: string;
  flags: string;
  coveredHooks: string[];
  inertHooks: string[];
  uncoveredHooks: string[];
}

// Hook stem from a command or URL hook entry, or null when it names no script.
function hookStem(entry: unknown): string | null {
  if (!entry || typeof entry !== "object") return null;
  const { command, url } = entry as { command?: unknown; url?: unknown };
  if (typeof url === "string" && url.length > 0) {
    try {
      const leaf = new URL(url).pathname.split("/").filter(Boolean).pop();
      return leaf ?? null;
    } catch {
      return null;
    }
  }
  if (typeof command !== "string" || command.trim().length === 0) return null;
  const tokens = command
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/^["']|["']$/g, ""));
  const script =
    [...tokens].reverse().find((t) => /\.(?:ts|js|mjs|cjs|sh|py)$/.test(t)) ??
    tokens[0]!;
  return (
    basename(script)
      .replace(/\.hook\.(?:ts|js|mjs|cjs)$/, "")
      .replace(/\.(?:ts|js|mjs|cjs|sh|py)$/, "") || null
  );
}

// Classifies every hook in `<claudeDir>/settings.json` read only; throws on unreadable or malformed settings.
export function computeHookSkipList(claudeDir: string): HookSkipList {
  const file = join(claudeDir, "settings.json");
  if (!existsSync(file))
    return {
      source: "absent",
      flags: "",
      coveredHooks: [],
      inertHooks: [],
      uncoveredHooks: [],
    };
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("settings.json is not a JSON object");
  const hooks = (parsed as { hooks?: unknown }).hooks;
  const stems = new Set<string>();
  if (hooks !== undefined) {
    if (!hooks || typeof hooks !== "object" || Array.isArray(hooks))
      throw new Error("settings.json hooks is not an object");
    for (const groups of Object.values(hooks as Record<string, unknown>)) {
      if (!Array.isArray(groups))
        throw new Error("settings.json hooks event entry is not an array");
      for (const group of groups) {
        const list =
          group && typeof group === "object"
            ? (group as { hooks?: unknown }).hooks
            : undefined;
        if (!Array.isArray(list)) continue;
        for (const entry of list) {
          const stem = hookStem(entry);
          if (stem) stems.add(stem);
        }
      }
    }
  }
  const sorted = [...stems].sort();
  const coveredHooks = sorted.filter((s) => COVERED_HOOKS.includes(s));
  const inertHooks = sorted.filter((s) => INERT_HOOKS.includes(s));
  const uncoveredHooks = sorted.filter(
    (s) => !COVERED_HOOKS.includes(s) && !INERT_HOOKS.includes(s),
  );
  return {
    source: file,
    flags: [...coveredHooks, ...inertHooks].sort().join(","),
    coveredHooks,
    inertHooks,
    uncoveredHooks,
  };
}

// ---------- upstream HookBridge delegation ----------

// INFO: HookBridge verbs piOS delegates to upstream.
export const SHIPPED_BRIDGE_VERBS = [
  "version",
  "band-state",
  "agents-line",
  "workflow-card",
] as const;

export type ShippedBridgeVerb = (typeof SHIPPED_BRIDGE_VERBS)[number];

// Path of upstream HookBridge.ts inside an install.
export function hookBridgePath(install: string): string {
  return join(install, "LIFEOS", "TOOLS", "HookBridge.ts");
}

// Result of one HookBridge call; `answered` means upstream replied with its JSON error contract.
export type BridgeResult =
  | {
      ok: true;
      verb: ShippedBridgeVerb;
      data: Record<string, unknown>;
      ms: number;
    }
  | {
      ok: false;
      verb: string;
      error: string;
      answered: boolean;
      exitCode: number | null;
      ms: number;
    };

export interface BridgeOptions {
  timeoutMs?: number;
  bunPath?: string;
}

// HookBridge call limits.
const DEFAULT_BRIDGE_TIMEOUT_MS = 10_000;
const MAX_BRIDGE_ARGS = 8;
const MAX_BRIDGE_ARG_LENGTH = 512;
const MAX_BRIDGE_STDIN = 1024 * 1024;
const MAX_BRIDGE_STDOUT = 1024 * 1024;

// Checks a successful payload against the verb's upstream response shape.
export function validateBridgeShape(
  verb: ShippedBridgeVerb,
  data: Record<string, unknown>,
): string | null {
  switch (verb) {
    case "version":
      return typeof data.version === "string" && data.version.length > 0
        ? null
        : "version: expected { version: string }";
    case "band-state":
      return data.ok === true && Array.isArray(data.nudges)
        ? null
        : "band-state: expected { ok: true, nudges: [] }";
    case "agents-line":
      return "line" in data &&
        (data.line === null || typeof data.line === "string")
        ? null
        : "agents-line: expected { line: string | null }";
    case "workflow-card":
      return Array.isArray(data.lines) &&
        data.lines.every((l) => typeof l === "string")
        ? null
        : "workflow-card: expected { lines: string[] }";
  }
}

// Parses the last stdout line as a JSON object.
function lastJsonObject(stdout: string): Record<string, unknown> | null {
  const line = stdout
    .trim()
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .pop();
  if (!line) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// Runs one shipped HookBridge verb as a bun child with an allowlisted environment.
export function runUpstreamHookBridge(
  install: string,
  verb: string,
  args: readonly string[] = [],
  stdin?: string,
  opts: BridgeOptions = {},
): Promise<BridgeResult> {
  const started = performance.now();
  const fail = (
    error: string,
    answered = false,
    exitCode: number | null = null,
  ): BridgeResult => ({
    ok: false,
    verb,
    error,
    answered,
    exitCode,
    ms: Math.round(performance.now() - started),
  });
  if (!(SHIPPED_BRIDGE_VERBS as readonly string[]).includes(verb))
    return Promise.resolve(
      fail(`verb ${JSON.stringify(verb)} is not a shipped HookBridge verb`),
    );
  const shipped = verb as ShippedBridgeVerb;
  if (args.length > MAX_BRIDGE_ARGS)
    return Promise.resolve(fail(`too many arguments (${args.length})`));
  for (const a of args) {
    if (
      typeof a !== "string" ||
      a.length > MAX_BRIDGE_ARG_LENGTH ||
      a.includes("\0")
    )
      return Promise.resolve(fail("invalid argument"));
  }
  if (stdin !== undefined && stdin.length > MAX_BRIDGE_STDIN)
    return Promise.resolve(fail("stdin too large"));
  const bridge = hookBridgePath(install);
  if (!existsSync(bridge))
    return Promise.resolve(fail(`HookBridge.ts not found at ${bridge}`));
  const bun = opts.bunPath ?? (process.versions.bun ? process.execPath : "bun");
  const timeoutMs = opts.timeoutMs ?? DEFAULT_BRIDGE_TIMEOUT_MS;

  return new Promise<BridgeResult>((resolvePromise) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (result: BridgeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const child = spawn(bun, [bridge, shipped, ...args], {
      cwd: install,
      env: buildSafeEnv({ CLAUDE_CONFIG_DIR: install }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(fail(`HookBridge ${shipped} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      if (stdout.length > MAX_BRIDGE_STDOUT) {
        child.kill("SIGKILL");
        finish(
          fail(
            `HookBridge ${shipped} output exceeded ${MAX_BRIDGE_STDOUT} bytes`,
          ),
        );
      }
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.on("error", (err) =>
      finish(fail(`HookBridge ${shipped} failed to start: ${err.message}`)),
    );
    child.on("close", (code) => {
      const data = lastJsonObject(stdout);
      if (code === 0 && data) {
        const drift = validateBridgeShape(shipped, data);
        if (drift) return finish(fail(`contract drift: ${drift}`, false, code));
        return finish({
          ok: true,
          verb: shipped,
          data,
          ms: Math.round(performance.now() - started),
        });
      }
      if (data && typeof data.error === "string")
        return finish(fail(data.error, true, code));
      const detail = stderr.trim().split("\n")[0] ?? "";
      finish(
        fail(
          `HookBridge ${shipped} exited ${code} without a JSON answer${detail ? `: ${detail.slice(0, 300)}` : ""}`,
          false,
          code,
        ),
      );
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");
  });
}
