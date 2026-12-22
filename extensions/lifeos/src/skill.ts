import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { searchSkills, splitDescription } from "./skill-router.ts";
import {
  installSkills,
  listedSkills,
  selectCandidates,
  type SkillSource,
} from "./skill-catalog.ts";
import { skillMetadata } from "./skill-metadata.ts";

/** Which skill descriptions the Skill tool shows; the file lives in the agent dir, never in a skill. */
export interface DescriptionPrefs {
  enabled: boolean;
  hidden: string[];
}

export const prefsPath = (agentDir: string) =>
  join(agentDir, "state", "skill-descriptions.json");

export function readPrefs(agentDir: string): DescriptionPrefs {
  try {
    const raw = JSON.parse(
      readFileSync(prefsPath(agentDir), "utf8"),
    ) as Partial<DescriptionPrefs>;
    return {
      enabled: raw.enabled !== false,
      hidden: Array.isArray(raw.hidden)
        ? raw.hidden.filter((x) => typeof x === "string")
        : [],
    };
  } catch {
    return { enabled: true, hidden: [] };
  }
}

export function writePrefs(agentDir: string, prefs: DescriptionPrefs): void {
  const path = prefsPath(agentDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `${JSON.stringify({ enabled: prefs.enabled, hidden: [...new Set(prefs.hidden)].sort() }, null, 2)}\n`,
  );
}

export { listedSkills } from "./skill-catalog.ts";

export function descriptionVisible(
  prefs: DescriptionPrefs,
  name: string,
): boolean {
  return (
    prefs.enabled &&
    !prefs.hidden.some((hidden) => hidden.toLowerCase() === name.toLowerCase())
  );
}

/** Compact one-line summary for Layer 1 progressive disclosure: short-description or first purpose sentence. */
export function compactDescription(
  skill: Pick<SkillSource, "description" | "shortDescription">,
): string {
  const short = skill.shortDescription?.trim();
  if (short) return short.replace(/\s+/g, " ");
  const purpose = splitDescription(skill.description).purpose.trim();
  const first = purpose.split(/(?<=[.!?])\s+/)[0]?.trim();
  return (first || skill.description).replace(/\s+/g, " ").trim();
}

/** One line per skill: name plus compact short description, or the name alone where prefs turn it off. */
export function skillListing(
  skillsDir: string,
  prefs: DescriptionPrefs = { enabled: true, hidden: [] },
): string {
  return listedSkills(skillsDir)
    .map((s) =>
      descriptionVisible(prefs, s.name)
        ? `- ${s.name}: ${compactDescription(s)}`
        : `- ${s.name}`,
    )
    .join("\n");
}

export interface SkillResult {
  ok: boolean;
  text: string;
}

/** Search is advisory: it returns metadata only and never reads a skill's body. */
export function querySkills(skillsDir: string, query: string): SkillResult {
  const catalog = selectCandidates(installSkills(skillsDir));
  const matches = searchSkills(query, catalog);
  if (!matches.length)
    return {
      ok: true,
      text: `No matching skills for ${JSON.stringify(query)}.`,
    };
  const available = new Map(catalog.map((skill) => [skill.name, skill]));
  const cards = matches.map((match) => {
    const parts = splitDescription(
      available.get(match.skill)?.description ?? "",
    );
    return `- ${match.skill}: ${parts.purpose}\n  USE WHEN: ${parts.useWhen || "not specified"}\n  NOT FOR: ${parts.notFor || "not specified"}`;
  });
  return {
    ok: true,
    text: `Candidate skills (load an exact skill with Skill only if it fits):\n${cards.join("\n")}`,
  };
}

function resolveFile(skillsDir: string, name: string): string | null {
  return (
    listedSkills(skillsDir).find(
      (skill) => skill.name.toLowerCase() === name.toLowerCase(),
    )?.filePath ?? null
  );
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = Math.min(
        row[j]! + 1,
        row[j - 1]! + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = row[j]!;
      row[j] = next;
    }
  }
  return row[b.length]!;
}

/** Every installed skill name. */
export function skillNames(skillsDir: string): string[] {
  return listedSkills(skillsDir)
    .map((skill) => skill.name)
    .sort();
}

export function nearest(skillsDir: string, name: string): string | null {
  const wanted = name.toLowerCase();
  return (
    skillNames(skillsDir).sort(
      (a, b) =>
        distance(a.toLowerCase(), wanted) - distance(b.toLowerCase(), wanted),
    )[0] ?? null
  );
}

export function loadSkill(
  skillsDir: string,
  name: string,
  args?: string,
): SkillResult {
  const file = resolveFile(skillsDir, name);
  if (!file) {
    const near = nearest(skillsDir, name);
    const found = querySkills(skillsDir, name);
    const alternatives = found.text.startsWith("Candidate")
      ? found
      : near
        ? querySkills(skillsDir, near)
        : null;
    return {
      ok: false,
      text: `Unknown skill "${name}".${near ? ` Nearest installed skill: ${near}.` : ""}${alternatives?.text.startsWith("Candidate") ? `\n${alternatives.text}` : ""}`,
    };
  }
  const dir = dirname(file);
  const body = skillMetadata(readFileSync(file, "utf8")).body;
  return {
    ok: true,
    text: `Base directory for this skill: ${dir}\n\n${body}${args ? `\n\nARGUMENTS: ${args}` : ""}`,
  };
}
