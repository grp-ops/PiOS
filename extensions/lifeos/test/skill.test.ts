import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { compactDescription, loadSkill, querySkills, skillListing } from "../src/skill.ts";
import { installSkills, routeSkills } from "../src/skill-router.ts";
import { callGuard } from "../src/guards.ts";

const skills = join(homedir(), ".claude/skills");
test("ISC-20 returns body and base dir, without frontmatter", () => {
  const r = loadSkill(skills, "assay", "run it");
  expect(r.ok).toBe(true);
  expect(r.text).toContain(
    `Base directory for this skill: ${join(skills, "Assay")}`,
  );
  expect(r.text).not.toContain("short-description:");
  expect(r.text).toContain("ARGUMENTS: run it");
});
test("ISC-8 query returns bounded metadata cards without executing skill bodies", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-query-"));
  for (const [dir, description, blocked] of [
    ["Draft", "Writes prose. USE WHEN write a newsletter in my voice. NOT FOR fiction.", false],
    ["Other", "Writes scripts. USE WHEN prepare build scripts. NOT FOR newsletters.", false],
    ["Secret", "Writes hidden prose. USE WHEN write a newsletter in my voice.", true],
  ] as const) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, "SKILL.md"), `---\nname: ${dir}\ndescription: ${description}\n${blocked ? "disable-model-invocation: true\n" : ""}---\n# SECRET BODY\n`);
  }
  const cards = querySkills(root, "write a newsletter in my voice").text;
  expect(cards).toContain("Draft:");
  expect(cards).toContain("USE WHEN: write a newsletter in my voice");
  expect(cards).toContain("NOT FOR: fiction");
  expect(cards).not.toContain("SECRET BODY");
  expect(cards).not.toContain("Secret:");
  expect(loadSkill(root, "Drat").text).toContain("Candidate skills");
  expect(loadSkill(root, "Draft").text).toContain("SECRET BODY");
});

