import {
  closeSync,
  createWriteStream,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  type BashOperations,
  createBashToolDefinition,
  createLocalBashOperations,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
  Key,
  type KeyId,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  type TuiMouseEvent,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

const TAIL_LINES = 20;
const SCROLL_LINES = 1000;
const TAIL_BYTES = 64 * 1024;
const AUTO_BACKGROUND_SECS = 120;
const WAKE_DEBOUNCE_MS = 1000;
const MAX_WAKES = 10;
const HINT_AFTER_MS = 3000;
const GROUP_HOLD_MS = 2 * 60_000;
const EXIT_WAIT_MINUTES = 30;
const SETTLE_POLL_MS = 250;
const MAX_LISTED_FINISHED = 20;

export const SHELLS_EVENT = "lifeos:shells";
export const SHELLS_OPEN_EVENT = "lifeos:shells:open";
export const SHELLS_QUERY_EVENT = "lifeos:shells:query";

export interface BackgroundJob {
  id: string;
  command: string;
  description?: string;
  log: string;
  started: number;
  controller: AbortController;
  status: "running" | "exited" | "killed" | "failed";
  exitCode?: number | null;
  ended?: number;
  lastLine?: string;
  lastOutput?: number;
  group: number;
  watched: boolean;
}

export interface BgTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
  italic(text: string): string;
}

export const plainBgTheme: BgTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
  italic: (text) => text,
};

export interface ListViewState {
  selected: number;
  showEarlier: boolean;
}

export interface DetailViewState {
  scrollTop: number | null;
}

export type ListEntry =
  { kind: "job"; job: BackgroundJob } | { kind: "earlier"; count: number };

const realPath = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Strips leading cd commands into cwd and returns the first line of a command. */
export function shortCommand(command: string, cwd: string): string {
  const rest = command
    .trim()
    .replace(
      /^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)[ \t]*(?:&&|;|\n)\s*)+/,
      (prefix) => {
        const last = [
          ...prefix.matchAll(/cd\s+("[^"]*"|'[^']*'|\S+)[ \t]*(&&|;|\n)/g),
        ].at(-1);
        if (!last) return prefix;
        const [, quoted, separator] = last;
        const dir = quoted.replace(/^["']|["']$/g, "");
        if (realPath(resolve(cwd, dir)) === realPath(resolve(cwd))) return "";
        return `cd ${isAbsolute(dir) ? `…/${basename(dir)}` : quoted}${separator === ";" ? ";" : " &&"} `;
      },
    );
  return rest.split("\n")[0];
}

/** Strips ANSI sequences and control characters, keeping the latest carriage-return frame. */
export function cleanLine(line: string): string {
  const shown =
    stripTerminalSequences(line)
      .split("\r")
      .filter((part) => part.trim())
      .at(-1) ?? "";
  return shown
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .trimEnd();
}

/** Formats elapsed milliseconds as 45s, 6m 50s, or 1h 20m. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** Returns a single-line summary of a command capped to maxLen characters. */
export function shownCommand(command: string, maxLen = 60): string {
  const single = cleanLine(command.trim().replace(/\s*\r?\n\s*/g, " ; "));
  if (visibleWidth(single) <= maxLen) return single;
  return truncateToWidth(single, maxLen, "…");
}

/** Formats a job status string for UI and tool output. */
export function jobStateLabel(job: BackgroundJob): string {
  if (job.status === "exited") return `exit ${job.exitCode ?? 0}`;
  return job.status;
}

/** Compiles a wake_on regex, supporting a leading (?i) prefix. */
export function wakePattern(source: string): RegExp {
  const insensitive = source.startsWith("(?i)");
  return new RegExp(
    insensitive ? source.slice(4) : source,
    insensitive ? "i" : "",
  );
}

/** Reads the last N lines from the final TAIL_BYTES of a log file. */
export function tailFile(path: string, lines: number): string {
  const items = readLogLines(path, lines);
  return items.length ? items.join("\n") : "(no output)";
}

/** Reads up to maxLines cleaned trailing lines from a log file. */
export function readLogLines(path: string, maxLines = SCROLL_LINES): string[] {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return [];
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return [];
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    let text = buf
      .subarray(0, readSync(fd, buf, 0, buf.length, start))
      .toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      if (nl >= 0) text = text.slice(nl + 1);
    }
    const trimmed = text.replace(/\r?\n$/, "");
    if (!trimmed) return [];
    return trimmed.split("\n").slice(-maxLines).map(cleanLine);
  } finally {
    closeSync(fd);
  }
}

/** Builds the navigable entries for the Background list dialog. */
export function buildListEntries(
  jobs: BackgroundJob[],
  showEarlier: boolean,
): {
  running: BackgroundJob[];
  finished: BackgroundJob[];
  entries: ListEntry[];
} {
  const running = jobs.filter((job) => job.status === "running");
  const finished = jobs
    .filter((job) => job.status !== "running")
    .slice(-MAX_LISTED_FINISHED)
    .reverse();
  const entries: ListEntry[] = running.map((job) => ({ kind: "job", job }));
  if (finished.length > 0) {
    entries.push({ kind: "earlier", count: finished.length });
    if (showEarlier) {
      for (const job of finished) entries.push({ kind: "job", job });
    }
  }
  return { running, finished, entries };
}

function statusColor(job: BackgroundJob): string {
  if (job.status === "running") return "accent";
  if (job.status === "exited" && job.exitCode === 0) return "success";
  return "error";
}

function jobElapsed(job: BackgroundJob, now = Date.now()): string {
  return formatDuration((job.ended ?? now) - job.started);
}

function summary(job: BackgroundJob): string {
  return `${job.id} [${jobStateLabel(job)}, ${jobElapsed(job)}] ${job.command}\n  log: ${job.log}`;
}

