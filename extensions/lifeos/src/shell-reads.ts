import { normalizePath } from "./paths.ts";

const LEADING_CD = /^\s*cd\s+("[^"]+"|'[^']+'|\S+)\s*(?:&&|;)/;

function shellSegments(command: string): string[] {
  if (command.includes("$(") || command.includes("`") || command.includes("<<")) return [];
  const parts: string[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;
  let commentAt = -1;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (commentAt >= 0) {
      if (char === "\n") {
        parts.push(command.slice(start, commentAt).trim());
        start = i + 1;
        commentAt = -1;
      }
      continue;
    }
    if (char === "\\" && quote !== "'") { i++; continue; }
    if (char === "'" || char === '"') {
      if (!quote) quote = char;
      else if (quote === char) quote = null;
      continue;
    }
    if (!quote && char === "#" && (i === 0 || /\s/.test(command[i - 1]!))) {
      commentAt = i;
      continue;
    }
    if (quote || !char || !";&|\n".includes(char)) continue;
    parts.push(command.slice(start, i).trim());
    if ((char === "&" || char === "|") && command[i + 1] === char) i++;
    start = i + 1;
  }
  if (quote) return [];
  parts.push(command.slice(start, commentAt >= 0 ? commentAt : undefined).trim());
  return parts.filter(Boolean);
}

function shellWords(segment: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let active = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i]!;
    if (char === "\\" && quote !== "'") {
      if (++i === segment.length) return null;
      word += segment[i];
      active = true;
    } else if (char === "'" || char === '"') {
      if (!quote) { quote = char; active = true; }
      else if (quote === char) quote = null;
      else word += char;
    } else if (!quote && /\s/.test(char)) {
      if (active) words.push(word);
      word = "";
      active = false;
    } else if (!quote && (char === ">" || char === "<")) {
      return null;
    } else {
      word += char;
      active = true;
    }
  }
  if (quote) return null;
  if (active) words.push(word);
  return words;
}

/** Full-viewer ISA.md operands; tool output must separately prove the full file was shown. */
export function isaPathsRead(command: string, cwd: string): string[] {
  const cd = LEADING_CD.exec(command)?.[1]?.replace(/^["']|["']$/g, "");
  const base = cd ? normalizePath(cd, cwd) : cwd;
  const paths = shellSegments(command).flatMap((segment) => {
    const words = shellWords(segment);
    if (!words || !["cat", "bat", "batcat"].includes(words[0] ?? "")) return [];
    const flags = words.slice(1, -1);
    if (words.length < 2 || flags.some((flag) => !["--", "--plain", "--style=plain"].includes(flag))) return [];
    const path = words.at(-1)!;
    return path === "ISA.md" || path.endsWith("/ISA.md") ? [normalizePath(path, base)] : [];
  });
  return [...new Set(paths)];
}
