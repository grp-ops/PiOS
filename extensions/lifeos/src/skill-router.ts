import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { installSkills, selectCandidates, type SkillSource } from "./skill-catalog.ts";
export { installSkills, selectCandidates } from "./skill-catalog.ts";
export type { SkillSource } from "./skill-catalog.ts";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MESSAGE_TYPE = "skill-router-nudge";
const MAX_SUGGESTIONS_STRICT = 2;
const MAX_SUGGESTIONS_LOCAL = 3;
const LOG_ENABLED = true;
const LOG_CAP_BYTES = 512_000;
const LOG_PROMPT_CHARS = 0;

const BM25_K1 = 1.2;
const BM25_B = 0.55;
const NOT_FOR_PENALTY = 0.7;

const MODE_THRESHOLDS = {
  strict: {
    minDensity: 5.0,
    minSeparation: 1.55,
    relativeKeep: 0.72,
    maxSuggestions: MAX_SUGGESTIONS_STRICT,
  },
  local: {
    minDensity: 3.8,
    minSeparation: 1.42,
    relativeKeep: 0.72,
    maxSuggestions: MAX_SUGGESTIONS_LOCAL,
  },
} as const;

const GENERIC_TERMS = new Set(
  `
  check work test set up run make build fix edit change create update find
  search look read write list show view open start stop help tool file code
  app page output data system project
`
    .trim()
    .split(/\s+/)
    .map(normalizeWord),
);

export type RouteMode = keyof typeof MODE_THRESHOLDS;

export interface RouteOptions {
  mode?: RouteMode;
  cwd?: string;
}

const LANGUAGE_STOPWORDS = new Set(
  `
  a an and are as at be been being by can could did do does doing each either
  for from had has have how i if in into is it its me my of on or our ours
  please should so some such than that the their them there these they this
  those through to us was we were what when where which while who why will with
  would you your yours user users someone anyone asking asks asked request
  requests requesting wants want wanted needs need needing task tasks use using
  used whenever relevant appropriate about also any all more most one other
  always only just simply typically often required requires requiring needed
  new old then now much many something very before after via including include
  includes plus same lot hey assistant yeah ok okay sure thanks thank
`
    .trim()
    .split(/\s+/),
);