/** Renders the Background list dialog with running shells and Earlier in this session. */
export function renderListView(
  jobs: BackgroundJob[],
  state: ListViewState,
  columns: number,
  theme: BgTheme = plainBgTheme,
  now = Date.now(),
): { lines: string[]; rowTargets: number[]; entries: ListEntry[] } {
  const width = Math.max(20, Math.floor(columns));
  const { running, entries } = buildListEntries(jobs, state.showEarlier);
  const selected =
    entries.length > 0
      ? Math.min(Math.max(0, state.selected), entries.length - 1)
      : 0;
  const rule = theme.fg("borderMuted", "─".repeat(width));
  const countLabel = `${running.length} ${running.length === 1 ? "shell" : "shells"}`;
  const lines: string[] = [
    rule,
    `  ${theme.bold(theme.fg("text", "Background"))}`,
    `  ${theme.fg("muted", countLabel)}`,
    "",
  ];
  const rowTargets: number[] = [-1, -1, -1, -1];

  if (entries.length === 0) {
    lines.push(
      `  ${theme.fg("dim", theme.italic("No background shells in this session"))}`,
    );
    rowTargets.push(-1);
  } else {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const isSelected = i === selected;
      if (entry.kind === "earlier") {
        if (running.length > 0) {
          lines.push("");
          rowTargets.push(-1);
        }
        const marker = isSelected ? theme.fg("accent", "❯") : " ";
        const chevron = state.showEarlier ? "▾" : "▸";
        const label = `Earlier in this session (${entry.count})`;
        const text = isSelected
          ? `  ${marker}   ${theme.fg("text", `${chevron} ${label}`)}`
          : `      ${theme.fg("muted", label)}`;
        lines.push(truncateToWidth(text, width));
        rowTargets.push(i);
        continue;
      }

      const job = entry.job;
      const inEarlier = job.status !== "running";
      const prefix = inEarlier
        ? isSelected
          ? `    ${theme.fg("accent", "❯")} ${theme.fg(statusColor(job), "●")} `
          : `      ${theme.fg(statusColor(job), "●")} `
        : isSelected
          ? `  ${theme.fg("accent", "❯")} ${theme.fg(statusColor(job), "●")} `
          : `    ${theme.fg(statusColor(job), "●")} `;
      const statusText = inEarlier
        ? `${jobStateLabel(job)} · ${jobElapsed(job, now)}`
        : "running";
      const suffix = `   ${theme.fg(inEarlier ? "dim" : "muted", statusText)}`;
      const cmdBudget = Math.max(
        8,
        width - visibleWidth(prefix) - visibleWidth(suffix) - 2,
      );
      const rawCmd = cleanLine(
        job.command.trim().replace(/\s*\r?\n\s*/g, " ; "),
      );
      const fitted = truncateToWidth(rawCmd, cmdBudget, "…");
      const cmdPad = " ".repeat(Math.max(0, cmdBudget - visibleWidth(fitted)));
      const styledCmd = isSelected
        ? theme.fg("toolTitle", fitted)
        : theme.fg("text", fitted);
      lines.push(
        truncateToWidth(`${prefix}${styledCmd}${cmdPad}${suffix}`, width),
      );
      rowTargets.push(i);
    }
  }

  const activeEntry = entries[selected];
  const canStop =
    activeEntry?.kind === "job" && activeEntry.job.status === "running";
  const hints = [
    "↑/↓ to navigate",
    canStop ? "x to stop" : "",
    activeEntry?.kind === "earlier"
      ? state.showEarlier
        ? "Enter to collapse"
        : "Enter to expand"
      : "Enter to view",
    "Esc to close",
  ]
    .filter(Boolean)
    .join(" · ");

  lines.push("");
  lines.push(truncateToWidth(`  ${theme.fg("dim", hints)}`, width));
  lines.push(rule);
  rowTargets.push(-1, -1, -1);

  return { lines, rowTargets, entries };
}

/** Wraps command text into at most maxLines lines with a hanging indent. */
function wrapCommandLines(
  command: string,
  firstWidth: number,
  contWidth: number,
  maxLines = 3,
): string[] {
  const flat = cleanLine(command.trim().replace(/\s*\r?\n\s*/g, " ; "));
  if (!flat) return [""];
  const wrapped = wrapTextWithAnsi(
    flat,
    Math.max(8, Math.min(firstWidth, contWidth)),
  );
  if (wrapped.length <= maxLines) return wrapped;
  const kept = wrapped.slice(0, maxLines);
  kept[maxLines - 1] =
    truncateToWidth(kept[maxLines - 1], Math.max(4, contWidth - 1), "") + "…";
  return kept;
}

