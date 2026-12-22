/**
 * Command policy: three tiers over parsed structure.
 *
 *   block   - unrecoverable. Dies in every context, including subagents.
 *   confirm - destructive but recoverable. The user decides; without a UI it blocks.
 *   allow   - everything else, which is almost everything.
 *
 * Every decision is taken from the parsed command - the word in command
 * position, its flags, its resolved targets - never from the raw text. A
 * dangerous string sitting in an argument, a filename, or a heredoc body is
 * data and stays data.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";

import {
  baseName,
  parseCommand,
  SHELL_INTERPRETERS,
  type ParsedCommand,
  type ShellSegment,
  type ShellToken,
} from "./tokenize.ts";

export type Tier = "allow" | "confirm" | "block";

export interface CommandRule {
  readonly id: string;
  /** Human-readable operation name; appears verbatim in the message. */
  readonly operation: string;
  readonly tier: Exclude<Tier, "allow">;
  /** Text the model receives when this rule blocks a call. */
  readonly message: string;
  /** Short line shown to the user in the confirmation dialog. */
  readonly prompt?: string;
}

export interface CommandDecision {
  readonly tier: Tier;
  readonly ruleId: string;
  readonly operation: string;
  readonly message: string;
  readonly prompt?: string;
  /** Segment or target that triggered the rule, bounded for the audit log. */
  readonly matched?: string;
  /** Set when a confirm decision was degraded because nobody could be asked. */
  readonly degradedFrom?: Tier;
}

export interface ClassifyOptions {
  readonly cwd?: string;
  readonly home?: string;
  readonly tmp?: string;
}

const ALLOW: CommandDecision = Object.freeze({
  tier: "allow",
  ruleId: "allowed",
  operation: "allowed",
  message: "",
});

function blockRule(id: string, operation: string, alternative: string): CommandRule {
  return {
    id,
    operation,
    tier: "block",
    message: `Blocked: ${operation}. Do not retry this command or a rewritten variant of it. Instead: ${alternative}`,
  };
}

function confirmRule(id: string, operation: string, alternative: string): CommandRule {
  return {
    id,
    operation,
    tier: "confirm",
    message: `Blocked: ${operation}. Do not retry this command or a rewritten variant of it. Instead: ${alternative}`,
    prompt: operation,
  };
}

const TELL_USER = "tell the user what you need and why, and let them run it.";

export const COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  // ---- block: unrecoverable ------------------------------------------
  blockRule("delete-protected-path", "recursive deletion of a protected system path", `name the exact files to remove under the working directory, or ${TELL_USER}`),
  blockRule("delete-unresolved-target", "deletion with an unresolved target", `list the matching paths first, then delete them by name, or ${TELL_USER}`),
  blockRule("secure-erase", "secure file erasure", `move the file aside instead, or ${TELL_USER}`),
  blockRule("device-write", "a raw write to a block device", `write to a regular file, or ${TELL_USER}`),
  blockRule("filesystem-format", "filesystem creation on a device", `work inside a regular directory, or ${TELL_USER}`),
  blockRule("disk-signature-wipe", "a disk signature wipe", `work inside a regular directory, or ${TELL_USER}`),
  blockRule("partition-table", "partition table modification", `inspect with lsblk instead, or ${TELL_USER}`),
  blockRule("disk-encryption", "disk encryption management", `inspect the device instead, or ${TELL_USER}`),
  blockRule("volume-management", "storage volume destruction", `inspect the volume instead, or ${TELL_USER}`),
  blockRule("mount-change", "a filesystem mount change", `read the existing mounts instead, or ${TELL_USER}`),
  blockRule("privilege-elevation", "privilege elevation", `run the unprivileged form against a path you own, or ${TELL_USER}`),
  blockRule("pipe-to-shell", "piping fetched content into a shell", `download to a file, read it, then run the reviewed file, or ${TELL_USER}`),
  blockRule("substitution-to-shell", "executing fetched content through a shell argument", `download to a file, read it, then run the reviewed file, or ${TELL_USER}`),
  blockRule("host-power", "a host power state change", `leave the host alone and ${TELL_USER}`),
  blockRule("permissions-protected-path", "a recursive permission change on a protected system path", `scope the change to a path inside the working directory, or ${TELL_USER}`),
  blockRule("device-redirect", "redirecting output onto a block device", `redirect into a regular file, or ${TELL_USER}`),
  blockRule("fork-bomb", "a fork bomb", `do not run resource exhaustion code; ${TELL_USER}`),
  blockRule("read-dev-zero", "shell read from /dev/zero", "wait with an until-loop on the real condition instead."),
  blockRule("dynamic-destructive", "a destructive command built at runtime", `write the command literally so it can be checked, or ${TELL_USER}`),
  blockRule("inline-interpreter-delete", "recursive deletion through an inline interpreter script", `delete named paths with an explicit command, or ${TELL_USER}`),

  // ---- confirm: destructive but recoverable ---------------------------
  confirmRule("delete-workspace-tree", "recursive or wildcard deletion inside the workspace", `delete the specific files by name, or ${TELL_USER}`),
  confirmRule("git-history-rewrite", "a git history rewrite", `inspect with git log or git status first, or ${TELL_USER}`),
  confirmRule("git-discard-changes", "discarding uncommitted git changes", `commit or stash the work first, or ${TELL_USER}`),
  confirmRule("git-force-ref", "a forced git reference or remote change", `operate on a specific branch non-destructively, or ${TELL_USER}`),
  confirmRule("infrastructure-delete", "deletion of deployed infrastructure", `inspect the resource first, or ${TELL_USER}`),
  confirmRule("permissions-recursive", "a recursive permission change", `scope the change to specific files, or ${TELL_USER}`),
  confirmRule("service-state", "a service state change", `read the service status instead, or ${TELL_USER}`),
  confirmRule("process-kill", "killing processes by name or pattern", `identify the process with pgrep first, or ${TELL_USER}`),
  confirmRule("package-publish", "publishing a package to a registry", `build and inspect the artifact locally, or ${TELL_USER}`),
  confirmRule("bulk-overwrite", "bulk file overwrite or truncation", `operate on one named file, or ${TELL_USER}`),
  confirmRule("unresolved-write-target", "a file write whose destination cannot be resolved", `name the destination explicitly, or ${TELL_USER}`),
  confirmRule("database-drop", "dropping a database or table", `inspect the schema first, or ${TELL_USER}`),

  // ---- block: file mutation -------------------------------------------
  blockRule("write-protected-path", "a write to a protected system or credential path", `write inside the working directory instead, or ${TELL_USER}`),
  blockRule("write-git-integrity", "a write to git configuration, hooks, refs or HEAD", `use git commands instead of editing repository internals, or ${TELL_USER}`),
  blockRule("deploy-command", "a production deploy or order submission", `build and inspect locally; deploy needs explicit approval, or ${TELL_USER}`),
  blockRule("policy-failure", "a command the policy could not parse", `simplify the command into separate explicit steps, or ${TELL_USER}`),

  // ---- confirm: git configuration and remote changes -------------------
  confirmRule("git-hooks-redirect", "redirecting git hooks", `leave core.hooksPath alone, or ${TELL_USER}`),
  confirmRule("git-remote-change", "changing a git remote", `inspect the existing remote first, or ${TELL_USER}`),
  confirmRule("git-hook-bypass", "bypassing git hooks", `run the hook instead of --no-verify, or ${TELL_USER}`),
]);

