import { realpathSync } from "node:fs";
import { normalizePath } from "./paths.ts";

const DEV_NULL = /(?:^|\s)\/dev\/null(?=\s|$)/;
const PROHIBITED_LANGUAGE_FILE = /\.(?:pl|pm|rb|php|phtml)$/i;

/** Refuses authored files in languages excluded by the current principal policy. */
export function forbiddenLanguageFile(toolName: string, path: unknown, cwd: string): string | null {
  if ((toolName !== "write" && toolName !== "edit") || typeof path !== "string") return null;
  const target = normalizePath(path, cwd);
  let canonical = target;
  try { canonical = realpathSync(target); } catch { /* new files have no real path */ }
  return PROHIBITED_LANGUAGE_FILE.test(target) || PROHIBITED_LANGUAGE_FILE.test(canonical)
    ? "LifeOS: Perl, Ruby and PHP files are prohibited; edit refused."
    : null;
}

/**
 * Conservative lexical detector: could this command have written a file?
 * Advisory only; command text cannot prove or prevent mutation.
 */
const SUSPECT = [
  /\bsed\b[^\n]*\s-i\b/,
  /\btee\b/,
  /\bdd\b[^\n]*\bof=/,
  /\btruncate\b/,
  /\b(?:patch|applypatch)\b/,
  /\bgit\s+(?:apply|am|checkout\s+\-\-|restore|reset\s+\-\-hard|clean)\b/,
  /\b(?:cp|mv|rsync|install|rm)\b/,
  /(?:^|\s)(?:node|bun|deno|python3?|perl|ruby|php)\s+-[ec]\b/,
  /\b(?:writeFile|WriteFile|writeFileSync|appendFile|SaveFile)\b/,
  /\bmake\b/,
];

const REDIRECT = /(?:^|[^0-9<>])>{1,2}(?!>)/;

export function shellWriteSuspect(command: string): boolean {
  if (SUSPECT.some((re) => re.test(command))) return true;
  if (!REDIRECT.test(command)) return false;
  // A command redirecting only into /dev/null writes nothing worth flagging.
  const targets = command.split(REDIRECT).slice(1);
  return targets.some((tail) => {
    const word = tail.trim().split(/[\s;&|)]/)[0] ?? "";
    return word !== "" && word !== "/dev/null" && !DEV_NULL.test(tail);
  });
}

export function shellWriteHint(isa: string): string {
  return `[lifeos] This shell command may have written files governed by ${isa}, which the edit tools would have held until that ISA was read in full. The command was not blocked. Confirm the change serves a criterion in ${isa}, or revert it.`;
}
