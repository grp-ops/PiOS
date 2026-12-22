import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AGENT_DIR, INSTALL } from "./paths.ts";

const MAX_CHARS = 18;
const MAX_LABEL = 60;
const SPACE_LINE_MAX = 36;
const PANE_ID_RE = /^w[0-9A-Za-z]+:p[0-9A-Za-z]+$/;
const PLACEHOLDER_TITLE = /^(π\s*-\s*agent|claude(\s+code)?|pi)$/i;

const STOP = new Set(("a an and or the for to in on of with my our your new old this that it its is are be " +
  "into from via at by as up out about please can could would should let lets now then also just " +
  "hi hey assistant claude pi agent session task work here there we you i me us").split(" "));
const TOPICS = new Set(("config sidebar tabs tab plugin plugins fix debug audit deploy release review research " +
  "build migrate migration tune tuning test tests docs setup health voice sync upgrade refactor port " +
  "install scope recon report triage bench benchmark eval evals training train dashboard ui api mcp " +
  "hooks hook skill skills theme keybinds keys guard schedule tracking feed podcast notes cleanup backup").split(" "));
const EXTRA_ENTITIES = ["herdr", "pi", "pulse", "lifeos", "isa", "telos", "algorithm", "cortex", "atlas",
  "bunker", "conduit", "synapse", "ledger", "ollama", "ghostty", "obsidian",
  "tailscale", "git", "docker", "bun", "node"];

