import { basename, dirname } from "node:path";

/** LifeOS hook lifecycle events checked for native coverage on pi. */
export const SUPPORTED_EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "SessionStart",
  "SessionEnd",
  "Stop",
  "PreCompact",
  "PostCompact",
  "ConfigChange",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
  "PermissionRequest",
  "Notification",
] as const;

const SUPPORTED_EVENT_SET: ReadonlySet<string> = new Set(SUPPORTED_EVENTS);

/** Async observers handled natively through pi's event bus and Pulse /hooks/pi-events. */
export const NATIVE_EVENT_BUS_HOOKS: ReadonlySet<string> = new Set([
  "EventLogger.hook.ts",
  "VoiceCompletion.hook.ts",
  "AgentVoice.hook.ts",
  "LastResponseCache.hook.ts",
  "MemoryIndexRefresh.hook.ts",
  "VigilTaskSummary.hook.ts",
  "MemoryHealthGate.hook.ts",
  "FreshnessCache.ts",
  "ISARenderOnStop.hook.ts",
  "SessionEndMaintenance.hook.ts",
]);

/** Phase 2 context hooks handled natively through pi's before_agent_start composer and Pulse /hooks/pi-context. */
export const NATIVE_CONTEXT_HOOKS: Readonly<Record<string, ReadonlySet<string>>> = {
  SessionStart: new Set(["LoadContext.hook.ts", "Reminders.hook.ts", "EnvelopeSessionStart.hook.ts", "StartupGreeting.hook.ts"]),
  UserPromptSubmit: new Set([
    "SessionTitle.hook.ts",
    "VersionDrift.hook.ts",
    "DriftReminder.hook.ts",
    "MemoryTurnStart.hook.ts",
    "AlgorithmNudge.hook.ts",
    "TimeContext.hook.ts",
    "VoiceMode.hook.ts",
    "ModelDriftGuard.hook.ts",
  ]),
  SubagentStart: new Set(["SubagentRules.hook.ts"]),
};

/** UserPromptSubmit side-effect hooks owned by Pulse `/hooks/pi-prompt` (ISC-27); HerdrTabName is pi-native tab naming, kept here for hook coverage. */
export const NATIVE_PROMPT_HOOKS: ReadonlySet<string> = new Set([
  "PromptProcessing.hook.ts",
  "SatisfactionCapture.hook.ts",
  "TurnRecord.hook.ts",
  "HerdrTabName.hook.ts",
  "SessionRecap.hook.ts",
  "ReviewGrant.hook.ts",
]);

/** Phase 4 post-tool hooks owned by Pulse `/hooks/pi-post-tool`. */
export const NATIVE_POST_TOOL_HOOKS: ReadonlySet<string> = new Set([
  "ClaimProbe.hook.ts",
  "PostToolObserver.hook.ts",
  "AlgorithmNudge.hook.ts",
]);

/** Pi's nested subagent launch and real stop event own AgentInvocation telemetry. */
export const NATIVE_AGENT_LIFECYCLE_HOOKS: ReadonlySet<string> = new Set(["AgentInvocation.hook.ts"]);

/** PreToolUse guards owned by the native pi planes: ProcessGuard plus the install's three. */
export const NATIVE_TOOL_GUARDS: ReadonlySet<string> = new Set([
  "ProcessGuard.hook.ts",
  "ShellGuards.hook.ts",
  "ContractProbeNudge.hook.ts",
  "EnvelopeRead.hook.ts",
  "BashRewrite.hook.ts",
  "DashSwap.hook.ts",
]);

/** Phase 3 gates dispatched by pi's native agent_before_settle boundary. */
export const NATIVE_SETTLE_GATES: ReadonlySet<string> = new Set([
  "StopGates.hook.ts",
  "ForYouGate.hook.ts",
]);

/** Stop observers run in-process by Pulse on turn.settled from structured pi messages. */
export const NATIVE_STOP_OBSERVERS: ReadonlySet<string> = new Set([
  "BlockerText.hook.ts",
  "MicroIntegrity.hook.ts",
  "TurnOutcome.hook.ts",
  "MemoryReviewFire.hook.ts",
  "SessionRecap.hook.ts",
  "PromptProcessing.hook.ts",
  "PlainLead.hook.ts",
  "AskCheck.hook.ts",
]);

function matchesScript(command: string, scripts: ReadonlySet<string>): boolean {
  for (const script of scripts) {
    const escaped = script.replaceAll(".", "\\.");
    if (new RegExp(`(?:^|/)${escaped}(?=$|[\\s"'])`).test(command)) return true;
  }
  return false;
}

