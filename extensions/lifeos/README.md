# extensions/lifeos

Native pi extension for LifeOS tools, guards, secret tagging, stale-file protection, hook-coverage verification, and six native lifecycle planes backed by `LIFEOS/PULSE/Pi/`.

Companion Pulse module: `${LIFEOS_INSTALL}/LIFEOS/PULSE/Pi/` (runtime owner, outside this repo). Its [local documentation](../../docs/PulseModule.md) covers routes, session ingestion, liveness and checks.

## Tools & Commands

| Name | Kind | Purpose |
|---|---|---|
| `Skill` | Tool | Lists compact skill descriptions, searches full metadata with `query`, and loads exact skill names after Pulse `skill-guard` |
| `Agent` | Tool | Dispatches `agents/*.md` subagents via herdr after Pulse `agent-guard` and egress checks |
| `/skill-descriptions` | Command | Toggles skill descriptions in `Skill` globally or per skill (`state/skill-descriptions.json`) |
| `/then-run-repos` | Command | Lists, adds, or removes trusted repos in `LIFEOS/USER/CONFIG/then-run-repos.txt` |
| `/voice [on\|off\|status]`, Alt+V | Command, shortcut | Toggles full-answer speech for the main pi session;  in the footer means on |

## Guards & Lifecycle

| Surface | Event | Behavior |
|---|---|---|
| Secret redaction | `input`, `tool_call`, `tool_result` | Tags secrets matching `HookBridge.ts secret-value-shapes`; restores for tools; fails closed if shapes unavailable |
| Bash guards | `tool_call` | Runs `POST /hooks/pi-pre-tool` (`ShellGuards`), `HookBridge.ts bash-guards`, and `ProcessGuard.hook.ts` on `bash`, `safe_bash`, `monitor_bash`, `bg_run`, `powershell` |
| Envelope read guard | `tool_call` | Runs `POST /hooks/pi-pre-tool` (`EnvelopeRead`) on `read`; refuses poisoned instruction files outside trusted roots |
| Contract probe nudge | `tool_call`, `tool_result` | Runs `POST /hooks/pi-pre-tool` (`ContractProbeNudge`) on first build edit per session and ISA |
| Dash swap | `tool_call` | Applies Pulse `updatedInput` to Write `content` and Edit `edits[].newText` before execution; original Edit `oldText` stays exact |
| Subagent egress | `tool_call`, `tool_execution_end` | Refuses direct `subagent` calls; checks nested briefs and follow-ups via `HookBridge.ts pi-agent-egress` |
| ISA gate | `tool_call`, `tool_result`, `tool_execution_end` | Refuses `edit`/`write` under a governing `ISA.md` until full visible read coverage matches the live digest |
| Stale-file protection | `tool_call`, `tool_result`, `tool_execution_end` | Fingerprints full text reads (<=50 KB, <=2000 lines); blocks `edit`/`write` on external change |
| Model egress | `tool_call`, model registry | Refuses `codemode` if the model guard cannot attach; inspects classifier and image-generation context for raw secrets or tags before model egress |
| Startup greeting | `session_start` | Speaks the configured startup catchphrase on main desktop sessions only (never subagents) |
| Compaction checkpoint | `session_before_compact`, `session_compact`, `session_compact_failed`, `session_before_tree` | Pi owns automatic threshold and overflow; the extension supplies the ISA summary/cut contract, redaction, validation, fallback and Replay row. Configured Qwen4 uses a 10% reserve; other models use Pi's normal reserve. |
| Hook coverage | `bin/pl.ts --doctor` | Verifies every hook in `${LIFEOS_INSTALL}/settings.json` has a native owner or inert entry in `src/hooks-manifest.ts` (0 bridged) |

## Lifecycle Endpoints

Route details and the Pulse `/agents` reader are in the [Pulse Pi module guide](/docs/PulseModule.md). Every LifeOS hook reaches pi natively through two homes: `extensions/lifeos/` (pi) and `LIFEOS/PULSE/Pi/` (Pulse).