const USE_WHEN_RE = /\bUSE[ \t]+WHEN\b[ \t]*:?[ \t]*/gi;
const NEGATIVE_PREFIX_RE = /(?:\bDO\s+NOT|\bDON['’]T|\bNEVER|\bNOT)\s*$/i;
const NOT_FOR_RE =
  /\b(?:NOT\s+FOR|DO\s+NOT\s+USE(?:\s+WHEN)?|DON['’]T\s+USE(?:\s+WHEN)?|NEVER\s+(?:USE|LOAD)(?:\s+FOR)?|WHEN\s+NOT\s+TO\s+USE|AVOID(?:\s+WHEN)?)\b[ \t]*:?[ \t]*/i;
const END_USE_WHEN_RE =
  /\bNOT\s+FOR\b|\b(?:DO\s+NOT\s+USE(?:\s+WHEN)?|DON['’]T\s+USE(?:\s+WHEN)?|NEVER\s+(?:USE|LOAD)(?:\s+FOR)?|NOT\s+FOR|WHEN\s+NOT\s+TO\s+USE|AVOID(?:\s+WHEN)?|EXCLUSIONS?|EXCLUDES?|INSTEAD|CAVEATS?|NOTES?|USE\s+WHEN)\s*:\s*|\r?\n[ \t]*[A-Za-z][A-Za-z\d _/-]{2,40}:\s*|[.!?](?=\s|$)/i;

export interface RouteHit {
  skill: string;
  filePath: string;
  phrase: string;
  score: number;
  shortDescription?: string;
  notFor?: string;
}

export interface RouteResult {
  hits: RouteHit[];
  ambiguous: boolean;
  totalMatches: number;
}

/** Splits CamelCase, snake_case and kebab-case identifiers into space-separated words. */
function splitIdentifier(name: string): string {
  return name
    .replace(/^_+/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .trim();
}

/** Reduces common English inflections without arbitrary substring matching. */
function normalizeWord(word: string): string {
  let w = word.normalize("NFKC").toLowerCase();
  if (w.length > 5 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 6 && w.endsWith("ing")) {
    w = w.slice(0, -3);
    if (/(.)\1$/.test(w)) w = w.slice(0, -1);
  } else if (w.length > 5 && w.endsWith("ed")) {
    w = w.slice(0, -2);
    if (/(.)\1$/.test(w)) w = w.slice(0, -1);
  } else if (w.length > 4 && w.endsWith("s") && !/(?:ss|us|is)$/.test(w)) {
    w = w.slice(0, -1);
  }
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

/** Extracts normalized unigrams and adjacent bigrams from non-code text. */
function extractFeatures(text: string): { unigrams: string[]; all: string[] } {
  const stripped = text.replace(/```[\s\S]*?```/g, " ");
  const raw = stripped.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const unigrams: string[] = [];
  for (const word of raw) {
    if (word.length < 2 || LANGUAGE_STOPWORDS.has(word)) continue;
    unigrams.push(normalizeWord(word));
  }
  const all = [...unigrams];
  for (let i = 0; i + 1 < unigrams.length; i++) {
    all.push(`${unigrams[i]}_${unigrams[i + 1]}`);
  }
  return { unigrams, all };
}

/** Expands simple "A or B" alternatives inside a multi-word trigger phrase. */
function expandOrAlternatives(phrase: string): string[] {
  const match = /^((?:\S+\s+)*)(\S+)\s+or\s+(\S+)((?:\s+\S+)*)$/.exec(phrase);
  if (!match) return [phrase];
  const [, prefix, a, b, suffix] = match;
  if (!prefix && !suffix) return [phrase];
  return [phrase, `${prefix}${a}${suffix}`.trim(), `${prefix}${b}${suffix}`.trim()];
}

/** Extracts positive USE WHEN phrase alternatives from a skill description. */
export function parseUseWhen(description: string): string[] {
  if (!description) return [];
  const phrases = new Set<string>();
  USE_WHEN_RE.lastIndex = 0;
  for (const start of description.matchAll(USE_WHEN_RE)) {
    const before = description.slice(Math.max(0, (start.index ?? 0) - 40), start.index);
    if (NEGATIVE_PREFIX_RE.test(before)) continue;
    const rest = description.slice((start.index ?? 0) + start[0].length);
    const end = rest.search(END_USE_WHEN_RE);
    const block = (end < 0 ? rest : rest.slice(0, end)).trim();
    const joined = block
      .replace(/\r?\n[ \t]*(?:[-*•]|\d+[.)])[ \t]+/g, ", ")
      .replace(/\r?\n[ \t]*/g, " ");
    for (const part of joined.split(/[,;•·]+/u)) {
      const phrase = part
        .replace(/^\s*(?:[-*]|\d+[.)])\s*/, "")
        .replace(/^\s*(?:and|or)\s+/i, "")
        .trim()
        .replace(/^["'`]+|[\s."'`!?]+$/g, "")
        .toLowerCase();
      if (phrase.length >= 4 && phrase.length <= 120) {
        for (const variant of expandOrAlternatives(phrase)) {
          if (variant.length >= 4 && variant.length <= 120) phrases.add(variant);
        }
      }
    }
  }
  return [...phrases];
}

/** Splits a skill description into purpose, USE WHEN triggers, and NOT FOR exclusions. */
export function splitDescription(description: string): {
  purpose: string;
  useWhen: string;
  notFor: string;
} {
  if (!description) return { purpose: "", useWhen: "", notFor: "" };
  const useMatch = /\bUSE[ \t]+WHEN\b[ \t]*:?[ \t]*/i.exec(description);
  if (useMatch) {
    const before = description.slice(Math.max(0, useMatch.index - 40), useMatch.index);
    if (!NEGATIVE_PREFIX_RE.test(before)) {
      const purpose = description.slice(0, useMatch.index).trim();
      const rest = description.slice(useMatch.index + useMatch[0].length);
      const notMatch = NOT_FOR_RE.exec(rest);
      const useWhen = (notMatch ? rest.slice(0, notMatch.index) : rest).trim();
      const notFor = (notMatch ? rest.slice(notMatch.index + notMatch[0].length) : "").trim();
      return { purpose, useWhen, notFor };
    }
  }
  const notMatch = NOT_FOR_RE.exec(description);
  if (notMatch) {
    return {
      purpose: description.slice(0, notMatch.index).trim(),
      useWhen: "",
      notFor: description.slice(notMatch.index + notMatch[0].length).trim(),
    };
  }
  return { purpose: description.trim(), useWhen: "", notFor: "" };
}

interface IndexedSkill {
  skill: SkillSource;
  shortDesc: string;
  notFor: string;
  nameTerms: Set<string>;
  posTf: Map<string, number>;
  negTf: Map<string, number>;
  posLen: number;
}

interface Bm25fIndex {
  docs: IndexedSkill[];
  df: Map<string, number>;
  avgPosLen: number;
}

const indexCache = new WeakMap<readonly SkillSource[], Bm25fIndex>();

/** Builds a weighted BM25F index across skill metadata fields with NOT FOR negative terms. */
function buildIndex(skills: readonly SkillSource[]): Bm25fIndex {
  const cached = indexCache.get(skills);
  if (cached) return cached;

  const df = new Map<string, number>();
  const docs: IndexedSkill[] = [];
  let totalLen = 0;

  for (const skill of skills) {
    if (skill.disableModelInvocation) continue;
    const { purpose, useWhen, notFor } = splitDescription(skill.description);
    const expandedUseWhen = parseUseWhen(skill.description).join(", ") || useWhen;
    const shortDesc = (skill.shortDescription || purpose.split(/[.!?](?:\s|$)/)[0] || "").trim();
    const nameText = `${skill.name} ${splitIdentifier(skill.name)}`;
    const nameTerms = new Set(extractFeatures(nameText).unigrams);

    const posTf = new Map<string, number>();
    const negTf = new Map<string, number>();
    let posLen = 0;

    const fields: Array<[string, number]> = [
      [nameText, 2.4],
      [shortDesc, 2.0],
      [expandedUseWhen, 2.0],
      [purpose, 0.7],
    ];
    for (const [text, weight] of fields) {
      if (!text) continue;
      for (const tok of extractFeatures(text).all) {
        const boost = tok.includes("_") ? 1.8 : 1.0;
        posTf.set(tok, (posTf.get(tok) ?? 0) + weight * boost);
        posLen += weight;
      }
    }
    for (const tok of extractFeatures(notFor).all) {
      negTf.set(tok, (negTf.get(tok) ?? 0) + 1);
    }
    for (const tok of posTf.keys()) {
      df.set(tok, (df.get(tok) ?? 0) + 1);
    }
    totalLen += posLen;
    docs.push({ skill, shortDesc, notFor, nameTerms, posTf, negTf, posLen });
  }

  const built: Bm25fIndex = {
    docs,
    df,
    avgPosLen: totalLen / Math.max(1, docs.length),
  };
  indexCache.set(skills, built);
  return built;
}

/** Detects workspace markers that gently boost matching skills when already relevant. */
function cwdBoosts(cwd: string | undefined): Map<string, number> {
  const boosts = new Map<string, number>();
  if (!cwd) return boosts;
  try {
    if (existsSync(join(cwd, "ISA.md"))) {
      boosts.set("Development", 0.45);
      boosts.set("ISA", 0.45);
    }
    if (existsSync(join(cwd, "SKILL.md"))) {
      boosts.set("CreateSkill", 0.45);
    }
  } catch {
    /* ignore unreadable cwd */
  }
  return boosts;
}

/** Distinguishes work on pi's Skill interface from work on a skill artifact. */
function asksAboutSkillInterface(text: string): boolean {
  const target = /\bskill\s+(?:tool|router)\b|\bskill\s*\(\s*query\s*\)/i.exec(text);
  if (!target) return false;
  const before = text.slice(0, target.index);
  const after = text.slice(target.index + target[0].length);
  return /\b(?:check|verify|test|try|inspect|debug|does|did|is|can)\b(?:\s+(?:that|whether|the|new|updated|our|my|this|pi|a|an))*\s*$/i.test(before)
    || /^\s*(?:query|update|implementation|results?|returns?|works?)\b/i.test(after);
}

/** Ranks candidate skills using length-normalized BM25F with NOT FOR penalties and separation gating. */
export function routeSkills(
  prompt: string,
  skills: readonly SkillSource[],
  options: RouteOptions = {},
): RouteResult {
  const empty: RouteResult = { hits: [], ambiguous: false, totalMatches: 0 };
  const text = prompt.trim();
  if (
    text.length < 8 ||
    /^[</]/.test(text) ||
    /(?:^|\s)\/skill:[a-z\d-]+\b/i.test(text) ||
    asksAboutSkillInterface(text)
  ) {
    return empty;
  }

  const { unigrams, all } = extractFeatures(text);
  const queryTerms = [...new Set(all)];
  if (!unigrams.length) return empty;

  const index = buildIndex(skills);
  if (!index.docs.length) return empty;

  const mode = options.mode ?? "strict";
  const cfg = MODE_THRESHOLDS[mode];
  const N = Math.max(index.docs.length, 20);
  const norm = Math.sqrt(Math.max(4, unigrams.length));
  const envBoosts = cwdBoosts(options.cwd);

  const scored: Array<{
    doc: IndexedSkill;
    density: number;
    topTerms: string[];
  }> = [];

  for (const doc of index.docs) {
    let raw = 0;
    let neg = 0;
    let unigramHits = 0;
    let nonNameHits = 0;
    let specificHits = 0;
    let bigramHits = 0;
    const matched: Array<{ term: string; contrib: number }> = [];

    for (const term of queryTerms) {
      const df = index.df.get(term) ?? 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const tf = doc.posTf.get(term) ?? 0;
      if (tf > 0) {
        const contrib =
          idf *
          ((tf * (BM25_K1 + 1)) /
            (tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.posLen) / index.avgPosLen)));
        raw += contrib;
        matched.push({ term, contrib });
        if (term.includes("_")) {
          bigramHits++;
          const [a, b] = term.split("_");
          if (!doc.nameTerms.has(a!) || !doc.nameTerms.has(b!)) nonNameHits++;
        } else {
          unigramHits++;
          if (!doc.nameTerms.has(term)) nonNameHits++;
          if (!GENERIC_TERMS.has(term)) specificHits++;
        }
      }
      const ntf = doc.negTf.get(term) ?? 0;
      if (ntf > 0) {
        neg += idf * NOT_FOR_PENALTY * Math.min(2, ntf);
      }
    }

    if (nonNameHits < 1 || (unigramHits < 2 && bigramHits < 1)) continue;
    if (bigramHits < 1 && specificHits < 1) continue;
    let density = (raw - neg) / norm;
    const boost = envBoosts.get(doc.skill.name) ?? 0;
    if (boost > 0 && density > 1.5) density += boost;
    if (density <= 0) continue;

    matched.sort((a, b) => b.contrib - a.contrib);
    scored.push({
      doc,
      density,
      topTerms: matched.slice(0, 3).map((m) => m.term.replace("_", " ")),
    });
  }

  if (!scored.length) return empty;
  scored.sort(
    (a, b) => b.density - a.density || a.doc.skill.name.localeCompare(b.doc.skill.name),
  );

  const top = scored[0]!;
  const ref = scored[2] ?? scored[1];
  const separation = ref ? top.density / Math.max(0.01, ref.density) : 99;
  const minDensity = index.docs.length < 10 ? Math.min(cfg.minDensity, 3.6) : cfg.minDensity;
  const minSeparation = index.docs.length < 10 ? 1.15 : cfg.minSeparation;

  if (top.density < minDensity) return empty;
  if (separation < minSeparation) {
    return {
      hits: [],
      ambiguous: scored.length > 6 && top.density >= minDensity,
      totalMatches: scored.length,
    };
  }

  const floor = Math.max(minDensity * 0.78, top.density * cfg.relativeKeep);
  const hits: RouteHit[] = scored
    .filter((entry) => entry.density >= floor)
    .slice(0, cfg.maxSuggestions)
    .map((entry) => ({
      skill: entry.doc.skill.name,
      filePath: entry.doc.skill.filePath,
      phrase: entry.topTerms.join(", "),
      score: Math.round(entry.density * 100) / 10,
      shortDescription: entry.doc.shortDesc || undefined,
      notFor: entry.doc.notFor ? entry.doc.notFor.slice(0, 110) : undefined,
    }));

  return { hits, ambiguous: false, totalMatches: scored.length };
}

/** Pull retrieval shares the same index but never applies the nudge's abstention thresholds. */
export function searchSkills(query: string, skills: readonly SkillSource[], limit = 5): RouteHit[] {
  if (!query.trim() || limit < 1) return [];
  const index = buildIndex(skills);
  const terms = [...new Set(extractFeatures(query.slice(0, 500)).all)];
  if (!terms.length) return [];
  const queryName = query.trim().toLowerCase();
  return index.docs.map((doc) => {
    const name = doc.skill.name.toLowerCase();
    let score = name === queryName ? 100 : queryName.length >= 3 && name.startsWith(queryName)
      ? 40 + Math.max(0, 10 - (name.length - queryName.length)) : 0;
    for (const term of terms) {
      const df = index.df.get(term) ?? 0;
      const idf = Math.log(1 + (index.docs.length - df + 0.5) / (df + 0.5));
      score += idf * Math.min(5, doc.posTf.get(term) ?? 0);
      score -= idf * NOT_FOR_PENALTY * Math.min(2, doc.negTf.get(term) ?? 0);
    }
    return { doc, score };
  }).filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.doc.skill.name.localeCompare(b.doc.skill.name))
    .slice(0, Math.min(10, limit))
    .map(({ doc, score }) => ({
      skill: doc.skill.name,
      filePath: doc.skill.filePath,
      phrase: "catalog search",
      score: Math.round(score * 10) / 10,
      shortDescription: doc.shortDesc || undefined,
      notFor: doc.notFor || undefined,
    }));
}

/** Chooses wider shortlist mode for local models and strict mode for frontier models. */
export function selectRouteMode(modelId?: string, provider?: string): RouteMode {
  const p = (provider ?? process.env.PI_PROVIDER ?? "").toLowerCase();
  const m = (modelId ?? process.env.PI_MODEL ?? "").toLowerCase();
  if (p.startsWith("local-") || p === "ollama" || p === "local") return "local";
  if (/qwen3|qwen4|llama|deepseek-v4\.1-flash|glm-5\.3-flash/.test(m) && !p.includes("antigravity")) {
    return "local";
  }
  return "strict";
}

/** Formats ranked hits as compact, advisory candidate cards. */
export function formatShortlistMessage(hits: readonly RouteHit[]): string {
  const lines = hits.map((hit) => {
    const desc = hit.shortDescription ? ` ${hit.shortDescription}` : "";
    const notFor = hit.notFor ? ` (NOT FOR: ${hit.notFor})` : "";
    return `- ${JSON.stringify(hit.skill)}:${desc}${notFor}`;
  });
  return [
    "[SkillRouter] Candidate skills for this turn (load with `Skill` only if the task actually fits):",
    ...lines,
  ].join("\n");
}

/** Reads successful Skill calls from the active branch without inspecting other sessions. */
export function branchLoadedSkills(entries: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  const successful = new Set<string>();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; message?: { role?: unknown; content?: unknown } };
    if (entry.type !== "message" || !entry.message) continue;
    if (entry.message.role === "toolResult" && !(entry.message as { isError?: boolean }).isError)
      successful.add((entry.message as { toolCallId?: string }).toolCallId ?? "");
  }
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; message?: { role?: unknown; content?: unknown } };
    if (entry.type !== "message" || entry.message?.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
    for (const part of entry.message.content) {
      if (part?.type !== "toolCall" || part.name !== "Skill" || !successful.has(part.id)) continue;
      if (typeof part.arguments?.skill === "string") names.add(part.arguments.skill.toLowerCase());
    }
  }
  return names;
}

/** Rehydrates task-scoped nudge suppression without storing raw prompt text. */
function restoreNudges(entries: readonly unknown[]): Map<string, string> {
  const restored = new Map<string, string>();
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; customType?: unknown; details?: { skills?: unknown; taskHash?: unknown } };
    if (entry.type !== "custom_message" || entry.customType !== MESSAGE_TYPE) continue;
    if (typeof entry.details?.taskHash !== "string" || !Array.isArray(entry.details.skills)) continue;
    for (const skill of entry.details.skills) {
      if (typeof skill === "string") restored.set(skill.toLowerCase(), entry.details.taskHash);
    }
  }
  return restored;
}