function isMigratedHook(event: string, command: string): boolean {
  if (matchesScript(command, NATIVE_EVENT_BUS_HOOKS)) return true;
  if ((event === "PreToolUse" || event === "PostToolUse") &&
      matchesScript(command, NATIVE_AGENT_LIFECYCLE_HOOKS)) return true;
  if (event === "PreToolUse" && matchesScript(command, NATIVE_TOOL_GUARDS)) return true;
  if ((event === "PostToolUse" || event === "PostToolUseFailure") &&
      matchesScript(command, NATIVE_POST_TOOL_HOOKS)) return true;
  if (event === "Stop" && matchesScript(command, NATIVE_SETTLE_GATES)) return true;
  if (event === "Stop" && matchesScript(command, NATIVE_STOP_OBSERVERS)) return true;
  if (event === "Notification" && matchesScript(command, new Set(["BlockerText.hook.ts"]))) return true;
  if (event === "UserPromptSubmit" && matchesScript(command, NATIVE_PROMPT_HOOKS)) return true;
  const eventSet = NATIVE_CONTEXT_HOOKS[event];
  return eventSet ? matchesScript(command, eventSet) : false;
}

type HookEntry = {
  type?: string;
  command?: string;
  async?: boolean;
  timeout?: number;
  piToolTiming?: boolean;
};
type HookGroup = { matcher?: string; hooks?: HookEntry[] };

export type SkipListResponse = {
  source?: unknown;
  flags?: unknown;
  postToolMembers?: Record<string, readonly string[]>;
};