/** Renders the boxed detail view for a single background shell. */
export function renderDetailView(
  job: BackgroundJob,
  logLines: string[],
  state: DetailViewState,
  columns: number,
  rows: number,
  theme: BgTheme = plainBgTheme,
  now = Date.now(),
): { lines: string[]; maxTop: number; pageHeight: number } {
  const width = Math.max(24, Math.floor(columns));
  const rule = theme.fg("borderMuted", "─".repeat(width));
  const titleText = job.description?.trim()
    ? cleanLine(job.description)
    : shownCommand(job.command, Math.max(16, width - 4));
  const boxOuter = Math.max(10, width - 4);
  const boxInner = Math.max(6, boxOuter - 4);
  const pageHeight = Math.max(
    4,
    Math.min(12, Math.floor(Math.max(12, rows) * 0.45)),
  );
  const maxTop = Math.max(0, logLines.length - pageHeight);
  const top =
    state.scrollTop === null
      ? maxTop
      : Math.min(Math.max(0, state.scrollTop), maxTop);
  const slice = logLines.slice(top, top + pageHeight);

  const labelPad = "  ";
  const cmdIndent = "            ";
  const cmdBudget = Math.max(12, width - cmdIndent.length - 2);
  const cmdLines = wrapCommandLines(job.command, cmdBudget, cmdBudget, 3);

  const lines: string[] = [
    rule,
    truncateToWidth(
      `${labelPad}${theme.bold(theme.fg("text", titleText))}`,
      width,
    ),
    truncateToWidth(
      `${labelPad}${theme.fg("dim", `shell · ${job.id}`)}`,
      width,
    ),
    "",
    truncateToWidth(
      `${labelPad}${theme.fg("muted", "Status:   ")}${theme.fg(statusColor(job), jobStateLabel(job))}`,
      width,
    ),
    truncateToWidth(
      `${labelPad}${theme.fg("muted", "Runtime:  ")}${theme.fg("text", jobElapsed(job, now))}`,
      width,
    ),
    truncateToWidth(
      `${labelPad}${theme.fg("muted", "Command:  ")}${theme.fg("text", cmdLines[0] ?? "")}`,
      width,
    ),
    ...cmdLines
      .slice(1)
      .map((line) =>
        truncateToWidth(`${cmdIndent}${theme.fg("text", line)}`, width),
      ),
    "",
    truncateToWidth(`${labelPad}${theme.fg("muted", "Output")}`, width),
    truncateToWidth(
      `${labelPad}${theme.fg("borderMuted", `╭${"─".repeat(boxOuter - 2)}╮`)}`,
      width,
    ),
  ];

  for (let i = 0; i < pageHeight; i++) {
    const raw = slice[i] ?? "";
    const fitted = truncateToWidth(raw, boxInner, "…");
    const pad = " ".repeat(Math.max(0, boxInner - visibleWidth(fitted)));
    const border = theme.fg("borderMuted", "│");
    lines.push(
      truncateToWidth(
        `${labelPad}${border} ${theme.fg("text", fitted)}${pad} ${border}`,
        width,
      ),
    );
  }

  lines.push(
    truncateToWidth(
      `${labelPad}${theme.fg("borderMuted", `╰${"─".repeat(boxOuter - 2)}╯`)}`,
      width,
    ),
  );

  const countNote =
    logLines.length === 0
      ? "No output yet"
      : maxTop > 0
        ? `Showing lines ${top + 1}-${top + slice.length} of ${logLines.length}`
        : `Showing ${logLines.length} ${logLines.length === 1 ? "line" : "lines"}`;
  lines.push(
    truncateToWidth(`${labelPad}${theme.fg("dim", countNote)}`, width),
  );
  lines.push("");

  const hints = [
    "← to go back",
    job.status === "running" ? "x to stop" : "",
    maxTop > 0 ? "↑/↓ to scroll" : "",
    "Enter/Space to close",
    "Esc to close",
  ]
    .filter(Boolean)
    .join(" · ");
  lines.push(truncateToWidth(`${labelPad}${theme.fg("dim", hints)}`, width));
  lines.push(rule);

  return { lines, maxTop, pageHeight };
}

/** Runs a command through a non-builtin registered bash tool so sandboxes remain active. */
async function throughBash(
  ctx: ExtensionToolContext,
  command: string,
  signal: AbortSignal,
  onData: (d: Buffer) => void,
): Promise<{ exitCode: number | null }> {
  let seen = "";
  let sent = 0;
  let full: string | undefined;
  const pass = (d: Buffer) => {
    sent += d.length;
    if (d.length) onData(d);
  };
  const fromFile = () => {
    if (!full) return;
    let fd: number;
    try {
      fd = openSync(full, "r");
    } catch {
      return;
    }
    try {
      const d = Buffer.alloc(Math.max(0, fstatSync(fd).size - sent));
      pass(d.subarray(0, readSync(fd, d, 0, d.length, sent)));
    } finally {
      closeSync(fd);
    }
  };
  const outcome = await ctx.executeTool(
    "bash",
    { command },
    {
      signal,
      onUpdate: (partial) => {
        full ??= (partial.details as { fullOutputPath?: string } | undefined)
          ?.fullOutputPath;
        if (full) return fromFile();
        const text = partial.content
          .map((c) => (c.type === "text" ? c.text : ""))
          .join("");
        const anchor = seen.slice(-256);
        const found = text.lastIndexOf(anchor);
        const at = text.startsWith(seen)
          ? seen.length
          : found < 0
            ? 0
            : found + anchor.length;
        pass(Buffer.from(text.slice(at)));
        seen = text;
      },
    },
  );
  fromFile();
  if (signal.aborted) throw new Error("killed");
  const text = outcome.result.content
    .map((c) => (c.type === "text" ? c.text : ""))
    .join("");
  const code =
    (outcome.result.structuredContent as { exit_code?: number } | undefined)
      ?.exit_code ?? /Command exited with code (\d+)$/.exec(text)?.[1];
  if (code !== undefined) return { exitCode: Number(code) };
  if (outcome.isError)
    throw new Error(text.trimEnd().split("\n").at(-1) || "bash failed");
  return { exitCode: 0 };
}

class MovedToBackground extends Error {
  constructor(
    readonly job: { id: string; log: string; started: number },
    readonly output: string,
  ) {
    super(`moved to background as ${job.id}`);
  }
}

