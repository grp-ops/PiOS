import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  isKeyRelease,
  parseKey,
  truncateToWidth,
  visibleWidth,
  type Color,
} from "@earendil-works/pi-tui";

export interface LifeosQuotaSnapshot {
  claude?: Array<{ label: string; pct: number; resetsAt?: string | null }>;
  codex?: Array<{ label: string; pct: number; resetsAt?: string | null }>;
  antigravity?: { fiveLeft: number | null; weekLeft: number | null } | null;
}

export interface LifeosWorkQueue {
  open: number;
  urgent: number;
}

export interface LifeosPersonalState {
  mood: number | null;
  energy: number | null;
}

export interface LifeosBandState {
  isa?: { slug: string; progress: string; icon?: string; label?: string; state?: string } | null;
  state?: LifeosPersonalState | null;
  place?: string | null;
  doctor?: string | null;
  clock?: string | null;
  health?: string | null;
  memory?: string | null;
  nudges?: Array<{ text: string; severity: "critical" | "warn" | "info" }>;
  badges?: { voice?: boolean; fast?: boolean; ultracode?: boolean };
}

export interface LifeosStatusPayload extends LifeosBandState {
  usage?: LifeosQuotaSnapshot;
  work?: LifeosWorkQueue | null;
}

export interface FooterState {
  model: string;
  cwd: string;
  branch?: string | null;
  context: number | null;
  weather: string | null;
  place?: string | null;
  clock?: string | null;
  vram: { used: number; total: number } | null;
  shells?: number;
  shellFocused?: boolean;
  quota?: string | LifeosQuotaSnapshot | null;
  quotaProvider?: string | null;
  work?: LifeosWorkQueue | null;
  badges?: { voice?: boolean; fast?: boolean; ultracode?: boolean } | null;
}

export type FooterColorToken =
  | "accent"
  | "error"
  | "warning"
  | "success"
  | "dim"
  | "muted"
  | "text"
  | "mdLink"
  | "syntaxVariable";

export type FooterBgToken =
  | "toolPendingBg"
  | "userMessageBg"
  | "customMessageBg"
  | "searchMatchBg"
  | "toolSuccessBg"
  | "toolErrorBg";

/** Theme surface the footer reads; tests supply a stub. */
export interface FooterTheme {
  colors: Readonly<Record<string, Color>>;
  fg(color: FooterColorToken, text: string): string;
  style(
    text: string,
    options: {
      fg?: FooterColorToken | Color;
      bg?: FooterBgToken | Color;
      bold?: boolean;
      dim?: boolean;
    },
  ): string;
}

/** Unstyled theme: palette-free output for galleries, fixtures and plain probes. */
export const plainTheme: FooterTheme = {
  colors: {},
  fg: (_color, text) => text,
  style: (text) => text,
};

export function clean(value: string): string {
  return stripVTControlCharacters(value.slice(0, 4096))
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
}

function fit(value: string, width: number): string {
  return truncateToWidth(value, width, "…", true);
}

type PanelKind =
  | "quiet"
  | "anchor"
  | "accent"
  | "focus"
  | "path"
  | "weather"
  | "context"
  | "quota"
  | "vram"
  | "vramWarn"
  | "vramHot";

function panel(
  theme: FooterTheme,
  kind: PanelKind,
  content: string,
  budget: number,
): string {
  const width = budget;
  if (width <= 0) return "";
  const inner = Math.max(0, width - 2);
  const text = fit(content, width <= 2 ? width : inner);
  const padding = " ".repeat(Math.max(0, inner - visibleWidth(text)));
  const body = width > 2 ? ` ${text}${padding} ` : text;
  if (kind === "anchor") {
    return theme.style(body, {
      fg: theme.colors["userMessageBg"],
      bg: theme.colors["text"],
      bold: true,
    });
  }
  if (kind === "focus") {
    return theme.style(body, {
      fg: theme.colors["userMessageBg"],
      bg: theme.colors["accent"] ?? theme.colors["text"],
      bold: true,
    });
  }
  if (kind === "accent") {
    return theme.style(body, { fg: "accent", bg: "customMessageBg" });
  }
  if (kind === "path") {
    return theme.style(body, { fg: "mdLink", bg: "userMessageBg" });
  }
  if (kind === "weather") {
    return theme.style(body, { fg: "syntaxVariable", bg: "toolPendingBg" });
  }
  if (kind === "context") {
    return theme.style(body, { fg: "text", bg: "customMessageBg" });
  }
  if (kind === "quota") {
    return theme.style(body, { fg: "warning", bg: "searchMatchBg" });
  }
  if (kind === "vram") {
    return theme.style(body, { fg: "success", bg: "toolSuccessBg" });
  }
  if (kind === "vramWarn") {
    return theme.style(body, { fg: "warning", bg: "searchMatchBg" });
  }
  if (kind === "vramHot") {
    return theme.style(body, { fg: "error", bg: "toolErrorBg" });
  }
  return theme.style(body, { fg: "text", bg: "toolPendingBg" });
}

export function compactPath(cwd: string, home = homedir()): string {
  const path = clean(cwd);
  return path === home
    ? "~"
    : path.startsWith(home + "/")
      ? "~" + path.slice(home.length)
      : path;
}

