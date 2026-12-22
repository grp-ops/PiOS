# RichFormat (pi extension)

Native pi port of LifeOS RichFormat terminal rendering using `pi.registerMarkdownTransformer`.

## What it draws

- `flow` fenced diagrams (painted box-and-arrow chains)
- `bar`, `spark`, `tree`, and `timeline` fenced charts
- `diff` fenced unified diffs with line numbers and colours
- Styled rounded tables, coloured bullets, callout bars, and Nerd Font glyphs
- `VERIFY:` `✓` / `✗` chips, answer-state pill row, LifeOS `◆` rule, `🤖 AGENTS:` line, and `🗣️` closer enrichment
- `workflow` fenced run cards (prefetched from Pulse loopback when available)

## Boundaries

- Zero code imports from `~/.claude`. Pure renderer modules live locally under `src/renderer/` (synced from LifeOS RichFormat's pure TypeScript modules).
- Synchronous, fail-open `registerMarkdownTransformer` for `{ messageTypes: ["assistant"] }`.
- Live `band`, `agents`, and `workflow` cards refresh asynchronously over loopback HTTP from `PULSE/Pi/richformat.ts` (`http://127.0.0.1:31337/hooks/pi-richformat/*`).
- Prompt instructions (`src/prompt.ts`) are injected only in interactive terminal sessions (`ctx.hasUI && !isSubagentRun()`).
- `/richformat` toggles rendering; `/richformat on` and `/richformat off` set it explicitly; `/richformat status` reports the current state. `PI_RICHFORMAT=0` starts disabled. The toggle changes subsequent rendering, not already cached transcript rows.
