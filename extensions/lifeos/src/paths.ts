import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The LifeOS install pi reads from. */
export const INSTALL = process.env.LIFEOS_INSTALL ?? join(homedir(), ".claude");
/** The pi agent directory: pi's own default unless overridden. */
export const AGENT_DIR =
  process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");

/** The spellings pi itself resolves before a file tool runs. */
export function normalizePath(path: string, cwd: string): string {
  let p = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (p.startsWith("file:")) p = fileURLToPath(p);
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return isAbsolute(p) ? p : resolve(cwd, p);
}
