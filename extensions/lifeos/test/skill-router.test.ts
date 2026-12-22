import { afterAll, expect, test } from "bun:test";
import {
  formatShortlistMessage,
  installSkills,
  parseUseWhen,
  routeSkills,
  selectRouteMode,
} from "../src/skill-router.ts";

process.env.PI_SKILL_ROUTER_LOG = "0";
const subagentSession = process.env.PI_SUBAGENT_SESSION;
const subagentId = process.env.PI_SUBAGENT_ID;
delete process.env.PI_SUBAGENT_SESSION;
delete process.env.PI_SUBAGENT_ID;
afterAll(() => {
  if (subagentSession !== undefined) process.env.PI_SUBAGENT_SESSION = subagentSession;
  if (subagentId !== undefined) process.env.PI_SUBAGENT_ID = subagentId;
});

test("ISC-10 LifeOS USE WHEN with no colon parses, and NOT FOR is left out", () => {
  const p = parseUseWhen(
    "Does research. USE WHEN research, extensive research, deep investigation. NOT FOR papers (ArXiv), raw page fetching.",
  );
  expect(p).toEqual(["research", "extensive research", "deep investigation"]);
  expect(parseUseWhen("x. DO NOT USE WHEN: drafting")).toEqual([]);
});
test("no-skills: the install's skills are read when pi's list is empty, and route", () => {
  const skills = installSkills();
  expect(skills.length).toBeGreaterThan(50);
  expect(skills.find((s) => s.name === "Research")?.description).toContain(
    "USE WHEN",
  );
  expect(
    routeSkills(
      "please do some extensive research on heat pumps for me",
      skills,
    ).hits.map((h) => h.skill),
  ).toContain("Research");
  expect(
    routeSkills(
      "verify deploy of the landing page in the browser",
      skills,
    ).hits.map((h) => h.skill),
  ).toContain("Interceptor");
});

// Seam tests for the 20261104-pi-skill-routing climb: the extension handler, not routeSkills.
import SkillRouter, { branchLoadedSkills, routingPrompt, searchSkills, selectCandidates, settledTurnRows, writeRoutingRow } from "../src/skill-router.ts";
import { skillListing } from "../src/skill.ts";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Loaded = { name: string; description: string; filePath: string };

function harness() {
  const handlers = new Map<string, (e: any, c: any) => any>();
  SkillRouter({
    on: (name: string, h: (e: any, c: any) => any) => handlers.set(name, h),
  } as any);
  const ctx = {
    sessionManager: {
      getSessionId: () => "0123456789abcdef",
      getBranch: () => [],
    },
  } as any;
  return (prompt: string, loaded: Loaded[]) =>
    handlers.get("before_agent_start")?.(
      {
        messageType: "user",
        prompt,
        systemPromptOptions: { skills: loaded },
      },
      ctx,
    )?.message?.content as string | undefined;
}

const piSkill: Loaded = {
  name: "humanizer",
  description: "Rewrites AI text. USE WHEN humanize, de-slop, resume voice.",
  filePath: "/tmp/pios-test/.agents/skills/Humanizer/SKILL.md",
};

test("lifeos-available-with-native: install skills route while pi has its own skills loaded", () => {
  const out = harness()(
    "please do some extensive research on heat pumps for me",
    [piSkill],
  );
  expect(out).toBeDefined();
  expect(out!).toContain("Research");
});

test("lifeos-only: a native duplicate never replaces the LifeOS path", () => {
  const out = harness()(
    "verify deploy of the landing page in the browser",
    [
      piSkill,
      {
        name: "Interceptor",
        description:
          "Verifies web output in real Chrome. USE WHEN verify deploy, browser check, screenshot the page.",
        filePath: "/pi/discovered/Interceptor/SKILL.md",
      },
    ],
  );
  expect(out).toContain('"Interceptor"');
  expect(out).not.toContain("/SKILL.md");
  expect(out).not.toContain("/pi/discovered/Interceptor/SKILL.md");
});

test("ISC-13 checking pi skill infrastructure is not testing a skill artifact", () => {
  const catalog = selectCandidates(installSkills());
  for (const prompt of [
    "I've reloaded the session, want to check that the new skill tool update works with query?",
    "check the Skill tool query",
    "check the skill router implementation",
    "test the Skill tool query results",
    "does Skill(query) return the right cards?",
  ]) {
    const hits = routeSkills(prompt, catalog, { mode: "local" }).hits.map((hit) => hit.skill);
    expect(hits, prompt).toEqual([]);
  }
  for (const prompt of [
    "please validate the Writing skill frontmatter",
    "test the Research skill instructions",
    "update the CreateSkill skill description",
  ]) {
    const hits = routeSkills(prompt, catalog, { mode: "local" }).hits.map((hit) => hit.skill);
    expect(hits, prompt).toContain("CreateSkill");
  }
  const incidental = routeSkills(
    "please use Interceptor to verify the page in the browser and expect the skill router fires",
    catalog,
    { mode: "local" },
  );
  expect(incidental.hits.map((hit) => hit.skill)).toContain("Interceptor");
});

