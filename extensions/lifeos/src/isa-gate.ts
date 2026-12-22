import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import {
  DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { bridgeCall, type PluginState } from "./plugin.ts";

type TextBlock = { type: string; text?: string };
export type IsaReadWindow = { offset?: number; limit?: number };
export type IsaMutationProof = {
  tool: "write" | "edit";
  content?: string;
  priorDigest?: string;
  priorText?: string;
  edits?: Array<{ oldText: string; newText: string }>;
};

type CurrentIsa = {
  path: string;
  digest: string;
  source: Buffer;
  text: string;
};

function currentIsa(path: string): CurrentIsa | null {
  try {
    const file = realpathSync(path);
    const source = readFileSync(file);
    if (!source.length || source.includes(0)) return null;
    const text = source.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(source)) return null;
    return {
      path: file,
      digest: createHash("sha256").update(source).digest("hex"),
      source,
      text,
    };
  } catch {
    return null;
  }
}

function currentIsaDigest(path: string): { path: string; digest: string } | null {
  const current = currentIsa(path);
  return current ? { path: current.path, digest: current.digest } : null;
}

function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  const sorted = intervals.slice().sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const interval of sorted) {
    const prior = merged.at(-1);
    if (!prior || interval[0] > prior[1]) merged.push([...interval]);
    else prior[1] = Math.max(prior[1], interval[1]);
  }
  return merged;
}

function boundedReadProof(
  path: string,
  content: TextBlock[],
  window: IsaReadWindow,
): (CurrentIsa & { start: number; end: number }) | null {
  const offset = window.offset ?? 1;
  const limit = window.limit;
  if (!Number.isInteger(offset) || offset < 1 ||
    (limit !== undefined && (!Number.isInteger(limit) || limit < 1))) return null;
  const current = currentIsa(path);
  if (!current || !current.path.endsWith("/ISA.md")) return null;
  const lines = current.text.split("\n");
  const startLine = offset - 1;
  if (startLine >= lines.length) return null;
  const selectedEnd = limit === undefined ? undefined : Math.min(startLine + limit, lines.length);
  const truncation = truncateHead(lines.slice(startLine, selectedEnd).join("\n"));
  if (truncation.firstLineExceedsLimit) return null;
  let expected = truncation.content;
  let endLine: number;
  if (truncation.truncated) {
    endLine = startLine + truncation.outputLines;
    const size = truncation.truncatedBy === "bytes" ? ` (${formatSize(DEFAULT_MAX_BYTES)} limit)` : "";
    expected += `\n\n[Showing lines ${startLine + 1}-${endLine} of ${lines.length}${size}. Use offset=${endLine + 1} to continue.]`;
  } else {
    const selectedLines = limit === undefined
      ? lines.length - startLine
      : Math.min(limit, lines.length - startLine);
    endLine = startLine + selectedLines;
    if (limit !== undefined && endLine < lines.length)
      expected += `\n\n[${lines.length - endLine} more lines in file. Use offset=${endLine + 1} to continue.]`;
  }
  if (!content.some((block) => block.type === "text" && block.text === expected)) return null;
  const lineStarts = [0];
  for (let i = 0; i < current.text.length; i++)
    if (current.text[i] === "\n") lineStarts.push(i + 1);
  const charAt = (line: number): number => lineStarts[line] ?? current.text.length;
  const start = Buffer.byteLength(current.text.slice(0, charAt(startLine)), "utf8");
  const end = Buffer.byteLength(current.text.slice(0, charAt(endLine)), "utf8");
  return { ...current, start, end };
}

export function logOnce(s: PluginState, message: string): void {
  if (s.logged.has(message)) return;
  s.logged.add(message);
  console.error(`[lifeos] ${message}`);
}

export function clearIsaObservations(s: PluginState): void {
  s.isaSync.seen.clear();
  s.isaSync.coverage.clear();
}

export function admittedIsaSnapshot(
  s: PluginState,
  path: string,
): { digest: string; text: string } | null {
  const current = currentIsa(path);
  return current && s.isaSync.seen.get(current.path) === current.digest
    ? { digest: current.digest, text: current.text }
    : null;
}

export function admittedIsaDigest(s: PluginState, path: string): string | null {
  return admittedIsaSnapshot(s, path)?.digest ?? null;
}