| Plane | pi events | Extension module | Pulse route | Failure mode |
|---|---|---|---|---|
| Observers | `session_start`, `session_shutdown`, `tool_execution_start`, `tool_execution_end`, `agent_end`, `agent_settled`, `subagent:stop` | `src/event-bus.ts` | `POST /hooks/pi-events` | Fail open (fire and forget) |
| Context | `session_start`, `before_agent_start`, `context` | `src/context-composer.ts` | `POST /hooks/pi-context` | Degrades to no context |
| Prompt | `before_agent_start` | `src/prompt-plane.ts` | `POST /hooks/pi-prompt` | Fail open (async) |
| Tab naming | `before_agent_start`, `session_info_changed`, `turn_start`, `agent_settled` | `src/herdr-tab-name.ts` | local herdr CLI | Fail open (display-only) |
| Settle gates | `agent_before_settle` | `src/settle-gates.ts` | `POST /hooks/pi-settle` | Fail closed (`ctx.abort()`) |
| Pre-tool guards | `tool_call` | `index.ts`, `src/tool-guards.ts`, `../ProcessGuard.hook.ts` | `POST /hooks/pi-pre-tool` | Pulse guards fail closed; local checks fail open |
| Post-tool observers | `tool_result` | `src/post-tool-plane.ts` | `POST /hooks/pi-post-tool` (NDJSON) | Fail open |

Related Pulse pi routes (loopback only, combined health at `GET /hooks/pi/health`):

- `GET /hooks/pi-richformat/state`, `POST /hooks/pi-richformat/workflow-cards` (`extensions/RichFormat/`)
- `GET /hooks/pi-status/snapshot` (`extensions/PiFooter.ts`)
- `POST /hooks/pi-voice` (`/voice` and Alt+V, existing LifeOS VoiceMode per-session state)

## Registry (`src/hooks-manifest.ts`)

`src/hooks-manifest.ts` maps every hook registered in `${LIFEOS_INSTALL}/settings.json` to its native owner for `bin/pl.ts --doctor` verification:

| Set | Scope | Native owner |
|---|---|---|
| `NATIVE_EVENT_BUS_HOOKS` | Lifecycle observers (`EventLogger`, `VoiceCompletion`, `AgentVoice`, `LastResponseCache`, `MemoryIndexRefresh`, `VigilTaskSummary`, `MemoryHealthGate`, `FreshnessCache`, `ISARenderOnStop`, `SessionEndMaintenance`) | `PULSE/Pi/events.ts` |
| `NATIVE_CONTEXT_HOOKS` | `SessionStart` (`LoadContext`, `Reminders`, `EnvelopeSessionStart`, `StartupGreeting`), `UserPromptSubmit` (`SessionTitle`, `VersionDrift`, `DriftReminder`, `MemoryTurnStart`, `AlgorithmNudge`, `TimeContext`, `VoiceMode`, `ModelDriftGuard`), `SubagentStart` (`SubagentRules`) | `PULSE/Pi/context.ts` |
| `NATIVE_PROMPT_HOOKS` | `UserPromptSubmit` side effects (`PromptProcessing`, `SatisfactionCapture`, `TurnRecord`, `SessionRecap`, `ReviewGrant`); `HerdrTabName` | `PULSE/Pi/prompt.ts`; `HerdrTabName` -> `extensions/lifeos/src/herdr-tab-name.ts` |
| `NATIVE_SETTLE_GATES` | `Stop` blocking gates (`StopGates`, `ForYouGate`) | `PULSE/Pi/settle.ts` |
| `NATIVE_STOP_OBSERVERS` | `Stop` post-settle observers (`BlockerText`, `MicroIntegrity`, `TurnOutcome`, `MemoryReviewFire`, `SessionRecap`, `PromptProcessing`, `PlainLead`, `AskCheck`) | `PULSE/Pi/events.ts` (`turn.settled`) |
| `NATIVE_TOOL_GUARDS` | `PreToolUse` guards (`ProcessGuard`, `ShellGuards`, `ContractProbeNudge`, `EnvelopeRead`, `BashRewrite`, `DashSwap`) | `PULSE/Pi/pre-tool.ts` + `tool_call` |
| `NATIVE_POST_TOOL_HOOKS` | `PostToolUse`, `PostToolUseFailure` (`ClaimProbe`, `PostToolObserver`, `AlgorithmNudge`) | `PULSE/Pi/post-tool.ts` |
| `NATIVE_AGENT_LIFECYCLE_HOOKS` | Subagent lifecycle (`AgentInvocation`) | `PULSE/Pi/agent-invocation.ts` |
| `PI_INERT_HOOKS` | `SettingsWatch.hook.ts`, `herdr-agent-state.sh`, `AccountSwitchNotice.hook.ts` | Deliberately inert in pi; `KittyEnvPersist` is skipped by the install's hook skip list, not this registry |

### Adding a new hook to pi