test("lifeos-only: a native-only skill cannot become an unloadable hint", () => {
  const out = harness()("please humanize this draft and remove AI prose", [piSkill]);
  expect(out ?? "").not.toContain('"humanizer"');
  expect(selectCandidates(installSkills()).some((s) => s.name === "humanizer")).toBe(false);
});

test("disable-model-invocation: excluded from the install source too", () => {
  const dir = mkdtempSync(join(tmpdir(), "sr-skills-"));
  for (const [name, flag] of [
    ["Widgets", ""],
    ["Gadgets", "disable-model-invocation: true"],
  ] as const) {
    const sub = join(dir, name);
    mkdirSync(sub, { recursive: true });
    writeFileSync(
      join(sub, "SKILL.md"),
      `---\nname: ${name}\ndescription: "Builds things. USE WHEN ${name.toLowerCase()} widgets, ${name.toLowerCase()} gadget work."\n${flag}\n---\n`,
    );
  }
  const install = installSkills(dir);
  const names0 = install.map((s) => s.name);
  expect(names0).toContain("Widgets");
  expect(names0).toContain("Gadgets");
  const candidates = selectCandidates(install);
  const names = new Set(candidates.map((s) => s.name));
  expect(names.has("Widgets")).toBe(true);
  expect(names.has("Gadgets")).toBe(false);
  expect(candidates.map((s) => s.name)).not.toContain("Gadgets");
  expect(skillListing(dir)).not.toContain("Gadgets");
  expect(
    routeSkills("do some widgets gadget work for me", candidates).hits.map(
      (h) => h.skill,
    ),
  ).toEqual(["Widgets"]);
});

test("cache-refresh: new and edited LifeOS skills refresh the catalog in-process", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-cache-"));
  const first = join(root, "first");
  mkdirSync(first);
  const file = join(first, "SKILL.md");
  writeFileSync(file, "---\nname: first\ndescription: USE WHEN first fixture\n---\n# First\n");
  expect(installSkills(root)).toHaveLength(1);
  const second = join(root, "second");
  mkdirSync(second);
  writeFileSync(join(second, "SKILL.md"), "---\nname: second\ndescription: USE WHEN second fixture\n---\n# Second\n");
  expect(installSkills(root).map((s) => s.name)).toContain("second");
  writeFileSync(file, "---\nname: first\ndescription: USE WHEN first changed fixture\n---\n# First\n");
  expect(installSkills(root).find((s) => s.name === "first")?.description).toContain("changed fixture");
});

test("bad-skill-isolation: malformed skill leaves healthy catalog available", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-bad-"));
  mkdirSync(join(root, "Good"));
  mkdirSync(join(root, "Bad"));
  mkdirSync(join(root, "Bad", "SKILL.md"));
  writeFileSync(join(root, "Good", "SKILL.md"), "---\nname: Good\ndescription: USE WHEN good fixture\n---\n# Good\n");
  expect(installSkills(root).map((s) => s.name)).toContain("Good");
});

test("task-scoped: repeated prompts are silent, distinct work can nudge again", () => {
  const fire = harness();
  const first = fire("please do some extensive research on heat pumps", [piSkill]);
  const repeated = fire("please do some extensive research on heat pumps", [piSkill]);
  const newTask = fire("now do some extensive research on solar panels", [piSkill]);
  expect(first).toBeDefined();
  expect(repeated).toBeUndefined();
  expect(newTask).toBeDefined();
});

test("name-alone: a bare skill name routes nothing", () => {
  expect(harness()("tell me what fluxbox is about please", [piSkill])).toBeUndefined();
  expect(
    routeSkills("tell me what fluxbox is about", matcherFixtures).hits.length,
  ).toBe(0);
});

test("name-corroborated: the name plus a matching trigger routes that skill", () => {
  const hits = routeSkills(
    "set the fluxcapacitor for fluxbox now please",
    matcherFixtures,
  ).hits;
  expect(hits.map((h) => h.skill)).toContain("Fluxbox");
  expect(hits.find((h) => h.skill === "Fluxbox")!.phrase).toContain("fluxbox");
});

test("ISC-23 name-in-list: a skill whose only trigger is its own name routes nothing", () => {
  const hits = routeSkills(
    "glassbox came up in the other thread, ignore it now",
    matcherFixtures,
  ).hits;
  expect(hits.map((h) => h.skill)).not.toContain("Glassbox");
});