test("ISC-21 a guard block is reported, an unusable answer or failure refuses, and Pulse empty allow is accepted", async () => {
  const answer = (t: string, status = 200) => async () => ({
    status,
    ok: status >= 200 && status < 300,
    text: async () => t,
  });
  expect(
    (
      await callGuard(
        "skill-guard",
        "Skill",
        {},
        "s",
        answer('{"decision":"block","reason":"no"}'),
      )
    ).blocked,
  ).toBe(true);
  expect(
    (
      await callGuard(
        "skill-guard",
        "Skill",
        {},
        "s",
        answer('{"hookSpecificOutput":{"permissionDecision":"deny"}}'),
      )
    ).blocked,
  ).toBe(true);
  expect(
    (await callGuard("skill-guard", "Skill", {}, "s", answer(""))).blocked,
  ).toBe(false);
  expect(
    (
      await callGuard("skill-guard", "Skill", {}, "s", async () => {
        throw new Error("down");
      })
    ).blocked,
  ).toBe(true);
  expect(
    (await callGuard("skill-guard", "Skill", {}, "s", answer("not json"))).blocked,
  ).toBe(true);
  expect(
    (
      await callGuard(
        "skill-guard",
        "Skill",
        {},
        "s",
        answer('{"decision":"allow"}'),
      )
    ).blocked,
  ).toBe(false);
  expect(
    (
      await callGuard(
        "agent-guard",
        "Agent",
        {},
        "s",
        answer('{"hookSpecificOutput":{"permissionDecision":"allow"}}'),
      )
    ).blocked,
  ).toBe(false);
  expect(
    (await callGuard("skill-guard", "Skill", {}, "s", answer('{"error":"boom"}'))).blocked,
  ).toBe(true);
  expect(
    (await callGuard("skill-guard", "Skill", {}, "s", answer('{"ok":false}'))).blocked,
  ).toBe(true);
  expect(
    (await callGuard("skill-guard", "Skill", {}, "s", answer('{"decision":"deny"}'))).blocked,
  ).toBe(true);
  expect(
    (
      await callGuard(
        "skill-guard",
        "Skill",
        {},
        "s",
        answer('{"decision":"allow"}', 500),
      )
    ).blocked,
  ).toBe(true);
  expect(
    (await callGuard("skill-guard", "Skill", {}, "s", answer("", 503))).blocked,
  ).toBe(true);
  expect(
    (
      await callGuard("skill-guard", "Skill", {}, "s", async () => ({ text: async () => "" }))
    ).blocked,
  ).toBe(true);
  expect(
    (
      await callGuard(
        "skill-guard",
        "Skill",
        {},
        "s",
        async () => ({ status: 200, ok: false, text: async () => "" }),
      )
    ).blocked,
  ).toBe(true);
  expect(
    (
      await callGuard(
        "skill-guard",
        "Skill",
        {},
        "s",
        async () => ({ status: 200, ok: false, text: async () => '{"decision":"allow"}' }),
      )
    ).blocked,
  ).toBe(true);
  expect(
    (await callGuard("skill-guard", "Skill", {}, "s", answer('{"decision":"allow","error":123}'))).blocked,
  ).toBe(true);
  expect(
    (await callGuard("skill-guard", "Skill", {}, "s", answer('{"decision":"allow","error":"boom"}'))).blocked,
  ).toBe(true);
  expect(
    (await callGuard("skill-guard", "Skill", {}, "s", answer('{"decision":"allow","ok":false}'))).blocked,
  ).toBe(true);
  expect(
    (
      await callGuard(
        "skill-guard",
        "Skill",
        {},
        "s",
        answer('{"hookSpecificOutput":{"permissionDecision":"allow"},"decision":"deny"}'),
      )
    ).blocked,
  ).toBe(true);
  expect(
    (
      await callGuard(
        "skill-guard",
        "Skill",
        {},
        "s",
        answer('{"permissionDecision":"allow","decision":"deny"}'),
      )
    ).blocked,
  ).toBe(true);
  expect(
    (
      await callGuard(
        "skill-guard",
        "Skill",
        {},
        "s",
        answer('{"hookSpecificOutput":{"permissionDecision":"deny"},"decision":"allow"}'),
      )
    ).blocked,
  ).toBe(true);
});
test("ISC-22 unknown name names the nearest skill", () => {
  const r = loadSkill(skills, "Assy");
  expect(r.ok).toBe(false);
  expect(r.text).toContain("Assay");
});

test("declared-name: listing and loader agree when the directory differs", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-name-"));
  mkdirSync(join(root, "directory"));
  writeFileSync(join(root, "directory", "SKILL.md"), "---\nname: public-name\ndescription: USE WHEN named fixture\n---\n# Loaded\n");
  expect(skillListing(root)).toContain("- public-name: USE WHEN named fixture");
  expect(loadSkill(root, "public-name")).toMatchObject({ ok: true });
  expect(loadSkill(root, "public-name").text).toContain("# Loaded");
});

test("missing-directory: an absent skills root returns a clean unknown result", () => {
  const root = join(tmpdir(), `missing-skills-${crypto.randomUUID()}`);
  expect(loadSkill(root, "missing")).toEqual({ ok: false, text: 'Unknown skill "missing".' });
});

test("frontmatter-variants: BOM CRLF and folded description stay loadable and route", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-front-"));
  mkdirSync(join(root, "variable"));
  writeFileSync(join(root, "variable", "SKILL.md"), "\ufeff---\r\nname: variable\r\ndescription: >-\r\n  Useful routing. USE WHEN\r\n  distinctive violet widgets.\r\n---\r\n# Loaded body\r\n");
  expect(installSkills(root)[0]?.description).toBe("Useful routing. USE WHEN distinctive violet widgets.");
  expect(skillListing(root)).toContain("variable: Useful routing.");
  expect(routeSkills("please make distinctive violet widgets for me", installSkills(root)).hits.map((h) => h.skill)).toContain("variable");
  expect(loadSkill(root, "variable")).toMatchObject({ ok: true });
  expect(loadSkill(root, "variable").text).not.toContain("description: >-");
});

test("nested-short: catalog reads compact description from metadata", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-short-"));
  mkdirSync(join(root, "compact"));
  writeFileSync(join(root, "compact", "SKILL.md"), "---\nname: compact\nmetadata:\n  short-description: Fast short summary\ndescription: Full description. USE WHEN compact fixture.\n---\n# Body\n");
  expect(installSkills(root)[0]?.shortDescription).toBe("Fast short summary");
});

