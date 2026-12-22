import {
  AssistantMessageComponent,
  CustomEditor,
  type ExtensionAPI,
  type ExtensionContext,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Markdown, MouseRegion, Spacer, Text } from "@earendil-works/pi-tui";

const PROMPT = "❯";
const REPLY = "●";
const LEADING_ESCAPES = /^((?:\x1b\[[0-9;]*m|\x1b\][^\x07]*\x07)*)( {2,})/;
// Message markers sit two columns in, level with the tool rows.
const MESSAGE_INDENT = 2;
const MESSAGE_PAD = MESSAGE_INDENT + 2;
const OSC133_START = "\x1b]133;A\x07";
const OSC133_END = "\x1b]133;B\x07\x1b]133;C\x07";
const PATCHED = Symbol.for("pi-lifeos-chrome.patched");
const PRISTINE = Symbol.for("pi-lifeos-chrome.pristine");
const EDITOR_PRISTINE = Symbol.for("pi-lifeos-chrome.editor.pristine");
// The footer band draws this turn summary; Chrome only publishes it.
export const TURN_SUMMARY = Symbol.for("pi-lifeos.turnSummary");

export interface ChromeTheme {
  fg(color: "accent" | "dim" | "muted" | "text", text: string): string;
}

const PHASES: Record<string, string> = {
  bash: "Running",
  read: "Reading",
  edit: "Editing",
  write: "Writing",
  grep: "Searching",
  find: "Searching",
  ls: "Listing",
  tool_search: "Searching tools",
  bg_run: "Starting background shell",
  bg_status: "Checking background shell",
  bg_kill: "Stopping background shell",
  Skill: "Loading skill",
  Agent: "Running agent",
  subagent: "Running subagent",
  subagent_message: "Messaging subagent",
  web_search: "Searching the web",
  websearch: "Searching the web",
  web_fetch: "Fetching page",
  webfetch: "Fetching page",
  ask: "Waiting for your answer",
  ask_user_question: "Waiting for your answer",
  questionnaire: "Waiting for your answer",
};

/** Inserts a leading marker into a rendered line's left gutter, at the given column. */
export function markFirstLine(line: string, marker: string, indent = 0): string {
  return line.replace(LEADING_ESCAPES, (whole, esc: string, gap: string) =>
    gap.length >= indent + 2 ? `${esc}${gap.slice(0, indent)}${marker} ${gap.slice(indent + 2)}` : whole,
  );
}

/** Formats token counts compactly for the live working status line. */
export function formatTokens(count: number): string {
  const n = Math.max(0, Math.round(count));
  return n < 1000 ? `${n}` : `${(n / 1000).toFixed(1)}k`;
}

