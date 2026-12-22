import { existsSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const discovery = "profile_search";
const entry = "adix-tool-profile";
const profiles = ["standard", "lean", "shell-first"] as const;
type Profile = (typeof profiles)[number];
function isProfile(value: unknown): value is Profile {
  return profiles.some((p) => p === value);
}

const optional = /^(?:grep$|find$|ls$|mcp(?:__|$)|subagent(?:_|$)|intercom$|pi_claude_marketplace_)/;

type Rule = { match: string[]; profile: Profile };
function readRules(): Rule[] {
  const path = join(getAgentDir(), "tool-profiles.json");
  if (!existsSync(path)) return [];
  try {
    const { rules } = JSON.parse(readFileSync(path, "utf8"));
    if (
      !Array.isArray(rules) ||
      !rules.every(
        (r) =>
          isProfile(r?.profile) &&
          Array.isArray(r.match) &&
          r.match.every((p: unknown) => typeof p === "string"),
      )
    )
      throw Error("Invalid rules");
    return rules;
  } catch {
    console.warn("Invalid tool-profiles.json; ignoring model rules");
    return [];
  }
}

function modelKey(ctx: ExtensionContext) {
  return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
}

export default function toolProfiles(pi: ExtensionAPI) {
  const initial = process.env.PI_TOOL_PROFILE;
  const rules = initial ? [] : readRules();
  const startup = isProfile(initial) ? initial : "standard";
  const optedIn = startup !== "standard" || rules.some((rule) => rule.profile !== "standard");
  let source = initial && isProfile(initial) ? "environment" : "default";
  let override: Profile | undefined;
  const keep = new Set([
    discovery,
    "tool_search",
    "bash",
    "read",
    "edit",
    "write",
    "context_manage",
    "questionnaire",
    "contact_supervisor",
    "codemode",
    ...(process.env.PI_TOOL_PROFILE_KEEP ?? "").split(",").map((s) => s.trim()),
  ]);
  let profile: Profile = startup;
  const revealed = new Set<string>();
  let candidates = new Map<string, string>();
  const active = () => pi.getActiveTools().includes(discovery);
  // Recompute the projection only. Never restore an earlier list of executable tools.
  const refresh = () => pi.setActiveTools(pi.getActiveTools());
  function reset(ctx: ExtensionContext) {
    const key = modelKey(ctx).replaceAll("/", ":");
    const rule = rules.find((r) => r.match.some((p) => matchesGlob(key, p.replaceAll("/", ":"))));
    profile = override ?? rule?.profile ?? startup;
    source = override ? "manual" : rule ? "model rule" : initial ? "environment" : "default";
    revealed.clear();
    refresh();
  }
  function restore(ctx: ExtensionContext) {
    const saved = ctx.sessionManager
      .getBranch()
      .findLast((e) => e.type === "custom" && e.customType === entry);
    const value = saved?.type === "custom" ? saved.data : undefined;
    override = isProfile(value) ? value : undefined;
    reset(ctx);
  }
  const effective = () => (optedIn && active() ? profile : "standard");
  function toolStatus() {
    return profile === effective()
      ? `${profile} (${source})`
      : `standard (discovery unavailable; requested ${profile})`;
  }
  pi.registerCommand("harness", {
    description: "Show effective settings for the selected model",
    handler: async (_, ctx) => {
      const model = modelKey(ctx);
      const settings = pi.getSettings();
      const level = ctx.thinkingLevel ?? pi.getThinkingLevel();
      const perModel = settings.modelThinkingLevels?.[model];
      const configured = perModel ?? settings.defaultThinkingLevel ?? "medium";
      const origin = perModel ? "model default" : "global default";
      const status = { model, instructions: "unknown", context: "unknown", meter: "unknown" };
      pi.events.emit("adix:query-harness", status);
      ctx.ui.notify(
        [
          `Model          ${model}`,
          `Thinking       ${level} (${level === configured ? `matches ${origin}` : `override or clamped; ${origin}: ${configured}`})`,
          `Instructions   ${status.instructions}`,
          `Tools          ${toolStatus()}`,
          `Context        ${status.context}`,
          `Meter          ${status.meter}`,
          `Compaction     ${settings.compaction?.enabled === false ? "disabled" : "native enabled"}`,
        ].join("\n"),
      );
    },
  });
  // Pi applies hiddenDeclarations after context_with_system. Let analytics measure the projection.
  pi.events.on("adix:query-loadout", (event) => {
    const query = event as { loadout: string; hidden: string[] };
    query.loadout = effective();
    if (optedIn) query.hidden = query.loadout === "standard" ? [discovery] : [...candidates.keys()];
  });
  // Without explicit opt-in don't even register the extra tool.
  if (!optedIn) return;
  pi.on("session_start", (_, ctx) => restore(ctx));
  pi.on("session_tree", (_, ctx) => restore(ctx));
  pi.on("model_select", (_, ctx) => reset(ctx));
  pi.registerCommand("tool-profile", {
    description: "Inspect or select auto, standard, lean or shell-first declarations",
    handler: async (args, ctx) => {
      const next = args.trim();
      if (next) {
        if ((next !== "auto" && !isProfile(next)) || !ctx.isIdle())
          return ctx.ui.notify("Select auto | standard | lean | shell-first while idle", "warning");
        override = next === "auto" ? undefined : next;
        reset(ctx);
        pi.appendEntry(entry, next);
      }
      ctx.ui.notify(toolStatus());
    },
  });

  pi.registerTool({
    name: discovery,
    label: "Discover profile tools",
    exposure: "model-only",
    executionMode: "sequential",
    description:
      "Find optional tools by name or purpose. Reveal up to five matches for the next request. Empty query lists names.",
    parameters: Type.Object({ query: Type.String({ maxLength: 120 }) }),
    prepareLoadout(loadout) {
      candidates = new Map();
      if (profile === "standard") return { hiddenDeclarations: [discovery] };
      for (const { name, description } of loadout.declared) {
        if (keep.has(name) || revealed.has(name) || loadout.getPromptGuidelines(name).length) continue;
        // Leave Pi's own search results and codemode tools under their native lifecycle.
        const exposure = loadout.getExposure(name);
        if (exposure !== "direct" && exposure !== "model-only") continue;
        if (profile === "shell-first" || optional.test(name)) candidates.set(name, description);
      }
      return { hiddenDeclarations: [...candidates.keys()] };
    },
    async execute(_, { query }) {
      const term = query.trim().toLowerCase();
      const words = term.split(/\s+/);
      const names = [...candidates.keys()];
      const matches = names.filter((name) => {
        const text = `${name} ${candidates.get(name)}`.toLowerCase();
        return words.every((word) => text.includes(word));
      });
      const exact = names.find((name) => name.toLowerCase() === term);
      const selected = exact ? [exact] : matches.slice(0, 5);
      let text = "No matching optional tools.";
      if (!term) text = names.join(", ").slice(0, 4000) || text;
      else if (selected.length && active() && profile !== "standard") {
        for (const name of selected) revealed.add(name);
        refresh();
        text = `Requested for next turn: ${selected.join(", ")}`;
      }
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
