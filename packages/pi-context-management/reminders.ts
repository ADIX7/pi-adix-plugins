import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const levels = ["notice", "warning", "force"] as const;
export type Level = (typeof levels)[number];
export type Reminders = Record<Level, number>;
export interface Tier {
  context_limit: number;
  reminders: Reminders;
}
export interface Preset {
  name: string;
  reminders: Reminders;
}
export interface Limits {
  reminders: Reminders;
  source: string;
}

function validValue(value: unknown): value is number {
  // 0 < v <= 1 is a share of the context window; larger values are absolute tokens.
  return typeof value === "number" && Number.isFinite(value) && value > 0 && (value <= 1 || Number.isInteger(value));
}

export function validReminders(reminders: unknown): reminders is Reminders {
  if (!reminders || typeof reminders !== "object") return false;
  const record = reminders as Record<string, unknown>;
  return (
    levels.every((level) => validValue(record[level])) &&
    record.notice <= record.warning &&
    record.warning <= record.force
  );
}

export function validTier(tier: unknown): tier is Tier {
  return (
    !!tier &&
    typeof tier === "object" &&
    Number.isInteger((tier as Tier).context_limit) &&
    (tier as Tier).context_limit > 0 &&
    validReminders((tier as Tier).reminders)
  );
}

export function validPreset(preset: unknown): preset is Preset {
  return (
    !!preset &&
    typeof preset === "object" &&
    typeof (preset as Preset).name === "string" &&
    (preset as Preset).name.length > 0 &&
    validReminders((preset as Preset).reminders)
  );
}

export function thresholdTokens(value: number, window: number) {
  return Math.round(value <= 1 ? value * window : value);
}

// A selected preset replaces the tier table; otherwise use the smallest tier at or
// above the current window, falling back to the largest tier.
export function resolveLimits(
  ctx: ExtensionContext,
  preset: Preset | undefined,
  tiers: Tier[] | undefined,
): Limits | undefined {
  if (preset) return { reminders: preset.reminders, source: `preset ${preset.name}` };
  const window = ctx.getContextUsage()?.contextWindow;
  if (!tiers?.length || !window) return undefined;
  const sorted = [...tiers].sort((a, b) => a.context_limit - b.context_limit);
  const tier = sorted.find((t) => t.context_limit >= window) ?? sorted.at(-1)!;
  return { reminders: tier.reminders, source: `tier ${tier.context_limit}` };
}

export function crossedLevel(reminders: Reminders, tokens: number, window: number) {
  return levels.filter((level) => tokens >= thresholdTokens(reminders[level], window)).length;
}

function format(n: number) {
  if (n < 10_000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function marks(reminders: Reminders, window: number) {
  return `limits ${levels.map((level) => format(thresholdTokens(reminders[level], window))).join("/")}`;
}

export function reminderText(level: Level, tokens: number, window: number) {
  const state = `${Math.round((100 * tokens) / window)}% (${tokens}/${window} tokens)`;
  if (level === "notice")
    return `Context ${state}. Consider managing working context: trim large results with context_manage (inspect first), or call self_compact with a note that survives the summary.`;
  if (level === "warning")
    return `Context ${state}, approaching the limit. Pause at a natural stopping point and manage context: trim large results with context_manage (inspect first), or call self_compact with a note that must survive the summary.`;
  return `Context ${state}, limit reached. Every tool except context_manage and self_compact is blocked. Compact now with self_compact and a note that must survive the summary; compaction also starts automatically.`;
}