test("degraded-phrase: a single stray word routes nothing while an intact phrase routes", () => {
  const hits = routeSkills(
    "can you handle for me today please",
    matcherFixtures,
  ).hits;
  expect(hits.map((h) => h.skill)).not.toContain("Boxwright");
  expect(
    routeSkills("please check work output for me now", matcherFixtures).hits.map(
      (h) => h.skill,
    ),
  ).toContain("Boxwright");
});

test("lone-word-silent: lone passing words like origin or diagnose do not fire", () => {
  expect(
    routeSkills(
      "cd ~/llama.cpp && git fetch -q origin master && diagnose the build",
      installSkills(),
    ).hits,
  ).toEqual([]);
});

test("bm25f-real-prompts: catches fix a bug, superior approach, and assay the output", () => {
  const skills = installSkills();
  expect(routeSkills("fix a bug", skills).hits[0]?.skill).toBe("Development");
  expect(
    routeSkills(
      "I feel like there should be a superior approach to this without semantic analysis",
      skills,
    ).hits[0]?.skill,
  ).toBe("Superior");
  expect(
    routeSkills("assay the output of this run before you show it to me", skills, {
      mode: "local",
    }).hits[0]?.skill,
  ).toBe("Assay");
});

test("not-for-penalty: terms named in NOT FOR reduce that skill's score", () => {
  const skills = [
    {
      name: "Research",
      description:
        "Deep web research. USE WHEN research papers, investigate topic. NOT FOR arxiv papers, pdf reading.",
      shortDescription: "Web research",
      filePath: "/fixture/Research/SKILL.md",
    },
    {
      name: "ArXiv",
      description: "Reads arxiv papers and pdf research. USE WHEN arxiv papers, pdf reading.",
      shortDescription: "ArXiv paper reader",
      filePath: "/fixture/ArXiv/SKILL.md",
    },
  ];
  const hits = routeSkills("read these arxiv papers pdf for me", skills).hits;
  expect(hits[0]?.skill).toBe("ArXiv");
  expect(hits.map((h) => h.skill)).not.toContain("Research");
});

test("shortlist-format-and-mode: advisory cards include shortDescription and local mode auto-detects", () => {
  const card = formatShortlistMessage([
    {
      skill: "Development",
      filePath: "/skills/Development/SKILL.md",
      phrase: "fix bug",
      score: 65,
      shortDescription: "Build or fix code against an ISA.",
      notFor: "pure research",
    },
  ]);
  expect(card).toContain("Candidate skills for this turn");
  expect(card).toContain("Build or fix code against an ISA.");
  expect(card).not.toContain("/skills/Development/SKILL.md");
  expect(card).toContain("NOT FOR: pure research");
  expect(selectRouteMode("qwen3.8-flash-next", "local-qwen38-flash-next")).toBe("local");
  expect(selectRouteMode("gemini-4-neon", "antigravity")).toBe("strict");
});

test("generic-adjacent: separated generic words stay silent while adjacent bigram routes", () => {
  expect(
    routeSkills("check the browser work and tell me why", matcherFixtures).hits.map(
      (h) => h.skill,
    ),
  ).not.toContain("Boxwright");
  expect(
    routeSkills("please check work output for me now", matcherFixtures).hits.map(
      (h) => h.skill,
    ),
  ).toContain("Boxwright");
});

const matcherFixtures = [
  {
    name: "Fluxbox",
    description:
      "Tunes the flux hardware. USE WHEN fluxcapacitor, warpcore, set for fluxbox.",
    filePath: "/fixture/Fluxbox/SKILL.md",
  },
  {
    name: "Boxwright",
    description: "Boxes and checks. USE WHEN check work, pack crate, handle for.",
    filePath: "/fixture/Boxwright/SKILL.md",
  },
  {
    name: "Glassbox",
    description: "Watches glass. USE WHEN glassbox.",
    filePath: "/fixture/Glassbox/SKILL.md",
  },
];

test("branch-loaded: only successful exact Skill calls suppress future nudges", () => {
  const branch = [
    { type: "message", message: { role: "assistant", content: [
      { type: "toolCall", id: "a", name: "Skill", arguments: { skill: "Research" } },
      { type: "toolCall", id: "b", name: "Skill", arguments: { query: "writing" } },
      { type: "toolCall", id: "c", name: "Skill", arguments: { skill: "Writing" } },
    ] } },
    { type: "message", message: { role: "toolResult", toolCallId: "a", isError: false } },
    { type: "message", message: { role: "toolResult", toolCallId: "b", isError: false } },
    { type: "message", message: { role: "toolResult", toolCallId: "c", isError: true } },
  ];
  expect([...branchLoadedSkills(branch)]).toEqual(["research"]);
  const handlers = new Map<string, (e: any, c: any) => any>();
  SkillRouter({ on: (name: string, h: (e: any, c: any) => any) => handlers.set(name, h) } as any);
  const ctx = { sessionManager: { getSessionId: () => "fixture", getBranch: () => branch } } as any;
  handlers.get("session_start")?.({}, ctx);
  expect(handlers.get("before_agent_start")?.({ messageType: "user", prompt: "extensive research on heat pumps" }, ctx)).toBeUndefined();
});

