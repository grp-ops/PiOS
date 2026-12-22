/**
 * Shell tokenizer for policy decisions.
 *
 * The rewrite exists because the previous policy matched regexes against raw
 * command text, which cannot tell an operation from a mention of one. This
 * parser answers the only question the policy should ask: which command runs
 * in command position, with which flags, against which targets.
 *
 * It is deliberately not a shell. It recognizes the structure that changes a
 * policy decision - quoting, control operators, pipelines, redirections,
 * heredocs, and command substitution - and nothing else.
 *
 * Self-contained on purpose: cell ships with no runtime dependencies, so a
 * portable extension package stays portable.
 */

/** One word of a segment. `quoted` means at least part of it was inside quotes. */
export interface ShellToken {
  readonly text: string;
  readonly quoted: boolean;
  /** True when the word contains a command substitution, so its value is unknown at scan time. */
  readonly dynamic?: boolean;
}

export interface ShellRedirect {
  readonly op: string;
  readonly target: string;
}

/** One simple command: the words between control operators. */
export interface ShellSegment {
  readonly words: ShellToken[];
  readonly redirects: ShellRedirect[];
  /** Control operator that follows this segment: `|`, `&&`, `||`, `;`, `&`. */
  readonly followedBy?: string;
}

export interface HeredocBlock {
  readonly delimiter: string;
  readonly body: string;
  /** True when the receiving command executes the body instead of consuming it as data. */
  readonly interpreted: boolean;
}

export interface ParsedCommand {
  readonly raw: string;
  readonly segments: ShellSegment[];
  readonly heredocs: HeredocBlock[];
  /** Parsed contents of `$(...)` and backtick substitutions, at any depth. */
  readonly substitutions: ParsedCommand[];
  /** True when the input could not be scanned cleanly; callers must fail safe. */
  readonly parseFailed: boolean;
}

/** Commands that execute their standard input or a `-c` argument as a script. */
export const SHELL_INTERPRETERS: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "ash", "busybox",
  "python", "python2", "python3", "perl", "ruby", "node", "bun", "deno", "php",
]);

const MAX_INPUT_CHARS = 200_000;
const MAX_SUBSTITUTION_DEPTH = 4;

function isOperatorStart(char: string): boolean {
  return char === "&" || char === "|" || char === ";" || char === "\n";
}

function isRedirectStart(input: string, index: number): boolean {
  const char = input[index]!;
  if (char === ">" || char === "<") return true;
  // Numeric file descriptor prefix: 2>, 1>>, 2>&1
  if (/[0-9]/.test(char)) {
    let cursor = index;
    while (cursor < input.length && /[0-9]/.test(input[cursor]!)) cursor += 1;
    return input[cursor] === ">" || input[cursor] === "<";
  }
  return false;
}

