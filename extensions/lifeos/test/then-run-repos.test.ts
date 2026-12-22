import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addTrustedRepo,
  applyRepoUiState,
  buildRepoUiItems,
  formatTrustedReposSummary,
  handleThenRunReposCommand,
  listTrustedRepos,
  registerThenRunRepos,
  removeTrustedRepo,
} from "../src/then-run-repos.ts";

test("lists, adds from nested cwd, deduplicates, and removes trusted repos", () => {
  const home = mkdtempSync(join(tmpdir(), "trr-home-"));
  const repo = join(home, "projects", "demo");
  const nested = join(repo, "src", "lib");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(nested, { recursive: true });
  const file = join(home, "then-run-repos.txt");

  const added = addTrustedRepo(file, undefined, nested, home);
  expect(added.ok).toBe(true);
  expect(added.changed).toBe(true);
  expect(added.entry).toBe("~/projects/demo");

  const dup = addTrustedRepo(file, repo, nested, home);
  expect(dup.ok).toBe(true);
  expect(dup.changed).toBe(false);

  const entries = listTrustedRepos(file, home);
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({ raw: "~/projects/demo", exists: true, validGit: true });

  const summary = formatTrustedReposSummary(file, nested, home);
  expect(summary).toContain("(1/1 valid)");
  expect(summary).toContain("~/projects/demo (trusted)");

  const removed = removeTrustedRepo(file, "~/projects/demo", home, home);
  expect(removed.ok).toBe(true);
  expect(listTrustedRepos(file, home)).toEqual([]);
  expect(readFileSync(file, "utf8")).toContain("# then_run trusted repos:");
});

test("refuses non-git directories and symlink .git directories", () => {
  const home = mkdtempSync(join(tmpdir(), "trr-reject-"));
  const plain = join(home, "plain");
  const realGit = join(home, "real-git");
  const symRepo = join(home, "sym-repo");
  mkdirSync(plain, { recursive: true });
  mkdirSync(realGit, { recursive: true });
  mkdirSync(symRepo, { recursive: true });
  symlinkSync(realGit, join(symRepo, ".git"));
  const file = join(home, "then-run-repos.txt");

  expect(addTrustedRepo(file, plain, home, home).ok).toBe(false);
  expect(addTrustedRepo(file, symRepo, home, home).ok).toBe(false);
  expect(listTrustedRepos(file, home)).toEqual([]);
});

test("TUI helpers surface unlisted current repo first and apply toggles while preserving comments", () => {
  const home = mkdtempSync(join(tmpdir(), "trr-ui-"));
  const alpha = join(home, "alpha");
  const beta = join(home, "beta");
  mkdirSync(join(alpha, ".git"), { recursive: true });
  mkdirSync(join(beta, ".git"), { recursive: true });
  const file = join(home, "then-run-repos.txt");
  writeFileSync(file, "# header comment\n~/alpha\n~/gone\n", "utf8");

  const items = buildRepoUiItems(file, beta, home);
  expect(items[0]).toMatchObject({ id: "~/beta", enabled: false, description: "current repo (not listed)" });
  expect(items[1]).toMatchObject({ id: "~/alpha", enabled: true });
  expect(items[2]).toMatchObject({ id: "~/gone", enabled: true, description: "missing" });

  const delta = applyRepoUiState(file, ["~/beta", "~/alpha"]);
  expect(delta).toEqual({ total: 2, added: 1, removed: 1 });
  const text = readFileSync(file, "utf8");
  expect(text).toContain("# header comment");
  expect(text).toContain("~/alpha");
  expect(text).toContain("~/beta");
  expect(text).not.toContain("~/gone");
});

test("command dispatcher and pi registration open interactive TUI with no args and handle subcommands", async () => {
  const home = mkdtempSync(join(tmpdir(), "trr-cmd-"));
  const repo = join(home, "myrepo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const file = join(home, "LIFEOS", "USER", "CONFIG", "then-run-repos.txt");

  expect(handleThenRunReposCommand("add", file, repo, home).ok).toBe(true);
  expect(handleThenRunReposCommand("list", file, repo, home).text).toContain("myrepo");
  expect(handleThenRunReposCommand("bogus", file, repo, home).ok).toBe(false);

  const commands: Record<string, { description: string; handler: (a: string, c: any) => Promise<void> }> = {};
  registerThenRunRepos(
    { registerCommand: (name: string, def: any) => { commands[name] = def; } } as any,
    home,
  );
  expect(commands["then-run-repos"]?.description).toContain("then-run-repos.txt");

  let customOpened = false;
  await commands["then-run-repos"]!.handler("", {
    cwd: repo,
    hasUI: true,
    ui: {
      custom: async () => { customOpened = true; return "cancel"; },
      notify: () => {},
      input: async () => undefined,
    },
  });
  expect(customOpened).toBe(true);
});