const RULES_BY_ID = new Map(COMMAND_RULES.map((rule) => [rule.id, rule]));

function decide(ruleId: string, matched: string): CommandDecision {
  const rule = RULES_BY_ID.get(ruleId);
  if (!rule) return ALLOW;
  return {
    tier: rule.tier,
    ruleId: rule.id,
    operation: rule.operation,
    message: rule.message,
    ...(rule.prompt ? { prompt: rule.prompt } : {}),
    matched: matched.slice(0, 200),
  };
}

const TIER_ORDER: Record<Tier, number> = { allow: 0, confirm: 1, block: 2 };

function moreSevere(left: CommandDecision, right: CommandDecision): CommandDecision {
  return TIER_ORDER[right.tier] > TIER_ORDER[left.tier] ? right : left;
}

// ---------------------------------------------------------------------------
// Path reasoning
// ---------------------------------------------------------------------------

/** Directory trees whose modification is never routine work. */
const PROTECTED_ROOTS = [
  "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/libx32",
  "/opt", "/proc", "/root", "/run", "/sbin", "/srv", "/sys", "/usr",
  "/var/lib", "/var/log", "/var/spool", "/var/run",
];

const SCRATCH_ROOTS = ["/tmp", "/var/tmp", "/dev/shm"];

function expandTarget(raw: string, options: Required<ClassifyOptions>): string | null {
  let value = raw.trim();
  if (value.length === 0) return null;
  // A target that still depends on runtime state cannot be reasoned about.
  if (/\$\(|`/.test(value) || /^~[^/]/.test(value)) return null;
  value = value
    .replace(/^\$\{?HOME\}?(?=\/|$)/, options.home)
    .replace(/^~(?=\/|$)/, options.home)
    .replace(/\$\{?TMPDIR\}?(?=\/|$)/, options.tmp);
  if (/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.test(value)) return null;
  if (value === "{}") return null;
  const absolute = isAbsolute(value) ? normalize(value) : resolve(options.cwd, value);
  return absolute.length > 1 ? absolute.replace(/\/+$/, "") : absolute;
}

function withinRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function isProtectedVarPath(path: string): boolean {
  return withinRoot(path, "/var") && !path.startsWith("/var/tmp/");
}

/** True when deleting or re-permissioning this path damages the machine, not the work. */
export function isProtectedPath(path: string, home: string): boolean {
  if (path === "/" || path === "") return true;
  if (path === home) return true;
  if (path === "/home" || path === "/Users") return true;
  // A direct child of /home is another account's entire home directory.
  const homeParent = /^\/(?:home|Users)\/[^/]+$/;
  if (homeParent.test(path)) return true;
  const otherHome = path.match(/^\/(?:home|Users)\/[^/]+\/(.*)$/)?.[1];
  if (otherHome && PROTECTED_HOME_DIRS.some((directory) => otherHome === directory || otherHome.startsWith(`${directory}/`))) return true;
  if (SCRATCH_ROOTS.includes(path)) return true;
  if (isProtectedVarPath(path)) return true;
  for (const root of PROTECTED_ROOTS) {
    if (withinRoot(path, root)) return true;
  }
  return false;
}

function isProtectedMutationTarget(lexical: string, canonical: string, home: string): boolean {
  if (canonical.startsWith("/run/user/") && !isProtectedPath(lexical, home)) return false;
  return isProtectedPath(canonical, home);
}

/** True when the path is disposable scratch space, but not a scratch root itself. */
function isScratchPath(path: string, tmp: string): boolean {
  const roots = [...SCRATCH_ROOTS, tmp];
  return roots.some((root) => path !== root && withinRoot(path, root));
}

function isBlockDevice(path: string): boolean {
  return /^\/dev\/(?:sd[a-z]|nvme\d|hd[a-z]|vd[a-z]|disk\d|mapper\/|loop\d|md\d|xvd[a-z])/.test(path);
}

// ---------------------------------------------------------------------------
// Word reasoning
// ---------------------------------------------------------------------------

/** Unicode dashes normalize to ASCII so `rm \u2014rf` cannot masquerade as a filename. */
function normalizeFlagText(text: string): string {
  return text.replace(/[\u2010-\u2015\u2212]/g, "-");
}

function isFlag(token: ShellToken): boolean {
  const text = normalizeFlagText(token.text);
  return text.startsWith("-") && text !== "-" && text !== "--";
}

interface CommandShape {
  readonly name: string;
  readonly words: ShellToken[];
  readonly flags: Set<string>;
  readonly longFlags: Set<string>;
  readonly operands: ShellToken[];
  readonly dynamicName: boolean;
  readonly embeddedCommands: Array<{ text: string; args: ShellToken[] }>;
  readonly outputTargets: ShellToken[];
}

/** Commands that run another command; the real subject is further along the line. */
const COMMAND_PREFIXES = new Set([
  "env", "nice", "nohup", "time", "timeout", "stdbuf", "ionice", "setsid",
  "command", "builtin", "exec", "xargs", "unbuffer", "script",
]);

/** Prefix options whose separate operand is a value, not the wrapped command. */
const PREFIX_VALUE_FLAGS: Record<string, Set<string>> = {
  env: new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]),
  timeout: new Set(["-s", "--signal", "-k", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  stdbuf: new Set(["-i", "--input-buffer", "-o", "--output-buffer", "-e", "--error-buffer"]),
  ionice: new Set(["-c", "--class", "-n", "--classdata"]),
  exec: new Set(["-a", "--argv0"]),
  xargs: new Set(["-I", "--replace", "-i", "-n", "--max-args", "-P", "--max-procs", "-s", "--max-chars", "-d", "--delimiter", "-E", "--eof", "-a", "--arg-file", "-L", "--max-lines"]),
};

function looksLikeOptionValue(text: string): boolean {
  return /^\d+(?:\.\d+)?[smhd]?$/.test(text) || text.includes("=");
}

/** Reduce a segment to the command that actually runs, skipping assignments and prefixes. */
export function commandShape(words: ShellToken[]): CommandShape | null {
  let index = 0;
  let guard = 0;
  const embeddedCommands: Array<{ text: string; args: ShellToken[] }> = [];
  const outputTargets: ShellToken[] = [];
  while (index < words.length && guard < 32) {
    guard += 1;
    const token = words[index]!;
    const text = normalizeFlagText(token.text);

    // Leading VAR=value assignments belong to the environment, not the command.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(text) && (!token.quoted || /^GIT_CONFIG_/.test(text))) {
      index += 1;
      continue;
    }
    const name = baseName(text);
    if (COMMAND_PREFIXES.has(name)) {
      index += 1;
      if (name === "script") {
        while (index < words.length) {
          const candidate = normalizeFlagText(words[index]!.text);
          if (candidate === "--") {
            embeddedCommands.push({ text: words[index + 1]?.text ?? "", args: words.slice(index + 2) });
            break;
          }
          if (candidate === "-c" || candidate === "--command") {
            embeddedCommands.push({ text: words[index + 1]?.text ?? "", args: [] });
            index += 2;
            continue;
          }
          if (candidate.startsWith("--command=") || (candidate.startsWith("-c") && !candidate.startsWith("--"))) {
            embeddedCommands.push({ text: candidate.startsWith("--command=") ? candidate.slice("--command=".length) : candidate.slice(2), args: [] });
            index += 1;
            continue;
          }
          if (/^-(?:I|O|B|T|t).+/.test(candidate) && !candidate.startsWith("--")) {
            outputTargets.push({ text: candidate.slice(2), quoted: words[index]!.quoted });
          } else if (/^--(?:log-(?:in|out|io|timing)|timing)=/.test(candidate)) {
            outputTargets.push({ text: candidate.slice(candidate.indexOf("=") + 1), quoted: words[index]!.quoted });
          } else if (["-m", "--logging-format", "-E", "--echo", "-o", "--output-limit"].includes(candidate)) {
            index += 1;
          } else if (!candidate.startsWith("-")) outputTargets.push(words[index]!);
          index += 1;
        }
        index = words.length;
        break;
      }
      // Skip this prefix's own options and their values.
      const valueFlags = PREFIX_VALUE_FLAGS[name];
      while (index < words.length) {
        const candidate = normalizeFlagText(words[index]!.text);
        const splitOption = name === "env" && (candidate === "-S" || candidate === "--split-string");
        const inlineSplit = name === "env" && (candidate.startsWith("--split-string=") || (candidate.startsWith("-S") && candidate.length > 2))
          ? candidate.replace(/^(?:--split-string=|-S)/, "") : null;
        if (splitOption || inlineSplit !== null) {
          const value = splitOption ? words[index + 1]?.text ?? "" : inlineSplit!;
          const args = words.slice(index + (splitOption ? 2 : 1));
          embeddedCommands.push({ text: `env ${value}`, args });
          index = words.length;
          break;
        }
        if (candidate.startsWith("-")) {
          index += 1;
          if (valueFlags?.has(candidate) && index < words.length) index += 1;
          continue;
        }
        if (looksLikeOptionValue(candidate)) {
          index += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }

  if (index >= words.length && embeddedCommands.length === 0 && outputTargets.length === 0) return null;
  if (index >= words.length) return { name: "", words: [], flags: new Set(), longFlags: new Set(), operands: [], dynamicName: false, embeddedCommands, outputTargets };
  const head = words[index]!;
  const rest = words.slice(index + 1);

  const flags = new Set<string>();
  const longFlags = new Set<string>();
  const operands: ShellToken[] = [];
  let endOfFlags = false;
  for (const token of rest) {
    const text = normalizeFlagText(token.text);
    if (!endOfFlags && text === "--") {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && isFlag(token)) {
      if (text.startsWith("--")) longFlags.add(text.slice(2).split("=")[0]!);
      else for (const char of text.slice(1)) flags.add(char);
      continue;
    }
    operands.push(token);
  }

  return {
    name: baseName(normalizeFlagText(head.text)),
    words: rest,
    flags,
    longFlags,
    operands,
    dynamicName: head.dynamic === true || /\$|`/.test(head.text),
    embeddedCommands,
    outputTargets,
  };
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

const FORK_BOMB = /(?:^|[\s;&|])[\w:]+\s*\(\s*\)\s*\{[^}]*\|[^}]*&[^}]*\}\s*;?\s*[\w:]+/;