export default function bgExtension(pi: ExtensionAPI) {
  const jobs = new Map<string, BackgroundJob>();
  let next = 1;
  let turn = 0;
  let triggerWakes = 0;
  let ending = 0;
  let disposed = false;
  let activeCtx: ExtensionContext | undefined;
  let modalOpen = false;
  let redrawModal = () => {};
  let redrawHint = () => {};
  let stopMoveKey = () => {};
  let ticker: ReturnType<typeof setInterval> | undefined;

  const holds = new Map<number, ReturnType<typeof setTimeout>>();
  const hinted = new Map<string, () => void>();

  const running = () =>
    [...jobs.values()].filter((job) => job.status === "running");

  const emitShellCount = () => {
    if (disposed) return;
    pi.events?.emit(SHELLS_EVENT, {
      running: running().length,
      total: jobs.size,
    });
  };

  const exitWaitMs = () => {
    const minutes = (
      pi.getSettings() as { background?: { exitWait?: unknown } }
    ).background?.exitWait;
    if (typeof minutes !== "number" || minutes < 0)
      return EXIT_WAIT_MINUTES * 60_000;
    return minutes === 0 ? Infinity : minutes * 60_000;
  };

  const moveKey = (): KeyId | undefined => {
    const raw = (pi.getSettings() as { background?: { key?: unknown } })
      .background?.key;
    if (raw === false) return undefined;
    if (typeof raw !== "string") return Key.ctrl("b");
    const key = raw.trim().toLowerCase();
    if (!key || key === "off") return undefined;
    return key as KeyId;
  };

  const globals = globalThis as Record<symbol, unknown>;
  const runningCount = () => running().length;
  globals[Symbol.for("pi-background.movable")] = hinted;
  globals[Symbol.for("pi-background.running")] = runningCount;
  globals[Symbol.for("pi-background.moveKey")] = moveKey;

  const syncTicker = () => {
    if (running().length > 0 && modalOpen) {
      ticker ??= setInterval(() => redrawModal(), 1000);
      ticker.unref?.();
    } else if (ticker) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };

  const syncUi = () => {
    if (disposed) return;
    emitShellCount();
    syncTicker();
    redrawModal();
    redrawHint();
  };

  const wake = (
    content: string,
    details: { headline: string; last: string; error: boolean },
    triggerTurn = true,
  ) => {
    if (disposed) return;
    if (triggerTurn) triggerWakes++;
    return pi.sendMessage(
      { customType: "background-job", content, display: true, details },
      { triggerTurn, deliverAs: "steer" },
    );
  };

  const runningInGroup = (job: BackgroundJob) =>
    [...jobs.values()].filter(
      (other) =>
        other !== job &&
        other.group === job.group &&
        other.status === "running" &&
        !other.watched,
    );

  const report = (
    job: BackgroundJob,
    content: string,
    details: { headline: string; last: string; error: boolean },
  ) => {
    const others = job.watched ? [] : runningInGroup(job);
    if (job.status === "killed") {
      if (others.length === 0) {
        const hold = holds.get(job.group);
        if (hold) clearTimeout(hold);
        holds.delete(job.group);
      }
      return wake(content, details, false);
    }
    if (others.length === 0 || details.error) {
      const hold = holds.get(job.group);
      if (hold) clearTimeout(hold);
      holds.delete(job.group);
      return wake(content, details, true);
    }
    wake(content, details, false);
    if (!holds.has(job.group)) {
      const timer = setTimeout(() => {
        holds.delete(job.group);
        const still = runningInGroup(job);
        if (still.length === 0) return;
        const list = still
          .map((other) => `${other.id} (${jobElapsed(other)})`)
          .join(", ");
        wake(`Earlier background jobs have finished; still running: ${list}.`, {
          headline: `${still.length} still running`,
          last: "",
          error: false,
        });
      }, GROUP_HOLD_MS);
      timer.unref?.();
      holds.set(job.group, timer);
    }
  };

  const watcher = (job: BackgroundJob, pattern: RegExp) => {
    let partial = "";
    let pending: string[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wakes = 0;
    const flush = () => {
      timer = undefined;
      if (job.status !== "running") return;
      wakes++;
      const capped =
        wakes === MAX_WAKES
          ? `\n(Reached ${MAX_WAKES} wake-ups; further matches are ignored, use bg_status to check.)`
          : "";
      wake(
        `Background job ${job.id} output matched /${pattern.source}/ (still running):\n${pending.slice(-TAIL_LINES).join("\n")}${capped}`,
        {
          headline: `${job.id} matched /${pattern.source}/`,
          last: pending[pending.length - 1] ?? "",
          error: false,
        },
      );
      pending = [];
    };
    return (data: Buffer) => {
      if (wakes >= MAX_WAKES) return;
      const lines = (partial + data.toString("utf8")).split(/\r?\n|\r/);
      partial = lines.pop() ?? "";
      const hits = lines.filter((line) => pattern.test(line));
      if (hits.length === 0) return;
      pending.push(...hits);
      timer ??= setTimeout(flush, WAKE_DEBOUNCE_MS);
    };
  };

  const startJob = (
    command: string,
    description: string | undefined,
    pattern: RegExp | undefined,
    controller: AbortController,
    run: (onData: (d: Buffer) => void) => Promise<{ exitCode: number | null }>,
    earlier?: { started: number; output: Buffer; lastOutput?: number },
  ) => {
    const id = `bg${next++}`;
    const dir = join(tmpdir(), "pi-bg");
    mkdirSync(dir, { recursive: true });
    const log = join(dir, `${process.pid}-${id}.log`);
    const out = createWriteStream(log);
    const job: BackgroundJob = {
      id,
      command,
      description: description?.trim() || undefined,
      log,
      started: earlier?.started ?? Date.now(),
      controller,
      status: "running",
      group: turn,
      watched: Boolean(pattern),
    };
    jobs.set(id, job);

    const watch = pattern ? watcher(job, pattern) : undefined;
    const onData = (d: Buffer) => {
      out.write(d);
      watch?.(d);
      job.lastOutput = Date.now();
      const last = d
        .toString("utf8")
        .split("\n")
        .map(cleanLine)
        .filter((line) => line.trim())
        .at(-1)
        ?.trim();
      if (last) job.lastLine = last;
    };
    if (earlier?.output.length) {
      onData(earlier.output);
      job.lastOutput = earlier.lastOutput;
    }

    run(onData)
      .then(({ exitCode }) => {
        job.status = "exited";
        job.exitCode = exitCode;
      })
      .catch((err: Error) => {
        job.status = controller.signal.aborted ? "killed" : "failed";
        out.write(`\n[bg] ${err.message}\n`);
      })
      .finally(() => {
        job.ended = Date.now();
        syncUi();
        ending++;
        out.end(() => {
          ending--;
          if (disposed || (job.status === "killed" && !jobs.has(id))) return;
          report(
            job,
            `Background job finished: ${summary(job)}\nLast lines:\n${tailFile(log, TAIL_LINES)}`,
            {
              headline: `${id} ${job.status === "exited" ? `exited ${job.exitCode}` : job.status} · ${jobElapsed(job)}`,
              last: tailFile(log, 1),
              error: job.status !== "exited" || job.exitCode !== 0,
            },
          );
        });
      });

    syncUi();
    return job;
  };

  const handoff = (
    local: BashOperations,
    toolCallId: string,
  ): BashOperations => ({
    exec(command, cwd, options) {
      if (
        options.timeout !== undefined &&
        !(Number.isFinite(options.timeout) && options.timeout > 0)
      ) {
        return Promise.reject(
          new Error("Invalid timeout: must be a finite number of seconds"),
        );
      }
      const started = Date.now();
      const controller = new AbortController();
      const forward = () => controller.abort();
      if (options.signal?.aborted) controller.abort();
      options.signal?.addEventListener("abort", forward, { once: true });
      let earlier = Buffer.alloc(0);
      let lastOutput: number | undefined;
      let sink = (d: Buffer) => {
        earlier = Buffer.concat([earlier, d]).subarray(-TAIL_BYTES);
        lastOutput = Date.now();
        options.onData(d);
      };
      const env = { ...(options.env ?? process.env), PYTHONUNBUFFERED: "1" };
      const after = Math.min(
        options.timeout ?? AUTO_BACKGROUND_SECS,
        AUTO_BACKGROUND_SECS,
      );
      const execPromise = local.exec(command, cwd, {
        onData: (d) => sink(d),
        signal: controller.signal,
        env,
      });
      return new Promise((resolvePromise, rejectPromise) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let hint: ReturnType<typeof setTimeout> | undefined;
        const settle = () => {
          if (timer) clearTimeout(timer);
          if (hint) clearTimeout(hint);
          options.signal?.removeEventListener("abort", forward);
          if (hinted.delete(toolCallId)) redrawHint();
        };
        const move = () => {
          settle();
          const output = earlier;
          const job = startJob(
            command,
            undefined,
            undefined,
            controller,
            (onData) => {
              sink = onData;
              return execPromise;
            },
            { started, output, lastOutput },
          );
          rejectPromise(new MovedToBackground(job, output.toString("utf8")));
        };
        timer = setTimeout(move, after * 1000);
        hint = setTimeout(() => {
          if (!moveKey()) return;
          hinted.set(toolCallId, move);
          redrawHint();
        }, HINT_AFTER_MS);
        execPromise.then(resolvePromise, rejectPromise).finally(settle);
      });
    },
  });

  const branch = (theme: BgTheme, text: string) => ({
    invalidate() {},
    render(width: number) {
      const lines = text.split("\n");
      return lines.map((line, i) =>
        truncateToWidth(
          theme.fg("dim", (i === 0 ? "    └ " : "      ") + cleanLine(line)),
          Math.max(1, width),
          "",
        ),
      );
    },
  });

  const row = (theme: BgTheme, text: string, context: any, full = text) => ({
    invalidate() {},
    render(width: number) {
      const color = context.isError
        ? "error"
        : context.executionStarted
          ? context.isPartial
            ? "accent"
            : "success"
          : undefined;
      const mark = color ? theme.fg(color, "● ") : "  ";
      const paint = (line: string) => theme.fg(color ? "toolTitle" : "dim", line);
      const prefix = `  ${mark}`;
      if (!context.expanded)
        return [truncateToWidth(prefix + paint(text), Math.max(1, width), "")];
      return wrapTextWithAnsi(full, Math.max(1, width - 4)).map(
        (line, i) =>
          truncateToWidth(
            (i === 0 ? prefix : "    ") + paint(line),
            Math.max(1, width),
            "",
          ),
      );
    },
  });

  const note = (theme: BgTheme, result: any, expanded: boolean) => {
    const text =
      result.content?.map((c: { text?: string }) => c.text ?? "").join("\n") ??
      "";
    const short = text.split("\n")[0].split(";")[0];
    return branch(theme, expanded ? text : short);
  };

  pi.registerMessageRenderer(
    "background-job",
    (message, { expanded }, theme) => {
      const details = message.details as
        { headline?: string; last?: string; error?: boolean } | undefined;
      const headline = details?.headline ?? "background job";
      const color = details?.error ? "error" : "success";
      const body = expanded
        ? typeof message.content === "string"
          ? message.content
          : ""
        : details?.last
          ? cleanLine(details.last)
          : "";
      return {
        invalidate() {},
        render(width: number) {
          const header = truncateToWidth(
            "  " + theme.fg(color, "● ") + theme.fg("toolTitle", headline),
            Math.max(1, width),
            "",
          );
          if (!body) return [header];
          return [
            header,
            ...body
              .split("\n")
              .slice(0, expanded ? 40 : 1)
              .map((line, i) =>
                truncateToWidth(
                  theme.fg(
                    "dim",
                    (i === 0 ? "    └ " : "      ") + cleanLine(line),
                  ),
                  Math.max(1, width),
                  "",
                ),
              ),
          ];
        },
      };
    },
  );

  const findJob = (rawId: string): BackgroundJob => {
    const normalized = rawId
      .trim()
      .toLowerCase()
      .replace(/^(\d+)$/, "bg$1");
    const job = jobs.get(normalized);
    if (!job)
      throw new Error(
        `No background job ${rawId}; have ${[...jobs.keys()].join(", ") || "none"}`,
      );
    return job;
  };

  const openModal = async (args: string, ctx: ExtensionContext) => {
    if (!ctx.hasUI || modalOpen) return;
    const trimmed = args.trim();
    const killMatch = /^kill(?:\s+(.+))?$/i.exec(trimmed);
    if (killMatch) {
      const idArg = killMatch[1]?.trim();
      if (!idArg) return ctx.ui.notify("Usage: /bg kill <id>", "info");
      const target = jobs.get(idArg.toLowerCase().replace(/^(\d+)$/, "bg$1"));
      if (!target) {
        return ctx.ui.notify(
          `No background job ${idArg}; have ${[...jobs.keys()].join(", ") || "none"}`,
          "warning",
        );
      }
      if (target.status !== "running")
        return ctx.ui.notify(`${target.id} already ${target.status}`, "info");
      target.controller.abort();
      syncUi();
      return ctx.ui.notify(`Stopping ${target.id}`, "info");
    }
    if (jobs.size === 0)
      return ctx.ui.notify("No background shells in this session", "info");

    let currentJob: BackgroundJob | undefined;
    if (trimmed) {
      currentJob = jobs.get(trimmed.toLowerCase().replace(/^(\d+)$/, "bg$1"));
      if (!currentJob) {
        return ctx.ui.notify(
          `No background job ${trimmed}; have ${[...jobs.keys()].join(", ") || "none"}`,
          "warning",
        );
      }
    }

    modalOpen = true;
    const listState: ListViewState = {
      selected: 0,
      showEarlier: running().length === 0,
    };
    syncTicker();

    try {
      while (true) {
        if (!currentJob) {
          const picked = await ctx.ui.custom<BackgroundJob | "close">(
            (tui, theme, _kb, done) => {
              redrawModal = () => tui.requestRender();
              let lastRowTargets: number[] = [];
              let lastEntries: ListEntry[] = [];
              const moveSelection = (delta: number) => {
                if (lastEntries.length === 0) return;
                listState.selected = Math.max(
                  0,
                  Math.min(lastEntries.length - 1, listState.selected + delta),
                );
                tui.requestRender();
              };
              const activate = (entryIndex: number) => {
                const entry = lastEntries[entryIndex];
                if (!entry) return;
                if (entry.kind === "earlier") {
                  listState.showEarlier = !listState.showEarlier;
                  tui.requestRender();
                  return;
                }
                done(entry.job);
              };
              return {
                invalidate() {},
                handleInput(data: string) {
                  if (
                    matchesKey(data, Key.escape) ||
                    matchesKey(data, Key.ctrl("c")) ||
                    data === "q"
                  ) {
                    return done("close");
                  }
                  if (matchesKey(data, Key.up) || data === "k")
                    return moveSelection(-1);
                  if (matchesKey(data, Key.down) || data === "j")
                    return moveSelection(1);
                  if (matchesKey(data, Key.enter) || data === " ")
                    return activate(listState.selected);
                  if (matchesKey(data, Key.right)) {
                    const entry = lastEntries[listState.selected];
                    if (entry?.kind === "earlier" && !listState.showEarlier) {
                      listState.showEarlier = true;
                      return tui.requestRender();
                    }
                    if (entry?.kind === "job") return done(entry.job);
                  }
                  if (matchesKey(data, Key.left)) {
                    const entry = lastEntries[listState.selected];
                    if (entry?.kind === "earlier" && listState.showEarlier) {
                      listState.showEarlier = false;
                      return tui.requestRender();
                    }
                  }
                  if (data === "x") {
                    const entry = lastEntries[listState.selected];
                    if (
                      entry?.kind === "job" &&
                      entry.job.status === "running"
                    ) {
                      entry.job.controller.abort();
                      syncUi();
                    }
                    return tui.requestRender();
                  }
                },
                handleMouse(event: TuiMouseEvent) {
                  if (event.type === "wheel" && event.wheelDelta) {
                    moveSelection(event.wheelDelta);
                    return { handled: true };
                  }
                  if (event.type === "click" && event.button === "left") {
                    const target = lastRowTargets[event.y];
                    if (target !== undefined && target >= 0) {
                      listState.selected = target;
                      activate(target);
                      return { handled: true };
                    }
                  }
                  return undefined;
                },
                render(width: number) {
                  const view = renderListView(
                    [...jobs.values()],
                    listState,
                    width,
                    theme as unknown as BgTheme,
                  );
                  lastRowTargets = view.rowTargets;
                  lastEntries = view.entries;
                  if (
                    lastEntries.length > 0 &&
                    listState.selected >= lastEntries.length
                  ) {
                    listState.selected = lastEntries.length - 1;
                  }
                  return view.lines;
                },
              };
            },
          );
          if (picked === "close" || !picked) return;
          currentJob = picked;
        }

        const shown = currentJob;
        const detailState: DetailViewState = { scrollTop: null };
        const action = await ctx.ui.custom<"back" | "close">(
          (tui, theme, _kb, done) => {
            redrawModal = () => tui.requestRender();
            let lastMaxTop = 0;
            let lastPageHeight = 8;
            const scrollBy = (delta: number) => {
              const base =
                detailState.scrollTop === null
                  ? lastMaxTop
                  : detailState.scrollTop;
              const nextTop = Math.max(0, Math.min(lastMaxTop, base + delta));
              detailState.scrollTop = nextTop >= lastMaxTop ? null : nextTop;
              tui.requestRender();
            };
            return {
              invalidate() {},
              handleInput(data: string) {
                if (
                  matchesKey(data, Key.escape) ||
                  matchesKey(data, Key.ctrl("c")) ||
                  matchesKey(data, Key.enter) ||
                  data === " " ||
                  data === "q"
                ) {
                  return done("close");
                }
                if (
                  matchesKey(data, Key.left) ||
                  matchesKey(data, Key.backspace)
                ) {
                  return done("back");
                }
                if (data === "x") {
                  if (shown.status === "running") {
                    shown.controller.abort();
                    syncUi();
                  }
                  return tui.requestRender();
                }
                if (matchesKey(data, Key.up)) return scrollBy(-1);
                if (matchesKey(data, Key.down)) return scrollBy(1);
                if (matchesKey(data, Key.pageUp))
                  return scrollBy(-lastPageHeight);
                if (matchesKey(data, Key.pageDown))
                  return scrollBy(lastPageHeight);
                if (matchesKey(data, Key.home)) {
                  detailState.scrollTop = lastMaxTop > 0 ? 0 : null;
                  return tui.requestRender();
                }
                if (matchesKey(data, Key.end)) {
                  detailState.scrollTop = null;
                  return tui.requestRender();
                }
              },
              handleMouse(event: TuiMouseEvent) {
                if (event.type === "wheel" && event.wheelDelta) {
                  scrollBy(event.wheelDelta);
                  return { handled: true };
                }
                return undefined;
              },
              render(width: number) {
                const logLines = readLogLines(shown.log, SCROLL_LINES);
                const rows =
                  (tui as { terminal?: { rows?: number } }).terminal?.rows ??
                  24;
                const view = renderDetailView(
                  shown,
                  logLines,
                  detailState,
                  width,
                  rows,
                  theme as unknown as BgTheme,
                );
                lastMaxTop = view.maxTop;
                lastPageHeight = view.pageHeight;
                return view.lines;
              },
            };
          },
        );

        if (action !== "back") return;
        currentJob = undefined;
      }
    } finally {
      modalOpen = false;
      redrawModal = () => {};
      syncTicker();
    }
  };

  let wrapped = false;
  let foreignBash = false;

  pi.on("turn_start", () => {
    turn++;
  });

  pi.on("session_start", async (_event, ctx) => {
    activeCtx = ctx;
    if (!wrapped) {
      foreignBash = !pi
        .getAllTools()
        .find((tool) => tool.name === "bash")
        ?.sourceInfo.path.startsWith("builtin:");
      if (!foreignBash) {
        wrapped = true;
        const pisBash = createBashToolDefinition(process.cwd());
        pi.registerTool({
          ...pisBash,
          promptGuidelines: [
            ...(pisBash.promptGuidelines ?? []),
            `A bash command still running after ${AUTO_BACKGROUND_SECS} seconds, or after its timeout if shorter, moves to the background automatically as a bg job instead of blocking the turn. Start commands expected to run longer than 30 seconds directly with bg_run.`,
          ],
          async execute(toolCallId, params, signal, onUpdate, toolCtx) {
            const { shellPath, shellCommandPrefix } = pi.getSettings();
            const bash = createBashToolDefinition(toolCtx.cwd, {
              commandPrefix: shellCommandPrefix,
              operations: handoff(
                createLocalBashOperations({ shellPath }),
                toolCallId,
              ),
            });
            try {
              return await bash.execute(
                toolCallId,
                params,
                signal,
                onUpdate,
                toolCtx,
              );
            } catch (err) {
              if (!(err instanceof MovedToBackground)) throw err;
              const { id, log, started } = err.job;
              const soFar =
                err.output
                  .trimEnd()
                  .split("\n")
                  .slice(-TAIL_LINES)
                  .join("\n") || "(no output)";
              const text = `Still running after ${formatDuration(Date.now() - started)}, so it moved to the background as ${id}. You will be notified when it exits; check it with bg_status or stop it with bg_kill.\nOutput so far:\n${soFar}\nlog: ${log}`;
              return { content: [{ type: "text", text }], details: undefined };
            }
          },
        });
      }
    }

    if (ctx.mode === "tui") {
      ctx.ui.setWidget("bg-handoff-hint", (tui, theme) => {
        redrawHint = () => tui.requestRender();
        return {
          invalidate() {},
          render(width: number) {
            const key = moveKey();
            if (
              !key ||
              hinted.size === 0 ||
              modalOpen ||
              globals[Symbol.for("pi-polish.showsMoveHint")]
            )
              return [];
            return [
              truncateToWidth(
                theme.fg("dim", `  ${key} to run in background`),
                width,
              ),
            ];
          },
        };
      });
      stopMoveKey();
      stopMoveKey = ctx.ui.onTerminalInput((data) => {
        const key = moveKey();
        if (!key || hinted.size === 0 || !matchesKey(data, key))
          return undefined;
        for (const move of [...hinted.values()]) move();
        return { consume: true };
      });
    }

    for (const entry of ctx.sessionManager.getBranch()) {
      const msg = entry.type === "message" ? (entry.message as any) : undefined;
      const n = Number(
        /^bg(\d+)$/.exec(
          msg?.role === "toolResult" && msg.toolName === "bg_run"
            ? String(msg.details?.id)
            : "",
        )?.[1],
      );
      if (n >= next) next = n + 1;
    }

    emitShellCount();
  });

  pi.events?.on(SHELLS_QUERY_EVENT, () => emitShellCount());
  pi.events?.on(SHELLS_OPEN_EVENT, () => {
    if (activeCtx) void openModal("", activeCtx);
  });

  pi.registerTool({
    name: "bg_run",
    label: "Background",
    description:
      "Start a shell command in the background and return immediately with a job id. Output goes to a log file. " +
      "When the command exits you automatically receive a message with its exit code and the last log lines, so do not poll or sleep waiting for it.",
    promptSnippet:
      "Run long shell commands (downloads, builds, long test suites) in the background",
    promptGuidelines: [
      "Use bg_run instead of bash for commands likely to take more than 30 seconds: downloads, builds, compiles, full test suites, training runs, servers, or long scripts.",
      "Provide a concise description when starting a background job so the Background viewer shows a clear title.",
      "After bg_run, continue independent work or end the turn; completion arrives automatically, so never sleep or poll waiting for it.",
      "Pass wake_on only when you must act on a specific output line before exit, such as a server becoming ready.",
      "Do not redirect bg_run output to a file (> file, 2>&1, nohup); bg_run already captures all output to its log.",
    ],
    executionMode: "sequential",
    renderShell: "self",
    renderCall: (args: any, theme, context) => {
      const command = String(args?.command ?? "");
      const short = shortCommand(command, args?.cwd ?? process.cwd()).replace(
        /^(\w+=("[^"]*"|'[^']*'|\S*)\s+)+/,
        "",
      );
      const label = args?.description
        ? `${args.description} ($ ${short})`
        : `$ ${short}`;
      return row(
        theme as unknown as BgTheme,
        `Background ${label}`,
        context,
        `Background $ ${command.trim()}`,
      );
    },
    renderResult: (result, { expanded }, theme) =>
      note(theme as unknown as BgTheme, result, expanded),
    parameters: Type.Object({
      command: Type.String({ description: "Shell command to run" }),
      description: Type.Optional(
        Type.String({
          description:
            "Short human-readable title shown in the background viewer",
        }),
      ),
      cwd: Type.Optional(
        Type.String({
          description: "Working directory (defaults to the session cwd)",
        }),
      ),
      wake_on: Type.Optional(
        Type.String({
          description: `Regex to wake you while running when a line matches (capped at ${MAX_WAKES} wake-ups).`,
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const pattern = params.wake_on ? wakePattern(params.wake_on) : undefined;
      const controller = new AbortController();
      const { shellPath, shellCommandPrefix } = pi.getSettings();
      const ops = createLocalBashOperations({ shellPath });
      const command = `export PYTHONUNBUFFERED=1; ${params.command}`;
      const { id, log } = startJob(
        params.command,
        params.description,
        pattern,
        controller,
        (onData) =>
          foreignBash
            ? throughBash(
                ctx,
                params.cwd
                  ? `cd '${params.cwd.replace(/'/g, `'\\''`)}' && ${command}`
                  : command,
                controller.signal,
                onData,
              )
            : ops.exec(
                shellCommandPrefix
                  ? `${shellCommandPrefix}\n${command}`
                  : command,
                params.cwd ?? ctx.cwd,
                {
                  onData,
                  signal: controller.signal,
                },
              ),
      );
      return {
        content: [
          {
            type: "text",
            text: `Started ${id}; log: ${log}. You will be notified when it exits.`,
          },
        ],
        details: { id, log },
      };
    },
  });

  pi.registerTool({
    name: "bg_status",
    label: "Background status",
    description:
      "List background jobs, or show one job's state and the tail of its log.",
    renderShell: "self",
    renderCall: (args: any, theme, context) =>
      row(
        theme as unknown as BgTheme,
        `Background status ${args?.id ?? "(all)"}`,
        context,
      ),
    renderResult: (result, { expanded }, theme) =>
      note(theme as unknown as BgTheme, result, expanded),
    parameters: Type.Object({
      id: Type.Optional(
        Type.String({
          description: "Job id such as bg1; omit to list all jobs",
        }),
      ),
      lines: Type.Optional(
        Type.Number({
          description: `Log lines to show (default ${TAIL_LINES})`,
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      if (!params.id) {
        const text =
          [...jobs.values()].map(summary).join("\n") || "No background jobs.";
        return { content: [{ type: "text", text }], details: {} };
      }
      const job = findJob(params.id);
      return {
        content: [
          {
            type: "text",
            text: `${summary(job)}\n${tailFile(job.log, params.lines ?? TAIL_LINES)}`,
          },
        ],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "bg_kill",
    label: "Background kill",
    description: "Stop a running background job and its child processes.",
    renderShell: "self",
    renderCall: (args: any, theme, context) =>
      row(
        theme as unknown as BgTheme,
        `Background kill ${args?.id ?? ""}`,
        context,
      ),
    renderResult: (result, { expanded }, theme) =>
      note(theme as unknown as BgTheme, result, expanded),
    parameters: Type.Object({
      id: Type.String({ description: "Job id such as bg1" }),
    }),
    async execute(_toolCallId, params) {
      const job = findJob(params.id);
      if (job.status !== "running") {
        return {
          content: [{ type: "text", text: `${job.id} already ${job.status}` }],
          details: {},
        };
      }
      job.controller.abort();
      syncUi();
      return {
        content: [{ type: "text", text: `Stopping ${job.id}` }],
        details: {},
      };
    },
  });

  pi.registerCommand("bg", {
    description: "Show or stop background shells",
    getArgumentCompletions: (prefix) => {
      const lower = prefix.trimStart().toLowerCase();
      if (lower.startsWith("kill ")) {
        const rest = lower.slice(5).trim();
        const matching = running().filter((job) => job.id.startsWith(rest));
        return matching.length
          ? matching.map((job) => ({
              value: `kill ${job.id}`,
              label: `kill ${job.id}`,
              description: shownCommand(job.command, 40),
            }))
          : null;
      }
      const matching = [...jobs.values()].filter((job) =>
        job.id.startsWith(lower.trim()),
      );
      const items = matching.map((job) => ({
        value: job.id,
        label: job.id,
        description: `${shownCommand(job.command, 40)} · ${jobStateLabel(job)}`,
      }));
      if ("kill".startsWith(lower.trim()) && running().length > 0) {
        items.push({
          value: "kill ",
          label: "kill <id>",
          description: "Stop a running background shell",
        });
      }
      return items.length ? items : null;
    },
    handler: openModal,
  });

  pi.on("input", async (event, ctx) => {
    const id = event.text.trim().match(/^\/(bg\d+)$/i)?.[1];
    if (!id || !jobs.has(id.toLowerCase())) return { action: "continue" };
    await openModal(id, ctx);
    return { action: "handled" };
  });

  pi.on("agent_before_settle", async (_event, ctx) => {
    if (
      ctx.mode !== "print" &&
      ctx.mode !== "json" &&
      !(ctx.mode === "rpc" && process.env.PI_BACKGROUND_SETTLE_WAIT === "1")
    ) {
      return;
    }
    const seen = triggerWakes;
    const until = Date.now() + exitWaitMs();
    while (
      (running().some((job) => !job.watched) || ending > 0) &&
      triggerWakes === seen &&
      Date.now() < until
    ) {
      await new Promise((resolvePromise) =>
        setTimeout(resolvePromise, SETTLE_POLL_MS),
      );
    }
  });

  pi.on("session_shutdown", () => {
    disposed = true;
    activeCtx = undefined;
    if (ticker) {
      clearInterval(ticker);
      ticker = undefined;
    }
    stopMoveKey();
    stopMoveKey = () => {};
    for (const timer of holds.values()) clearTimeout(timer);
    holds.clear();
    for (const job of jobs.values()) {
      if (job.status === "running") job.controller.abort();
    }
    jobs.clear();
    hinted.clear();
    if (globals[Symbol.for("pi-background.movable")] === hinted)
      delete globals[Symbol.for("pi-background.movable")];
    if (globals[Symbol.for("pi-background.running")] === runningCount)
      delete globals[Symbol.for("pi-background.running")];
    if (globals[Symbol.for("pi-background.moveKey")] === moveKey)
      delete globals[Symbol.for("pi-background.moveKey")];
  });
}
