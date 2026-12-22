import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { prefsPath, readPrefs, skillListing, writePrefs } from "../src/skill.ts";
import { ALL_ID, applyToggle, visibleDescriptionCount } from "../src/skill-descriptions.ts";
import { listedSkills } from "../src/skill.ts";

const skills = join(homedir(), ".claude", "skills");
const line = (listing: string, name: string) => listing.split("\n").find((l) => l.startsWith(`- ${name}`));

test("ISC-27 with no prefs file every compact description is on", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-"));
  expect(readPrefs(dir)).toEqual({ enabled: true, hidden: [] });
  const assay = line(skillListing(skills, readPrefs(dir)), "Assay") ?? "";
  expect(assay).toMatch(/^- Assay: \S+/);
  expect(assay).not.toContain("USE WHEN");
});

test("ISC-27 one skill off lists its name alone; the others keep descriptions", () => {
  const out = skillListing(skills, { enabled: true, hidden: ["Assay"] });
  expect(line(out, "Assay")).toBe("- Assay");
  expect(line(out, "Interceptor")).toMatch(/^- Interceptor: /);
});

test("ISC-27 the master switch off lists names only, and the skill set is unchanged", () => {
  const on = skillListing(skills);
  const off = skillListing(skills, { enabled: false, hidden: [] });
  expect(off.split("\n").every((l) => /^- [^:]+$/.test(l))).toBe(true);
  expect(off.split("\n").length).toBe(on.split("\n").length);
});

test("ISC-27 toggles round-trip through the prefs file in the agent dir", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-"));
  let p = readPrefs(dir);
  p = applyToggle(p, "Assay", "off");
  p = applyToggle(p, ALL_ID, "off");
  writePrefs(dir, p);
  expect(prefsPath(dir)).toBe(join(dir, "state", "skill-descriptions.json"));
  expect(readPrefs(dir)).toEqual({ enabled: false, hidden: ["Assay"] });
  writePrefs(dir, applyToggle(applyToggle(readPrefs(dir), "Assay", "on"), ALL_ID, "on"));
  expect(readPrefs(dir)).toEqual({ enabled: true, hidden: [] });
});

test("visibility-count: stale and mixed-case hidden names reflect installed skills", () => {
  const prefs = { enabled: true, hidden: ["assay", "Gone"] };
  const available = listedSkills(skills);
  expect(line(skillListing(skills, prefs), "Assay")).toBe("- Assay");
  expect(visibleDescriptionCount(available, prefs)).toBe(available.length - 1);
  expect(applyToggle(prefs, "Assay", "on").hidden).toEqual(["Gone"]);
});

test("ISC-27 a broken prefs file falls back to all on", () => {
  const dir = mkdtempSync(join(tmpdir(), "sd-"));
  mkdirSync(join(dir, "state"));
  writeFileSync(prefsPath(dir), "{not json");
  expect(readPrefs(dir)).toEqual({ enabled: true, hidden: [] });
  expect(readFileSync(prefsPath(dir), "utf8")).toBe("{not json");
});
