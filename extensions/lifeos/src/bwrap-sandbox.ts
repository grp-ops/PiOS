import { accessSync, constants, existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_BWRAP_PATH = "/usr/bin/bwrap";
export const BWRAP_ACTIVE_ENV = "LIFEOS_BWRAP_ACTIVE";

export interface ChildSandboxOptions {
  homeDir?: string;
  claudeDir?: string;
  agentDir?: string;
  bwrapPath?: string;
  platform?: NodeJS.Platform;
  extraReadOnlyPaths?: string[];
  extraMaskedFiles?: string[];
  env?: NodeJS.ProcessEnv;
}

export interface ChildSandboxResult {
  wrapped: boolean;
  command: string;
  reason?: string;
}

/** Single-quote escapes a string for POSIX /bin/bash. */
export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

const CODEX_HELPER_RE = /(?:^|[|;&]\s*|\s)bun\s+(?:\S*\/)?CodexProgress\.ts\b/;

/** Strips quotes and newlines so a dispatch key stays safe in a shell export. */
export function sanitizeDispatchKey(rawId: string): string {
  return rawId.replace(/['\n\r]/g, "");
}

/** Prefixes a Pi child's CodexProgress helper command with a distinct LIFEOS_DISPATCH_ID export. */
export function prefixChildDispatchId(
  command: string,
  dispatchId: string,
): string {
  if (!dispatchId.trim()) return command;
  if (!CODEX_HELPER_RE.test(command) || command.includes("LIFEOS_DISPATCH_ID=")) {
    return command;
  }
  const safe = sanitizeDispatchKey(dispatchId);
  if (!safe) return command;
  return `export LIFEOS_DISPATCH_ID='${safe}'; ${command}`;
}

/** Checks whether the bubblewrap binary is executable on this host. */
export function isBwrapAvailable(
  bwrapPath = DEFAULT_BWRAP_PATH,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "linux") return false;
  try {
    accessSync(bwrapPath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function addResolvedPath(target: Set<string>, candidate: string): void {
  if (!candidate || !existsSync(candidate)) return;
  try {
    const resolved = realpathSync(candidate);
    if (resolved) target.add(resolved);
  } catch {
    /* ignore broken symlinks */
  }
}

/** Collects existing private .git directories, credential surfaces, and secret files. */
export function collectProtectedMounts(options: ChildSandboxOptions = {}): {
  readOnly: string[];
  maskedFiles: string[];
} {
  const home = options.homeDir ?? homedir();
  const claudeDir = options.claudeDir ?? join(home, ".claude");
  const agentDir = options.agentDir ?? join(home, ".pi", "agent");
  const readOnly = new Set<string>();
  const maskedFiles = new Set<string>();

  const gitCandidates = [
    join(claudeDir, ".git"),
    join(claudeDir, "LIFEOS", "USER", ".git"),
    join(home, ".config", "LIFEOS", "USER", ".git"),
    join(agentDir, ".git"),
    join(home, "Documents", "github", "LifeOS", ".git"),
  ];
  try {
    for (const entry of readdirSync(home)) {
      if (entry.startsWith(".claude.backup")) gitCandidates.push(join(home, entry, ".git"));
    }
  } catch {
    /* ignore unreadable home directory */
  }
  for (const path of gitCandidates) addResolvedPath(readOnly, path);
  const envExtra = (options.env ?? process.env).LIFEOS_BWRAP_EXTRA_RO;
  if (typeof envExtra === "string" && envExtra.trim()) {
    for (const part of envExtra.split(":")) {
      if (part.trim()) addResolvedPath(readOnly, part.trim());
    }
  }

  const credentialDirs = [
    join(home, ".ssh"),
    join(home, ".aws"),
    join(home, ".gnupg"),
    join(home, ".config", "gh"),
    join(home, ".password-store"),
    join(claudeDir, "LIFEOS", "USER", "CONFIG", "CREDENTIALS"),
    join(home, ".config", "LIFEOS", "USER", "CONFIG", "CREDENTIALS"),
  ];
  for (const path of credentialDirs) addResolvedPath(readOnly, path);

  for (const path of options.extraReadOnlyPaths ?? []) addResolvedPath(readOnly, path);

  const envFiles = [
    join(claudeDir, ".env"),
    join(claudeDir, ".env.age"),
    join(claudeDir, "LIFEOS", "USER", ".env"),
    join(home, ".config", "LIFEOS", "USER", ".env"),
  ];
  for (const path of envFiles) addResolvedPath(maskedFiles, path);
  for (const path of options.extraMaskedFiles ?? []) addResolvedPath(maskedFiles, path);

  return {
    readOnly: [...readOnly].sort(),
    maskedFiles: [...maskedFiles].sort(),
  };
}

/** Builds bubblewrap CLI arguments protecting private Git, credentials, and /var while preserving /var/tmp. */
export function buildChildBwrapArgs(
  command: string,
  options: ChildSandboxOptions = {},
): string[] {
  const { readOnly, maskedFiles } = collectProtectedMounts(options);
  const args: string[] = [
    "--die-with-parent",
    "--bind",
    "/",
    "/",
    "--dev-bind",
    "/dev",
    "/dev",
  ];
  if (existsSync("/var")) {
    args.push("--ro-bind", "/var", "/var");
    if (existsSync("/var/tmp")) args.push("--bind", "/var/tmp", "/var/tmp");
  }
  for (const path of readOnly) args.push("--ro-bind", path, path);
  for (const file of maskedFiles) args.push("--ro-bind", "/dev/null", file);
  args.push("--", "/bin/bash", "-c", command);
  return args;
}

/** Wraps a child shell command under Linux bubblewrap when available and not already active. */
export function wrapChildShellCommand(
  command: string,
  options: ChildSandboxOptions = {},
): ChildSandboxResult {
  const env = options.env ?? process.env;
  if (!command.trim()) return { wrapped: false, command, reason: "empty" };
  if (env.LIFEOS_SUBAGENT_SANDBOX === "off") {
    return { wrapped: false, command, reason: "disabled" };
  }
  if (env[BWRAP_ACTIVE_ENV] === "1") {
    return { wrapped: false, command, reason: "already-active" };
  }
  const bwrapPath = options.bwrapPath ?? DEFAULT_BWRAP_PATH;
  const platform = options.platform ?? process.platform;
  if (!isBwrapAvailable(bwrapPath, platform)) {
    if (platform === "linux") {
      process.stderr.write(`[lifeos] bwrap child sandbox unavailable at ${bwrapPath}; child command runs unwrapped\n`);
    }
    return { wrapped: false, command, reason: "bwrap-unavailable" };
  }
  const args = buildChildBwrapArgs(command, options);
  const wrapped = `${BWRAP_ACTIVE_ENV}=1 ${shellQuote(bwrapPath)} ${args.map(shellQuote).join(" ")}`;
  return { wrapped: true, command: wrapped };
}