/** Find the index just past a balanced closer, honoring nesting and quotes. */
function findClosing(input: string, start: number, open: string, close: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let index = start; index < input.length; index += 1) {
    const char = input[index]!;
    if (quote) {
      if (char === "\\" && quote === '"') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "\\") {
      index += 1;
      continue;
    }
    if (char === open) depth += 1;
    else if (char === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

interface ScanState {
  words: ShellToken[];
  redirects: ShellRedirect[];
  current: string;
  started: boolean;
  quoted: boolean;
  dynamic: boolean;
  pendingRedirect: string | null;
  pendingHeredocs: Array<{ delimiter: string; strip: boolean; owner: ShellToken[] }>;
}

export function parseCommand(command: unknown, depth = 0): ParsedCommand {
  const raw = typeof command === "string" ? command : "";
  const segments: ShellSegment[] = [];
  const heredocs: HeredocBlock[] = [];
  const substitutions: ParsedCommand[] = [];

  if (typeof command !== "string" || raw.length === 0 || raw.length > MAX_INPUT_CHARS) {
    return {
      raw,
      segments,
      heredocs,
      substitutions,
      parseFailed: typeof command !== "string" || raw.length > MAX_INPUT_CHARS,
    };
  }

  const state: ScanState = {
    words: [],
    redirects: [],
    current: "",
    started: false,
    quoted: false,
    dynamic: false,
    pendingRedirect: null,
    pendingHeredocs: [],
  };
  let parseFailed = false;

  const endWord = (): void => {
    if (!state.started) return;
    const token: ShellToken = state.dynamic
      ? { text: state.current, quoted: state.quoted, dynamic: true }
      : { text: state.current, quoted: state.quoted };
    if (state.pendingRedirect) {
      state.redirects.push({ op: state.pendingRedirect, target: token.text });
      state.pendingRedirect = null;
    } else {
      state.words.push(token);
    }
    state.current = "";
    state.started = false;
    state.quoted = false;
    state.dynamic = false;
  };

  const endSegment = (operator?: string): void => {
    endWord();
    if (state.words.length > 0 || state.redirects.length > 0) {
      segments.push({
        words: state.words,
        redirects: state.redirects,
        ...(operator ? { followedBy: operator } : {}),
      });
    }
    state.words = [];
    state.redirects = [];
  };

  const appendSubstitution = (body: string): void => {
    if (depth >= MAX_SUBSTITUTION_DEPTH) {
      parseFailed = true;
      return;
    }
    const parsed = parseCommand(body, depth + 1);
    if (parsed.parseFailed) parseFailed = true;
    substitutions.push(parsed);
  };

  let index = 0;
  while (index < raw.length) {
    const char = raw[index]!;

    // ---- quoting -------------------------------------------------------
    if (char === "'") {
      const close = raw.indexOf("'", index + 1);
      if (close === -1) {
        parseFailed = true;
        state.started = true;
        state.quoted = true;
        state.current += raw.slice(index + 1);
        break;
      }
      state.started = true;
      state.quoted = true;
      state.current += raw.slice(index + 1, close);
      index = close + 1;
      continue;
    }

    if (char === '"') {
      let cursor = index + 1;
      let body = "";
      let closed = false;
      while (cursor < raw.length) {
        const inner = raw[cursor]!;
        if (inner === "\\" && cursor + 1 < raw.length) {
          body += raw[cursor + 1];
          cursor += 2;
          continue;
        }
        if (inner === '"') {
          closed = true;
          cursor += 1;
          break;
        }
        // Substitutions stay live inside double quotes.
        if (inner === "$" && raw[cursor + 1] === "(") {
          const close = findClosing(raw, cursor + 1, "(", ")");
          if (close !== -1) {
            appendSubstitution(raw.slice(cursor + 2, close));
            state.dynamic = true;
            body += raw.slice(cursor, close + 1);
            cursor = close + 1;
            continue;
          }
        }
        body += inner;
        cursor += 1;
      }
      if (!closed) parseFailed = true;
      state.started = true;
      state.quoted = true;
      state.current += body;
      index = cursor;
      continue;
    }

    // ---- escapes -------------------------------------------------------
    if (char === "\\") {
      const next = raw[index + 1];
      if (next === undefined) {
        index += 1;
        continue;
      }
      if (next === "\n") {
        // Line continuation joins words across the newline.
        index += 2;
        continue;
      }
      state.started = true;
      state.current += next;
      index += 2;
      continue;
    }

    // ---- command substitution -----------------------------------------
    if (char === "$" && raw[index + 1] === "(") {
      const close = findClosing(raw, index + 1, "(", ")");
      if (close === -1) {
        parseFailed = true;
        index += 1;
        continue;
      }
      appendSubstitution(raw.slice(index + 2, close));
      state.started = true;
      state.dynamic = true;
      state.current += raw.slice(index, close + 1);
      index = close + 1;
      continue;
    }

    if (char === "`") {
      const close = raw.indexOf("`", index + 1);
      if (close === -1) {
        parseFailed = true;
        index += 1;
        continue;
      }
      appendSubstitution(raw.slice(index + 1, close));
      state.started = true;
      state.dynamic = true;
      state.current += raw.slice(index, close + 1);
      index = close + 1;
      continue;
    }

    // ---- heredocs ------------------------------------------------------
    if (char === "<" && raw[index + 1] === "<" && raw[index + 2] !== "<") {
      let cursor = index + 2;
      let strip = false;
      if (raw[cursor] === "-") {
        strip = true;
        cursor += 1;
      }
      while (cursor < raw.length && (raw[cursor] === " " || raw[cursor] === "\t")) cursor += 1;
      let delimiter = "";
      let quoteChar: string | null = null;
      if (raw[cursor] === "'" || raw[cursor] === '"') {
        quoteChar = raw[cursor]!;
        cursor += 1;
      }
      while (cursor < raw.length) {
        const inner = raw[cursor]!;
        if (quoteChar ? inner === quoteChar : /[\s;&|<>()]/.test(inner)) break;
        delimiter += inner;
        cursor += 1;
      }
      if (quoteChar) cursor += 1;
      if (delimiter.length > 0) {
        endWord();
        state.pendingHeredocs.push({ delimiter, strip, owner: state.words });
      }
      index = cursor;
      continue;
    }

    // ---- redirections --------------------------------------------------
    if (isRedirectStart(raw, index)) {
      endWord();
      let cursor = index;
      let op = "";
      while (cursor < raw.length && /[0-9]/.test(raw[cursor]!)) {
        op += raw[cursor];
        cursor += 1;
      }
      while (cursor < raw.length && (raw[cursor] === ">" || raw[cursor] === "<" || raw[cursor] === "&")) {
        op += raw[cursor];
        cursor += 1;
      }
      state.pendingRedirect = op;
      index = cursor;
      continue;
    }

    // ---- control operators --------------------------------------------
    if (isOperatorStart(char)) {
      if (char === "\n" && state.pendingHeredocs.length > 0) {
        // Consume every pending heredoc body before resuming the scan.
        let cursor = index + 1;
        for (const pending of state.pendingHeredocs) {
          const lines: string[] = [];
          let terminated = false;
          while (cursor <= raw.length) {
            const lineEnd = raw.indexOf("\n", cursor);
            const line = raw.slice(cursor, lineEnd === -1 ? raw.length : lineEnd);
            const probe = pending.strip ? line.trimStart() : line;
            cursor = lineEnd === -1 ? raw.length + 1 : lineEnd + 1;
            if (probe.trimEnd() === pending.delimiter) {
              terminated = true;
              break;
            }
            lines.push(line);
            if (lineEnd === -1) break;
          }
          if (!terminated) parseFailed = true;
          heredocs.push({
            delimiter: pending.delimiter,
            body: lines.join("\n"),
            interpreted: receivesInterpretedBody(pending.owner),
          });
        }
        state.pendingHeredocs = [];
        endSegment(";");
        index = Math.min(cursor, raw.length);
        continue;
      }

      let op = char;
      if ((char === "&" || char === "|") && raw[index + 1] === char) op = char + char;
      else if (char === "|" && raw[index + 1] === "&") op = "|&";
      endSegment(op === "\n" ? ";" : op);
      index += op.length;
      continue;
    }

    // ---- grouping ------------------------------------------------------
    if (char === "(" && !state.started) {
      endSegment(";");
      index += 1;
      continue;
    }
    if (char === ")" && !state.started) {
      endSegment(";");
      index += 1;
      continue;
    }

    // ---- whitespace and plain characters -------------------------------
    if (char === " " || char === "\t" || char === "\r") {
      endWord();
      index += 1;
      continue;
    }

    state.started = true;
    state.current += char;
    index += 1;
  }

  endSegment();

  // A heredoc that never reached a newline still carries a body of nothing.
  for (const pending of state.pendingHeredocs) {
    heredocs.push({ delimiter: pending.delimiter, body: "", interpreted: receivesInterpretedBody(pending.owner) });
  }

  return { raw, segments, heredocs, substitutions, parseFailed };
}

/** A heredoc is executed, not consumed, when its receiving command is an interpreter. */
function receivesInterpretedBody(owner: ShellToken[]): boolean {
  for (const word of owner) {
    if (word.text.includes("=") && !word.text.startsWith("-")) continue;
    if (word.text.startsWith("-")) continue;
    return SHELL_INTERPRETERS.has(baseName(word.text));
  }
  return false;
}

export function baseName(value: string): string {
  const cleaned = value.replace(/\\/g, "");
  const slash = cleaned.lastIndexOf("/");
  return slash === -1 ? cleaned : cleaned.slice(slash + 1);
}
