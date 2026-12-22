import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { normalizePath } from "./paths.ts";

const MAX_BYTES = 50 * 1024;
const MAX_LINES = 2000;
const MAX_SHELL_READBACK_BYTES = 16 * 1024;
const hash = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

function observedVersion(
  path: string,
): { path: string; digest: string; lines: number } | null {
  try {
    const canonical = realpathSync(path);
    const stat = statSync(canonical);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const data = readFileSync(canonical);
    const lines = data.toString("utf8").split("\n").length;
    if (data.includes(0) || lines > MAX_LINES) return null;
    return { path: canonical, digest: hash(data), lines };
  } catch {
    return null;
  }
}

export class StaleFiles {
  private readonly seen = new Map<string, string>();
  private readonly reads = new Map<string, { path: string; digest: string; lines: number }>();

  startRead(
    callId: string,
    path: string,
    input: { offset?: unknown; limit?: unknown },
  ): void {
    this.reads.delete(callId);
    if (input.offset != null && input.offset !== 1) return;
    const version = observedVersion(path);
    if (!version) return;
    const limit = input.limit;
    if (limit != null && (!Number.isInteger(limit) || (limit as number) < version.lines)) return;
    this.reads.set(callId, version);
  }

  finish(
    callId: string,
    tool: string,
    failed: boolean,
    path: string,
    content: { type: string; text?: string }[],
  ): void {
    const before = this.reads.get(callId);
    this.reads.delete(callId);
    if (failed) return;
    const current = observedVersion(path);
    if (tool === "read") {
      if (
        before &&
        current?.path === before.path &&
        current.digest === before.digest &&
        content.some(
          (b) => b.type === "text" &&
            typeof b.text === "string" &&
            hash(Buffer.from(b.text, "utf8")) === before.digest,
        )
      )
        this.seen.set(current.path, current.digest);
      return;
    }
    if (tool === "edit" || tool === "write") {
      if (current) this.seen.set(current.path, current.digest);
      else {
        try {
          this.seen.delete(realpathSync(path));
        } catch {
          /* No existing file to track. */
        }
      }
    }
  }

  guard(tool: string, path: string): string | null {
    if (tool !== "edit" && tool !== "write") return null;
    let canonical: string;
    try {
      canonical = realpathSync(path);
    } catch {
      return null;
    }
    const seen = this.seen.get(canonical);
    if (!seen) return null;
    const current = observedVersion(path);
    return current?.digest === seen
      ? null
      : `File ${JSON.stringify(path)} changed since pi read it; read it again before ${tool}.`;
  }

  changedForVisibleResult(): { path: string; digest: string; text: string } | null {
    for (const [path, seen] of this.seen) {
      const current = observedVersion(path);
      if (!current || current.digest === seen) continue;
      try {
        const bytes = readFileSync(current.path);
        if (bytes.length > MAX_SHELL_READBACK_BYTES || hash(bytes) !== current.digest) continue;
        const text = bytes.toString("utf8");
        if (hash(Buffer.from(text, "utf8")) !== current.digest) continue;
        return { path: current.path, digest: current.digest, text };
      } catch {
        continue;
      }
    }
    return null;
  }

  acceptVisibleResult(path: string, digest: string, text: string): void {
    const current = observedVersion(path);
    if (current?.digest === digest && hash(Buffer.from(text, "utf8")) === digest)
      this.seen.set(current.path, digest);
  }

  clear(): void {
    this.seen.clear();
    this.reads.clear();
  }
}

export function toolFile(path: unknown, cwd: string): string | null {
  if (typeof path !== "string" || !path) return null;
  try {
    return normalizePath(path, cwd);
  } catch {
    return null;
  }
}