export function classifyCommand(command: unknown, options: ClassifyOptions = {}): CommandDecision {
  const resolved: Required<ClassifyOptions> = {
    cwd: options.cwd ?? process.cwd(),
    home: (options.home ?? homedir()).replace(/\/+$/, ""),
    tmp: (options.tmp ?? tmpdir()).replace(/\/+$/, ""),
  };

  if (typeof command !== "string" || command.trim().length === 0) return ALLOW;
  if (FORK_BOMB.test(command)) return decide("fork-bomb", command);

  const parsed = parseCommand(command);
  return classifyParsed(parsed, resolved, 0);
}

function classifyParsed(
  parsed: ParsedCommand,
  options: Required<ClassifyOptions>,
  depth: number,
): CommandDecision {
  if (parsed.parseFailed || depth > 4) return policyFailure(parsed.raw);
  let worst = ALLOW;
  const zeroRead = readFromDevZero(parsed.segments);
  if (zeroRead) return decide("read-dev-zero", zeroRead);

  for (let index = 0; index < parsed.segments.length; index += 1) {
    const segment = parsed.segments[index]!;
    const next = parsed.segments[index + 1];
    worst = moreSevere(worst, classifySegment(segment, next, options, depth));
    if (worst.tier === "block") return worst;
  }

  // A substitution runs its own command line; classify it as one.
  for (const substitution of parsed.substitutions) {
    worst = moreSevere(worst, classifyParsed(substitution, options, depth + 1));
    if (worst.tier === "block") return worst;
  }

  // A heredoc consumed as data stays data. One executed by a shell is code.
  for (const heredoc of parsed.heredocs) {
    if (!heredoc.interpreted) continue;
    worst = moreSevere(worst, classifyParsed(parseCommand(heredoc.body), options, depth + 1));
    if (worst.tier === "block") return worst;
  }

  return worst;
}