const norm = (s: string) => s.toLowerCase().replace(/^_+/, "").replace(/[^a-z0-9-]/g, "");
const words = (text: string) => text.toLowerCase().replace(/[`"'()[\]{}<>:;,.!?*]/g, " ").split(/[\s/]+/)
  .map((w) => w.replace(/^-+|-+$/g, "")).filter(Boolean);
const clip = (ws: string[]) => {
  const out: string[] = [];
  for (const w of ws) { if ([...out, w].join(" ").length > MAX_CHARS) break; out.push(w); if (out.length === 2) break; }
  return out.join(" ") || ws[0]?.slice(0, MAX_CHARS) || "";
};

export interface PiTabNameResult { name: string; confidence: "high" | "low"; source: "slug" | "regex" | "fallback" }
export interface PiTabNameOutcome { tab_id: string; name?: string; source?: string; skipped?: string }
export interface HerdrPane {
  pane_id: string;
  tab_id: string;
  workspace_id?: string;
  agent?: string | null;
  agent_session?: { agent?: string; kind?: string; value?: string } | null;
  terminal_title_stripped?: string | null;
}

function entities(install: string, home: string): Set<string> {
  const set = new Set(EXTRA_ENTITIES);
  const addDir = (dir: string) => {
    try {
      for (const d of readdirSync(dir)) {
        const n = norm(d);
        if (n.length >= 3) set.add(n);
      }
    } catch { /* absent */ }
  };
  addDir(join(install, "skills"));
  addDir(join(home, "projects"));
  addDir(join(install, "LIFEOS", "DOCUMENTATION"));
  for (const t of TOPICS) set.delete(t);
  return set;
}

/** Claude-side TabName conventions: work slug, known entity + topic word, then clipped fallback. */
export function classifyPiTabName(text: string, entitySet?: Set<string>): PiTabNameResult {
  const slug = text.match(/MEMORY\/WORK\/(?:\d{8}-)?([a-z0-9][a-z0-9-]+)/i)?.[1];
  if (slug) {
    const ws = slug.toLowerCase().split("-").filter((w) => !STOP.has(w) && !/^\d+$/.test(w));
    if (ws.length) return { name: clip(ws), confidence: "high", source: "slug" };
  }
  const ws = words(text).filter((w) => !STOP.has(w) && !/^\d+$/.test(w) && w.length > 1);
  const ents = entitySet ?? entities(INSTALL, process.env.HOME ?? homedir());
  const ent = ws.find((w) => ents.has(w));
  if (ent) {
    const after = ws.slice(ws.indexOf(ent) + 1);
    const topic = after.find((w) => TOPICS.has(w)) ?? ws.find((w) => TOPICS.has(w)) ?? after.find((w) => ents.has(w) && w !== ent);
    return { name: clip(topic ? [ent, topic] : [ent]), confidence: "high", source: "regex" };
  }
  return { name: clip(ws), confidence: "low", source: "fallback" };
}

/** Deterministic regex name first; low-confidence prompts keep the clipped fallback. */
export function nameForPiTab(text: string, entitySet?: Set<string>): PiTabNameResult {
  return classifyPiTabName(text, entitySet);
}

export function piTabSessionKey(sessionId: string): string {
  return `pi:${sessionId}`;
}

function stateDirFor(agentDir: string): string {
  return join(agentDir, "state", "herdr-tabs");
}
function namesFile(stateDir: string): string { return join(stateDir, "names.json"); }
function promptedFile(stateDir: string): string { return join(stateDir, "prompted.json"); }
function loadJson(file: string): Record<string, string> {
  try { return JSON.parse(readFileSync(file, "utf8")) as Record<string, string>; } catch { return {}; }
}
function saveJson(file: string, value: Record<string, string>): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

function herdrBin(env: NodeJS.ProcessEnv): string {
  if (env.HERDR_BIN_PATH) return env.HERDR_BIN_PATH;
  const local = join(env.HOME ?? homedir(), ".local", "bin", "herdr");
  return existsSync(local) ? local : "herdr";
}
function herdrJson(args: string[], env: NodeJS.ProcessEnv): any {
  const raw = execFileSync(herdrBin(env), args, { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
  return JSON.parse(raw).result;
}
function herdrPaneId(env: NodeJS.ProcessEnv): string | null {
  if (env.HERDR_ENV !== "1") return null;
  const pane = env.HERDR_PANE_ID || "";
  return PANE_ID_RE.test(pane) ? pane : null;
}

function piTask(sessionFile: string): string | null {
  let first: string | null = null, sluggy: string | null = null;
  try {
    for (const line of readFileSync(sessionFile, "utf8").split("\n")) {
      if (!line.includes('"role":"user"')) continue;
      const rec = JSON.parse(line);
      if (rec.type !== "message" || rec.message?.role !== "user") continue;
      const c = rec.message.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => p?.text ?? "").join(" ") : "";
      if (!text.trim()) continue;
      first ??= text;
      if (/MEMORY\/WORK\//.test(text)) sluggy = text;
    }
  } catch { return null; }
  return sluggy ?? first;
}

/** The text describing what the pane's pi session is doing, or null when unknown. */
export function piTaskText(p: HerdrPane): string | null {
  const s = p.agent_session;
  if (s?.kind === "path" && s.value?.endsWith(".jsonl") && existsSync(s.value)) {
    const t = piTask(s.value);
    if (t) return t;
  }
  const title = p.terminal_title_stripped?.trim();
  return title && !PLACEHOLDER_TITLE.test(title) ? title : null;
}

export function isOurs(tabId: string, label: string | null | undefined, names: Record<string, string>): boolean {
  return !label || /^\d+$/.test(label) || names[tabId] === label;
}

function splitTitle(title: string): { head: string; tail: string } {
  const at = title.indexOf(" | ");
  if (at < 0) return { head: title.trim(), tail: "" };
  return { head: title.slice(0, at).trim(), tail: title.slice(at + 3).trim() };
}
function capAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return (cut.replace(/\s+\S*$/, "") || cut).trim();
}

function spaceLabelLines(name: string | null | undefined): { line1: string; line2: string } {
  const upper = (name || "").toUpperCase();
  const max = SPACE_LINE_MAX - 2;
  if (upper.length <= max) return { line1: upper, line2: "" };
  const cut = upper.slice(0, max);
  const line1 = (cut.replace(/\s+\S*$/, "") || cut).trim();
  const rest = upper.slice(line1.length).trim();
  return { line1, line2: rest.slice(0, max) };
}

const KIND_ICON: Record<string, string> = {
  build: "\uf0ad", fix: "\uf188", research: "\uf0c3", analysis: "\uf002", writing: "\uf040",
  design: "\uf1fc", plan: "\uf14e", deploy: "\uf135", security: "\uf023", media: "\uf008",
};
const KIND_VERBS: Record<string, readonly string[]> = {
  build: ["build", "rebuild", "implement", "add", "create", "make", "wire", "integrate", "port", "migrate", "refactor",
    "consolidate", "unify", "simplify", "extend", "upgrade", "update", "improve", "tune", "optimize", "set", "setup",
    "install", "automate", "convert", "replace", "rename", "clean", "promote"],
  fix: ["fix", "debug", "repair", "restore", "recover", "resolve", "diagnose", "unbreak", "patch"],
  research: ["research", "investigate", "explore", "find", "compare", "evaluate", "study", "learn", "understand", "test", "try"],
  analysis: ["audit", "analyze", "analyse", "review", "assess", "measure", "benchmark", "check", "count", "track", "monitor", "triage"],
  writing: ["write", "draft", "document", "edit", "proofread", "summarize", "explain", "name", "post", "reply", "email", "answer"],
  design: ["design", "redesign", "visualize", "mock", "style", "theme", "polish", "sketch", "illustrate"],
  plan: ["plan", "decide", "define", "scope", "prioritize", "choose", "pick", "organize", "schedule", "brainstorm"],
  deploy: ["deploy", "release", "publish", "launch", "ship", "cut", "push"],
  security: ["secure", "rotate", "harden", "pentest", "scan", "lock", "revoke"],
  media: ["record", "film", "render", "animate", "narrate"],
};
const KIND_WORDS: Record<string, readonly string[]> = {
  security: ["token", "tokens", "secret", "secrets", "credential", "credentials", "vulnerability", "vuln", "cve", "firewall", "ssh", "auth"],
  media: ["video", "videos", "podcast", "thumbnail", "audio", "clip", "clips", "film", "youtube"],
  writing: ["newsletter", "blog", "essay", "post", "article", "docs", "copy", "script"],
  deploy: ["release", "deploy", "rc"],
  fix: ["bug", "bugs", "regression", "broken", "error", "errors", "crash"],
  research: ["research"],
  analysis: ["audit", "report", "metrics", "stats", "analysis"],
  design: ["design", "ui", "layout", "theme", "logo"],
  plan: ["plan", "roadmap", "strategy"],
  build: [],
};
const BY_VERB = new Map<string, string>();
for (const [kind, verbs] of Object.entries(KIND_VERBS)) for (const v of verbs) BY_VERB.set(v, kind);
const BY_WORD = new Map<string, string>();
for (const [kind, list] of Object.entries(KIND_WORDS)) for (const w of list) if (!BY_WORD.has(w)) BY_WORD.set(w, kind);

function workKind(name: string | null | undefined): string {
  const ws = (name || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const lead = ws[0] ? BY_VERB.get(ws[0]) : undefined;
  if (lead) return lead;
  for (const w of ws) { const k = BY_WORD.get(w); if (k) return k; }
  return "build";
}
function workKindIcon(name: string | null | undefined): string {
  return KIND_ICON[workKind(name)] ?? KIND_ICON.build!;
}

function spaceRowName(sessionName: string | null | undefined, head: string): string {
  const { line1 } = spaceLabelLines(sessionName);
  const ws = head.trim().split(/\s+/);
  const text = line1 || (ws[0] && !/[A-Za-z0-9]/.test(ws[0]) ? ws.slice(1) : ws).join(" ") || head;
  return `${workKindIcon(sessionName || text)} ${text}`;
}

function herdrPlacement(pane: string, env: NodeJS.ProcessEnv): { tabId: string; workspaceId: string; ownsWorkspace: boolean } | null {
  const info = herdrJson(["pane", "get", pane], env)?.pane;
  const tabId: string | undefined = info?.tab_id;
  const workspaceId: string | undefined = info?.workspace_id;
  if (!tabId || !workspaceId) return null;
  const tabs: Array<{ tab_id: string; workspace_id: string; number: number }> = herdrJson(["tab", "list"], env)?.tabs ?? [];
  const first = tabs.filter((t) => t.workspace_id === workspaceId).sort((a, b) => a.number - b.number)[0];
  return { tabId, workspaceId, ownsWorkspace: !first || first.tab_id === tabId };
}

function herdrTabLabels(title: string): { head: string; tabLabel: string } {
  const { head } = splitTitle(title.trim());
  return { head: capAtWord(head, MAX_LABEL), tabLabel: capAtWord(title.trim(), MAX_LABEL) };
}

/** Paint the composed title onto the pane's herdr tab and owning workspace row. */
export function paintPiHerdrTab(title: string, sessionName: string | null | undefined, paneId?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const pane = paneId ?? herdrPaneId(env);
  if (!pane) return false;
  const label = title.trim();
  if (!label) return true;
  try {
    const placement = herdrPlacement(pane, env);
    if (!placement) return true;
    const { tabId, workspaceId, ownsWorkspace } = placement;
    const { head, tabLabel } = herdrTabLabels(label);
    execFileSync(herdrBin(env), ["tab", "rename", tabId, tabLabel], { stdio: "ignore", timeout: 2000 });
    if (ownsWorkspace) {
      execFileSync(herdrBin(env), ["workspace", "rename", workspaceId, spaceRowName(sessionName, head)], { stdio: "ignore", timeout: 2000 });
    }
    return true;
  } catch { return false; }
}

/** Name one tab from its agent pane; never overwrites a user-set label. */
export function namePiTab(p: HerdrPane, dry = false, override?: string, stateDir = stateDirFor(AGENT_DIR), env: NodeJS.ProcessEnv = process.env): PiTabNameOutcome {
  const label: string | undefined = herdrJson(["tab", "get", p.tab_id], env)?.tab?.label;
  const names = loadJson(namesFile(stateDir));
  if (!isOurs(p.tab_id, label, names)) return { tab_id: p.tab_id, skipped: `manual label "${label}"` };
  const text = override ?? piTaskText(p);
  if (!text) return { tab_id: p.tab_id, skipped: "no task text" };
  const r = nameForPiTab(text);
  if (!r.name) return { tab_id: p.tab_id, skipped: "empty name" };
  if (r.name === label) return { tab_id: p.tab_id, name: r.name, source: r.source, skipped: "unchanged" };
  if (!dry) {
    const fresh: string | undefined = herdrJson(["tab", "get", p.tab_id], env)?.tab?.label;
    if (!isOurs(p.tab_id, fresh, loadJson(namesFile(stateDir)))) return { tab_id: p.tab_id, skipped: `manual label "${fresh}"` };
    execFileSync(herdrBin(env), ["tab", "rename", p.tab_id, r.name], { stdio: "ignore", timeout: 3000 });
    saveJson(namesFile(stateDir), { ...loadJson(namesFile(stateDir)), [p.tab_id]: r.name });
  }
  return { tab_id: p.tab_id, name: r.name, source: r.source };
}

/** Names a pane's tab from a session's first real prompt; later prompts of that session are ignored. */
export function namePiPrompted(paneId: string, session: string, prompt: string, stateDir = stateDirFor(AGENT_DIR), env: NodeJS.ProcessEnv = process.env): PiTabNameOutcome | null {
  const text = prompt.replace(/^\s*\/\S+/, "").trim();
  if (!text) return null;
  const done = loadJson(promptedFile(stateDir));
  if (done[session]) return null;
  const pane: HerdrPane | undefined = herdrJson(["pane", "get", paneId], env)?.pane;
  if (!pane?.tab_id) return null;
  saveJson(promptedFile(stateDir), { ...Object.fromEntries(Object.entries(done).slice(-200)), [session]: pane.tab_id });
  return namePiTab({ ...pane, agent: pane.agent ?? "prompt" }, false, text, stateDir, env);
}

export interface PiHerdrTabNameInput {
  sessionId: string;
  prompt: string;
  paneId?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}

/** Pi-native first-prompt tab naming, keyed by pi's own session identity rather than Claude's. */
export function recordPiHerdrTabName(input: PiHerdrTabNameInput): PiTabNameOutcome | null {
  const env = input.env ?? process.env;
  const paneId = input.paneId ?? herdrPaneId(env);
  if (!paneId) return null;
  return namePiPrompted(paneId, piTabSessionKey(input.sessionId), input.prompt, input.stateDir ?? stateDirFor(AGENT_DIR), env);
}

/** Compose the Claude-style tab title: glyph, uppercase session name, pipe, run-state description. */
export function composePiTabTitle(icon: string, label: string, sessionName: string | null | undefined): string {
  const name = sessionName?.trim();
  if (name) return `${icon} ${name.toUpperCase()} | ${label}`;
  return `${icon} ${label}`;
}