function pathTail(path: string, width: number): string {
  if (visibleWidth(path) <= width) return path;
  const parts = path.split("/").filter(Boolean);
  while (parts.length > 1 && visibleWidth("…/" + parts.join("/")) > width)
    parts.shift();
  return fit("…/" + parts.join("/"), width).trimEnd();
}

const SEPARATOR = "│";

function separator(theme: FooterTheme): string {
  return theme.fg("dim", SEPARATOR);
}

function barColour(percent: number): FooterColorToken {
  return percent >= 95 ? "error" : percent >= 80 ? "warning" : "accent";
}

function meter(theme: FooterTheme, percent: number, width: number): string {
  const eighths = Math.round((percent / 100) * width * 8);
  let full = Math.floor(eighths / 8);
  let frac = eighths % 8;
  if (frac === 7) {
    full += 1;
    frac = 0;
  }
  const partial =
    frac >= 5 ? "▓" : frac >= 3 ? "▒" : frac >= 1 ? "░" : "";
  return (
    theme.fg(barColour(percent), "█".repeat(full) + partial) +
    theme.fg("dim", "░".repeat(Math.max(0, width - full - (partial ? 1 : 0))))
  );
}

/** Formats complete, labelled quota windows from the active provider. */
export function formatQuotaChip(
  usage: LifeosQuotaSnapshot | null | undefined,
  provider?: string | null,
  maxWidth = 32,
  now = new Date(),
): string | null {
  if (!usage || maxWidth < 8) return null;
  const prov = (provider ?? "").toLowerCase();
  const source = prov.includes("codex") || prov.includes("openai")
    ? "codex"
    : prov.includes("anthropic") || prov.includes("claude")
      ? "claude"
      : prov.includes("antigravity") || prov.includes("gemini")
        ? "antigravity"
        : null;
  if (!source) return null;
  const prefix = source === "codex" ? "CO:" : source === "claude" ? "CC:" : "AG:";
  const windows = source === "antigravity"
    ? [
        { label: "5H", left: usage.antigravity?.fiveLeft, reset: "" },
        { label: "WK", left: usage.antigravity?.weekLeft, reset: "" },
      ]
    : (usage[source] ?? []).filter((w) => w.label === "5H" || w.label === "WK").map((w) => {
        const epoch = w.resetsAt ? Date.parse(w.resetsAt) : NaN;
        const expired = Number.isFinite(epoch) && epoch <= now.getTime();
        let reset = "";
        if (Number.isFinite(epoch) && !expired) {
          const remaining = epoch - now.getTime();
          reset = remaining < 60 * 60_000
            ? `${Math.max(1, Math.ceil(remaining / 60_000))}m`
            : remaining < 24 * 60 * 60_000
              ? `${Math.ceil(remaining / (60 * 60_000))}h`
              : `${Math.ceil(remaining / (24 * 60 * 60_000))}d`;
        }
        return { label: w.label, left: expired ? null : 100 - w.pct, reset };
      });
  const valid = windows.filter((w) => typeof w.left === "number" && Number.isFinite(w.left) && w.left >= 0 && w.left <= 100)
    .sort((a, b) => (a.label === "5H" ? 0 : 1) - (b.label === "5H" ? 0 : 1));
  if (!valid.length) return null;
  const base = valid.map((w) => `${w.label} ${Math.round(w.left!)}%`);
  for (const resets of [true, false]) {
    const detail = valid.map((w, i) => base[i] + (resets && w.reset ? ` ${w.reset}` : ""));
    const text = `${prefix} ${detail.join(" ")}`;
    if (visibleWidth(text) <= maxWidth) return text;
  }
  const first = `${prefix} ${base[0]}`;
  return visibleWidth(first) <= maxWidth ? first : null;
}

