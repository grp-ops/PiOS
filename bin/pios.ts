#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ADAPTER_VERSION,
  AGGREGATE_HEALTH_PATH,
  DEFAULT_PULSE_URL,
  PLANE_NAMES,
  SHIPPED_BRIDGE_VERBS,
  computeHookSkipList,
  createUpstreamPulseClient,
  defaultClaudeDir,
  handlePiAdapterRequest,
  hookBridgePath,
  loadSecretValueShapes,
  resolveStateDir,
  runUpstreamHookBridge,
  type AdapterOptions,
} from "../src/adapter/index.ts";

const USAGE = `pios ${ADAPTER_VERSION}: piOS companion CLI for stock upstream LifeOS

Usage:
  pios -h | --help
  pios --doctor [--fixture <dir>] [--pulse-url <url>] [--json] [--quiet]

Options:
  -h, --help          Print this help and exit 0 with no side effects.
  --doctor            Verify upstream LifeOS compatibility and the in-process adapter.
  --fixture <dir>     Upstream install root to check (default: ~/.claude).
  --pulse-url <url>   Upstream Pulse base URL, loopback only (default: ${DEFAULT_PULSE_URL}).
  --json              Print the report as JSON on stdout.
  --quiet             Suppress progress lines on stderr.

Doctor checks:
  layout              LIFEOS/CONSTITUTION.md, settings.json, LIFEOS/TOOLS/HookBridge.ts
  hook coverage       settings.json hooks classified as covered, inert, or uncovered
  HookBridge          shipped verbs present (${SHIPPED_BRIDGE_VERBS.join(", ")}) and answering their contract
  secret shapes       built-in and optional state-dir patterns load
  upstream Pulse      reachability plus /hooks/skill-guard and /hooks/agent-guard contracts
  adapter             in-process health for every plane and local guard verdicts

Exit codes:
  0  no failures (warnings allowed)
  1  a check failed, including upstream contract drift
  2  invalid arguments
`;

// Parsed command line.
interface CliArgs {
  doctor: boolean;
  fixture?: string;
  pulseUrl?: string;
  json: boolean;
  quiet: boolean;
}

// Parses argv or returns an error message.
function parseArgs(argv: readonly string[]): CliArgs | string {
  const args: CliArgs = { doctor: false, json: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--doctor") args.doctor = true;
    else if (a === "--json") args.json = true;
    else if (a === "--quiet") args.quiet = true;
    else if (a === "--fixture" || a === "--pulse-url") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return `${a} needs a value`;
      if (a === "--fixture") args.fixture = value;
      else args.pulseUrl = value;
      i++;
    } else return `unknown argument: ${a}`;
  }
  return args;
}

// Status of one doctor check.
type CheckStatus = "pass" | "warn" | "fail";

// One doctor check result.
interface Check {
  id: string;
  status: CheckStatus;
  detail: string;
}

// Doctor report.
interface DoctorReport {
  ok: boolean;
  version: string;
  checks: Check[];
}

// Timestamped progress logger on stderr.
function progress(quiet: boolean): (msg: string) => void {
  return (msg) => {
    if (!quiet) process.stderr.write(`[pios ${new Date().toISOString().slice(11, 23)}] ${msg}\n`);
  };
}

// Probe session id used for live HookBridge verbs.
const PROBE_SESSION = "pios-doctor";