function readFromDevZero(segments: readonly ShellSegment[]): string | null {
  const scopes: Array<{ reads: boolean; end: string }> = [];
  for (const segment of segments) {
    const words = segment.words.map((word) => word.text);
    const head = words[0]?.replace(/^\(+/, "");
    const isLoop = head === "while" || head === "until" || head === "for";
    if (isLoop || head === "{") scopes.push({ reads: false, end: isLoop ? "done" : "}" });

    const prefix = new Set(["while", "until", "if", "elif", "do", "then", "{"]);
    const executable = prefix.has(head ?? "") ? segment.words.slice(1) : segment.words;
    const name = commandShape(executable)?.name.replace(/^\(+/, "");
    const reads = name === "read";
    if (reads && scopes.length) scopes[scopes.length - 1]!.reads = true;

    const zeroInput = segment.redirects.some((redirect) =>
      redirect.op.includes("<") && redirect.target.replace(/\)+$/, "") === "/dev/zero"
    );
    if (zeroInput && reads) return "read < /dev/zero";

    if (scopes.length && head === scopes[scopes.length - 1]!.end) {
      const scope = scopes.pop()!;
      if (zeroInput && scope.reads) return `${head} < /dev/zero`;
      if (scope.reads && scopes.length) scopes[scopes.length - 1]!.reads = true;
    }
  }
  return null;
}

function classifySegment(
  segment: ShellSegment,
  next: ShellSegment | undefined,
  options: Required<ClassifyOptions>,
  depth: number,
): CommandDecision {
  const shape = commandShape(segment.words);
  if (!shape) return ALLOW;
  let embedded = ALLOW;
  for (const target of shape.outputTargets) {
    const expanded = expandTarget(target.text, options);
    if (expanded === null) return policyFailure(target.text);
    if (isBlockDevice(expanded)) return decide("device-redirect", expanded);
    if (expanded?.startsWith("/dev/")) continue;
    embedded = moreSevere(embedded, destinationDecision(target.text, options) ?? ALLOW);
    if (embedded.tier === "block") return embedded;
  }
  for (const command of shape.embeddedCommands) {
    const nested = parseCommand(command.text);
    const first = nested.segments[0];
    const withArgs: ParsedCommand = first && command.args.length
      ? { ...nested, segments: [{ ...first, words: [...first.words, ...command.args] }, ...nested.segments.slice(1)] }
      : nested;
    embedded = moreSevere(embedded, classifyParsed(withArgs, options, depth + 1));
    if (embedded.tier === "block") return embedded;
  }

  // Redirection onto a block device destroys the device; redirects into protected or git-integrity paths mutate them.
  for (const redirect of segment.redirects) {
    if (!redirect.op.includes(">")) continue;
    const target = expandTarget(redirect.target, options);
    if (target && isBlockDevice(target)) return decide("device-redirect", target);
    if (target?.startsWith("/dev/")) continue;
    const decision = destinationDecision(redirect.target, options);
    if (decision) return decision;
  }

  // A pipeline whose sink reads its script from stdin executes whatever precedes it.
  if (segment.followedBy === "|" && next) {
    const sink = commandShape(next.words);
    if (sink && readsScriptFromStdin(sink)) {
      return decide("pipe-to-shell", `${shape.name} | ${sink.name}`);
    }
  }

  const byName = classifyByName(shape, segment, options, depth);
  if (byName.tier !== "allow") return moreSevere(embedded, byName);

  // An executable assembled at runtime cannot be checked; judge it by its arguments.
  if (shape.dynamicName && hasDestructiveShape(shape, options)) {
    return decide("dynamic-destructive", segment.words.map((word) => word.text).join(" "));
  }

  return embedded;
}

function readsScriptFromStdin(shape: CommandShape): boolean {
  if (!SHELL_INTERPRETERS.has(shape.name)) return false;
  // An explicit inline script or script file means stdin is data, not code.
  if (shape.flags.has("c") || shape.longFlags.has("command")) return false;
  if (shape.operands.length > 0) return false;
  return true;
}

function hasDestructiveShape(shape: CommandShape, options: Required<ClassifyOptions>): boolean {
  const recursive = shape.flags.has("r") || shape.flags.has("R") || shape.longFlags.has("recursive");
  const forced = shape.flags.has("f") || shape.longFlags.has("force");
  if (recursive || forced) return true;
  return shape.operands.some((operand) => {
    const path = expandTarget(operand.text, options);
    return path !== null && isProtectedPath(path, options.home);
  });
}

const INFRASTRUCTURE_DELETE = /^(?:kubectl|helm|terraform|gcloud|az|doctl|flyctl|heroku)$/;
const DATABASE_CLIENTS = /^(?:psql|mysql|mariadb|sqlite3|mongo|mongosh|redis-cli)$/;
const DEPLOY_TOOLS = new Set(["wrangler", "cf", "airlock", "airlock.ts", "dd-cli"]);
const DEPLOY_VALUE_FLAGS = new Set([
  "--config", "--profile", "--name", "--cwd", "--package", "--env",
  "--filter", "--env-file", "--prefix",
  "--account-id", "--api-token", "--domain", "--route", "--trigger",
  "--format", "--output", "--type", "--path", "--namespace", "--id",
  "--limit", "--timeout",
]);

function commandOperands(words: string[]): string[] {
  const operands: string[] = [];
  let index = 0;
  let endOfOptions = false;
  while (index < words.length) {
    const word = words[index]!;
    if (!endOfOptions && word === "--") {
      endOfOptions = true;
      index += 1;
      continue;
    }
    if (!endOfOptions && word.startsWith("-")) {
      if (word.includes("=")) {
        index += 1;
        continue;
      }
      if (DEPLOY_VALUE_FLAGS.has(word)) {
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }
    operands.push(word);
    index += 1;
  }
  return operands;
}

function cpDestination(shape: CommandShape): string | null {
  const words = shape.words.map((word) => word.text);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "-t" || word === "--target-directory") return words[index + 1] ?? null;
    if (word.startsWith("-t") && !word.startsWith("--") && word.length > 2) return word.slice(2);
    if (word.startsWith("--target-directory=")) return word.slice("--target-directory=".length);
  }
  const operands = commandOperands(words);
  return operands.length >= 2 ? operands[operands.length - 1]! : null;
}

function wrapperToolAndArgs(name: string, words: string[]): { tool: string; args: string[] } | null {
  const operands = commandOperands(words);
  let packageTool: string | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--package" && words[index + 1]) {
      packageTool = baseName(words[index + 1]!).toLowerCase();
    }
    if (word.startsWith("--package=")) {
      packageTool = baseName(word.slice("--package=".length)).toLowerCase();
    }
  }
  let start = 0;
  if (name === "bun" && /^(?:run|exec|x)$/.test(operands[0] ?? "")) start = 1;
  const tool = packageTool ?? baseName(operands[start] ?? "").toLowerCase();
  const args = packageTool ? operands : operands.slice(start + 1);
  if (!tool) return null;
  return { tool, args };
}