/** Formats local 24-hour HH:mm clock string. */
export function formatClock(now = new Date()): string {
  const h = String(now.getHours()).padStart(2, "0");
  const m = String(now.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

/** Formats compact work queue pill (`W44 1!` when urgent items exist, else `W44`). */
export function formatWorkChip(work: LifeosWorkQueue | null | undefined): string | null {
  if (!work || !Number.isFinite(work.open)) return null;
  const open = Math.max(0, Math.floor(work.open));
  const urgent = Number.isFinite(work.urgent) ? Math.max(0, Math.floor(work.urgent)) : 0;
  return urgent > 0 ? `W${open} ${urgent}!` : `W${open}`;
}

/** Formats personal mood/energy pair (`M4 E4`) when values are present. */
export function formatPersonalState(state: LifeosPersonalState | null | undefined): string | null {
  if (!state) return null;
  const parts: string[] = [];
  if (typeof state.mood === "number" && Number.isFinite(state.mood)) parts.push(`M${Math.round(state.mood)}`);
  if (typeof state.energy === "number" && Number.isFinite(state.energy)) parts.push(`E${Math.round(state.energy)}`);
  return parts.length > 0 ? parts.join(" ") : null;
}

/** The turn summary Chrome publishes (`Worked for 12s · done 3:52 pm`), or null. */
export function readTurnSummary(): string | null {
  const value = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-lifeos.turnSummary")];
  return typeof value === "string" && value.trim() ? clean(value) : null;
}

/** True when the conditional AbovePrompt band has active ISA, personal state, alert, or mode state to display. */
export function hasBandContent(band: LifeosBandState | null | undefined): boolean {
  if (readTurnSummary()) return true;
  if (!band) return false;
  if (band.isa?.slug) return true;
  if (formatPersonalState(band.state)) return true;
  if (band.health && clean(band.health)) return true;
  if (band.doctor && clean(band.doctor)) return true;
  if (band.nudges?.some((n) => n.severity === "critical" || n.severity === "warn")) return true;
  if (band.badges?.voice || band.badges?.fast || band.badges?.ultracode) return true;
  return false;
}

/** Renders the conditional one-line AbovePrompt LifeOS band, returning [] when quiet. */
export function renderBand(
  band: LifeosBandState | null | undefined,
  columns: number,
  theme: FooterTheme = plainTheme,
): string[] {
  const width = Number.isFinite(columns) ? Math.max(0, Math.floor(columns)) : 0;
  if (width < 20 || !hasBandContent(band)) return [];
  band ??= {} as LifeosBandState;

  const leftParts: string[] = [];
  if (band.isa?.slug) {
    const icon = clean(band.isa.icon ?? "") || "◆";
    const slug = clean(band.isa.slug);
    const prog = clean(band.isa.progress ?? "");
    const isaText = prog ? `${icon} ${slug} ${prog}` : `${icon} ${slug}`;
    leftParts.push(theme.fg("accent", isaText));
  }
  const turn = readTurnSummary();
  const personal = formatPersonalState(band.state);
  if (turn) {
    leftParts.push(theme.fg("dim", turn));
  } else if (personal) {
    const low =
      (typeof band.state?.mood === "number" && band.state.mood <= 2) ||
      (typeof band.state?.energy === "number" && band.state.energy <= 2);
    leftParts.push(theme.fg(low ? "warning" : "success", personal));
  }
  if (band.badges?.voice) leftParts.push(theme.fg("accent", "VOICE"));
  if (band.badges?.fast) leftParts.push(theme.fg("accent", "FAST"));
  if (band.badges?.ultracode) leftParts.push(theme.fg("warning", "ULTRA"));

  let rightPart = "";
  const healthText = band.health ? clean(band.health) : "";
  const doctorText = band.doctor ? clean(band.doctor) : "";
  const criticalNudge = band.nudges?.find((n) => n.severity === "critical");
  const warnNudge = band.nudges?.find((n) => n.severity === "warn");
  const placeText = band.place ? clean(band.place) : "";
  const clockText = band.clock ? clean(band.clock) : "";
  const memText = band.memory ? clean(band.memory) : "";

  if (healthText) {
    rightPart = theme.fg("error", `🩺 ${healthText}`);
  } else if (criticalNudge?.text) {
    rightPart = theme.fg("error", `🩺 ${clean(criticalNudge.text)}`);
  } else if (doctorText) {
    rightPart = theme.fg("warning", `⚠ ${doctorText}`);
  } else if (warnNudge?.text) {
    rightPart = theme.fg("warning", `⚠ ${clean(warnNudge.text)}`);
  } else if ((placeText || clockText) && leftParts.length > 0 && width >= 60) {
    const loc = [placeText, clockText].filter(Boolean).join(" · ");
    rightPart = theme.fg("dim", loc);
  } else if (memText && leftParts.length > 0 && width >= 80) {
    rightPart = theme.fg("dim", memText);
  }

  const sep = theme.fg("dim", " · ");
  const left = leftParts.join(sep);
  const inner = width - 2;
  if (!left && !rightPart) return [];
  if (!rightPart) return [` ${fit(left, inner)}`];
  if (!left) return [` ${fit(rightPart, inner)}`];

  const lw = visibleWidth(left);
  const rw = visibleWidth(rightPart);
  if (lw + 2 + rw <= inner) {
    return [` ${left}${" ".repeat(inner - lw - rw)}${rightPart}`];
  }
  const combined = `${left}${sep}${rightPart}`;
  return [` ${fit(combined, inner)}`];
}

export function renderFooter(
  state: FooterState,
  columns: number,
  theme: FooterTheme = plainTheme,
): string[] {
  const width = Number.isFinite(columns) ? Math.max(0, Math.floor(columns)) : 0;
  if (!width) return [""];
  const baseModel = clean(state.model) || "no model";
  const badgeSuffix = [
    state.badges?.voice ? "" : "",
    state.badges?.fast ? "⚡" : "",
  ].filter(Boolean).join("");
  const model = badgeSuffix ? `${baseModel} ${badgeSuffix}` : baseModel;
  const percent =
    state.context !== null && Number.isFinite(state.context)
      ? Math.min(100, Math.max(0, state.context))
      : null;
  const label = percent === null ? "?%" : `${Math.round(percent)}%`;
  if (width < 14) return [panel(theme, "anchor", model, width)];

  const weatherWidth = width >= 92 ? (width >= 120 ? 16 : 12) : 0;
  const vramWidth = width >= 64 ? (width >= 120 ? 20 : 12) : 0;
  const showCwd = width >= 38;
  const modelFloor = width >= 38 ? 8 : 3;
  const modelCap = width >= 120 ? 48 : 32;
  const contextFloor = 6;
  const shells =
    state.shells !== undefined && Number.isFinite(state.shells)
      ? Math.max(0, Math.floor(state.shells))
      : 0;
  const shellLabel =
    shells > 0 ? `${shells} ${shells === 1 ? "shell" : "shells"}` : "";
  const minCore = modelFloor + contextFloor + 1 + (showCwd ? 1 : 0);
  const maxShellsWidth = Math.max(
    0,
    width -
      weatherWidth -
      vramWidth -
      (weatherWidth ? 1 : 0) -
      (vramWidth ? 1 : 0) -
      minCore -
      1,
  );
  const shellsWidth =
    shells > 0 && width >= 24 && maxShellsWidth >= 5
      ? Math.min(visibleWidth(shellLabel) + 2, 16, maxShellsWidth)
      : 0;
  let quotaLabel = typeof state.quota === "string" ? clean(state.quota) : "";
  const workChip = formatWorkChip(state.work);
  const workKind: PanelKind = (state.work?.urgent ?? 0) > 0 ? "quota" : "path";
  const branch = state.branch ? clean(state.branch) : "";
  const place = state.place ? clean(state.place) : "";
  const clock = state.clock ? clean(state.clock) : "";
  const gpu = state.vram;
  const gpuPct = gpu && gpu.total > 0 ? Math.round((gpu.used / gpu.total) * 100) : null;
  const vramKind: PanelKind =
    gpuPct !== null && gpuPct >= 95
      ? "vramHot"
      : gpuPct !== null && gpuPct >= 85
        ? "vramWarn"
        : "vram";
  const weather = clean(state.weather ?? "WX ·");
  const cwd = compactPath(state.cwd);
  const cwdDisplay = branch ? `${cwd} (${branch})` : cwd;

  // Two-row LifeOS layout for narrow terminals (e.g. Termius on phone) when quota is active.
  if (width >= 40 && width < 104 && (quotaLabel || (state.quota && typeof state.quota !== "string" && formatQuotaChip(state.quota, state.quotaProvider)))) {
    const branchSuffix = branch ? ` (${branch})` : "";
    const cwdInnerMax = Math.max(6, Math.floor(width * 0.34) - 2);
    const cwdFitted =
      visibleWidth(cwdDisplay) <= cwdInnerMax
        ? cwdDisplay
        : branchSuffix && cwdInnerMax > visibleWidth(branchSuffix) + 4
          ? `${pathTail(cwd, cwdInnerMax - visibleWidth(branchSuffix))}${branchSuffix}`
          : pathTail(cwd, cwdInnerMax);
    const cwdWidth = Math.min(visibleWidth(cwdFitted) + 2, cwdInnerMax + 2);
    const desiredCtx = width >= 62 ? 22 : width >= 50 ? 17 : 8;
    const maxModel = Math.max(8, width - cwdWidth - desiredCtx - 2);
    const modelWidth = Math.max(
      8,
      Math.min(visibleWidth(model) + 2, Math.floor(width * 0.42), maxModel),
    );
    const leftRow1 = [
      panel(theme, "path", cwdFitted, cwdWidth),
      panel(theme, "anchor", model, modelWidth),
    ].join(separator(theme));
    const leftW1 = cwdWidth + 1 + modelWidth;
    const rem1 = width - leftW1;
    const ctxWidth = Math.min(desiredCtx, Math.max(6, rem1 - 1));
    const bar1 = Math.max(0, ctxWidth - 2 - (ctxWidth >= 16 ? 4 : 0) - 5);
    const row1Ctx =
      (ctxWidth >= 16 ? theme.fg("dim", "CTX ") : "") +
      (bar1 >= 3
        ? (percent === null
            ? theme.fg("dim", "░".repeat(bar1))
            : meter(theme, percent, bar1)) + " "
        : "") +
      theme.fg("muted", label.padStart(4));
    const ctxPanel1 = panel(theme, "context", row1Ctx, ctxWidth);
    const gap1 = width - leftW1 - ctxWidth;
    const row1 =
      gap1 >= 2
        ? `${leftRow1}${" ".repeat(gap1)}${ctxPanel1}`
        : gap1 === 1
          ? `${leftRow1}${separator(theme)}${ctxPanel1}`
          : `${leftRow1}${ctxPanel1}`;

    const shortWx = weather.match(/-?\d+(?:\.\d+)?\s*°[CF]/)?.[0] ?? weather;
    const wxText =
      clock && width >= 88
        ? `${weather} · ${clock}`
        : clock && width >= 68
          ? `${shortWx} ${clock}`
          : width >= 66
            ? weather
            : shortWx;
    const vramText =
      gpu && gpu.total > 0
        ? width >= 76
          ? `VRAM ${(gpu.used / 1024).toFixed(1)}/${(gpu.total / 1024).toFixed(0)}G`
          : `GPU ${gpuPct}%`
        : "GPU ·";

    const rightItems: Array<{ kind: PanelKind; text: string; min: number }> = [
      { kind: vramKind, text: vramText, min: 7 },
    ];
    if (width >= 54) rightItems.push({ kind: "weather", text: wxText, min: 7 });
    if (shells > 0) {
      rightItems.push({
        kind: state.shellFocused ? "focus" : "accent",
        text: shellLabel,
        min: 7,
      });
    }
    const sumCluster = (ws: number[]) => ws.reduce((a, b) => a + b, 0) + Math.max(0, ws.length - 1);
    const rightWidths = rightItems.map((it) => Math.max(it.min, visibleWidth(it.text) + 2));
    if (state.quota && typeof state.quota !== "string") {
      const workWidth2 = workChip && width >= 66 ? Math.max(5, visibleWidth(workChip) + 2) + 1 : 0;
      const quotaBudget = width - sumCluster(rightWidths) - workWidth2 - 3;
      quotaLabel = formatQuotaChip(state.quota, state.quotaProvider, quotaBudget) ?? "";
    }
    const leftItems2: Array<{ kind: PanelKind; text: string; min: number }> = [
      { kind: "quota", text: quotaLabel, min: 8 },
    ];
    if (workChip && width >= 66) leftItems2.push({ kind: workKind, text: workChip, min: 5 });
    const leftWidths2 = leftItems2.map((it) => Math.max(it.min, visibleWidth(it.text) + 2));
    let leftTotal2 = sumCluster(leftWidths2);
    let rightTotal = sumCluster(rightWidths);
    if (leftTotal2 + 1 + rightTotal > width) {
      let excess = leftTotal2 + 1 + rightTotal - width;
      for (let i = 0; i < leftWidths2.length && excess > 0; i++) {
        const cut = Math.min(excess, Math.max(0, leftWidths2[i] - leftItems2[i].min));
        leftWidths2[i] -= cut;
        excess -= cut;
      }
      for (let i = rightWidths.length - 1; i >= 0 && excess > 0; i--) {
        const cut = Math.min(excess, Math.max(0, rightWidths[i] - rightItems[i].min));
        rightWidths[i] -= cut;
        excess -= cut;
      }
      if (excess > 0) leftWidths2[0] = Math.max(1, leftWidths2[0] - excess);
      leftTotal2 = sumCluster(leftWidths2);
      rightTotal = sumCluster(rightWidths);
    }
    const leftCluster2 = leftItems2
      .map((it, i) => panel(theme, it.kind, it.text, leftWidths2[i]))
      .join(separator(theme));
    const rightCluster2 = rightItems
      .map((it, i) => panel(theme, it.kind, it.text, rightWidths[i]))
      .join(separator(theme));
    const gap2 = width - leftTotal2 - rightTotal;
    const row2 =
      gap2 >= 2
        ? `${leftCluster2}${" ".repeat(gap2)}${rightCluster2}`
        : gap2 === 1
          ? `${leftCluster2}${separator(theme)}${rightCluster2}`
          : `${leftCluster2}${rightCluster2}`;
    return [row1, row2];
  }

  const shortWxWide = weather.match(/-?\d+(?:\.\d+)?\s*°[CF]/)?.[0] ?? weather;
  const wideWxLabel =
    place && clock && width >= 164
      ? `${place} · ${shortWxWide} · ${clock}`
      : clock && width >= 120
        ? `${weather} · ${clock}`
        : weatherWidth < 16
          ? shortWxWide
          : weather;
  const effectiveWeatherWidth =
    weatherWidth > 0
      ? place && clock && width >= 164
        ? Math.min(visibleWidth(wideWxLabel) + 2, 32)
        : clock && width >= 120
          ? Math.min(visibleWidth(wideWxLabel) + 2, 24)
          : weatherWidth
      : 0;
  const workWidth =
    workChip && width >= 146 ? Math.min(visibleWidth(workChip) + 2, 12) : 0;
  const maxQuotaWidth = Math.max(
    0,
    width -
      effectiveWeatherWidth -
      workWidth -
      vramWidth -
      shellsWidth -
      (effectiveWeatherWidth ? 1 : 0) -
      (workWidth ? 1 : 0) -
      (vramWidth ? 1 : 0) -
      (shellsWidth ? 1 : 0) -
      minCore -
      12 -
      1,
  );
  if (state.quota && typeof state.quota !== "string" && width >= 104) {
    quotaLabel = formatQuotaChip(state.quota, state.quotaProvider, Math.min(32, maxQuotaWidth - 2)) ?? "";
  }
  const quotaWidth =
    quotaLabel && width >= 104 && maxQuotaWidth >= 8
      ? Math.min(visibleWidth(quotaLabel) + 2, typeof state.quota === "string" ? 26 : 34, maxQuotaWidth)
      : 0;
  const separators =
    1 +
    (showCwd ? 1 : 0) +
    (effectiveWeatherWidth ? 1 : 0) +
    (quotaWidth ? 1 : 0) +
    (workWidth ? 1 : 0) +
    (vramWidth ? 1 : 0) +
    (shellsWidth ? 1 : 0);
  const budget =
    width - separators - effectiveWeatherWidth - quotaWidth - workWidth - vramWidth - shellsWidth;
  const cwdWidth = showCwd
    ? Math.min(
        visibleWidth(cwdDisplay) + 2,
        Math.max(0, budget - modelFloor - contextFloor),
      )
    : 0;
  const modelWidth = Math.max(
    3,
    Math.min(
      visibleWidth(model) + 2,
      modelCap,
      budget - cwdWidth - contextFloor,
    ),
  );
  const fullContextWidth = budget - cwdWidth - modelWidth;
  const contextWidth = quotaWidth > 0 ? Math.min(fullContextWidth, 27) : fullContextWidth;
  const freeGap = fullContextWidth - contextWidth;
  const barWidth = Math.max(
    0,
    contextWidth - 2 - (contextWidth >= 18 ? 4 : 0) - 5,
  );
  const context =
    (contextWidth >= 18 ? theme.fg("dim", "CTX ") : "") +
    (barWidth >= 3
      ? (percent === null
          ? theme.fg("dim", "░".repeat(barWidth))
          : meter(theme, percent, barWidth)) + " "
      : "") +
    theme.fg("muted", label.padStart(4));
  const vram = gpu && gpu.total > 0
    ? vramWidth >= 20
      ? `VRAM ${(gpu.used / 1024).toFixed(1)}/${(gpu.total / 1024).toFixed(0)}G`
      : `GPU ${gpuPct}%`
    : "GPU ·";
  const leftParts: string[] = [];
  if (showCwd) {
    const cwdInner = Math.max(0, cwdWidth - 2);
    const cwdFitted =
      visibleWidth(cwdDisplay) <= cwdInner ? cwdDisplay : pathTail(cwd, cwdInner);
    leftParts.push(panel(theme, "path", cwdFitted, cwdWidth));
  }
  if (effectiveWeatherWidth)
    leftParts.push(panel(theme, "weather", wideWxLabel, effectiveWeatherWidth));
  leftParts.push(panel(theme, "anchor", model, modelWidth));
  leftParts.push(panel(theme, "context", context, contextWidth));
  const rightParts: string[] = [];
  if (quotaWidth) rightParts.push(panel(theme, "quota", quotaLabel, quotaWidth));
  if (workWidth && workChip) rightParts.push(panel(theme, workKind, workChip, workWidth));
  if (vramWidth) rightParts.push(panel(theme, vramKind, vram, vramWidth));
  if (shellsWidth) {
    rightParts.push(
      panel(
        theme,
        state.shellFocused ? "focus" : "accent",
        shellLabel,
        shellsWidth,
      ),
    );
  }
  const leftStr = leftParts.join(separator(theme));
  if (rightParts.length === 0) return [leftStr];
  const rightStr = rightParts.join(separator(theme));
  if (freeGap >= 1) {
    return [`${leftStr}${" ".repeat(freeGap + 1)}${rightStr}`];
  }
  return [`${leftStr}${separator(theme)}${rightStr}`];
}

export function parseVram(output: string): FooterState["vram"] {
  const rows = output
    .trim()
    .split(/\r?\n/)
    .map((row) => row.split(",").map((value) => Number(value.trim())));
  if (
    !output.trim() ||
    rows.some(
      (row) =>
        row.length !== 2 ||
        !row.every(Number.isFinite) ||
        row[0] < 0 ||
        row[1] <= 0 ||
        row[0] > row[1],
    )
  )
    return null;
  return rows.reduce(
    (sum, [used, total]) => ({
      used: sum.used + used,
      total: sum.total + total,
    }),
    { used: 0, total: 0 },
  );
}

export async function readWeather(
  path: string,
  now = Date.now(),
): Promise<string | null> {
  try {
    const info = await stat(path);
    if (
      !info.isFile() ||
      info.size > 1024 ||
      now - info.mtimeMs > 30 * 60_000 ||
      info.mtimeMs > now + 60_000
    )
      return null;
    const raw = clean(await readFile(path, "utf8"));
    const temperature = raw.match(/-?\d+(?:\.\d+)?\s*°[CF]/)?.[0];
    if (!temperature) return null;
    const condition = /⛈|⚡/.test(raw)
      ? "storm"
      : /🌧|☔|🌦/.test(raw)
        ? "rain"
        : /❄|🌨/.test(raw)
          ? "snow"
          : /☁|🌥|⛅/.test(raw)
            ? "cloud"
            : /☀|🌤/.test(raw)
              ? "clear"
              : "";
    return `${temperature}${condition ? " " + condition : ""}`;
  } catch {
    return null;
  }
}

export function readVram(signal: AbortSignal): Promise<FooterState["vram"]> {
  return new Promise((resolve) => {
    execFile(
      "nvidia-smi",
      ["--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"],
      {
        encoding: "utf8",
        timeout: 1800,
        maxBuffer: 8192,
        signal,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C" },
      },
      (error, stdout) => resolve(error ? null : parseVram(stdout)),
    );
  });
}

export interface AmbientSources {
  weather(): Promise<string | null>;
  vram(signal: AbortSignal): Promise<FooterState["vram"]>;
}

export function startAmbient(
  sources: AmbientSources,
  update: (value: Pick<FooterState, "weather" | "vram">) => void,
  period = 5000,
): () => void {
  const controller = new AbortController();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastWeather = 0;
  let weather: string | null = null;
  let previous = "";
  async function sample() {
    const weatherDue = Date.now() - lastWeather >= 60_000;
    const [wx, gpu] = await Promise.allSettled([
      weatherDue ? sources.weather() : Promise.resolve(weather),
      sources.vram(controller.signal),
    ]);
    if (stopped) return;
    weather = wx.status === "fulfilled" ? wx.value : null;
    if (weatherDue) lastWeather = Date.now();
    const value = {
      weather,
      vram: gpu.status === "fulfilled" ? gpu.value : null,
    };
    const signature = JSON.stringify(value);
    if (signature !== previous) {
      previous = signature;
      update(value);
    }
    timer = setTimeout(sample, period);
    timer.unref?.();
  }
  void sample();
  return () => {
    stopped = true;
    controller.abort();
    if (timer) clearTimeout(timer);
  };
}

type EditorLike = {
  getLines?: () => string[];
  getCursor?: () => { line: number; col: number };
  isOnLastVisualLine?: () => boolean;
  isShowingAutocomplete?: () => boolean;
  historyIndex?: number;
};

type TuiFocusLike = {
  getFocusedComponent?: () => unknown;
  focusedComponent?: unknown;
  requestRender: () => void;
};

function focusedComponent(tui: TuiFocusLike | undefined): unknown {
  return tui?.getFocusedComponent?.() ?? tui?.focusedComponent;
}

function editorLike(value: unknown): EditorLike | null {
  const e = value as EditorLike;
  return e &&
    typeof e === "object" &&
    typeof e.getLines === "function" &&
    typeof e.getCursor === "function"
    ? e
    : null;
}

/** Walks the TUI component tree to locate the active editor component. */
function findEditor(
  root: unknown,
  depth = 6,
  seen = new WeakSet<object>(),
): EditorLike | null {
  if (!root || typeof root !== "object" || seen.has(root)) return null;
  seen.add(root);
  const node = root as Record<string, unknown>;
  if (
    typeof node.getLines === "function" &&
    typeof node.getCursor === "function"
  )
    return node as unknown as EditorLike;
  if (depth <= 0) return null;
  for (const value of Object.values(node)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      const found = findEditor(item, depth - 1, seen);
      if (found) return found;
    }
  }
  return null;
}

/** Returns true when pressing Down at the editor cursor should hand focus to the footer. */
export function editorYieldsDown(editor: EditorLike | null): boolean {
  if (
    !editor ||
    editor.isShowingAutocomplete?.() ||
    (typeof editor.historyIndex === "number" && editor.historyIndex > -1)
  )
    return false;
  if (
    typeof editor.isOnLastVisualLine === "function" &&
    !editor.isOnLastVisualLine()
  )
    return false;
  const lines = editor.getLines?.() ?? [];
  const cursor = editor.getCursor?.();
  if (!cursor) return true;
  return (
    cursor.line >= lines.length - 1 && cursor.col >= (lines.at(-1)?.length ?? 0)
  );
}

/** Computes footer shells-block focus and action for a single terminal key press. */
export function handleShellFooterKey(
  key: string | null | undefined,
  state: {
    shells: number;
    focused: boolean;
    editorActive: boolean;
    yieldsDown: boolean;
    idle: boolean;
  },
): { focused: boolean; consume: boolean; open: boolean } {
  if (state.shells < 1) return { focused: false, consume: false, open: false };
  if (!state.focused) {
    if (state.editorActive && key === "down" && state.yieldsDown) {
      return { focused: true, consume: true, open: false };
    }
    return { focused: false, consume: false, open: false };
  }
  if (!state.editorActive) {
    return { focused: false, consume: false, open: false };
  }
  if (key === "enter") return { focused: false, consume: true, open: true };
  if (key === "down") return { focused: true, consume: true, open: false };
  if (key === "up" || (key === "escape" && state.idle)) {
    return { focused: false, consume: true, open: false };
  }
  return { focused: false, consume: false, open: false };
}

const DEFAULT_PULSE_URL = "http://127.0.0.1:31337";

/** Fetches cached LifeOS statusline and band state from Pulse loopback, failing open silently. */
export async function fetchLifeosStatus(
  sessionId: string | undefined,
  pulseUrl = process.env.LIFEOS_PULSE_URL?.trim() || DEFAULT_PULSE_URL,
): Promise<LifeosStatusPayload | null> {
  try {
    const base = pulseUrl.replace(/\/+$/, "");
    const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : "";
    const resp = await fetch(`${base}/hooks/pi-status/snapshot${qs}`, {
      method: "GET",
      signal: AbortSignal.timeout(400),
    });
    if (!resp.ok) return null;
    const body = (await resp.json()) as Partial<LifeosStatusPayload> | null;
    return body && typeof body === "object" ? (body as LifeosStatusPayload) : null;
  } catch {
    return null;
  }
}

export default function piFooter(pi: ExtensionAPI) {
  let active: ExtensionContext | undefined;
  let stop: (() => void) | undefined;
  let stopStatus: (() => void) | undefined;
  let stopInput: (() => void) | undefined;
  let requestRender: (() => void) | undefined;
  let tuiRef: TuiFocusLike | undefined;
  let shells = 0;
  let shellFocused = false;
  let bandMounted = false;
  let lifeosStatus: LifeosStatusPayload | null = null;
  let statusEpoch = 0;
  let latestStatusRequest = 0;
  let ambient: Pick<FooterState, "weather" | "vram"> = {
    weather: null,
    vram: null,
  };
  const syncBandWidget = (ctx: ExtensionContext | undefined) => {
    if (!ctx?.hasUI || typeof ctx.ui?.setWidget !== "function") return;
    const shouldMount = hasBandContent(lifeosStatus);
    if (shouldMount && !bandMounted) {
      bandMounted = true;
      ctx.ui.setWidget("lifeos-band", (_tui, theme) => ({
        invalidate() {},
        render(width: number) {
          return renderBand(
            lifeosStatus ? { ...lifeosStatus, clock: formatClock() } : null,
            width,
            theme as unknown as FooterTheme,
          );
        },
      }));
    } else if (!shouldMount && bandMounted) {
      bandMounted = false;
      ctx.ui.setWidget("lifeos-band", undefined);
    }
  };
  const pollLifeos = (ctx: ExtensionContext | undefined) => {
    if (!ctx?.hasUI) return;
    const epoch = statusEpoch;
    const request = ++latestStatusRequest;
    const sid = ctx.sessionManager?.getSessionId?.();
    void fetchLifeosStatus(sid).then((next) => {
      if (!next || epoch !== statusEpoch || request !== latestStatusRequest || !active?.hasUI) return;
      lifeosStatus = next;
      syncBandWidget(active);
      requestRender?.();
    });
  };
  const refresh = (_event: unknown, ctx: ExtensionContext) => {
    active = ctx;
    syncBandWidget(ctx);
    pollLifeos(ctx);
    requestRender?.();
  };
  pi.events?.on("lifeos:voice:changed", (event: unknown) => {
    const on = (event as { on?: unknown })?.on;
    if (typeof on !== "boolean" || !lifeosStatus) return;
    lifeosStatus = { ...lifeosStatus, badges: { ...lifeosStatus.badges, voice: on } };
    syncBandWidget(active);
    requestRender?.();
  });
  pi.events?.on("lifeos:shells", (event: unknown) => {
    shells = Math.max(0, Number((event as { running?: number })?.running) || 0);
    if (!shells) shellFocused = false;
    requestRender?.();
  });
  pi.on("session_start", (_event, ctx) => {
    statusEpoch++;
    stop?.();
    stopStatus?.();
    stopInput?.();
    if (bandMounted && active?.hasUI) active.ui.setWidget("lifeos-band", undefined);
    bandMounted = false;
    lifeosStatus = null;
    active = undefined;
    if (!ctx.hasUI) return;
    active = ctx;
    stopInput = ctx.ui.onTerminalInput((data) => {
      if (shells < 1 || isKeyRelease(data) || !tuiRef) return undefined;
      const focusedNode = focusedComponent(tuiRef);
      const inActive = findEditor(focusedNode);
      const editor =
        editorLike(focusedNode) ?? inActive ?? findEditor(tuiRef);
      const editorActive =
        editor !== null &&
        (editorLike(focusedNode) !== null || inActive !== null);
      const next = handleShellFooterKey(parseKey(data), {
        shells,
        focused: shellFocused,
        editorActive,
        yieldsDown: editorYieldsDown(editor),
        idle: ctx.isIdle(),
      });
      if (next.focused !== shellFocused) {
        shellFocused = next.focused;
        requestRender?.();
      }
      if (next.open) pi.events?.emit("lifeos:shells:open", {});
      return next.consume ? { consume: true } : undefined;
    });
    const statusTimer = setInterval(() => {
      pollLifeos(active ?? ctx);
      requestRender?.();
    }, 15_000);
    statusTimer.unref?.();
    stopStatus = () => clearInterval(statusTimer);
    pollLifeos(ctx);
    ctx.ui.setFooter((tui, theme, footerData) => {
      stop?.();
      tuiRef = tui as unknown as TuiFocusLike;
      requestRender = () => tui.requestRender();
      const offBranch = footerData?.onBranchChange?.(() => requestRender?.());
      const weatherPath = join(
        process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"),
        "lifeos-statusline",
        "weather-cache.json",
      );
      const dispose = startAmbient(
        { weather: () => readWeather(weatherPath), vram: readVram },
        (value) => {
          ambient = value;
          requestRender?.();
        },
      );
      stop = dispose;
      return {
        invalidate() {},
        render(width: number) {
          const current = active ?? ctx;
          return renderFooter(
            {
              ...ambient,
              model: current.model?.name ?? current.model?.id ?? "no model",
              cwd: current.cwd,
              branch: footerData?.getGitBranch?.() ?? null,
              context: current.getContextUsage()?.percent ?? null,
              place: lifeosStatus?.place ?? null,
              clock: formatClock(),
              shells,
              shellFocused,
              quota: lifeosStatus?.usage ?? null,
              quotaProvider: current.model?.provider,
              work: lifeosStatus?.work ?? null,
              badges: lifeosStatus?.badges ?? null,
            },
            width,
            theme as unknown as FooterTheme,
          );
        },
        dispose() {
          offBranch?.();
          dispose();
          if (stop === dispose) {
            stop = undefined;
            requestRender = undefined;
            tuiRef = undefined;
          }
        },
      };
    });
    pi.events?.emit("lifeos:shells:query", {});
  });
  pi.on("model_select", refresh);
  pi.on("session_compact", refresh);
  pi.on("turn_end", refresh);
  pi.on("agent_end", refresh);
  pi.on("session_shutdown", () => {
    statusEpoch++;
    stop?.();
    stop = undefined;
    stopStatus?.();
    stopStatus = undefined;
    stopInput?.();
    stopInput = undefined;
    if (bandMounted && active?.hasUI && typeof active.ui?.setWidget === "function") {
      active.ui.setWidget("lifeos-band", undefined);
    }
    bandMounted = false;
    lifeosStatus = null;
    requestRender = undefined;
    tuiRef = undefined;
    shellFocused = false;
    active = undefined;
  });
}
