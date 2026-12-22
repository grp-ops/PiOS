import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SettingItem } from "@earendil-works/pi-tui";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const HEADER = [
  "# then_run trusted repos: one absolute repo root per line (the directory holding a real .git folder).",
  "# Rows of an ISA.md inside a listed repo run on edit (read-only allowlist only). MEMORY/WORK task ISAs are always trusted.",
].join("\n");

export interface RepoEntry {
  raw: string;
  resolved: string | null;
  exists: boolean;
  validGit: boolean;
}

export interface RepoMutationResult {
  ok: boolean;
  message: string;
  changed?: boolean;
  entry?: string;
}

export interface RepoUiItem {
  id: string;
  label: string;
  description?: string;
  enabled: boolean;
}

/** Path to the principal's then_run repo allowlist inside the LifeOS install. */
export function thenRunReposPath(install: string): string {
  return join(install, "LIFEOS", "USER", "CONFIG", "then-run-repos.txt");
}

function expandHome(p: string, home = homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

/** Formats an absolute path with a leading ~ when inside the user's home directory. */
export function compactHome(p: string, home = homedir()): string {
  const realHome = existsSync(home) ? realpathSync(home) : home;
  if (p === realHome) return "~";
  if (p.startsWith(`${realHome}/`)) return `~/${p.slice(realHome.length + 1)}`;
  if (p === home) return "~";
  if (p.startsWith(`${home}/`)) return `~/${p.slice(home.length + 1)}`;
  return p;
}

/** True only when dir contains a real .git directory (never a .git file or symlink). */
export function hasRealGitDir(dir: string): boolean {
  const git = join(dir, ".git");
  if (!existsSync(git)) return false;
  try {
    return statSync(git).isDirectory() && realpathSync(git) === git;
  } catch {
    return false;
  }
}

/** Walks up from target to find the nearest ancestor holding a real .git directory. */
export function findGitRepoRoot(target: string, cwd = process.cwd(), home = homedir()): string | null {
  const abs = resolve(cwd, expandHome(target, home));
  let cur: string;
  try {
    cur = realpathSync(abs);
    if (!statSync(cur).isDirectory()) cur = dirname(cur);
  } catch {
    return null;
  }
  for (;;) {
    const git = join(cur, ".git");
    if (existsSync(git)) {
      return hasRealGitDir(cur) ? cur : null;
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** Reads every non-comment entry from then-run-repos.txt with live path and .git status. */
export function listTrustedRepos(file: string, home = homedir()): RepoEntry[] {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: RepoEntry[] = [];
  for (const rawLine of text.split("\n")) {
    const raw = rawLine.replace(/#.*/, "").trim();
    if (!raw) continue;
    const expanded = expandHome(raw, home);
    try {
      const resolved = realpathSync(expanded);
      out.push({ raw, resolved, exists: true, validGit: hasRealGitDir(resolved) });
    } catch {
      out.push({ raw, resolved: null, exists: false, validGit: false });
    }
  }
  return out;
}

/** Builds searchable TUI items with an unlisted current git repo surfaced first for one-key toggle. */
export function buildRepoUiItems(file: string, cwd = process.cwd(), home = homedir()): RepoUiItem[] {
  const entries = listTrustedRepos(file, home);
  const cwdRoot = findGitRepoRoot(cwd, cwd, home);
  const items: RepoUiItem[] = [];
  if (cwdRoot && !entries.some((e) => e.resolved === cwdRoot)) {
    const compact = compactHome(cwdRoot, home);
    items.push({
      id: compact,
      label: compact,
      description: "current repo (not listed)",
      enabled: false,
    });
  }
  for (const entry of entries) {
    const tags: string[] = [];
    if (cwdRoot && entry.resolved === cwdRoot) tags.push("current repo");
    if (!entry.exists) tags.push("missing");
    else if (!entry.validGit) tags.push("no .git");
    items.push({
      id: entry.raw,
      label: entry.raw,
      ...(tags.length ? { description: tags.join(", ") } : {}),
      enabled: true,
    });
  }
  return items;
}

/** Applies a set of enabled repo entries back to then-run-repos.txt while preserving comment lines. */
export function applyRepoUiState(
  file: string,
  enabledEntries: readonly string[],
): { total: number; added: number; removed: number } {
  const wanted = new Set(enabledEntries);
  const current = existsSync(file) ? readFileSync(file, "utf8") : `${HEADER}\n`;
  const lines = current.split("\n");
  const seen = new Set<string>();
  let removed = 0;
  const kept: string[] = [];
  for (const line of lines) {
    const raw = line.replace(/#.*/, "").trim();
    if (!raw) {
      kept.push(line);
      continue;
    }
    if (wanted.has(raw) && !seen.has(raw)) {
      seen.add(raw);
      kept.push(line);
    } else {
      removed += 1;
    }
  }
  let added = 0;
  for (const entry of enabledEntries) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    kept.push(entry);
    added += 1;
  }
  const normalized = kept.join("\n").replace(/\n+$/, "") + "\n";
  if (added > 0 || removed > 0 || !existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, normalized, "utf8");
  }
  return { total: seen.size, added, removed };
}

/** Adds the resolved git repo root for target (or cwd when omitted) without duplicating existing roots. */
export function addTrustedRepo(
  file: string,
  target?: string,
  cwd = process.cwd(),
  home = homedir(),
): RepoMutationResult {
  const root = findGitRepoRoot(target?.trim() || cwd, cwd, home);
  if (!root) {
    return {
      ok: false,
      message: `Refused: "${target?.trim() || cwd}" is not inside a directory with a real .git folder.`,
    };
  }
  const existing = listTrustedRepos(file, home);
  const hit = existing.find((e) => e.resolved === root);
  if (hit) {
    return {
      ok: true,
      changed: false,
      entry: hit.raw,
      message: `Already trusted: ${hit.raw} (${file})`,
    };
  }
  const entry = compactHome(root, home);
  const current = existsSync(file) ? readFileSync(file, "utf8") : `${HEADER}\n`;
  const prefix = current.endsWith("\n") || current.length === 0 ? current : `${current}\n`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${prefix}${entry}\n`, "utf8");
  return {
    ok: true,
    changed: true,
    entry,
    message: `Added ${entry} to ${file}`,
  };
}

/** Removes a matching entry by literal text or resolved path while preserving comments and other lines. */
export function removeTrustedRepo(
  file: string,
  target: string,
  cwd = process.cwd(),
  home = homedir(),
): RepoMutationResult {
  const wanted = target.trim();
  if (!wanted) return { ok: false, message: "Usage: /then-run-repos remove <path>" };
  if (!existsSync(file)) return { ok: false, message: `Not found: ${file}` };
  let wantedReal: string | null = null;
  try {
    wantedReal = realpathSync(resolve(cwd, expandHome(wanted, home)));
  } catch {
    wantedReal = null;
  }
  const lines = readFileSync(file, "utf8").split("\n");
  let removed: string | null = null;
  const kept = lines.filter((line) => {
    const raw = line.replace(/#.*/, "").trim();
    if (!raw) return true;
    if (raw === wanted) {
      removed = raw;
      return false;
    }
    if (wantedReal) {
      try {
        if (realpathSync(expandHome(raw, home)) === wantedReal) {
          removed = raw;
          return false;
        }
      } catch {
        /* ignore missing */
      }
    }
    return true;
  });
  if (!removed) {
    return { ok: false, message: `No matching entry for "${wanted}" in ${file}` };
  }
  writeFileSync(file, kept.join("\n").replace(/\n*$/, "\n"), "utf8");
  return {
    ok: true,
    changed: true,
    entry: removed,
    message: `Removed ${removed} from ${file}`,
  };
}

/** Formats the trusted-repos summary including current workspace status. */
export function formatTrustedReposSummary(
  file: string,
  cwd = process.cwd(),
  home = homedir(),
): string {
  const entries = listTrustedRepos(file, home);
  const cwdRoot = findGitRepoRoot(cwd, cwd, home);
  const cwdTrusted = !!cwdRoot && entries.some((e) => e.resolved === cwdRoot);
  const cwdStatus = cwdRoot
    ? `${compactHome(cwdRoot, home)} (${cwdTrusted ? "trusted" : "not listed"})`
    : `${compactHome(cwd, home)} (no .git root)`;
  const validCount = entries.filter((e) => e.validGit).length;
  const lines = entries.map((e) => {
    const mark = e.validGit ? "ok" : e.exists ? "no-.git" : "missing";
    return `  [${mark}] ${e.raw}`;
  });
  return [
    `then_run trusted repos (${validCount}/${entries.length} valid): ${file}`,
    `Current repo: ${cwdStatus}`,
    ...lines,
    "Usage: /then-run-repos [list | add [path] | remove <path>]",
  ].join("\n");
}

/** Dispatches explicit /then-run-repos subcommands (list, add, remove). */
export function handleThenRunReposCommand(
  args: string,
  file: string,
  cwd = process.cwd(),
  home = homedir(),
): { ok: boolean; text: string } {
  const trimmed = args.trim();
  if (!trimmed || trimmed === "list") {
    return { ok: true, text: formatTrustedReposSummary(file, cwd, home) };
  }
  const [sub, ...rest] = trimmed.split(/\s+/);
  const target = rest.join(" ").trim();
  if (sub === "add") {
    const res = addTrustedRepo(file, target || undefined, cwd, home);
    return { ok: res.ok, text: res.message };
  }
  if (sub === "remove" || sub === "rm") {
    const res = removeTrustedRepo(file, target, cwd, home);
    return { ok: res.ok, text: res.message };
  }
  return {
    ok: false,
    text: `Unknown subcommand "${sub}". Usage: /then-run-repos [list | add [path] | remove <path>]`,
  };
}

export function registerThenRunRepos(pi: ExtensionAPI, install: string): void {
  const file = thenRunReposPath(install);
  pi.registerCommand("then-run-repos", {
    description:
      "Browse, toggle, or add trusted git repos in LIFEOS/USER/CONFIG/then-run-repos.txt",
    handler: async (args, ctx) => {
      const trimmed = (args ?? "").trim();
      if (trimmed) {
        const result = handleThenRunReposCommand(trimmed, file, ctx.cwd);
        ctx.ui.notify(result.text, result.ok ? "info" : "error");
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify(formatTrustedReposSummary(file, ctx.cwd), "info");
        return;
      }
      const { getSettingsListTheme } = await import("@earendil-works/pi-coding-agent");
      const { Container, Key, matchesKey, SettingsList, Text } = await import("@earendil-works/pi-tui");

      let uiItems = buildRepoUiItems(file, ctx.cwd);
      const state = new Map(uiItems.map((item) => [item.id, item.enabled]));
      const initialEnabled = new Set(uiItems.filter((item) => item.enabled).map((item) => item.id));

      for (;;) {
        const settingItems: SettingItem[] = uiItems.map((item) => ({
          id: item.id,
          label: item.label,
          ...(item.description ? { description: item.description } : {}),
          currentValue: state.get(item.id) ? "on" : "off",
          values: ["on", "off"],
        }));

        const action = await ctx.ui.custom<"save" | "add" | "cancel">((_tui, theme, _kb, done) => {
          const container = new Container();
          container.addChild(
            new Text(
              theme.fg("accent", theme.bold("then_run trusted repos")) +
                theme.fg("dim", "  Ctrl+A add · Ctrl+S save · Esc discard"),
              1,
              1,
            ),
          );
          container.addChild(new Text(theme.fg("dim", compactHome(file)), 1, 0));
          const list = new SettingsList(
            settingItems,
            Math.min(Math.max(settingItems.length + 2, 6), 20),
            getSettingsListTheme(),
            (id, value) => {
              state.set(id, value === "on");
            },
            () => done("cancel"),
            { enableSearch: true },
          );
          container.addChild(list);
          return {
            render: (w: number) => container.render(w),
            invalidate: () => container.invalidate(),
            handleInput: (data: string) => {
              if (matchesKey(data, Key.ctrl("s"))) return done("save");
              if (matchesKey(data, Key.ctrl("a"))) return done("add");
              return list.handleInput?.(data);
            },
          };
        });

        if (action === "cancel") return;

        if (action === "add") {
          const cwdRoot = findGitRepoRoot(ctx.cwd, ctx.cwd);
          const placeholder = cwdRoot ? compactHome(cwdRoot) : "~/projects/";
          const entered = await ctx.ui.input("Add trusted git repo path:", placeholder);
          if (entered === undefined || !entered.trim()) continue;
          const root = findGitRepoRoot(entered.trim(), ctx.cwd);
          if (!root) {
            ctx.ui.notify(
              `Refused: "${entered.trim()}" is not inside a directory with a real .git folder.`,
              "error",
            );
            continue;
          }
          const entry = compactHome(root);
          if (!state.has(entry)) {
            uiItems = [{ id: entry, label: entry, description: "pending add", enabled: true }, ...uiItems];
          }
          state.set(entry, true);
          continue;
        }

        const enabledEntries = uiItems.filter((item) => state.get(item.id)).map((item) => item.id);
        const unchanged =
          enabledEntries.length === initialEnabled.size &&
          enabledEntries.every((id) => initialEnabled.has(id));
        if (unchanged) return;
        const delta = applyRepoUiState(file, enabledEntries);
        ctx.ui.notify(
          `then_run repos: ${delta.total} trusted (+${delta.added} added, -${delta.removed} removed).`,
          "info",
        );
        return;
      }
    },
  });
}
