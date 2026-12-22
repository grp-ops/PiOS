import type {
  Theme,
  KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  Input,
  Text,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type TUI,
} from "@earendil-works/pi-tui";

export interface Question {
  question: string;
  header?: string;
  options?: { label: string; description?: string; recommended?: boolean }[];
  multiSelect?: boolean;
}
export interface Answer {
  selected: string[];
  custom: string | null;
}
export const safeText = (text: string) =>
  text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");

/** Event-driven, theme-aware question card. All state belongs to one invocation. */
export class AskDialog {
  private input = new Input();
  private cursor = 0;
  private selected = new Set<number>();
  private custom: string | null = null;
  private editing: boolean;
  private scroll = 0;
  private follow = false;
  private focus = false;
  private closed = false;
  private warning = "";
  private viewport = 10;
  private options;

  constructor(
    private question: Question,
    private tui: TUI,
    private theme: Theme,
    private keys: KeybindingsManager,
    private done: (answer: Answer | null) => void,
  ) {
    this.options = question.options ?? [];
    this.editing = this.options.length === 0;
    this.follow = this.editing;
    this.input.onSubmit = (value) => {
      const text = value.trim();
      if (!text) {
        this.warning = "Please enter an answer, or Esc to go back.";
        this.redraw();
        return;
      }
      if (text.length > 8000) {
        this.warning = "Please keep your answer under 8000 characters.";
        this.redraw();
        return;
      }
      this.custom = text;
      if (!question.multiSelect || !this.options.length)
        this.finish({ selected: [], custom: text });
      else {
        this.editing = false;
        this.input.focused = false;
        this.cursor = this.options.length + 1;
        this.warning = "";
        this.follow = true;
        this.redraw();
      }
    };
  }

  get focused() {
    return this.focus;
  }
  set focused(value: boolean) {
    this.focus = value;
    this.input.focused = value && this.editing;
  }
  invalidate() {
    this.input.invalidate();
  }
  private redraw() {
    this.invalidate();
    this.tui.requestRender();
  }
  private finish(answer: Answer | null) {
    if (this.closed) return;
    this.closed = true;
    this.done(answer);
  }
  cancel() {
    this.finish(null);
  }
  private submit() {
    if (!this.selected.size && !this.custom) {
      this.warning = "Select at least one option or write your own answer.";
      this.redraw();
      return;
    }
    this.finish({
      selected: this.options
        .filter((_, i) => this.selected.has(i))
        .map((o) => o.label),
      custom: this.custom,
    });
  }
  private activate() {
    this.warning = "";
    if (this.cursor === this.options.length) {
      this.editing = true;
      this.input.setValue(this.custom ?? "");
      this.input.focused = this.focus;
    } else if (this.cursor > this.options.length) this.submit();
    else if (this.question.multiSelect) {
      if (this.selected.has(this.cursor)) this.selected.delete(this.cursor);
      else this.selected.add(this.cursor);
    } else
      this.finish({
        selected: [this.options[this.cursor].label],
        custom: null,
      });
    this.follow = true;
    this.redraw();
  }

  handleInput(data: string) {
    if (this.closed) return;
    if (matchesKey(data, "ctrl+c")) {
      this.cancel();
      return;
    }
    if (
      this.keys.matches(data, "tui.select.pageUp") ||
      this.keys.matches(data, "tui.select.pageDown")
    ) {
      this.scroll += this.keys.matches(data, "tui.select.pageUp")
        ? -this.viewport
        : this.viewport;
      this.follow = false;
      this.redraw();
      return;
    }
    if (this.editing) {
      if (matchesKey(data, "escape")) {
        if (!this.options.length) this.cancel();
        else {
          this.editing = false;
          this.input.focused = false;
          this.warning = "";
          this.follow = true;
          this.redraw();
        }
      } else {
        this.input.handleInput(data);
        this.follow = true;
        this.redraw();
      }
      return;
    }
    if (this.keys.matches(data, "tui.select.cancel")) {
      this.cancel();
      return;
    }
    if (
      this.question.multiSelect &&
      this.cursor === this.options.length &&
      this.custom &&
      matchesKey(data, "space")
    ) {
      this.custom = null;
      this.redraw();
      return;
    }
    const last = this.options.length + (this.question.multiSelect ? 1 : 0);
    if (
      this.keys.matches(data, "tui.select.up") ||
      this.keys.matches(data, "tui.select.down")
    ) {
      this.cursor = Math.max(
        0,
        Math.min(
          last,
          this.cursor + (this.keys.matches(data, "tui.select.up") ? -1 : 1),
        ),
      );
      this.follow = true;
      this.redraw();
      return;
    }
    if (/^[1-9]$/.test(data) && Number(data) <= this.options.length + 1) {
      this.cursor = Number(data) - 1;
      this.activate();
      return;
    }
    if (this.question.multiSelect && matchesKey(data, "ctrl+s")) {
      this.submit();
      return;
    }
    if (
      this.keys.matches(data, "tui.select.confirm") ||
      (this.question.multiSelect && matchesKey(data, "space"))
    )
      this.activate();
  }

