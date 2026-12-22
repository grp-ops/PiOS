// Expand context-file @path imports before Pi renders the system prompt.
// External approvals last for this extension session; headless runs leave them literal.
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mapClaudePathToSnapshot, proxySnapshotDir } from "./lifeos/src/portable.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey, Text, truncateToWidth } from "@earendil-works/pi-tui";

const MAX_IMPORT_DEPTH = 4;
const MAX_IMPORT_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024;
const IMPORT = /(^|[\s(])@((?:\\ |[^\s`"'<>])+)/g;

function isInside(directory: string, path: string): boolean {
  const fromDirectory = relative(directory, path);
  return (
    fromDirectory === "" ||
    (fromDirectory !== ".." &&
      !fromDirectory.startsWith(`..${sep}`) &&
      !isAbsolute(fromDirectory))
  );
}

function tryRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** Personal config roots whose own context files may follow external @imports without prompting. */
export function trustedPersonalRoots(
  agentDir: string,
  claudeDir: string = process.env.CLAUDE_CONFIG_DIR ?? resolve(homedir(), ".claude"),
  snapDir: string = proxySnapshotDir(),
): string[] {
  const candidates = [agentDir, claudeDir, resolve(claudeDir, "LIFEOS", "USER"), snapDir];
  const roots: string[] = [];
  for (const dir of candidates) {
    const real = tryRealpath(dir);
    if (real && !roots.includes(real)) roots.push(real);
  }
  return roots;
}

/** Expand @path imports in a markdown file,
 * leaving denied or missing imports literal. */
export async function expandContextImports(
  content: string,
  source: string,
  cwd: string,
  agentDir: string,
  approveExternal: (path: string) => Promise<boolean>,
  claudeDir?: string,
): Promise<string> {
  const projectRoot = realpathSync(cwd);
  const realSource = realpathSync(source);
  const personal = trustedPersonalRoots(agentDir, claudeDir).some((root) =>
    isInside(root, realSource),
  );
  const used = { bytes: 0 };

  async function expand(
    text: string,
    file: string,
    depth: number,
    stack: Set<string>,
  ): Promise<string> {
    let fenced = false;
    let fenceChar = "";
    let fenceLength = 0;
    const lines = text.split(/(\r?\n)/);
    for (let i = 0; i < lines.length; i += 2) {
      const line = lines[i];
      const fence = /^\s*(`{3,}|~{3,})/.exec(line);
      if (fence) {
        if (!fenced) {
          fenced = true;
          fenceChar = fence[1][0];
          fenceLength = fence[1].length;
        } else if (
          fence[1][0] === fenceChar &&
          fence[1].length >= fenceLength
        ) {
          fenced = false;
        }
        continue;
      }
      if (fenced) continue;
      const pieces = line.split(/(`+[^`]*`+)/g);
      for (let j = 0; j < pieces.length; j += 2) {
        const original = pieces[j];
        let output = "";
        let last = 0;
        for (const match of original.matchAll(IMPORT)) {
          const start = match.index!;
          const raw = match[2].replace(/[.,;:!?)]*$/, "");
          const suffix = match[2].slice(raw.length);
          output += original.slice(last, start) + match[1];
          last = start + match[0].length;
          if (!raw || depth >= MAX_IMPORT_DEPTH) {
            output += `@${match[2]}`;
            continue;
          }
          const name = raw.replace(/\\ /g, " ");
          const home = process.env.HOME?.trim() || homedir();
          const resolvedClaude = claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? resolve(home, ".claude");
          const rawCandidate = name.startsWith("~/.claude/")
            ? resolve(resolvedClaude, name.slice("~/.claude/".length))
            : name.startsWith("~/")
              ? resolve(home, name.slice(2))
              : resolve(dirname(file), name);
          const candidate = existsSync(rawCandidate)
            ? rawCandidate
            : (mapClaudePathToSnapshot(rawCandidate) ?? rawCandidate);
          let imported: string;
          try {
            const target = realpathSync(candidate);
            const info = statSync(target);
            if (
              !info.isFile() ||
              info.size > MAX_IMPORT_BYTES ||
              stack.has(target) ||
              used.bytes + info.size > MAX_TOTAL_BYTES
            ) {
              output += `@${match[2]}`;
              continue;
            }
            if (
              !personal &&
              !isInside(projectRoot, target) &&
              !(await approveExternal(target))
            ) {
              output += `@${match[2]}`;
              continue;
            }
            imported = readFileSync(target, "utf8");
            used.bytes += info.size;
            const next = new Set(stack);
            next.add(target);
            const expanded = await expand(imported, target, depth + 1, next);
            output += `\n<imported_file path="${target.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">\n${expanded}\n</imported_file>\n${suffix}`;
          } catch {
            output += `@${match[2]}`;
          }
        }
        pieces[j] = output + original.slice(last);
      }
      lines[i] = pieces.join("");
    }
    return lines.join("");
  }

  return expand(content, source, 0, new Set([realpathSync(source)]));
}

export default function (pi: ExtensionAPI) {
  const decisions = new Map<string, boolean>();
  async function expandFiles(
    files: Array<{ path: string; content: string }>,
    ctx: ExtensionContext,
  ) {
    for (const file of files) {
      if (!file.content.includes("@")) continue;
      file.content = await expandContextImports(
        file.content,
        file.path,
        ctx.cwd,
        resolve(
          process.env.PI_CODING_AGENT_DIR ?? resolve(homedir(), ".pi", "agent"),
        ),
        async (path) => {
          const key = `${realpathSync(ctx.cwd)}\0${path}`;
          if (decisions.has(key)) return decisions.get(key)!;
          if (!ctx.hasUI) return false;
          const approved = await ctx.ui.confirm(
            "Import outside working directory?",
            `${file.path}\nimports ${path}`,
          );
          decisions.set(key, approved);
          return approved;
        },
      );
    }
  }

  pi.on("before_agent_start", async (event, ctx) => {
    await expandFiles(event.systemPromptOptions.contextFiles, ctx);
  });

  pi.registerCommand("context-links", {
    description: "Show linked project context files",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/context-links needs an interactive session", "warning");
        return;
      }
      const files = (ctx.getSystemPromptOptions().contextFiles ?? []).map(
        (file) => ({ ...file }),
      );
      await expandFiles(files, ctx);
      const preview = [
        "Project-specific instructions and guidelines:",
        ...files.map(
          ({ path, content }) =>
            `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
        ),
      ].join("\n\n");
      await ctx.ui.custom((tui, theme, _keys, done) => {
        const text = new Text(preview, 0, 0);
        let offset = 0;
        let widthLast = 0;
        let lines: readonly string[] = [];
        return {
          render(width: number) {
            if (width !== widthLast) {
              widthLast = width;
              lines = text.render(width);
            }
            const height = Math.max(4, Math.min(24, tui.terminal.rows - 5));
            offset = Math.min(offset, Math.max(0, lines.length - height));
            const title = theme.fg(
              "muted",
              truncateToWidth(
                "Linked Context (not entire system prompt)",
                width,
              ),
            );
            const footer = theme.fg(
              "dim",
              truncateToWidth(
                `${Math.min(offset + 1, lines.length)}-${Math.min(offset + height, lines.length)} / ${lines.length}  ↑↓ scroll · j/k · Esc close`,
                width,
              ),
            );
            return [title, ...lines.slice(offset, offset + height), footer];
          },
          invalidate() {
            widthLast = 0;
          },
          handleInput(data: string) {
            if (matchesKey(data, "escape") || data === "q")
              return done(undefined);
            if (matchesKey(data, "up")) offset = Math.max(0, offset - 1);
            if (matchesKey(data, "down")) offset++;
            if (matchesKey(data, "k")) offset = Math.max(0, offset - 1);
            if (matchesKey(data, "j")) offset += 1;
            tui.requestRender();
          },
        };
      });
    },
  });
}