function deployDecision(
  shape: CommandShape,
  joined: string,
  options: Required<ClassifyOptions>,
  depth: number,
): CommandDecision | null {
  const name = shape.name.toLowerCase();
  const words = shape.words.map((word) => word.text.toLowerCase());
  const operands = commandOperands(words);

  if (name === "bun" && operands[0] === "exec") {
    const shellText = operands.slice(1).join(" ");
    if (shellText.trim()) {
      const nested = classifyParsed(parseCommand(shellText), options, depth + 1);
      if (nested.tier !== "allow") return nested;
    }
  }

  if (DEPLOY_TOOLS.has(name)) {
    if (name === "dd-cli") {
      return operands.includes("order") && operands.includes("submit") ? decide("deploy-command", joined) : null;
    }
    const deployVerb = operands.some((word) => /^(?:deploy|publish|rollback|upload|delete|put)$/.test(word));
    const secretPut = operands.includes("secret") && operands.includes("put");
    const versionsUpload = operands.includes("versions") && operands.includes("upload");
    const pagesDeploy = operands.includes("pages") && operands.includes("deploy");
    const workersDeploy = operands.includes("workers") && operands.includes("triggers") && operands.includes("deploy");
    if (deployVerb || secretPut || versionsUpload || pagesDeploy || workersDeploy) {
      return decide("deploy-command", joined);
    }
    return null;
  }

  if (name === "bun" || name === "bunx" || name === "npx") {
    const wrapper = wrapperToolAndArgs(name, words);
    if (!wrapper) return null;
    const { tool, args } = wrapper;
    if (DEPLOY_TOOLS.has(tool) || /airlock\.ts$/.test(tool)) {
      if (tool === "dd-cli") {
        return args.includes("order") && args.includes("submit") ? decide("deploy-command", joined) : null;
      }
      const deployVerb = args.some((word) => /^(?:deploy|publish|rollback|upload|delete|put)$/.test(word));
      const secretPut = args.includes("secret") && args.includes("put");
      const versionsUpload = args.includes("versions") && args.includes("upload");
      const pagesDeploy = args.includes("pages") && args.includes("deploy");
      const workersDeploy = args.includes("workers") && args.includes("triggers") && args.includes("deploy");
      if (deployVerb || secretPut || versionsUpload || pagesDeploy || workersDeploy) {
        return decide("deploy-command", joined);
      }
    }
  }
  return null;
}

function classifyByName(
  shape: CommandShape,
  segment: ShellSegment,
  options: Required<ClassifyOptions>,
  depth: number,
): CommandDecision {
  const joined = segment.words.map((word) => word.text).join(" ");
  if (shape.name.toLowerCase() === "git" && gitEnvOverrideTouchesHooks(segment.words)) {
    return decide("git-hooks-redirect", joined);
  }
  const operandText = (index: number): string => shape.operands[index]?.text ?? "";
  const deploy = deployDecision(shape, joined, options, depth);
  if (deploy) return deploy;

  switch (shape.name) {
    case "rm":
      return classifyRemoval(shape, options);

    case "shred":
      return decide("secure-erase", joined);

    case "sudo":
    case "doas":
    case "pkexec":
    case "su":
      return decide("privilege-elevation", joined);

    case "mount":
    case "umount":
      return decide("mount-change", joined);

    case "wipefs":
      return decide("disk-signature-wipe", joined);

    case "parted":
    case "fdisk":
    case "gdisk":
    case "sgdisk":
    case "cfdisk":
      return decide("partition-table", joined);

    case "cryptsetup":
      return decide("disk-encryption", joined);

    case "zpool":
    case "lvremove":
    case "vgremove":
    case "pvremove":
      return decide("volume-management", joined);

    case "shutdown":
    case "reboot":
    case "halt":
    case "poweroff":
      return decide("host-power", joined);

    case "systemctl":
    case "loginctl": {
      const verb = operandText(0);
      if (/^(?:poweroff|reboot|halt|kexec|suspend|hibernate|emergency)$/.test(verb)) {
        return decide("host-power", joined);
      }
      if (/^(?:stop|disable|mask|kill|restart)$/.test(verb)) {
        return decide("service-state", joined);
      }
      return ALLOW;
    }

    case "dd": {
      const output = shape.words.find((word) => word.text.startsWith("of="));
      if (!output) return ALLOW;
      const target = output.text.slice(3);
      const path = expandTarget(target, options);
      if (path !== null && isBlockDevice(path)) return decide("device-write", joined);
      return destinationDecision(target, options) ?? decide("bulk-overwrite", joined);
    }

    case "chmod":
    case "chown":
    case "chgrp": {
      const recursive = shape.flags.has("R") || shape.longFlags.has("recursive");
      const reference = shape.words.some((word) => /^--reference(?:=|$)/.test(word.text));
      const operands = shape.operands.filter((operand) => !referenceSourceOperands(shape).has(operand));
      const targets = reference || (recursive && operands.length === 1) ? operands : operands.slice(1);
      for (const operand of targets) {
        const path = expandTarget(operand.text, options);
        if (path !== null && (recursive ? isProtectedPath(path, options.home) : isProtectedVarPath(path))) {
          return decide("permissions-protected-path", path);
        }
      }
      return recursive ? decide("permissions-recursive", joined) : ALLOW;
    }

    case "tee":
    case "mkdir":
      return mutationTargetDecision(shape.operands, options) ?? ALLOW;

    case "rmdir":
      return classifyRemoval(shape, options);

    case "sed":
      if (
        shape.flags.has("i") ||
        shape.longFlags.has("in-place") ||
        shape.words.some((word) => /^-[a-zA-Z]*i/.test(word.text) || word.text === "--in-place")
      ) {
        return mutationTargetDecision(shape.operands, options) ?? ALLOW;
      }
      return ALLOW;

    case "cp":
    case "ln":
      return destinationDecision(cpDestination(shape), options) ?? ALLOW;

    case "rsync":
      return classifyRsync(shape, options);

    case "install": {
      if (shape.flags.has("d") || shape.longFlags.has("directory")) {
        return mutationTargetDecision(shape.operands, options) ?? ALLOW;
      }
      return destinationDecision(cpDestination(shape), options) ?? ALLOW;
    }

    case "touch": {
      const refs = referenceSourceOperands(shape);
      const targets = shape.operands.filter((operand) => !refs.has(operand));
      return mutationTargetDecision(targets, options) ?? ALLOW;
    }

    case "mv":
      return mutationTargetDecision(shape.operands, options) ?? ALLOW;

    case "truncate": {
      const refs = referenceSourceOperands(shape);
      const targets = shape.operands.filter((operand) => !refs.has(operand));
      return mutationTargetDecision(targets, options) ?? decide("bulk-overwrite", joined);
    }

    case "pkill":
    case "killall":
      return decide("process-kill", joined);

    case "git":
      return classifyGit(shape, joined);

    case "find":
      return classifyFind(shape, segment, options, depth);

    case "npm":
    case "pnpm":
    case "yarn":
    case "cargo":
    case "twine":
    case "gem":
      return /^publish$|^upload$/.test(operandText(0)) ? decide("package-publish", joined) : ALLOW;

    case "docker":
    case "podman": {
      if (operandText(0) === "system" && operandText(1) === "prune") {
        return decide("infrastructure-delete", joined);
      }
      if (/^(?:rm|rmi|kill)$/.test(operandText(0)) && shape.flags.has("f")) {
        return decide("infrastructure-delete", joined);
      }
      return ALLOW;
    }

    case "aws":
      if (operandText(0) === "s3" && operandText(1) === "rm" && shape.longFlags.has("recursive")) {
        return decide("infrastructure-delete", joined);
      }
      return ALLOW;

    default:
      break;
  }

  if (/^mkfs(?:\.\w+)?$/.test(shape.name) || /^newfs(?:_\w+)?$/.test(shape.name)) {
    return decide("filesystem-format", joined);
  }

  if (INFRASTRUCTURE_DELETE.test(shape.name)) {
    const verbs = shape.operands.map((operand) => operand.text);
    if (verbs.includes("delete") || verbs.includes("destroy") || verbs.includes("uninstall")) {
      return decide("infrastructure-delete", joined);
    }
    return ALLOW;
  }

  if (DATABASE_CLIENTS.test(shape.name)) {
    const script = shape.words.find((word) => /\bdrop\s+(?:database|table|schema)\b/i.test(word.text));
    return script ? decide("database-drop", joined) : ALLOW;
  }

  if (SHELL_INTERPRETERS.has(shape.name)) {
    return classifyInterpreter(shape, options, depth);
  }

  return ALLOW;
}

