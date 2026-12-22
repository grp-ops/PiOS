# Ask

Interactive questions for Pi. `ask` accepts a question, optional header and answer options, descriptions, a recommended option, multi-select and an Other text field. Omit options for free-text answers.

| Interface | Purpose |
|---|---|
| `ask` | Active model tool. |
| `ask_user_question` | Registered legacy alias, not active by default. |
| `/ask-demo single\|multi\|text` | Preview the dialog without a model call. |

Source: [`index.ts`](index.ts) and [`dialog.ts`](dialog.ts). Run `bun test extensions/ask/tests` from the repository root.