1. Export a harness-neutral entry point from the hook (keep stdin working for Claude Code).
2. Wire it into the matching `LIFEOS/PULSE/Pi/` plane and add unit tests there.
3. Add its filename to the matching ownership set in `src/hooks-manifest.ts`.
4. Register any edit to shipped `~/.claude/hooks/*` in `${LIFEOS_INSTALL}/LIFEOS/USER/CONFIG/LocalPatches.json`.
5. Restart the LifeOS Pulse service for this host and confirm `bun bin/pl.ts --doctor` passes with 0 bridged hooks.

## Cross-Harness Boundary

| Dependency | Default | Transport |
|---|---|---|
| LifeOS install | `${LIFEOS_INSTALL:-${HOME}/.claude}` | Read-only config/skills + `bun HookBridge.ts <verb>` (zero code imports across repos) |
| Pulse HTTP guards | `${LIFEOS_PULSE_URL:-http://localhost:31337}` | `POST /hooks/skill-guard`, `POST /hooks/agent-guard` |
| Pulse pi planes | `${PULSE_URL:-${LIFEOS_PULSE_URL:-http://127.0.0.1:31337}}` | `GET /hooks/pi/health`, `POST /hooks/pi-{events,context,prompt,settle,pre-tool,post-tool}` (loopback only) |

## Layout

| Path | Role |
|---|---|
| `index.ts` | Extension entrypoint, `Skill`/`Agent` tools, lifecycle hooks, subagent policy |
| `src/agent.ts` | Subagent profile resolution and read-only tool stripping |
| `src/compaction.ts` | LifeOS compaction checkpoint: ISA handover summary, redaction, fallback, and Replay row |
| `src/context-composer.ts` | Context-plane client, context message builder, and hoisting |
| `src/event-bus.ts` | Observer event client, channel detection, and tool/assistant extraction |
| `src/guards.ts` | Pulse HTTP guard client (`skill-guard`, `agent-guard`) |
| `src/herdr-tab-name.ts` | Pi-native herdr tab naming and composed title painting |
| `src/hooks-manifest.ts` | Native hook ownership registry and coverage checks for `pl --doctor` |
| `src/isa-gate.ts` | Governing ISA lookup, read-coverage proof, and admission tracking |
| `src/model-egress.ts` | Shared model registry guard for `codemode` classifier and image generation |
| `src/paths.ts` | `INSTALL`, `AGENT_DIR`, and pi path normalization |
| `src/plugin.ts` | `HookBridge.ts` subprocess runner, `loadSecretShapes`, `bashGuard` |
| `src/post-tool-plane.ts` | Streaming NDJSON client for `/hooks/pi-post-tool` |
| `src/prompt-plane.ts` | Async client for `/hooks/pi-prompt` (including `--no-session` and `channel`) |
| `src/request-probe.ts` | Opt-in request SHA-256 prefix fingerprinting helpers |
| `src/secret-tags.ts` | In-session secret tagging and restoration |
| `src/settle-gates.ts` | Fail-closed client for `/hooks/pi-settle` and last-assistant extraction |
| `src/shell-reads.ts` | Detects full ISA reads inside shell commands |
| `src/shell-writes.ts` | Advisory detection of shell writes inside governed repos |
| `src/sight.ts` | Statusline band formatting helper |
| `src/skill.ts` | Query cards, declared listing, guarded-loader response and frontmatter stripping |
| `src/skill-catalog.ts` | Shared installed skill identity, disable filtering and refresh cache |
| `src/skill-router.ts` | BM25F search ranking and description parser backing pull `Skill(query)` (push router retired) |
| `src/skill-descriptions.ts` | `/skill-descriptions` UI and preference store |
| `src/then-run-repos.ts` | `/then-run-repos` command for viewing and updating `USER/CONFIG/then-run-repos.txt` |
| `src/skill-metadata.ts` | Skill frontmatter metadata parser |
| `src/stale-files.ts` | Read fingerprinting, write guard, and visible read-back verification |
| `src/startup-greeting.ts` | Desktop-only session startup voice greeting |
| `src/tool-guards.ts` | Client for `/hooks/pi-pre-tool` guards |
| `src/voice-config.ts` | Voice ID and catchphrase config loader (`settings.json`) |
| `src/voice-mode.ts` | Session-scoped loopback voice toggle client and action parsing |
| `tools/skill-router-eval.ts` | Local session proxy: observed successful loads against both router modes, no prompt output |
| `tools/` | Corpus routing scripts, probe runners, and opt-in `request-probe-extension.ts` |

## Checks

```sh
# From ~/.pi/agent
bun test extensions/lifeos/test/
bun bin/pl.ts --doctor
bun bin/pl.ts --help
bunx tsc --noEmit --pretty false
```