/** The install's command hooks as the hook runner's manifest, minus the Claude-maintenance hooks in `skip`. */
export function hookManifest(
  settings: { hooks?: Record<string, HookGroup[]> },
  home: string,
  skip: RegExp,
  postToolMembers?: Record<string, readonly string[]>,
) {
  const hooks: Record<string, HookGroup[]> = {};
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    if (!SUPPORTED_EVENT_SET.has(event)) continue;
    const kept: HookGroup[] = [];
    for (const group of groups) {
      const entries = (group.hooks ?? [])
        .filter(
          (h) =>
            h.type === "command" &&
            typeof h.command === "string" &&
            !skip.test(h.command) &&
            !isPiInertHook(h.command) &&
            !isMigratedHook(event, h.command) &&
            !(
              event === "PostToolUse" &&
              /(?:^|\/)FormatOnWrite\.hook\.ts(?=$|[\s"'])/.test(h.command)
            ),
        )
        .map((h) => {
          const out: HookEntry = {
            type: "command",
            command: h.command!.replaceAll("$HOME", home),
          };
          if (h.async) out.async = true;
          if (h.timeout) out.timeout = h.timeout;
          if ((event === "PostToolUse" || event === "PostToolUseFailure") &&
              /(?:^|\/)EventLogger\.hook\.ts(?=$|[\s"'])/.test(h.command!)) out.piToolTiming = true;
          return out;
        });
      if (entries.length)
        kept.push({
          ...(group.matcher ? { matcher: group.matcher } : {}),
          hooks: entries,
        });
    }
    if (event === "PostToolUse" && postToolMembers) {
      const directPath = (command: string | undefined) => {
        if (!command) return undefined;
        const exact = command.match(/^"([^"\n]+)"$|^([^\s"']+)$/)?.slice(1).find(Boolean);
        if (exact) return exact;
        const pathWord = command.trim().split(/\s+/).find((word) => /[./]/.test(word) && !/^-/.test(word));
        return pathWord?.replace(/^['"]|['"]$/g, "");
      };
      const owners = new Set((settings.hooks?.PostToolUse ?? []).filter((g) => !g.matcher || g.matcher === "*")
        .flatMap((g) => g.hooks ?? []).map((h) => directPath(h.command))
        .filter((path): path is string => !!path && basename(path) === "PostToolObserver.hook.ts").map(dirname));
      for (const group of kept) {
        const members = group.matcher ? postToolMembers[group.matcher] : undefined;
        if (!Array.isArray(members)) continue;
        group.hooks = group.hooks?.filter((hook) => {
          const path = directPath(hook.command);
          return !path || !owners.has(dirname(path)) || !members.some((member) => basename(path) === `${member}.hook.ts`);
        });
      }
    }
    const populated = kept.filter((group) => group.hooks?.length);
    if (populated.length) hooks[event] = populated;
  }
  return {
    piHookManifest: 1,
    enabled: true,
    loadUserSettings: false,
    extraFiles: [],
    startupSummary: "compact",
    hooks: {},
    lifeosHooks: hooks,
  };
}

/** Hooks pi must never run: inert, or duplicating a native pi integration (ISC-31). */
export const PI_INERT_HOOKS: Readonly<Record<string, string>> = {
  "SettingsWatch.hook.ts": "emits watchPaths for Claude's FileChanged, which pi has no event for",
  "herdr-agent-state.sh": "reports the pane as herdr:claude, duplicating pi's own herdr:pi integration",
  "AccountSwitchNotice.hook.ts": "Claude SubRouter multi-account routing hint; does not apply to pi",
};

/** The basename a settings hook command runs, with quoting and arguments stripped. */
export function hookBasename(command: string): string {
  const first = command.trim().split(/\s+/).find((word) => /[./]/.test(word) && !/^-/.test(word)) ?? command;
  return basename(first.replace(/^['"]|['"]$/g, ""));
}

function isPiInertHook(command: string): boolean {
  return Object.keys(PI_INERT_HOOKS).some((script) => hookBasename(command) === script);
}

/** Every native owner basename across the migration sets. */
export function nativeOwners(): ReadonlySet<string> {
  return new Set([
    ...NATIVE_EVENT_BUS_HOOKS,
    ...NATIVE_POST_TOOL_HOOKS,
    ...NATIVE_TOOL_GUARDS,
    ...NATIVE_SETTLE_GATES,
    ...NATIVE_STOP_OBSERVERS,
    ...NATIVE_AGENT_LIFECYCLE_HOOKS,
    ...NATIVE_PROMPT_HOOKS,
    ...Object.values(NATIVE_CONTEXT_HOOKS).flatMap((set) => [...set]),
  ]);
}

/** Every hook either runs somewhere under pi or is deliberately inert: anything else is a problem. */
export function hookCoverageProblems(
  settings: { hooks?: Record<string, HookGroup[]> },
  manifest: { lifeosHooks?: Record<string, HookGroup[]> },
  skip: RegExp,
  postToolMembers: Record<string, readonly string[]> = {},
): string[] {
  const bridged = new Set<string>();
  for (const [event, groups] of Object.entries(manifest.lifeosHooks ?? {}))
    for (const group of groups)
      for (const hook of group.hooks ?? [])
        bridged.add(`${event}::${basename(hook.command ?? "")}`);
  const dispatcherLive = NATIVE_POST_TOOL_HOOKS.has("PostToolObserver.hook.ts") ||
    [...bridged].some((key) => key.includes("PostToolObserver"));
  const native = nativeOwners();
  const problems: string[] = [];
  for (const [event, groups] of Object.entries(manifest.lifeosHooks ?? {}))
    for (const group of groups)
      for (const hook of group.hooks ?? [])
        if (isPiInertHook(hook.command ?? ""))
          problems.push(`inert-but-bridged ${event}::${hookBasename(hook.command ?? "")}`);
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    if (!SUPPORTED_EVENT_SET.has(event)) continue;
    for (const group of groups)
      for (const hook of group.hooks ?? []) {
        const command = hook.command ?? "";
        if (hook.type !== "command" || !command) continue;
        if (skip.test(command)) continue;
        const base = hookBasename(command);
        if (/(?:^|\/)FormatOnWrite\.hook\.ts(?=$|[\s"'])/.test(command)) continue;
        if (isPiInertHook(command)) continue;
        if (bridged.has(`${event}::${basename(command)}`) || native.has(base)) continue;
        const stem = base.replace(/\.hook\.ts$|\.ts$|\.sh$/, "");
        if (event === "PostToolUse" && dispatcherLive && group.matcher &&
          (postToolMembers[group.matcher] ?? []).includes(stem)) continue;
        problems.push(`orphan ${event}::${base}${group.matcher ? ` [${group.matcher}]` : ""}`);
      }
  }
  return [...new Set(problems)];
}

/** Renders the formatted hooks.json body from settings.json and HookBridge hook-skip-list output. */
export function renderHookManifest(
  settings: { hooks?: Record<string, HookGroup[]> },
  home: string,
  response: SkipListResponse,
): string {
  if (
    typeof response.source !== "string" ||
    typeof response.flags !== "string" ||
    response.flags.includes("g")
  )
    throw new Error("LifeOS hook skip list unavailable");
  const skip = new RegExp(response.source, response.flags);
  return (
    JSON.stringify(
      hookManifest(settings, home, skip, response.postToolMembers),
      null,
      2,
    ) + "\n"
  );
}