// Runs every doctor check against one upstream install.
async function runDoctor(args: CliArgs): Promise<DoctorReport> {
  const log = progress(args.quiet);
  const claudeDir = resolve(args.fixture ?? defaultClaudeDir());
  const pulseUrl = args.pulseUrl ?? DEFAULT_PULSE_URL;
  const checks: Check[] = [];
  const started = performance.now();
  const add = (id: string, status: CheckStatus, detail: string): void => {
    checks.push({ id, status, detail });
    log(`${status.padEnd(4)} ${id}: ${detail}`);
  };
  log(`doctor start (adapter ${ADAPTER_VERSION})`);

  const layout: Array<[string, string]> = [
    ["layout.constitution", join(claudeDir, "LIFEOS", "CONSTITUTION.md")],
    ["layout.settings", join(claudeDir, "settings.json")],
    ["layout.hookBridge", hookBridgePath(claudeDir)],
  ];
  for (const [id, path] of layout) {
    if (existsSync(path)) add(id, "pass", "present");
    else add(id, "fail", `missing ${path.slice(claudeDir.length + 1)}`);
  }

  if (existsSync(join(claudeDir, "settings.json"))) {
    try {
      const skip = computeHookSkipList(claudeDir);
      add("hooks.coverage", "pass", `${skip.coveredHooks.length} covered, ${skip.inertHooks.length} inert, ${skip.uncoveredHooks.length} uncovered${skip.uncoveredHooks.length ? ` (${skip.uncoveredHooks.join(", ")})` : ""}`);
    } catch (err) {
      add("hooks.coverage", "fail", `settings.json unreadable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const bridge = hookBridgePath(claudeDir);
  if (existsSync(bridge)) {
    const source = readFileSync(bridge, "utf8");
    const missing = SHIPPED_BRIDGE_VERBS.filter((v) => !source.includes(`case "${v}":`) && !source.includes(`case '${v}':`));
    if (missing.length) add("hookBridge.verbs", "fail", `contract drift: verbs missing from HookBridge.ts: ${missing.join(", ")}`);
    else add("hookBridge.verbs", "pass", `all shipped verbs present (${SHIPPED_BRIDGE_VERBS.join(", ")})`);

    log("probing HookBridge.ts version");
    const version = await runUpstreamHookBridge(claudeDir, "version");
    if (version.ok) add("hookBridge.version", "pass", `version ${String(version.data.version)} (${version.ms} ms)`);
    else if (version.answered) add("hookBridge.version", "warn", `bridge answered its error contract: ${version.error}`);
    else add("hookBridge.version", "fail", version.error);

    const probes: Array<[string, string[]]> = [
      ["band-state", [PROBE_SESSION]],
      ["agents-line", [PROBE_SESSION]],
      ["workflow-card", [PROBE_SESSION, "pios-doctor-run", "80"]],
    ];
    for (const [verb, verbArgs] of probes) {
      log(`probing HookBridge.ts ${verb}`);
      const r = await runUpstreamHookBridge(claudeDir, verb, verbArgs);
      if (r.ok) add(`hookBridge.${verb}`, "pass", `contract shape ok (${r.ms} ms)`);
      else add(`hookBridge.${verb}`, "fail", r.error);
    }
  }

  const opts: AdapterOptions = { claudeDir, cwd: claudeDir };
  const stateDir = resolveStateDir(opts);
  const shapes = loadSecretValueShapes(stateDir);
  if (shapes.ok) add("secretShapes", "pass", `${shapes.shapes.length} shapes (${shapes.custom} custom)`);
  else add("secretShapes", "fail", shapes.error);

  let pulse: ReturnType<typeof createUpstreamPulseClient> | null = null;
  try {
    pulse = createUpstreamPulseClient({ pulseUrl });
  } catch (err) {
    add("pulse.url", "fail", err instanceof Error ? err.message : String(err));
  }
  if (pulse) {
    log(`probing upstream Pulse at ${pulse.baseUrl}`);
    const health = await pulse.health();
    if (!health.reachable) add("pulse.reachable", "warn", `upstream Pulse unreachable (${health.error ?? `HTTP ${health.status}`}); local guards stay active`);
    else {
      add("pulse.reachable", "pass", `HTTP ${health.status}`);
      const skill = await pulse.skillGuard({ skill: "pios-doctor-probe" });
      if (skill.source === "upstream") add("pulse.skillGuard", "pass", `answered ${skill.decision}`);
      else add("pulse.skillGuard", "fail", `contract drift on /hooks/skill-guard: ${skill.upstreamError ?? "no upstream verdict"}`);
      const agent = await pulse.agentGuard({ subagent_type: "Explore", description: "pios doctor probe" });
      if (agent.source === "upstream") add("pulse.agentGuard", "pass", `answered ${agent.decision}`);
      else add("pulse.agentGuard", "fail", `contract drift on /hooks/agent-guard: ${agent.upstreamError ?? "no upstream verdict"}`);
    }
  }

  const call = async (path: string, init?: RequestInit): Promise<Record<string, unknown>> => {
    const res = await handlePiAdapterRequest(new Request(`http://pios.invalid${path}`, init), opts);
    return (await res.json()) as Record<string, unknown>;
  };
  const aggregate = await call(AGGREGATE_HEALTH_PATH);
  if (aggregate.ok === true) add("adapter.health", "pass", "all capabilities available in process");
  else add("adapter.health", "fail", `capabilities unavailable: ${Array.isArray(aggregate.errors) ? aggregate.errors.join("; ") : "unknown"}`);
  const unhealthy: string[] = [];
  for (const plane of PLANE_NAMES) {
    const h = await call(`/hooks/pi-${plane}/health`);
    if (h.ok !== true) unhealthy.push(plane);
  }
  if (unhealthy.length) add("adapter.planes", "fail", `unhealthy planes: ${unhealthy.join(", ")}`);
  else add("adapter.planes", "pass", `${PLANE_NAMES.length} planes healthy`);

  const preTool = (command: string): Promise<Record<string, unknown>> =>
    call("/hooks/pi-pre-tool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ toolName: "bash", input: { command }, cwd: claudeDir }) });
  const blocked = await preTool("rm -rf /");
  const allowed = await preTool("ls -la");
  if (blocked.decision === "block" && allowed.decision === "allow") add("adapter.guards", "pass", "destructive command blocked, benign command allowed");
  else add("adapter.guards", "fail", `unexpected guard verdicts (destructive: ${String(blocked.decision)}, benign: ${String(allowed.decision)})`);

  const failures = checks.filter((c) => c.status === "fail").length;
  const warnings = checks.filter((c) => c.status === "warn").length;
  log(`doctor done: ${checks.length} checks, ${failures} failed, ${warnings} warnings in ${Math.round(performance.now() - started)} ms`);
  return { ok: failures === 0, version: ADAPTER_VERSION, checks };
}

// Prints the report in human or JSON form.
function printReport(report: DoctorReport, asJson: boolean): void {
  if (asJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }
  for (const c of report.checks) process.stdout.write(`${c.status.toUpperCase().padEnd(4)}  ${c.id}  ${c.detail}\n`);
  process.stdout.write(report.ok ? "doctor: ok\n" : "doctor: FAILED\n");
}

// CLI entry point returning the exit code.
async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write(USAGE);
    return 0;
  }
  const args = parseArgs(argv);
  if (typeof args === "string") {
    process.stderr.write(`pios: ${args}\n\n${USAGE}`);
    return 2;
  }
  if (!args.doctor) {
    process.stderr.write(`pios: no command given\n\n${USAGE}`);
    return 2;
  }
  const report = await runDoctor(args);
  printReport(report, args.json);
  return report.ok ? 0 : 1;
}

process.exit(await main(process.argv.slice(2)));