function taskHash(prompt: string): string {
  return createHash("sha256").update(prompt.toLowerCase().replace(/\s+/g, " ").trim()).digest("hex").slice(0, 16);
}

/** Rotates bounded files before appending a decision; archives remain private local records. */
export function writeRoutingRow(root: string, decision: Record<string, unknown>, capBytes = LOG_CAP_BYTES): void {
  const dir = join(root, "state");
  const path = join(dir, "skill-router-routing.jsonl");
  mkdirSync(dir, { recursive: true });
  try {
    if (statSync(path).size >= capBytes)
      renameSync(path, join(dir, `skill-router-routing-${Date.now()}-${randomUUID()}.jsonl`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), ...decision }) + "\n");
}

let telemetryWarningIssued = false;
/** Routing never blocks on optional telemetry, but storage failures are visible. */
function logDecision(decision: Record<string, unknown>): void {
  if (
    !LOG_ENABLED ||
    process.env.PI_SKILL_ROUTER_LOG === "0" ||
    process.env.NODE_ENV === "test" ||
    process.env.BUN_ENV === "test"
  ) {
    return;
  }
  try {
    writeRoutingRow(process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent"), decision);
  } catch (error) {
    if (!telemetryWarningIssued) {
      telemetryWarningIssued = true;
      console.warn("SkillRouter telemetry unavailable:", error);
    }
  }
}

function isSkippablePrompt(text: string): boolean {
  return (
    text.length < 8 ||
    /^[</]/.test(text) ||
    /(?:^|\s)\/skill:[a-z\d-]+\b/i.test(text)
  );
}

export function routingPrompt(prompt: string, branch: readonly unknown[]): string {
  if (!/^(?:yes|yep|sure|go ahead|proceed|do it|please continue)\b/i.test(prompt.trim()) || prompt.length > 100)
    return prompt;
  for (let i = branch.length - 1; i >= 0; i--) {
    const raw = branch[i];
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; message?: { role?: unknown; content?: unknown } };
    if (entry.type !== "message" || !entry.message) continue;
    if (entry.message.role === "assistant" && Array.isArray(entry.message.content) &&
      entry.message.content.some((part) => part?.type === "text" && /\?\s*$/.test(part.text?.trim() ?? ""))) return prompt;
    if (entry.message.role !== "user") continue;
    const content = entry.message.content;
    const previous = typeof content === "string" ? content : Array.isArray(content)
      ? content.filter((part) => part?.type === "text").map((part) => part.text).join(" ") : "";
    if (!previous || previous.trim() === prompt.trim()) continue;
    return `${previous.slice(0, 500)}\n${prompt}`;
  }
  return prompt;
}

