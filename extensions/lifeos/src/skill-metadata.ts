export interface SkillMetadata {
  fields: Record<string, string>;
  body: string;
}

/** Parses the skill frontmatter used by the LifeOS catalog. */
export function skillMetadata(source: string): SkillMetadata {
  const text = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!front) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  const lines = front[1]!.split("\n");
  let parent = "";
  let scalar = "";
  for (let i = 0; i < lines.length; i++) {
    const match = /^([ \t]*)([a-z][a-z-]*):\s*(.*)$/i.exec(lines[i]!);
    if (!match) {
      if (scalar && /^[ \t]+[^#\s]/.test(lines[i]!)) fields[scalar] += ` ${lines[i]!.trim()}`;
      continue;
    }
    const nested = match[1]!.length > 0;
    if (!nested) parent = match[2]!;
    if (nested && (parent !== "metadata" || match[2] !== "short-description")) continue;
    const key = nested ? `metadata.${match[2]}` : match[2]!;
    let value = match[3]!.trim();
    if (/^[>|][-+]?\s*$/.test(value)) {
      const folded = value.startsWith(">");
      const block: string[] = [];
      while (i + 1 < lines.length && (lines[i + 1]!.trim() === "" || /^\s/.test(lines[i + 1]!))) {
        block.push(lines[++i]!.trim());
      }
      value = folded ? block.join(" ").replace(/\s+/g, " ").trim() : block.join("\n").trim();
    } else {
      const q = value[0];
      if ((q === '"' || q === "'") && value.endsWith(q))
        value = value.slice(1, -1).replaceAll(`${q}${q}`, q);
    }
    fields[key] = value;
    scalar = value ? key : "";
  }
  return { fields, body: text.slice(front[0].length) };
}
