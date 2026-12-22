#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const USAGE = [
  "Usage: bun scripts/leak-scan.ts [options]",
  "",
  "Scans tracked files (and optionally full git history or staged changes) for hardcoded home paths, Tailscale CGNAT IPs, NAS mounts, personal configs, and optional local private terms.",
  "",
  "Options:",
  "  -h, --help      Show usage and exit 0 with zero side effects",
  "  --all-history   Scan working tree tracked files plus all git commits",
  "  --staged        Scan only staged files in the git index",
  "  --root <dir>    Repository root to scan (default: cwd)",
].join("\n");

interface LeakRule {
  id: string;
  regex: RegExp;
  allowIn?: (file: string, line: string) => boolean;
}

const FILE_PATH_RULES: LeakRule[] = [
  {
    id: "forbidden-personal-path",
    regex:
      /^(?:ISA\.md|extraction\.md|skills\/ComfyUI|skills\/Upgrade|prompts\/cti\.md|prompts\/cheatsheet\.md|extensions\/RexAgentState\.ts|cmd\/pi-proxy|trust\.json|settings\.json)(?:\/|$)/,
  },
];

const RULES: LeakRule[] = [
  {
    id: "hardcoded-home-path",
    regex: /\/(?:home|Users)\/[A-Za-z0-9._-]+/,
    allowIn: (_file, line) =>
      /\/(?:home|Users)\/(?:<user>|example)\b/.test(line),
  },
  {
    id: "nas-mount",
    regex: /\/mnt\/nas\b/i,
  },
  {
    id: "tailscale-cgnat-ip",
    regex:
      /\b100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.\d{1,3}\.\d{1,3}\b/,
    allowIn: (file, line) =>
      (file.endsWith("transport.ts") && line.includes("100.64.0.0")) ||
      (file.endsWith("transport.test.ts") && line.includes("100.64.0.1")),
  },
  {
    id: "personal-hardware-or-server",
    regex: /\b(?:dual-4090|local-qwen|local-deepseek|voice-cpu)\b/i,
  },
  {
    id: "named-user-in-guard",
    regex: /\btell [A-Z][a-z]+ what you need\b/,
  },
];

function loadExtraPrivateTerms(): LeakRule[] {
  const path =
    process.env.PIOS_PRIVATE_TERMS_FILE ||
    join(homedir(), ".config", "pios", "private-leak-terms.txt");
  if (!existsSync(path)) return [];
  const terms = readFileSync(path, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  return terms.map((term, idx) => ({
    id: `private-term-${idx + 1}`,
    regex: new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"),
  }));
}

export interface LeakFinding {
  source: string;
  line: number;
  rule: string;
  excerpt: string;
}

/** Scans text content line by line against structural rules plus optional local private terms. */
export function scanText(
  source: string,
  content: string,
  extraRules: LeakRule[] = [],
): LeakFinding[] {
  const findings: LeakFinding[] = [];
  const allRules = [...RULES, ...extraRules];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const rule of allRules) {
      if (!rule.regex.test(line)) continue;
      if (rule.allowIn?.(source, line)) continue;
      findings.push({
        source,
        line: i + 1,
        rule: rule.id,
        excerpt: line.trim().slice(0, 140),
      });
    }
  }
  return findings;
}

function buildMinimalEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "LANG", "TERM", "USER", "TMPDIR"]) {
    const val = process.env[key];
    if (val) env[key] = val;
  }
  return env;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    env: buildMinimalEnv(),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function isExempt(file: string): boolean {
  return (
    file === "scripts/leak-scan.ts" ||
    file.endsWith("/scripts/leak-scan.ts")
  );
}

/** Runs the leak scanner against tracked files, staged files, or full git history. */
export function runLeakScan(opts: {
  root: string;
  allHistory?: boolean;
  staged?: boolean;
}): LeakFinding[] {
  const findings: LeakFinding[] = [];
  const extraRules = loadExtraPrivateTerms();
  const files = opts.staged
    ? git(opts.root, ["diff", "--cached", "--name-only", "--diff-filter=ACMR"])
        .split("\n")
        .filter(Boolean)
    : git(opts.root, ["ls-files"]).split("\n").filter(Boolean);

  for (const file of files) {
    if (isExempt(file)) continue;
    const abs = resolve(opts.root, file);
    if (!existsSync(abs)) continue;
    for (const rule of FILE_PATH_RULES) {
      if (rule.regex.test(file)) {
        findings.push({ source: file, line: 0, rule: rule.id, excerpt: file });
      }
    }
    const content = opts.staged
      ? git(opts.root, ["show", `:${file}`])
      : readFileSync(abs, "utf8");
    findings.push(...scanText(file, content, extraRules));
  }

  if (opts.allHistory) {
    let commits: string[] = [];
    try {
      commits = git(opts.root, ["rev-list", "--all"])
        .split("\n")
        .filter(Boolean);
    } catch {
      commits = [];
    }
    for (const commit of commits) {
      const treeFiles = git(opts.root, ["ls-tree", "-r", "--name-only", commit])
        .split("\n")
        .filter(Boolean);
      for (const file of treeFiles) {
        if (isExempt(file)) continue;
        for (const rule of FILE_PATH_RULES) {
          if (rule.regex.test(file)) {
            findings.push({ source: `${commit.slice(0, 7)}:${file}`, line: 0, rule: rule.id, excerpt: file });
          }
        }
        const content = git(opts.root, ["show", `${commit}:${file}`]);
        findings.push(
          ...scanText(`${commit.slice(0, 7)}:${file}`, content, extraRules),
        );
      }
    }
  }

  return findings;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  let allHistory = false;
  let staged = false;
  let root = process.cwd();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      console.log(USAGE);
      process.exit(0);
    } else if (arg === "--all-history") {
      allHistory = true;
    } else if (arg === "--staged") {
      staged = true;
    } else if (arg === "--root" && argv[i + 1]) {
      root = resolve(argv[++i]!);
    } else {
      console.error(`leak-scan: unknown option: ${arg}`);
      process.exit(2);
    }
  }

  const findings = runLeakScan({ root, allHistory, staged });
  if (findings.length === 0) {
    console.log("leak-scan: 0 findings");
    process.exit(0);
  }
  for (const f of findings.slice(0, 50)) {
    console.error(`[${f.rule}] ${f.source}:${f.line} ${f.excerpt}`);
  }
  console.error(`leak-scan: ${findings.length} finding(s)`);
  process.exit(1);
}