test("disabled-model: hidden skill cannot be loaded through Skill", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-disabled-"));
  mkdirSync(join(root, "blocked"));
  writeFileSync(join(root, "blocked", "SKILL.md"), "---\nname: blocked\ndescription: USE WHEN blocked fixture\ndisable-model-invocation: true\n---\n# Body\n");
  expect(skillListing(root)).not.toContain("blocked");
  expect(querySkills(root, "blocked fixture").text).not.toContain("blocked:");
  expect(loadSkill(root, "blocked").ok).toBe(false);
});

test("duplicate-name: route, list and loader choose the same stable file", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-duplicate-"));
  for (const dir of ["zeta", "alpha"]) {
    mkdirSync(join(root, dir));
    writeFileSync(join(root, dir, "SKILL.md"), `---\nname: shared\ndescription: USE WHEN ${dir} fixture\n---\n# ${dir}\n`);
  }
  expect(skillListing(root).split("\n").filter((line) => line.startsWith("- shared"))).toEqual(["- shared: USE WHEN alpha fixture"]);
  expect(loadSkill(root, "shared").text).toContain("# alpha");
  expect(querySkills(root, "alpha fixture").text).toContain("USE WHEN: alpha fixture");
  expect(querySkills(root, "alpha fixture").text).not.toContain("zeta fixture");
});

test("yaml-comment: frontmatter comments do not become description text", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-comment-"));
  mkdirSync(join(root, "commented"));
  writeFileSync(join(root, "commented", "SKILL.md"), "---\nname: commented\ndescription: USE WHEN violet widgets\n  # not a routing trigger\n---\n# Body\n");
  expect(installSkills(root)[0]?.description).toBe("USE WHEN violet widgets");
});

test("plain-wrap: plain-scalar YAML continuation survives parsing", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-wrap-"));
  mkdirSync(join(root, "wrapped"));
  writeFileSync(join(root, "wrapped", "SKILL.md"), "---\nname: wrapped\ndescription: USE WHEN violet\n  widgets appear\n---\n# Body\n");
  expect(installSkills(root)[0]?.description).toBe("USE WHEN violet widgets appear");
});

test("no-push-router: auto-discovered SkillRouter push extension is retired", () => {
  expect(existsSync(join(import.meta.dir, "..", "..", "SkillRouter.ts"))).toBe(false);
});

test("compact-short-descriptions: skillListing uses short-description under 20 KB and honors toggles", () => {
  const full = skillListing(skills, { enabled: true, hidden: [] });
  expect(full.length).toBeGreaterThan(50);
  expect(full.length).toBeLessThan(20_000);
  expect(full).not.toContain("USE WHEN");
  expect(compactDescription({ description: "First sentence. Second sentence. USE WHEN a, b." })).toBe("First sentence.");
  expect(compactDescription({ shortDescription: "Short summary", description: "Longer. USE WHEN a." })).toBe("Short summary");
  const off = skillListing(skills, { enabled: false, hidden: [] });
  expect(off.split("\n").every((line) => /^- [^:]+$/.test(line))).toBe(true);
});

test("restraint-clause: Skill tool description includes Codex restraint wording", () => {
  const src = readFileSync(join(import.meta.dir, "..", "index.ts"), "utf8");
  expect(src).toContain("never load a skill based solely on keywords, superficial relevance, or availability");
});

test("interceptor-preview-boundary: Interceptor excludes existing-file Preview and matches browser deploy check", () => {
  const cards = querySkills(skills, "verify deploy of the landing page in Chrome browser").text;
  expect(cards).toContain("- Interceptor:");
  expect(cards).toContain("serving an existing local file through Preview");
});

test("development-readonly-boundary: Development excludes brief read-only ISA questions and matches Checkup", () => {
  const cards = querySkills(skills, "run a full Development Checkup to sync the ISA with production and code").text;
  expect(cards).toContain("- Development:");
  expect(cards).toContain("brief read-only ISA status questions");
});
