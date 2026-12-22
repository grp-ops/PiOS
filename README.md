# piOS

Run [LifeOS](https://github.com/danielmiessler/LifeOS) inside the [pi](https://pi.dev) coding agent harness.

piOS is a Pi package addon and PoC for existing upstream LifeOS installs (`~/.claude`). It loads your LifeOS Constitution, identity, skills, safety guards, and subagents. Includes RichFormat visuals, and status footer in `pi` while leaving your `~/.claude` files untouched.

## Install

```sh
pi install git:github.com/grp-ops/piOS
bun bin/pios.ts --doctor
```

Trial for one session without changing `settings.json`:

```sh
pi -e ./
```

## Prerequisites

- [pi](https://pi.dev) (`pi`)
- [Bun](https://bun.sh) (`bun`)
- Existing upstream [LifeOS](https://github.com/danielmiessler/LifeOS) install (`~/.claude`, v10.0.311.1 or newer)

## How does it work?

- `piOS` reads `~/.claude` read only and stores its own runtime state under `${PI_CODING_AGENT_DIR:-~/.pi/agent}/state/pios/`.
- The LifeOS lifecycle adapter runs inside the `pi` process with no extra listening port.
- It reuses upstream Pulse `/hooks/skill-guard`, `/hooks/agent-guard`, and shipped `HookBridge.ts` verbs (`version`, `band-state`, `agents-line`, `workflow-card`).
- When upstream LifeOS ships native `/hooks/pi/health` with matching guard capabilities, `piOS` delegates to upstream Pulse automatically.
- Optional tools (`herdr`, local models, voice, GPU meters) activate only when installed and configured on your machine.

## Architecture

| Component | Path | What it does |
|---|---|---|
| LifeOS Pi Adapter | [`src/adapter/`](src/adapter/index.ts) | Runs all 11 Pi lifecycle and UI routes plus 4 local guard checks inside `pi`, built as plain `Request -> Response` handlers for upstream Pulse adoption |
| LifeOS Extension | [`extensions/lifeos/`](extensions/lifeos/README.md) | `Skill` and `Agent` tools, secret redaction, ISA read gate, stale file guard, compaction, and `/voice` toggle |
| RichFormat | [`extensions/RichFormat/`](extensions/RichFormat/README.md) | Draws `flow` diagrams, charts, diffs, tables, and LifeOS answer marks in the terminal |
| Terminal Surfaces | `extensions/PiFooter.ts`, `Chrome.ts`, `Bg.ts` | Status footer, running indicator, and `/bg` background shell jobs |
| Safety Guards | [`extensions/cell/`](extensions/cell/README.md), `ProcessGuard.hook.ts`, `ContextLinks.ts` | Destructive command confirmation, secret cloaking, process matching guard, and `@` file imports |
| Utilities | [`extensions/ask/`](extensions/ask/README.md), [`extensions/web-access/`](extensions/web-access/README.md), [`extensions/subagents/`](extensions/subagents/index.ts), [`packages/pi-polish/`](packages/pi-polish/README.md) | Interactive `ask` dialog, public web fetch and search, portable subagents, and compact tool rows |
| Doctor CLI | [`bin/pios.ts`](bin/pios.ts) | Checks upstream LifeOS compatibility, adapter health, and guards |
| Leak Scanner | [`scripts/leak-scan.ts`](scripts/leak-scan.ts) | Scans tracked files and git history for hardcoded home paths, private hosts, and personal configs |

## Checks

```sh
bun run links
bun run doctor
bun run typecheck
bun test
bun run leak-scan
```

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