test("follow-up context uses the previous task, not the current confirmation", () => {
  const branch = [
    { type: "message", message: { role: "user", content: [{ type: "text", text: "extensive research on heat pumps" }] } },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "yes do it" }] } },
  ];
  expect(routingPrompt("yes do it", branch)).toBe("extensive research on heat pumps\nyes do it");
  expect(routingPrompt("please inspect logs", branch)).toBe("please inspect logs");
  const proposal = [branch[0], { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Do you want to change the footer?" }] } }];
  expect(routingPrompt("yes do it", proposal)).toBe("yes do it");
});

test("task identity includes every line, even when the first line is blank", () => {
  const fire = harness();
  const first = fire("\nextensive research on heat pumps", [piSkill]);
  const second = fire("\nextensive research on solar panels", [piSkill]);
  expect(first).toBeDefined();
  expect(second).toBeDefined();
});

test("pull search ranks candidates even when strict nudge abstains", () => {
  const skills = installSkills();
  expect(routeSkills("write a newsletter in my voice", skills).hits).toEqual([]);
  expect(searchSkills("write a newsletter in my voice", skills)[0]?.skill).toBe("Writing");
  expect(searchSkills("Writing", skills)[0]?.skill).toBe("Writing");
  expect(searchSkills("Writ", skills)[0]?.skill).toBe("Writing");
});

test("settled turn joins only successful loads after the latest user message", () => {
  const handlers = new Map<string, (e: any, c: any) => any>();
  SkillRouter({ on: (name: string, h: (e: any, c: any) => any) => handlers.set(name, h) } as any);
  const branch: any[] = [{ type: "message", message: { role: "user", content: "research for old task" } }];
  const ctx = { sessionManager: { getSessionId: () => "fixture", getBranch: () => branch } } as any;
  handlers.get("before_agent_start")?.({ messageType: "user", prompt: "extensive research on heat pumps" }, ctx);
  branch.push({ type: "message", message: { role: "user", content: "extensive research on heat pumps" } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "Skill", arguments: { skill: "Research" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "a", isError: false } });
  handlers.get("agent_settled")?.({}, ctx);
  expect(handlers.get("before_agent_start")?.({ messageType: "user", prompt: "more extensive research on heat pumps" }, ctx)).toBeUndefined();
});

test("queued user turns keep separate candidate-to-load joins", () => {
  const branch = [
    { type: "message", message: { role: "user", content: "extensive research on heat pumps" } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "Skill", arguments: { skill: "Research" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "a", isError: false } },
    { type: "message", message: { role: "user", content: "write a newsletter in my voice" } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "b", name: "Skill", arguments: { skill: "Writing" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "b", isError: false } },
  ];
  const rows = settledTurnRows([
    { session: "s", outcome: "fired", candidates: ["Research"] },
    { session: "s", outcome: "fired", candidates: ["Writing"] },
  ], branch);
  expect(rows.map((row) => row.loaded)).toEqual([["research"], ["writing"]]);
  expect(rows.map((row) => row.candidates)).toEqual([["Research"], ["Writing"]]);
});

test("telemetry records abstentions and rotates instead of silently stopping", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-log-"));
  writeRoutingRow(root, { outcome: "abstained" }, 1);
  writeRoutingRow(root, { outcome: "turn", candidates: [], loaded: ["Research"] }, 1);
  const archive = readdirSync(join(root, "state")).find((name) => name.startsWith("skill-router-routing-"));
  expect(archive).toBeDefined();
  expect(readFileSync(join(root, "state", archive!), "utf8")).toContain('"abstained"');
  expect(readFileSync(join(root, "state", "skill-router-routing.jsonl"), "utf8")).toContain('"turn"');
});

test("offline-only: prompt routing works without a classifier or network", () => {
  const handlers = new Map<string, (e: any, c: any) => any>();
  SkillRouter({ on: (name: string, h: (e: any, c: any) => any) => handlers.set(name, h) } as any);
  const ctx = { cwd: "/tmp", sessionManager: { getSessionId: () => "fixture", getBranch: () => [] },
    modelRegistry: { findOfType: () => { throw new Error("no classifier calls"); } } } as any;
  const result = handlers.get("before_agent_start")?.({ messageType: "user",
    prompt: "please do some extensive research on heat pumps for me" }, ctx);
  expect(result?.message?.details?.backend).toBe("bm25f");
  expect(result?.message?.content).toContain("Research");
});