/**
 * Deletion is the highest-traffic decision in the whole policy, so it gets the
 * most structure. Named-file deletion is ordinary work and stays silent; the
 * tier rises only with recursion, wildcards, or a protected target.
 */
function classifyRemoval(shape: CommandShape, options: Required<ClassifyOptions>): CommandDecision {
  const recursive = shape.flags.has("r") || shape.flags.has("R") || shape.longFlags.has("recursive");
  const targets = shape.operands;

  const expanded = targets.map((token) => ({
    token,
    path: expandTarget(token.text, options),
    glob: !token.quoted && /[*?]|\[[^\]]+\]/.test(token.text),
  }));

  for (const target of expanded) {
    if (target.path !== null) {
      let finalSymlink = false;
      try { finalSymlink = lstatSync(target.path).isSymbolicLink(); } catch { /* Missing paths have no final symlink. */ }
      const resolved = finalSymlink ? target.path : canonicalizePath(target.path, options.cwd);
      if (isProtectedPath(target.path, options.home) || isProtectedPath(resolved, options.home)) {
        return decide("delete-protected-path", resolved);
      }
    }
    // `rm -rf /*` resolves to a glob whose parent is the filesystem root.
    if (target.glob && target.path !== null) {
      const parent = target.path.replace(/\/[^/]*$/, "");
      if (parent === "" || isProtectedPath(parent || "/", options.home)) {
        return decide("delete-protected-path", target.path);
      }
    }
  }

  if (expanded.some((target) => target.path === null)) {
    return decide("delete-unresolved-target", shape.words.map((word) => word.text).join(" "));
  }

  const wildcard = expanded.some((target) => target.glob);
  if (!recursive && !wildcard) {
    // Named files only: the dominant benign case, and the one the old policy broke.
    return ALLOW;
  }

  if (expanded.length === 0) {
    return decide("delete-unresolved-target", shape.words.map((word) => word.text).join(" "));
  }

  if (expanded.every((target) => target.path !== null && isScratchPath(target.path, options.tmp))) {
    return ALLOW;
  }

  return decide("delete-workspace-tree", expanded.map((target) => target.token.text).join(" "));
}

function gitVerbArgs(shape: CommandShape): { globals: string[]; verb: string; args: string[] } {
  const words = shape.words.map((word) => word.text);
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    if (
      word === "-C" ||
      word === "-c" ||
      word === "--git-dir" ||
      word === "--work-tree" ||
      word === "--namespace" ||
      word === "--exec-path" ||
      word === "--config-env"
    ) {
      index += 2;
      continue;
    }
    if (word.startsWith("-")) {
      index += 1;
      continue;
    }
    break;
  }
  return { globals: words.slice(0, index), verb: words[index] ?? "", args: words.slice(index + 1) };
}

const MODERN_CONFIG_ACTIONS = new Set([
  "set", "set-all", "unset", "unset-all", "add", "replace-all", "remove-section", "rename-section",
]);

function gitConfigTouchesHooks(args: string[]): boolean {
  let action: string | undefined;
  let key: string | undefined;
  let value: string | undefined;
  let index = 0;
  while (index < args.length) {
    const word = args[index]!;
    if (
      word === "--file" ||
      word === "-f" ||
      word === "--config-env" ||
      word === "--default" ||
      word === "--type" ||
      word === "--fixed-value"
    ) {
      index += 2;
      continue;
    }
    if (word.startsWith("--")) {
      if (/^--(?:unset|unset-all|replace-all|add|remove-section|rename-section)$/.test(word)) {
        action = word;
      }
      index += 1;
      continue;
    }
    if (word.startsWith("-")) {
      index += 1;
      continue;
    }
    if (key === undefined) {
      const lower = word.toLowerCase();
      if (MODERN_CONFIG_ACTIONS.has(lower)) action = lower;
      else key = word;
    } else if (value === undefined) {
      value = word;
    }
    index += 1;
  }
  const normalizedKey = key?.toLowerCase();
  const normalizedValue = value?.toLowerCase();
  const actionName = action?.replace(/^--/, "");
  if (!actionName && args.some((word) => /^--(?:get|get-all|get-regexp|get-urlmatch|get-color|get-colorbool|list)$/.test(word))) return false;
  if (normalizedKey === "core.hookspath" && (value !== undefined || actionName !== undefined)) return true;
  if (actionName === "remove-section" && normalizedKey === "core") return true;
  if (actionName === "rename-section" && (normalizedKey === "core" || normalizedValue === "core")) return true;
  return false;
}

function gitConfigOverrideTouchesHooks(words: string[]): boolean {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "-c" && words[index + 1]) {
      const name = words[index + 1]!.split("=")[0]!.toLowerCase();
      if (name === "core.hookspath") return true;
    }
    if (word.startsWith("-c") && !word.startsWith("--") && word.slice(2).split("=")[0]!.toLowerCase() === "core.hookspath") return true;
    if (word === "--config-env" && words[index + 1]) {
      const name = words[index + 1]!.split("=")[0]!.toLowerCase();
      if (name === "core.hookspath") return true;
    }
    if (word.startsWith("--config-env=")) {
      const name = word.slice("--config-env=".length).split("=")[0]!.toLowerCase();
      if (name === "core.hookspath") return true;
    }
  }
  return false;
}

/** Git environment config assignments can redirect hooksPath without a `-c` argument. */
function gitEnvOverrideTouchesHooks(words: ShellToken[]): boolean {
  const gitAt = words.findIndex((token) => baseName(token.text) === "git");
  if (gitAt < 0) return false;
  const assignments = words.slice(0, gitAt).map((token) => token.text);
  const countText = assignments.findLast((text) => /^GIT_CONFIG_COUNT=/i.test(text));
  const count = countText ? Number(countText.slice(countText.indexOf("=") + 1)) : null;
  for (const text of assignments) {
    const indexed = text.match(/^GIT_CONFIG_KEY_(\d+)=(.*)$/i);
    if (indexed && (count === null || Number(indexed[1]) < count) && indexed[2]?.toLowerCase() === "core.hookspath") return true;
    if (/^GIT_CONFIG_PARAMETERS=/i.test(text)) {
      const value = text.slice(text.indexOf("=") + 1);
      const parsed = parseCommand(value);
      if (parsed.parseFailed) {
        if (value.toLowerCase().includes("core.hookspath")) return true;
        continue;
      }
      for (const segment of parsed.segments) {
        for (const word of segment.words) {
          if (word.text.split("=")[0]?.toLowerCase() === "core.hookspath") return true;
        }
      }
    }
  }
  return false;
}