/** Formats elapsed seconds as 12s or 2m 5s. */
export function formatElapsed(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000));
  return secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`;
}

/** Returns the human-readable working phase label for a tool name. */
export function toolPhase(name: string): string {
  if (Object.hasOwn(PHASES, name)) return PHASES[name];
  if (name.startsWith("mcp__")) return "Calling";
  return `Running ${name}`;
}

/** Publishes the finished turn's summary for the footer band to draw, or clears it. */
export function publishTurnSummary(line: string | undefined): void {
  if (line) (globalThis as any)[TURN_SUMMARY] = line;
  else delete (globalThis as any)[TURN_SUMMARY];
}

/** The published turn summary, or null when no turn has finished. */
export function readTurnSummary(): string | null {
  const value = (globalThis as any)[TURN_SUMMARY];
  return typeof value === "string" && value.trim() ? value : null;
}

/** Renders the active working message using only theme colour tokens. */
export function formatWorkingMessage(
  theme: ChromeTheme,
  phase: string,
  elapsedMs: number,
  tokens: number,
): string {
  const stats = `(${formatElapsed(elapsedMs)} · ↓ ${formatTokens(tokens)} tokens)`;
  return `${theme.fg("accent", `${phase}…`)} ${theme.fg("dim", stats)}`;
}

/** Wraps a prototype method, re-wrapping its pristine version on every load. */
function patchOnce(
  proto: Record<string, any> | undefined,
  method: string,
  wrap: (original: (...args: any[]) => any) => (...args: any[]) => any,
) {
  if (!proto || typeof proto[method] !== "function") return;
  const current: any = proto[method];
  const original: any = current[PATCHED] ? current[PRISTINE] : current;
  if (typeof original !== "function") return;
  const replacement: any = wrap(original);
  replacement[PATCHED] = true;
  replacement[PRISTINE] = original;
  proto[method] = replacement;
}

export default function chromeExtension(pi: ExtensionAPI) {
  try {
    patchOnce(AssistantMessageComponent.prototype as Record<string, any>, "updateContent", (original) =>
      function (this: any, message: any, ...rest: any[]) {
        this.outputPad = Math.max(this.outputPad ?? 1, MESSAGE_PAD);
        original.call(this, message, ...rest);
        const children: any[] = this.hideThinkingBlock ? (this.contentContainer?.children ?? []) : [];
        children.forEach((child, i) => {
          if (!(child instanceof MouseRegion) || !((child as any).child instanceof Text)) return;
          const spacer = [children[i + 1], children[i - 1]].find((c) => c instanceof Spacer);
          for (const row of [child, spacer]) if (row) row.render = () => [];
        });
        for (const child of this.contentContainer?.children ?? []) {
          if (!(child instanceof Markdown) || (child as any).defaultTextStyle !== undefined || (child as any)[PATCHED]) {
            continue;
          }
          const render = child.render.bind(child);
          child.render = (width: number) => {
            const lines = [...render(width)];
            const first = lines.findIndex((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim());
            if (first >= 0) lines[first] = markFirstLine(lines[first], REPLY, MESSAGE_INDENT);
            return lines;
          };
          (child as any)[PATCHED] = true;
        }
      },
    );

    patchOnce(UserMessageComponent.prototype as Record<string, any>, "rebuild", (original) =>
      function (this: any) {
        this.outputPad = Math.max(this.outputPad ?? 1, MESSAGE_PAD);
        return original.call(this);
      },
    );

    patchOnce(UserMessageComponent.prototype as Record<string, any>, "render", (original) =>
      function (this: any, width: number) {
        const lines: string[] = original.call(this, width);
        if (lines.length < 3) return lines;
        const strip = (line: string) => line.replace(OSC133_START, "").replace(OSC133_END, "");
        const body = lines.slice(1, -1).map(strip);
        body[0] = OSC133_START + markFirstLine(body[0], `\x1b[2m${PROMPT}\x1b[22m`, MESSAGE_INDENT);
        body[body.length - 1] = body[body.length - 1] + OSC133_END;
        return body;
      },
    );
  } catch (err) {
    console.error(`[Chrome] could not patch message components: ${(err as Error).message}`);
  }

  let started = 0;
  let tokens = 0;
  let streamed = 0;
  let phase = "Thinking";
  let timer: ReturnType<typeof setInterval> | undefined;
  let redrawTurn = () => {};

  const showTurn = (line: string | undefined) => {
    publishTurnSummary(line);
    redrawTurn();
  };

  const showWorking = (ctx: ExtensionContext) => {
    const theme = ctx.ui.theme as unknown as ChromeTheme;
    const totalTokens = tokens + Math.round(streamed / 4);
    ctx.ui.setWorkingMessage(formatWorkingMessage(theme, phase, Date.now() - started, totalTokens));
  };

  pi.on("agent_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    showTurn(undefined);
    started = Date.now();
    tokens = 0;
    streamed = 0;
    phase = "Thinking";
    showWorking(ctx);
    if (timer) clearInterval(timer);
    timer = setInterval(() => showWorking(ctx), 1000);
    timer.unref?.();
  });

  pi.on("message_update", (event, ctx) => {
    if (!ctx.hasUI || event.message.role !== "assistant") return;
    const parts = (event.message as any).content ?? [];
    const last = parts[parts.length - 1];
    phase = last?.type === "text" ? "Responding" : last?.type === "toolCall" ? "Preparing tool call" : "Thinking";
    streamed = parts.reduce(
      (sum: number, part: any) => sum + (part.text?.length ?? part.thinking?.length ?? 0),
      0,
    );
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    tokens += (event.message as any).usage?.output ?? 0;
    streamed = 0;
  });

  pi.on("tool_execution_start", (event, ctx) => {
    if (!ctx.hasUI) return;
    phase = toolPhase(event.toolName);
    showWorking(ctx);
  });

  pi.on("tool_execution_end", () => {
    phase = "Thinking";
  });

  pi.on("agent_end", (_event, ctx) => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    if (!ctx.hasUI) return;
    ctx.ui.setWorkingMessage();
    const took = formatElapsed(Date.now() - started);
    const done = new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    showTurn(`Worked for ${took} · done ${done}`);
  });

  pi.on("session_tree", () => {
    showTurn(undefined);
  });

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    publishTurnSummary(undefined);
    ctx.ui.setWidget("pi-chrome-turn", undefined);
    redrawTurn = () => (ctx.ui as { requestRender?: () => void }).requestRender?.();
    const current = ctx.ui.getEditorComponent();
    const previous = current && EDITOR_PRISTINE in current ? (current as any)[EDITOR_PRISTINE] : current;
    const factory = ((tui, editorTheme, keybindings) => {
      // Draws the working status in the editor's top border.
      const editor: any =
        previous?.(tui, editorTheme, keybindings) ??
        new CustomEditor(tui, editorTheme, keybindings, { paddingX: 2, embedWorkingStatus: true });
      const render = editor.render.bind(editor);
      editor.render = (width: number) => {
        editor.paddingX = 2;
        const lines: string[] = render(width);
        if (lines.length > 1) lines[1] = markFirstLine(lines[1], ctx.ui.theme.fg("accent", PROMPT));
        return lines;
      };
      return editor;
    }) as NonNullable<typeof current> & { [EDITOR_PRISTINE]?: typeof current };
    factory[EDITOR_PRISTINE] = previous;
    ctx.ui.setEditorComponent(factory);
  });

  pi.on("session_shutdown", () => {
    publishTurnSummary(undefined);
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  });
}
