// NOTE:
// /skill-descriptions: turns the Skill tool's per-skill descriptions on and off.
//
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SettingItem } from "@earendil-works/pi-tui";
import {
  descriptionVisible,
  listedSkills,
  readPrefs,
  writePrefs,
  type DescriptionPrefs,
} from "./skill.ts";

export const ALL_ID = "__all__";

/** Applies one toggle to prefs; ALL_ID is the master switch. */
export function applyToggle(
  prefs: DescriptionPrefs,
  id: string,
  value: string,
): DescriptionPrefs {
  if (id === ALL_ID) return { ...prefs, enabled: value === "on" };
  const hidden = prefs.hidden.filter((name) => name.toLowerCase() !== id.toLowerCase());
  if (value !== "on") hidden.push(id);
  return { ...prefs, hidden };
}

export function visibleDescriptionCount(
  skills: readonly { name: string }[],
  prefs: DescriptionPrefs,
): number {
  return skills.filter((skill) => descriptionVisible(prefs, skill.name)).length;
}

export function registerSkillDescriptions(
  pi: ExtensionAPI,
  skillsDir: string,
  agentDir: string,
): void {
  pi.registerCommand("skill-descriptions", {
    description:
      "Turn the Skill tool's skill descriptions on or off, all at once or per skill",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("/skill-descriptions needs interactive mode", "error");
        return;
      }
      const { getSettingsListTheme } =
        await import("@earendil-works/pi-coding-agent");
      const { Container, Key, matchesKey, SettingsList, Text } =
        await import("@earendil-works/pi-tui");
      const start = readPrefs(agentDir);
      let prefs = start;
      const skills = listedSkills(skillsDir);
      const items: SettingItem[] = [
        {
          id: ALL_ID,
          label: "ALL DESCRIPTIONS",
          currentValue: start.enabled ? "on" : "off",
          values: ["on", "off"],
        },
        ...skills.map((s) => ({
          id: s.name,
          label: s.name,
          currentValue: start.hidden.some((name) => name.toLowerCase() === s.name.toLowerCase()) ? "off" : "on",
          values: ["on", "off"],
        })),
      ];

      const save = await ctx.ui.custom<boolean>((_tui, theme, _kb, done) => {
        const container = new Container();
        container.addChild(
          new Text(
            theme.fg("accent", theme.bold("Skill descriptions")) +
              theme.fg("dim", "  Ctrl+S save and reload · Esc discard"),
            1,
            1,
          ),
        );
        const list = new SettingsList(
          items,
          Math.min(items.length + 2, 20),
          getSettingsListTheme(),
          (id, value) => {
            prefs = applyToggle(prefs, id, value);
          },
          () => done(false),
          { enableSearch: true },
        );
        container.addChild(list);
        return {
          render: (w: number) => container.render(w),
          invalidate: () => container.invalidate(),
          handleInput: (data: string) =>
            matchesKey(data, Key.ctrl("s"))
              ? done(true)
              : list.handleInput?.(data),
        };
      });

      if (!save) return;
      const before = JSON.stringify({
        e: start.enabled,
        h: [...start.hidden].sort(),
      });
      const after = JSON.stringify({
        e: prefs.enabled,
        h: [...prefs.hidden].sort(),
      });
      if (before === after) return;
      writePrefs(agentDir, prefs);
      const shown = visibleDescriptionCount(skills, prefs);
      ctx.ui.notify(
        `Skill descriptions: ${shown}/${skills.length} on. Reloading so the Skill tool picks it up.`,
        "info",
      );
      await ctx.reload();
    },
  });
}