function pushRefspecDestructive(args: string[]): boolean {
  for (const arg of args) {
    if (arg.startsWith("+") || arg.startsWith(":")) return true;
  }
  return false;
}

function classifyGit(shape: CommandShape, joined: string): CommandDecision {
  const { globals, verb, args: rest } = gitVerbArgs(shape);
  if (gitConfigOverrideTouchesHooks(globals)) return decide("git-hooks-redirect", joined);
  const flags = new Set<string>();
  const longFlags = new Set<string>();
  for (const word of rest) {
    if (word.startsWith("--")) longFlags.add(word.slice(2).split("=")[0]!);
    else if (word.startsWith("-")) for (const flag of word.slice(1)) flags.add(flag);
  }

  if (verb === "reset" && longFlags.has("hard")) {
    return decide("git-history-rewrite", joined);
  }
  if (verb === "reflog" && rest.includes("expire")) return decide("git-history-rewrite", joined);
  if (verb === "gc" && rest.some((word) => word.startsWith("--prune"))) {
    return decide("git-history-rewrite", joined);
  }
  if (verb === "filter-branch" || verb === "filter-repo") return decide("git-history-rewrite", joined);

  if (verb === "clean" && (flags.has("f") || longFlags.has("force"))) {
    return decide("git-discard-changes", joined);
  }
  if (verb === "checkout" && (rest.includes("--") || flags.has("f"))) {
    return decide("git-discard-changes", joined);
  }
  if (verb === "restore" && !rest.includes("--staged")) return decide("git-discard-changes", joined);
  if (verb === "stash" && /^(?:drop|clear)$/.test(rest[0] ?? "")) {
    return decide("git-discard-changes", joined);
  }

  if (verb === "push" && rest.includes("--no-verify")) {
    return decide("git-hook-bypass", joined);
  }
  if (
    verb === "push" &&
    (
      flags.has("f") ||
      flags.has("d") ||
      longFlags.has("force") ||
      longFlags.has("delete") ||
      longFlags.has("mirror") ||
      longFlags.has("prune") ||
      longFlags.has("force-with-lease") ||
      pushRefspecDestructive(rest)
    )
  ) {
    return decide("git-force-ref", joined);
  }
  if (verb === "branch" && rest.includes("-D")) return decide("git-force-ref", joined);
  if (verb === "tag" && rest.includes("-d")) return decide("git-force-ref", joined);
  if (verb === "update-ref" && rest.includes("-d")) return decide("git-force-ref", joined);
  if (verb === "remote" && /^(?:remove|rm|prune)$/.test(rest[0] ?? "")) {
    return decide("git-force-ref", joined);
  }
  if (verb === "remote" && /^(?:add|set-url)$/.test(rest[0] ?? "")) {
    return decide("git-remote-change", joined);
  }
  if (verb === "config" && gitConfigTouchesHooks(rest)) {
    return decide("git-hooks-redirect", joined);
  }
  if (verb === "worktree" && rest[0] === "remove" && flags.has("f")) {
    return decide("git-force-ref", joined);
  }

  return ALLOW;
}

function classifyRsync(shape: CommandShape, options: Required<ClassifyOptions>): CommandDecision {
  const writeOptions = new Set(["--log-file", "--backup-dir", "--partial-dir", "--temp-dir", "--write-batch"]);
  const valueOptions = new Set([...writeOptions, "-e", "--rsh", "--exclude", "--include", "--files-from", "--exclude-from", "--include-from"]);
  const operands: string[] = [];
  let removeSources = false;
  let verdict = ALLOW;
  const words = shape.words.map((word) => word.text);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--") {
      operands.push(...words.slice(index + 1));
      break;
    }
    if (word === "--remove-source-files") {
      removeSources = true;
      continue;
    }
    const option = word.split("=", 1)[0]!;
    if (valueOptions.has(option)) {
      const value = word.includes("=") ? word.slice(word.indexOf("=") + 1) : words[++index];
      if (value !== undefined && writeOptions.has(option)) verdict = moreSevere(verdict, destinationDecision(value, options) ?? ALLOW);
      continue;
    }
    if (word.startsWith("-")) continue;
    operands.push(word);
  }
  if (operands.length > 0) {
    const destination = operands.pop()!;
    verdict = moreSevere(verdict, destinationDecision(destination, options) ?? ALLOW);
  }
  if (removeSources) {
    for (const source of operands) verdict = moreSevere(verdict, destinationDecision(source, options) ?? ALLOW);
  }
  return verdict;
}

function classifyFind(
  shape: CommandShape,
  segment: ShellSegment,
  options: Required<ClassifyOptions>,
  depth: number,
): CommandDecision {
  const words = shape.words;
  const execIndex = words.findIndex((word) => /^-(?:exec|execdir)$/.test(word.text));
  if (execIndex !== -1) {
    const tail: ShellToken[] = [];
    for (let index = execIndex + 1; index < words.length; index += 1) {
      const text = words[index]!.text;
      if (text === ";" || text === "+" || text === "\\;") break;
      tail.push(words[index]!);
    }
    if (tail.length > 0) {
      const nested = classifySegment({ words: tail, redirects: [] }, undefined, options, depth + 1);
      if (nested.tier !== "allow") return nested;
    }
  }
  if (words.some((word) => word.text === "-delete")) {
    if (words.some((word) => word.text === "-files0-from" || word.text.startsWith("-files0-from="))) {
      return decide("delete-unresolved-target", shape.words.map((word) => word.text).join(" "));
    }
    let index = 0;
    while (index < words.length) {
      const option = words[index]!.text;
      if (["-H", "-L", "-P"].includes(option) || /^-O\d+$/.test(option) || /^-D.+/.test(option)) { index += 1; continue; }
      if (option === "-D" || (option === "-O" && /^\d+$/.test(words[index + 1]?.text ?? ""))) { index += 2; continue; }
      break;
    }
    const roots: string[] = [];
    while (index < words.length && !words[index]!.text.startsWith("-") && !["!", "("].includes(words[index]!.text)) {
      roots.push(words[index]!.text);
      index += 1;
    }
    for (const root of roots.length > 0 ? roots : [options.cwd]) {
      const path = expandTarget(root, options);
      if (path === null) return decide("delete-unresolved-target", root);
      const canonical = canonicalizePath(path, options.cwd);
      if (isProtectedPath(path, options.home) || isProtectedPath(canonical, options.home)) return decide("delete-protected-path", path);
    }
    return decide("bulk-overwrite", shape.words.map((word) => word.text).join(" "));
  }
  return ALLOW;
}

