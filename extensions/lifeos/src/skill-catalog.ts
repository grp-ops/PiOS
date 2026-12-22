import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveSkillsDir } from "./portable.ts";
import { skillMetadata } from "./skill-metadata.ts";

export interface SkillSource {
  name: string;
  description: string;
  filePath: string;
  shortDescription?: string;
  disableModelInvocation?: boolean;
}

const cache = new Map<string, { signature: string; skills: SkillSource[] }>();

export function installSkills(
  dir = resolveSkillsDir(),
): SkillSource[] {
  try {
    const files = readdirSync(dir).sort().map((entry) => join(dir, entry, "SKILL.md"))
      .filter((file) => existsSync(file));
    const signature = files.map((file) => {
      try {
        const stat = statSync(file, { bigint: true });
        return `${file}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      } catch {
        return `${file}:unreadable`;
      }
    }).join("|");
    const previous = cache.get(dir);
    if (previous?.signature === signature) return previous.skills;
    const skills: SkillSource[] = [];
    for (const filePath of files) {
      try {
        const { fields } = skillMetadata(readFileSync(filePath, "utf8"));
        if (!fields.description) continue;
        skills.push({
          name: fields.name ?? basename(dirname(filePath)),
          description: fields.description,
          shortDescription: fields["metadata.short-description"] ?? fields["short-description"],
          filePath,
          disableModelInvocation: fields["disable-model-invocation"] === "true",
        });
      } catch {
        continue;
      }
    }
    cache.set(dir, { signature, skills });
    return skills;
  } catch {
    cache.delete(dir);
    return [];
  }
}

const candidatesCache = new WeakMap<readonly SkillSource[], SkillSource[]>();

export function selectCandidates(install: readonly SkillSource[]): SkillSource[] {
  const cached = candidatesCache.get(install);
  if (cached) return cached;
  const seen = new Set<string>();
  const candidates = install.filter((skill) => {
    const key = skill.name.toLowerCase();
    if (skill.disableModelInvocation || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  candidatesCache.set(install, candidates);
  return candidates;
}

export function listedSkills(dir: string): SkillSource[] {
  return [...selectCandidates(installSkills(dir))].sort((a, b) => a.name.localeCompare(b.name));
}
