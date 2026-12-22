# Cell

Cell keeps [Pi](https://github.com/badlogic/pi-mono) from running certain destructive tool calls without a decision. It blocks unrecoverable operations, asks you before recoverable ones, catches repeated tool-call loops, and screens tool output for secrets and prompt injection.

```text
rg -n 'rm -rf' src/     allowed: searches for text
rm -rf ./build         asks you first; blocks without a UI
rm -rf /etc            blocked
```

Pi discovers this extension from the agent directory; no separate package install is required. To load it explicitly during local development:

```sh
pi -e ./index.ts
```

## Usage

- Cell checks shell commands and file mutations before they execute. Subagents inherit the policy and block requests that would require confirmation.
- Use `/cloak-status` to reload `<agent-dir>/cloak.json` and see whether its path-scoped masking rules loaded. A missing config does not disable built-in secret redaction.
- Logs to `<agent-dir>/memory/security/cell-log.jsonl` for blocked or confirmed calls and screened results. Allowed calls produce no decision record; the log rotates at 10 MiB and retains up to 30 archives.

## Settings

| Setting | Purpose |
| --- | --- |
| `PI_AGENT_DIR` | Override the agent root used for configuration and audit state. |
| `LIFE_DIR` | Legacy fallback for the agent root when `PI_AGENT_DIR` is unset. |
| `LIFEOS_V1_DIR` | Override the source root used when classifying trusted control-plane reads. |
| `<agent-dir>/cloak.json` | Optional path-scoped masking rules, reloaded on session start or with `/cloak-status`. |

## Security

Cell parses command structure before deciding whether to allow, block, or request confirmation. If it cannot parse a command, it blocks it. Subagents share the same policy with screened commands that request confirmation being blocked by default. Cell redacts recognized secrets in tool results and screens untrusted text before it reaches the model. This is an in-process policy boundary.

For the current rule list and configuration, see [`index.ts`](index.ts) and [`lib/`](lib/). The local [extensions map](../../docs/extensions.md) describes its place in Pi.

Run the Cell tests from the repository root:

```bash
bun test extensions/cell/tests extensions/cell/lib
```