const INLINE_DESTRUCTIVE = /\b(?:shutil\.rmtree|os\.removedirs|File\.rm_rf|FileUtils\.rm_rf)\s*\(/;
const INLINE_SHELL_CALL = /\b(?:os\.system|subprocess\.(?:run|call|Popen|check_output)|system|exec|backticks)\s*\(/;

function classifyInterpreter(
  shape: CommandShape,
  options: Required<ClassifyOptions>,
  depth: number,
): CommandDecision {
  const words = shape.words;
  const flagIndex = words.findIndex((word) => {
    const text = normalizeFlagText(word.text);
    return text.startsWith("-") && !text.startsWith("--") && text.includes("c");
  });
  if (flagIndex === -1) return ALLOW;
  const script = words[flagIndex + 1];
  if (!script) return ALLOW;

  if (/^(?:sh|bash|zsh|dash|ksh|ash|busybox|fish)$/.test(shape.name)) {
    // A shell's -c argument is shell code by definition, so parse it as code.
    if (script.dynamic || /\$\(|`/.test(script.text)) {
      const fetches = /\b(?:curl|wget|fetch)\b/.test(script.text);
      if (fetches) return decide("substitution-to-shell", script.text);
    }
    return classifyParsed(parseCommand(script.text), options, depth + 1);
  }

  // Script interpreters get a narrow check on their inline program, not a shell parse.
  if (INLINE_DESTRUCTIVE.test(script.text)) {
    return decide("inline-interpreter-delete", script.text);
  }
  if (INLINE_SHELL_CALL.test(script.text) && /\brm\b[^)]*-[a-zA-Z]*[rRf]/.test(script.text)) {
    return decide("inline-interpreter-delete", script.text);
  }
  return ALLOW;
}

// ---------------------------------------------------------------------------
// File mutation
// ---------------------------------------------------------------------------

/** Credential stores: writing here is never part of ordinary work. */
const PROTECTED_HOME_DIRS = [".ssh", ".gnupg", ".aws", ".config/gcloud", ".kube", ".docker"];

/**
 * Resolve a path through symlinks without requiring it to exist yet, by
 * canonicalizing its deepest existing ancestor. A symlink pointing at /etc
 * cannot launder a write by naming a file that has not been created.
 */
export function canonicalizePath(path: string, cwd: string): string {
  const absolute = isAbsolute(path) ? normalize(path) : resolve(cwd, path);
  let ancestor = absolute;
  const trailing: string[] = [];
  for (let guard = 0; guard < 64; guard += 1) {
    if (existsSync(ancestor)) break;
    const parent = dirname(ancestor);
    if (parent === ancestor) break;
    trailing.unshift(relative(parent, ancestor));
    ancestor = parent;
  }
  try {
    const real = realpathSync(ancestor);
    return trailing.length > 0 ? join(real, ...trailing) : real;
  } catch {
    return absolute;
  }
}

/** Git configuration, hooks, HEAD and refs are repository integrity surfaces, not ordinary files. */
function gitIntegrityMutation(path: string): string | null {
  const parts = path.split("/");
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index] !== ".git") continue;
    const after = parts.slice(index + 1);
    if (after.length === 0) return path;
    if (after[0] === "index" || after[0] === "objects") continue;
    return path;
  }
  for (let index = parts.length - 1; index >= 1; index -= 1) {
    const ancestor = parts.slice(0, index).join("/");
    if (!ancestor) continue;
    if (
      existsSync(join(ancestor, "HEAD")) &&
      existsSync(join(ancestor, "config")) &&
      existsSync(join(ancestor, "hooks"))
    ) {
      const relativeParts = parts.slice(index);
      if (relativeParts[0] === "index" || relativeParts[0] === "objects") return null;
      return path;
    }
  }
  return null;
}

function destinationDecision(
  destination: string | null,
  options: Required<ClassifyOptions>,
): CommandDecision | null {
  if (destination === null) return null;
  const path = expandTarget(destination, options);
  if (path === null) return decide("unresolved-write-target", destination);
  const decision = classifyFileMutation(path, options);
  return decision.tier === "allow" ? null : decision;
}

function referenceSourceOperands(shape: CommandShape): Set<ShellToken> {
  const refs = new Set<ShellToken>();
  const words = shape.words;
  for (let index = 0; index < words.length; index += 1) {
    const text = normalizeFlagText(words[index]!.text);
    if (text === "-r" || text === "--reference") {
      const value = words[index + 1];
      if (value) refs.add(value);
      index += 1;
    }
  }
  return refs;
}

function mutationTargetDecision(
  operands: ShellToken[],
  options: Required<ClassifyOptions>,
): CommandDecision | null {
  for (const operand of operands) {
    const decision = destinationDecision(operand.text, options);
    if (decision) return decision;
  }
  return null;
}

/** Writes and edits are checked against the same protected-path map as deletion. */
export function classifyFileMutation(
  path: unknown,
  options: ClassifyOptions = {},
): CommandDecision {
  if (typeof path !== "string" || path.trim().length === 0) return ALLOW;
  const cwd = options.cwd ?? process.cwd();
  const home = (options.home ?? homedir()).replace(/\/+$/, "");
  const canonical = canonicalizePath(path, cwd);

  if (isProtectedMutationTarget(path, canonical, home)) return decide("write-protected-path", canonical);
  if (gitIntegrityMutation(path)) return decide("write-git-integrity", path);
  if (gitIntegrityMutation(canonical)) return decide("write-git-integrity", canonical);

  for (const directory of PROTECTED_HOME_DIRS) {
    const guarded = join(home, directory);
    const rel = relative(guarded, canonical);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return decide("write-protected-path", canonical);
    }
  }

  return ALLOW;
}

/** A policy that cannot evaluate a request denies it. */
export function policyFailure(subject: string): CommandDecision {
  return decide("policy-failure", subject);
}

// ---------------------------------------------------------------------------
// Context resolution and retry suppression
// ---------------------------------------------------------------------------

/**
 * Without a UI there is nobody to ask, so a confirm becomes a block.
 * It never becomes an allow: an unreachable approver means no approval.
 */
export function resolveForContext(
  decision: CommandDecision,
  context: { readonly interactive: boolean },
): CommandDecision {
  if (decision.tier !== "confirm" || context.interactive) return decision;
  return { ...decision, tier: "block", degradedFrom: "confirm" };
}

export interface AbortMemoOptions {
  readonly windowMs?: number;
  readonly now?: () => number;
  readonly maxEntries?: number;
}

/**
 * Remembers commands the user just declined so a model cannot re-ask by retrying.
 * Keyed on the exact command text: a different command is a different question.
 */
export class AbortMemo {
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #maxEntries: number;
  readonly #entries = new Map<string, number>();

  constructor(options: AbortMemoOptions = {}) {
    this.#windowMs = options.windowMs ?? 60_000;
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? 64;
  }

  remember(command: string): void {
    this.#entries.set(command, this.#now());
    while (this.#entries.size > this.#maxEntries) {
      const oldest = this.#entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  isSuppressed(command: string): boolean {
    const at = this.#entries.get(command);
    if (at === undefined) return false;
    if (this.#now() - at > this.#windowMs) {
      this.#entries.delete(command);
      return false;
    }
    return true;
  }
}
