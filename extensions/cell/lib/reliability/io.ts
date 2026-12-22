import { appendFile, mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export interface IOFailure {
  readonly operation: string;
  readonly message: string;
  readonly at: number;
}

export interface DegradedIOState {
  readonly degraded: boolean;
  readonly failureCount: number;
  readonly lastFailure: IOFailure | null;
}

export type IOResult<T> =
  | { readonly ok: true; readonly value: T; readonly state: DegradedIOState }
  | { readonly ok: false; readonly error: IOFailure; readonly state: DegradedIOState };

export interface ReliableIOOptions {
  readonly warningIntervalMs?: number;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

const DEFAULT_WARNING_INTERVAL_MS = 30_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Shared, non-throwing I/O boundary. A failure enters a durable in-process
 * degraded state and emits at most one warning per configured interval.
 */
export class ReliableIO {
  private readonly warningIntervalMs: number;
  private readonly now: () => number;
  private readonly warn: (message: string) => void;
  private failureCount = 0;
  private lastFailure: IOFailure | null = null;
  private lastWarningAt = Number.NEGATIVE_INFINITY;

  constructor(options: ReliableIOOptions = {}) {
    this.warningIntervalMs = Math.max(
      0,
      options.warningIntervalMs ?? DEFAULT_WARNING_INTERVAL_MS,
    );
    this.now = options.now ?? Date.now;
    this.warn =
      options.warn ??
      ((message) => {
        try {
          process.stderr.write(`${message}\n`);
        } catch {
          // No diagnostic channel remains. The degraded state is still visible.
        }
      });
  }

  snapshot(): DegradedIOState {
    return Object.freeze({
      degraded: this.failureCount > 0,
      failureCount: this.failureCount,
      lastFailure: this.lastFailure,
    });
  }

  async run<T>(operation: string, action: () => Promise<T>): Promise<IOResult<T>> {
    try {
      const value = await action();
      return { ok: true, value, state: this.snapshot() };
    } catch (error) {
      const failure = Object.freeze({
        operation,
        message: errorMessage(error),
        at: this.now(),
      });
      this.failureCount += 1;
      this.lastFailure = failure;
      if (failure.at - this.lastWarningAt >= this.warningIntervalMs) {
        this.lastWarningAt = failure.at;
        try {
          this.warn(
            `[reliability] degraded I/O (${operation}): ${failure.message}`,
          );
        } catch {
          // Warning sinks are best effort; callers still receive the failure.
        }
      }
      return { ok: false, error: failure, state: this.snapshot() };
    }
  }

  async appendText(path: string, text: string): Promise<IOResult<void>> {
    return this.run(`append:${path}`, async () => {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, text, "utf8");
    });
  }

  async appendTextRotating(
    path: string,
    text: string,
    options: { maxBytes: number; maxArchives: number },
  ): Promise<IOResult<void>> {
    return this.run(`append-rotating:${path}`, async () => {
      const directory = dirname(path);
      const name = basename(path);
      await mkdir(directory, { recursive: true });
      let bytes = 0;
      try { bytes = (await stat(path)).size; } catch (error: any) { if (error?.code !== "ENOENT") throw error; }
      if (bytes + Buffer.byteLength(text) > options.maxBytes) {
        await rename(path, join(directory, `${name}.${Date.now()}`));
        const archives = (await readdir(directory))
          .filter((entry) => entry.startsWith(`${name}.`) && /^\d+$/.test(entry.slice(name.length + 1)))
          .sort((left, right) => right.localeCompare(left));
        await Promise.all(archives.slice(Math.max(0, options.maxArchives)).map((entry) => unlink(join(directory, entry))));
      }
      await appendFile(path, text, "utf8");
    });
  }

  async writeText(path: string, text: string): Promise<IOResult<void>> {
    return this.run(`write:${path}`, async () => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, "utf8");
    });
  }
}

export const sharedReliableIO = new ReliableIO();
