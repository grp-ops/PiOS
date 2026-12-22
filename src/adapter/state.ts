import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  resolve,
  sep,
} from "node:path";
import { randomBytes } from "node:crypto";

// JSONL files rotate to `<name>.1` past this size.
export const MAX_JSONL_BYTES = 8 * 1024 * 1024;

// Raised when a state write would break the write boundary.
export class InvariantError extends Error {}

// Throws InvariantError with the message when the condition is false.
export function invariant(
  condition: unknown,
  message: string,
): asserts condition {
  if (!condition) throw new InvariantError(message);
}

// Expands a leading `~/` against the home directory.
function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

// Resolves the Pi agent directory from the argument, PI_CODING_AGENT_DIR, or ~/.pi/agent.
export function resolveAgentDir(agentDir?: string): string {
  const fromEnv = process.env.PI_CODING_AGENT_DIR;
  const chosen =
    agentDir ??
    (fromEnv && fromEnv.length > 0 ? fromEnv : join(homedir(), ".pi", "agent"));
  return resolve(expandHome(chosen));
}

// Returns `<agentDir>/state/pios`.
export function piosStateDir(agentDir?: string): string {
  return join(resolveAgentDir(agentDir), "state", "pios");
}

// Returns the explicit state dir when given, else piosStateDir(agentDir).
export function resolveStateDir(opts: {
  stateDir?: string;
  agentDir?: string;
}): string {
  return opts.stateDir
    ? resolve(expandHome(opts.stateDir))
    : piosStateDir(opts.agentDir);
}

// Default upstream install root.
export function defaultClaudeDir(): string {
  return join(homedir(), ".claude");
}

// Real path of the nearest existing ancestor joined with the missing tail.
export function realpathNearest(p: string): string {
  let current = resolve(p);
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  let real = current;
  try {
    real = realpathSync(current);
  } catch {
    real = current;
  }
  return tail.length ? join(real, ...tail) : real;
}

// True when child equals root or sits beneath it.
export function isWithin(child: string, root: string): boolean {
  const c = normalize(child);
  const r = normalize(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

// Writes confined to one state directory that never sits inside a protected root.
export class StateStore {
  readonly dir: string;
  private readonly protectedRoots: string[];

  constructor(dir: string, protectedRoots: string[]) {
    this.dir = resolve(dir);
    this.protectedRoots = [...protectedRoots, defaultClaudeDir()].map((r) =>
      realpathNearest(r),
    );
    this.assertWritable(this.dir);
  }

  // Throws when the target resolves inside a protected root or outside the state dir.
  assertWritable(target: string): void {
    const real = realpathNearest(target);
    for (const root of this.protectedRoots) {
      invariant(
        !isWithin(real, root),
        `piOS state write refused: ${real} is inside protected upstream root ${root}`,
      );
    }
    invariant(
      isWithin(real, realpathNearest(this.dir)),
      `piOS state write refused: ${real} is outside the state dir`,
    );
  }

  // Absolute path of a relative state file; rejects absolute or parent-escaping paths.
  path(rel: string): string {
    invariant(
      rel.length > 0 && !isAbsolute(rel),
      `state path must be relative: ${rel}`,
    );
    const full = resolve(this.dir, rel);
    invariant(
      isWithin(full, this.dir) && full !== this.dir,
      `state path escapes the state dir: ${rel}`,
    );
    return full;
  }

  // Reads a JSON state file, returning undefined when absent and throwing when unreadable.
  readJson(rel: string): unknown {
    const full = this.path(rel);
    if (!existsSync(full)) return undefined;
    return JSON.parse(readFileSync(full, "utf8")) as unknown;
  }

  // Writes JSON through a temp file and rename so readers never see a partial file.
  writeJsonAtomic(rel: string, value: unknown): string {
    const full = this.path(rel);
    this.assertWritable(full);
    const body = JSON.stringify(value);
    invariant(
      typeof body === "string",
      `state value for ${rel} is not JSON serialisable`,
    );
    mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
    this.assertWritable(full);
    const tmp = join(dirname(full), `.${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, body + "\n", { mode: 0o600 });
      renameSync(tmp, full);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // temp file was never created
      }
      throw err;
    }
    return full;
  }

  // Appends rows as one write call, rotating the file past MAX_JSONL_BYTES.
  appendJsonl(rel: string, rows: readonly unknown[]): number {
    if (rows.length === 0) return 0;
    const full = this.path(rel);
    this.assertWritable(full);
    const lines = rows.map((r) => {
      const line = JSON.stringify(r);
      invariant(
        typeof line === "string" && !line.includes("\n"),
        `JSONL row for ${rel} is not a single JSON line`,
      );
      return line;
    });
    mkdirSync(dirname(full), { recursive: true, mode: 0o700 });
    this.assertWritable(full);
    if (existsSync(full) && statSync(full).size > MAX_JSONL_BYTES)
      renameSync(full, `${full}.1`);
    appendFileSync(full, lines.join("\n") + "\n", { mode: 0o600 });
    return lines.length;
  }
}