export type RoutingPending = { session: string; candidates: string[]; outcome: string };

/** Each user message owns its own candidate/load join, including queued turns. */
export function settledTurnRows(pending: readonly RoutingPending[], branch: readonly unknown[]) {
  const userStarts: number[] = [];
  for (let i = 0; i < branch.length; i++) {
    const entry = branch[i] as { type?: string; message?: { role?: string } };
    if (entry?.type === "message" && entry.message?.role === "user") userStarts.push(i);
  }
  const starts = userStarts.slice(-pending.length);
  return pending.map((decision, i) => {
    const start = starts[i] ?? branch.length;
    const end = starts[i + 1] ?? branch.length;
    return { session: decision.session, outcome: "turn", decision: decision.outcome,
      candidates: decision.candidates, loaded: [...branchLoadedSkills(branch.slice(start, end))].sort() };
  });
}

export default function SkillRouter(pi: ExtensionAPI): void {
  let lastNudges = new Map<string, string>();
  let loaded = new Set<string>();
  let pending: RoutingPending[] = [];

  function hydrate(ctx: { sessionManager: { getBranch(): readonly unknown[] } }): void {
    try {
      const branch = ctx.sessionManager.getBranch();
      lastNudges = restoreNudges(branch);
      loaded = branchLoadedSkills(branch);
      pending = [];
    } catch {
      lastNudges = new Map();
      loaded = new Set();
      pending = [];
    }
  }

  function finalize(
    decision: RouteResult,
    prompt: string,
    mode: RouteMode,
    session: string,
    backend: string,
    extra: Record<string, unknown> = {},
  ) {
    if (decision.ambiguous) {
      pending.push({ session, candidates: [], outcome: "ambiguous" });
      logDecision({ session, mode, backend, outcome: "ambiguous", count: decision.totalMatches, ...extra });
      return undefined;
    }

    const fingerprint = taskHash(prompt);
    const matches = decision.hits.filter(
      (hit) => !loaded.has(hit.skill.toLowerCase()) && lastNudges.get(hit.skill.toLowerCase()) !== fingerprint,
    );
    if (!matches.length) {
      pending.push({ session, candidates: [], outcome: "abstained" });
      logDecision({ session, mode, backend, outcome: "abstained", reason: decision.hits.length ? "already-loaded-or-nudged" : "no-match", ...extra });
      return undefined;
    }
    pending.push({ session, candidates: matches.map((hit) => hit.skill), outcome: "fired" });
    for (const hit of matches) lastNudges.set(hit.skill.toLowerCase(), fingerprint);

    logDecision({
      session,
      mode,
      backend,
      outcome: "fired",
      matches: matches.map(({ skill, phrase, score }) => ({ skill, phrase, score })),
      ...extra,
      ...(LOG_PROMPT_CHARS > 0 ? { prompt_head: prompt.slice(0, LOG_PROMPT_CHARS) } : {}),
    });

    return {
      message: {
        customType: MESSAGE_TYPE,
        display: false,
        details: {
          source: "SkillRouter",
          backend,
          mode,
          skills: matches.map((hit) => hit.skill),
          taskHash: fingerprint,
        },
        content: formatShortlistMessage(matches),
      },
    };
  }

  pi.on("agent_settled", (_event, ctx) => {
    if (!pending.length) return;
    for (const row of settledTurnRows(pending, ctx.sessionManager.getBranch())) {
      for (const name of row.loaded) loaded.add(name);
      logDecision(row);
    }
    pending = [];
  });

  pi.on("session_start", (_event, ctx) => hydrate(ctx));
  pi.on("session_tree", (_event, ctx) => hydrate(ctx));

  pi.on("before_agent_start", (event, ctx) => {
    // A child already has its brief; routing nudges belong to the primary session.
    if (process.env.PI_SUBAGENT_SESSION || process.env.PI_SUBAGENT_ID) return;
    if (event.messageType !== "user") return;
    const prompt = event.prompt.trim();
    const task = routingPrompt(prompt, ctx.sessionManager.getBranch());
    const mode = selectRouteMode(ctx.model?.id, ctx.model?.provider);
    const session = ctx.sessionManager.getSessionId().slice(0, 8);
    if (isSkippablePrompt(task)) {
      pending.push({ session, candidates: [], outcome: "skipped" });
      logDecision({ session, mode, backend: "bm25f", outcome: "skipped", reason: "prompt-gate" });
      return;
    }
    const skills = selectCandidates(installSkills());
    if (!skills.length) {
      pending.push({ session, candidates: [], outcome: "skipped" });
      logDecision({ session, mode, backend: "bm25f", outcome: "skipped", reason: "no-catalog" });
      return;
    }
    const decision = routeSkills(task, skills, { mode, cwd: ctx.cwd });
    return finalize(decision, task, mode, session, "bm25f");
  });
}
