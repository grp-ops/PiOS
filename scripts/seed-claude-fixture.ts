#!/usr/bin/env bun
// Seeds a minimal read-only stock upstream LifeOS fixture directory for testing and harness drives.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const USAGE = "Usage: bun scripts/seed-claude-fixture.ts <target-dir> [--readonly]";

const argv = process.argv.slice(2);
if (argv.includes("-h") || argv.includes("--help") || argv.length === 0) {
  console.log(USAGE);
  process.exit(0);
}

const target = resolve(argv[0]!);
const readonly = argv.includes("--readonly");

mkdirSync(join(target, "LIFEOS", "TOOLS"), { recursive: true });
mkdirSync(join(target, "LIFEOS", "USER", "PRINCIPAL"), { recursive: true });
mkdirSync(join(target, "LIFEOS", "USER", "DIGITAL_ASSISTANT"), { recursive: true });
mkdirSync(join(target, "LIFEOS", "USER", "CONFIG"), { recursive: true });
mkdirSync(join(target, "skills", "SampleSkill"), { recursive: true });
mkdirSync(join(target, "skills", "Assay"), { recursive: true });
mkdirSync(join(target, "skills", "Interceptor"), { recursive: true });
mkdirSync(join(target, "skills", "Development"), { recursive: true });
mkdirSync(join(target, "skills", "Preview"), { recursive: true });

writeFileSync(
  join(target, "LIFEOS", "CONSTITUTION.md"),
  "# LifeOS Constitution (Fixture)\n\nMove the user from current state to ideal state.\n",
);
writeFileSync(
  join(target, "LIFEOS", "USER", "PRINCIPAL", "PRINCIPAL_IDENTITY.md"),
  "# Principal Identity\n\n- Name: Sample User\n",
);
writeFileSync(
  join(target, "LIFEOS", "USER", "DIGITAL_ASSISTANT", "DA_IDENTITY.md"),
  "# DA Identity\n\n- Name: assistant\n",
);
writeFileSync(
  join(target, "LIFEOS", "USER", "CONFIG", "PREFERENCES.md"),
  "# Preferences\n\n- Generic fixture preferences.\n",
);
writeFileSync(
  join(target, "settings.json"),
  JSON.stringify({ daidentity: { name: "assistant" }, hooks: {} }, null, 2) + "\n",
);
writeFileSync(
  join(target, "skills", "SampleSkill", "SKILL.md"),
  "---\nname: SampleSkill\ndescription: Sample upstream skill fixture. USE WHEN testing skill search and loading.\n---\n\n# SampleSkill\n\nFixture body.\n",
);
writeFileSync(
  join(target, "skills", "Assay", "SKILL.md"),
  "---\nname: Assay\nshort-description: Evaluates prompts and models with asserts and judges.\ndescription: Evaluates prompts, models, and agents with code asserts and judges. USE WHEN running evals or benchmarks.\n---\n\n# Assay\n\nFixture Assay skill body.\n",
);
writeFileSync(
  join(target, "skills", "Interceptor", "SKILL.md"),
  "---\nname: Interceptor\nshort-description: Browser verification and live page inspection.\ndescription: Drives real Chrome for browser deploy checks, UI inspection, and DOM verification. USE WHEN verifying a live deployed page in the browser. NOT FOR serving an existing local file through Preview.\n---\n\n# Interceptor\n\nFixture Interceptor body.\n",
);
writeFileSync(
  join(target, "skills", "Development", "SKILL.md"),
  "---\nname: Development\nshort-description: Builds, tests, modifies, and checks up software against its ISA.\ndescription: Builds, tests, modifies, and runs Checkup on software against its ISA. USE WHEN implementing code changes or running Development Checkup. NOT FOR brief read-only ISA status questions.\n---\n\n# Development\n\nFixture Development body.\n",
);
writeFileSync(
  join(target, "skills", "Preview", "SKILL.md"),
  "---\nname: Preview\nshort-description: Previews local files and directories over HTTP.\ndescription: Serves an existing local file or directory for preview. USE WHEN previewing a local HTML or markdown file.\n---\n\n# Preview\n\nFixture Preview body.\n",
);
writeFileSync(
  join(target, "LIFEOS", "TOOLS", "HookBridge.ts"),
  [
    "#!/usr/bin/env bun",
    "const verb = process.argv[2] ?? '';",
    "switch (verb) {",
    "  case \"version\": console.log(JSON.stringify({ version: '2.1.354', raw: '2.1.354 (fixture)' })); break;",
    "  case \"band-state\": console.log(JSON.stringify({ ok: true, nudges: [] })); break;",
    "  case \"agents-line\": console.log(JSON.stringify({ line: '' })); break;",
    "  case \"workflow-card\": console.log(JSON.stringify({ lines: [] })); break;",
    "  default: process.stderr.write(`unknown verb: ${verb}\\n`); process.exit(1);",
    "}",
    "",
  ].join("\n"),
);

if (readonly) {
  chmodSync(target, 0o555);
}

console.log(`seeded fixture at ${target}`);