/** Refuses code edits without current, observed governing ISA bytes. */
export async function isaStartRefusal(
  s: PluginState,
  tool: string,
  path: string,
): Promise<string | null> {
  const isIsaName = path === "ISA.md" || path.endsWith("/ISA.md");
  if (tool === "Read" && !isIsaName) return null;
  const d = await bridgeCall(s, "isa-governing", [path]);
  if (!d || typeof d.real !== "string" || !d.real || d.isIsa !== isIsaName ||
    typeof d.code !== "boolean" ||
    !(d.isa === null || (typeof d.isa === "string" && d.isa.endsWith("/ISA.md"))) ||
    (d.isIsa === true && d.isa !== null)) {
    logOnce(s, "IsaCodeSync: the bridge did not answer with a valid verdict; edits are refused");
    return tool === "Read" ? null :
      `LifeOS: governing ISA check unavailable for ${path}; edit refused until the bridge responds.`;
  }
  if (d.isIsa === true) return null;
  const gov = d.isa as string | null;
  if (!gov) return null;
  if (admittedIsaDigest(s, gov)) return null;
  return `LifeOS: start with the ISA. ${path} is governed by ${gov}, which this session has not read in its current form. Read it and decide which criteria this change serves before editing (ISASystem.md § Code sync).`;
}

/** True when `at` is governed by an ISA this session has not read in its current form. */
export async function ungovernedAt(s: PluginState, at: string): Promise<string | null> {
  const d = await bridgeCall(s, "isa-governing", [at]);
  if (!d || typeof d.real !== "string" || !(d.isa === null || (typeof d.isa === "string" && d.isa.endsWith("/ISA.md"))))
    return null;
  const gov = d.isa as string | null;
  if (!gov) return null;
  if (admittedIsaDigest(s, gov)) return null;
  return gov;
}

/** Proves that a tool exposed the complete current ISA without granting admission. */
export function isaReadProof(
  path: string,
  content: TextBlock[],
  exact: boolean,
): { path: string; digest: string } | null {
  const current = currentIsa(path);
  if (!current || !current.path.endsWith("/ISA.md")) return null;
  if (!content.some((block) => block.type === "text" &&
    (exact ? block.text === current.text : block.text?.includes(current.text)))) return null;
  return { path: current.path, digest: current.digest };
}

/** Grants admission after complete visible coverage of the current ISA. */
export function isaReadObserved(
  s: PluginState,
  path: string,
  content: TextBlock[],
  exact: boolean,
  window?: IsaReadWindow,
): boolean {
  const proof = window && exact ? boundedReadProof(path, content, window) : null;
  if (proof) {
    const prior = s.isaSync.coverage.get(proof.path);
    const intervals = prior?.digest === proof.digest ? prior.intervals : [];
    const merged = mergeIntervals([...intervals, [proof.start, proof.end]]);
    if (merged.length === 1 && merged[0]![0] === 0 && merged[0]![1] >= proof.source.length) {
      s.isaSync.seen.set(proof.path, proof.digest);
      s.isaSync.coverage.delete(proof.path);
      return true;
    }
    s.isaSync.coverage.set(proof.path, { digest: proof.digest, intervals: merged });
    return false;
  }
  const whole = isaReadProof(path, content, exact);
  if (!whole) return false;
  s.isaSync.seen.set(whole.path, whole.digest);
  s.isaSync.coverage.delete(whole.path);
  return true;
}

/** Grants or carries admission after a successful direct ISA mutation. */
export function isaMutationObserved(
  s: PluginState,
  path: string,
  proof: IsaMutationProof,
): boolean {
  const current = currentIsa(path);
  if (!current || !current.path.endsWith("/ISA.md")) return false;
  s.isaSync.coverage.delete(current.path);
  if (proof.tool === "write") {
    if (proof.content !== current.text) return false;
  } else {
    if (!proof.priorDigest || proof.priorText === undefined || !proof.edits?.length) return false;
    const normalize = (text: string): string => text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const priorText = normalize(proof.priorText);
    const replacements = proof.edits.map((edit) => {
      const oldText = normalize(edit.oldText);
      const start = priorText.indexOf(oldText);
      if (!oldText || start < 0 || priorText.lastIndexOf(oldText) !== start) return null;
      return { start, end: start + oldText.length, text: normalize(edit.newText) };
    });
    if (replacements.some((item) => item === null)) return false;
    const ordered = replacements
      .filter((item): item is NonNullable<typeof item> => item !== null)
      .sort((a, b) => a.start - b.start);
    if (ordered.some((item, index) => index > 0 && item.start < ordered[index - 1]!.end)) return false;
    let expected = "";
    let cursor = 0;
    for (const replacement of ordered) {
      expected += priorText.slice(cursor, replacement.start) + replacement.text;
      cursor = replacement.end;
    }
    expected += priorText.slice(cursor);
    if (expected !== normalize(current.text)) return false;
  }
  s.isaSync.seen.set(current.path, current.digest);
  return true;
}
