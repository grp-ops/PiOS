import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  truncateHead,
} from "@earendil-works/pi-coding-agent";

const NOTICE_BYTE_RESERVE = 512;
const NOTICE_LINE_RESERVE = 2;

export interface BoundedModelText {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalBytes: number;
  readonly totalLines: number;
  readonly outputBytes: number;
  readonly outputLines: number;
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function lineCount(value: string): number {
  if (value.length === 0) return 0;
  const lines = value.split("\n");
  if (value.endsWith("\n")) lines.pop();
  return lines.length;
}

/**
 * Bound external text without writing the omitted body to a generic local file.
 * That preserves Cell's web provenance instead of laundering later reads into a
 * local-read classification.
 */
export function boundModelText(input: string): BoundedModelText {
  const totalBytes = byteLength(input);
  const totalLines = lineCount(input);
  const limit = {
    maxBytes: DEFAULT_MAX_BYTES - NOTICE_BYTE_RESERVE,
    maxLines: DEFAULT_MAX_LINES - NOTICE_LINE_RESERVE,
  };
  const preview = truncateHead(input, limit);

  if (!preview.truncated) {
    return {
      text: input,
      truncated: false,
      totalBytes,
      totalLines,
      outputBytes: totalBytes,
      outputLines: totalLines,
    };
  }

  // Pi's line-based truncator returns nothing when the first line exceeds its byte cap.
  // Skip that line to retain subsequent source content, or show a bounded prefix if alone.
  let content = preview.content;
  let shownLines = preview.outputLines;
  let shownBytes = preview.outputBytes;
  if (!content) {
    const newline = input.indexOf("\n");
    if (newline >= 0) {
      const rest = truncateHead(input.slice(newline + 1), {
        maxBytes: limit.maxBytes - 64,
        maxLines: limit.maxLines - 1,
      });
      content = `[Oversized first line omitted]\n${rest.content}`;
      shownLines = rest.outputLines;
      shownBytes = rest.outputBytes;
    }
    if (newline < 0 || content === "[Oversized first line omitted]\n") {
      content = new TextDecoder().decode(Buffer.from(input).subarray(0, limit.maxBytes - 4));
      shownLines = lineCount(content);
      shownBytes = byteLength(content);
    }
  }
  const notice =
    `\n\n[External output truncated: showing ${shownLines} of ${totalLines} lines ` +
    `and ${shownBytes} of ${totalBytes} bytes. Omitted content was not saved.]`;
  const text = `${content}${notice}`;
  return {
    text,
    truncated: true,
    totalBytes,
    totalLines,
    outputBytes: byteLength(text),
    outputLines: lineCount(text),
  };
}