  render(width: number): string[] {
    if (width < 6) return [truncateToWidth("Ask", width, "")];
    const inner = width - 4;
    const body: string[] = [];
    const add = (text: string) =>
      body.push(...new Text(text, 0, 0).render(inner));
    add(
      this.theme.fg("text", this.theme.bold(safeText(this.question.question))),
    );
    add("");
    let target = 0;
    for (let i = 0; i < this.options.length; i++) {
      if (this.cursor === i) target = body.length;
      const option = this.options[i];
      const marker = this.question.multiSelect
        ? this.selected.has(i)
          ? "[✓]"
          : "[ ]"
        : this.cursor === i
          ? "❯"
          : " ";
      add(
        this.theme.fg(
          this.cursor === i && !this.editing ? "accent" : "text",
          `${marker} ${i + 1}. ${safeText(option.label)}${option.recommended ? " (recommended)" : ""}`,
        ),
      );
      if (option.description)
        add(this.theme.fg("muted", `    ${safeText(option.description)}`));
    }
    if (this.options.length) {
      if (this.cursor === this.options.length) target = body.length;
      add(
        this.theme.fg(
          this.cursor === this.options.length ? "accent" : "muted",
          `${this.cursor === this.options.length ? "❯" : " "} ${this.options.length + 1}. Other${this.custom ? ": " + safeText(this.custom) : " - type your own answer"}`,
        ),
      );
      if (this.question.multiSelect) {
        if (this.cursor > this.options.length) target = body.length;
        add(
          this.theme.fg(
            this.cursor > this.options.length ? "accent" : "success",
            `${this.cursor > this.options.length ? "❯" : " "} Submit answers (${this.selected.size + (this.custom ? 1 : 0)})`,
          ),
        );
      }
    }
    if (this.editing) {
      add(this.theme.fg("accent", "Your answer:"));
      target = body.length;
      body.push(...this.input.render(inner));
    }
    // Bound the card by terminal height, scroll its body, keep controls visible.
    this.viewport = Math.max(1, Math.floor(this.tui.terminal.rows * 0.7) - 7);
    if (this.follow) {
      if (target < this.scroll) this.scroll = target;
      if (target >= this.scroll + this.viewport)
        this.scroll = target - this.viewport + 1;
    }
    this.scroll = Math.max(
      0,
      Math.min(this.scroll, Math.max(0, body.length - this.viewport)),
    );
    const end = Math.min(body.length, this.scroll + this.viewport);
    const footer = this.editing
      ? "Enter submit · Esc back · Ctrl+C cancel"
      : this.question.multiSelect
        ? "Space/Enter toggle · Ctrl+S submit · Esc cancel"
        : "↑↓ / 1-9 choose · Enter confirm · Esc cancel";
    const rows = [
      this.theme.fg(
        "accent",
        this.theme.bold(
          `Question${this.question.header ? " · " + safeText(this.question.header) : ""}`,
        ),
      ),
      ...body.slice(this.scroll, end),
      this.theme.fg("warning", this.warning),
      this.theme.fg("dim", footer),
      this.theme.fg(
        "dim",
        body.length > this.viewport
          ? `PgUp/PgDn scroll · ${this.scroll + 1}-${end}/${body.length}`
          : "Answer is returned to pi. No automatic default.",
      ),
    ];
    const border = (text: string) => this.theme.fg("borderAccent", text);
    return [
      border("╭" + "─".repeat(width - 2) + "╮"),
      ...rows.map((row) => {
        const fitted = truncateToWidth(row, inner, "…");
        return (
          border("│") +
          this.theme.bg(
            "customMessageBg",
            " " +
              fitted +
              " ".repeat(Math.max(0, inner - visibleWidth(fitted))) +
              " ",
          ) +
          border("│")
        );
      }),
      border("╰" + "─".repeat(width - 2) + "╯"),
    ];
  }
}
