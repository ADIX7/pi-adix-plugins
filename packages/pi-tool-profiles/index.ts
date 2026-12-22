import { existsSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { registerDelegationPolicy } from "./delegation-registration.ts";

const discovery = "profile_search";
const entry = "adix-tool-profile";
const profiles = ["standard", "lean", "shell-first"] as const;
type Profile = (typeof profiles)[number];
function isProfile(value: unknown): value is Profile {
  return profiles.some((p) => p === value);
}

const optional = /^(?:grep$|find$|ls$|mcp(?:__|$)|subagent(?:_|$)|intercom$|pi_claude_marketplace_)/;

type Rule = { match: string[]; profile: Profile };
const guidance = "Useful for parallel research, independent reviews, or isolating context-heavy work.";
const controls = new Set([
  "subagent_status",
  "subagent_wait",
  "subagent_steer",
  "subagent_stop",
  "subagent_resume",
  "subagent_reply",
]);
interface Config {
  rules?: Rule[];
  delegation?: {
    visibility?: "standard" | "progressive";
    guidance?: "original" | "aware";
    policy?: {
      sameProvider?: boolean;
      providers?: Record<string, { allowAllModels?: boolean; tiers?: unknown[] }>;
    };
  };
}
function readConfig(): Config {
  const path = join(getAgentDir(), "tool-profiles.json");
  if (!existsSync(path)) return {};
  try {
    const { rules = [], delegation } = JSON.parse(readFileSync(path, "utf8"));
    if (
      !Array.isArray(rules) ||
      !rules.every(
        (r) =>
          isProfile(r?.profile) &&
          Array.isArray(r.match) &&
          r.match.every((p: unknown) => typeof p === "string"),
      )
    ) {
      console.warn("Invalid rules in tool-profiles.json; ignoring profile rules");
      return { delegation };
    }
    return { rules, delegation };
  } catch {
    console.warn("Invalid tool-profiles.json; ignoring overrides");
    return {};
  }
}

function modelKey(ctx: ExtensionContext) {
  return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
}

export default function toolProfiles(pi: ExtensionAPI) {
  const initial = process.env.PI_TOOL_PROFILE;
  const config = readConfig();
  const childPolicy = registerDelegationPolicy(pi, config.delegation?.policy);
  const rules = initial ? [] : (config.rules ?? []);
  const progressive = config.delegation?.visibility === "progressive";
  const aware = config.delegation?.guidance === "aware";
  let delegated = false;
  let managing = false;
  let hidden: string[] = [];
  const startup = isProfile(initial) ? initial : "standard";
  const optedIn =
    progressive || aware || startup !== "standard" || rules.some((rule) => rule.profile !== "standard");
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
    const branch = ctx.sessionManager.getBranch();
    delegated ||= branch.some(
      (e) =>
        (e.type === "message" &&
          e.message.role === "toolResult" &&
          (e.message.toolName === "subagent" ||
            e.message.toolName === "subagent_workflow" ||
            controls.has(e.message.toolName))) ||
        (e.type === "custom_message" && e.customType === "subagent_supervisor_request"),
    );
    const saved = branch.findLast((e) => e.type === "custom" && e.customType === entry);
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
      const providerPolicy = config.delegation?.policy?.providers?.[ctx.model?.provider ?? ""];
      const ceiling =
        providerPolicy?.allowAllModels === true
          ? "all physical models"
          : providerPolicy?.tiers?.length
            ? "tier ceiling"
            : "parent model only";
      const status = { model, instructions: "unknown", context: "unknown", meter: "unknown" };
      pi.events.emit("adix:query-harness", status);
      ctx.ui.notify(
        [
          `Model          ${model}`,
          `Thinking       ${level} (${level === configured ? `matches ${origin}` : `override or clamped; ${origin}: ${configured}`})`,
          `Instructions   ${status.instructions}`,
          `Tools          ${toolStatus()}`,
          `Delegation     ${managing && active() ? (delegated ? "controls revealed" : "progressive") : "normal visibility policy"} · ${aware && active() ? "aware" : "original"}`,
          ...(config.delegation?.policy?.sameProvider
            ? [`Child policy   same provider · ${ceiling} · inherit on violation (${childPolicy()})`]
            : []),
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
    if (optedIn && active()) query.hidden = hidden;
  });
  // Without explicit opt-in don't even register the extra tool.
  if (!optedIn) return;
  if (progressive) {
    function revealControls() {
      if (delegated) return;
      delegated = true;
      if (active()) refresh();
    }
    pi.on("message_start", ({ message }) => {
      if (message.role === "custom" && message.customType === "subagent_supervisor_request") revealControls();
    });
    pi.on("tool_execution_start", ({ toolName }) => {
      if (toolName === "subagent" || toolName === "subagent_workflow" || controls.has(toolName))
        revealControls();
    });
    for (const name of [
      "subagent:async-started",
      "subagent:async-complete",
      "task:subagent:lifecycle",
      "subagent:control-event",
    ])
      pi.events.on(name, revealControls);
  }
  pi.on("session_start", (event, ctx) => {
    // On a restored runtime there may be background runs outside the visible branch.
    delegated = ["resume", "reload", "fork"].includes(event.reason);
    restore(ctx);
  });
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
      const launch = loadout.declared.find((t) => t.name === "subagent");
      const descriptions =
        aware && launch && !launch.description.startsWith(guidance)
          ? { subagent: `${guidance} ${launch.description}` }
          : undefined;
      managing = progressive && !!launch && !loadout.declared.some((t) => t.name === "codemode");
      for (const { name, description } of loadout.declared) {
        if (keep.has(name) || revealed.has(name) || loadout.getPromptGuidelines(name).length) continue;
        // Leave Pi's own search results and codemode tools under their native lifecycle.
        const exposure = loadout.getExposure(name);
        if (exposure !== "direct" && exposure !== "model-only") continue;
        if ((progressive || config.delegation?.visibility === "standard") && /^subagent(?:_|$)/.test(name)) {
          if (managing && (name === "subagent_workflow" || (!delegated && controls.has(name))))
            candidates.set(name, description);
          continue;
        }
        if (profile === "shell-first" || (profile === "lean" && optional.test(name)))
          candidates.set(name, description);
      }
      hidden = profile === "standard" && !candidates.size ? [discovery] : [...candidates.keys()];
      return { hiddenDeclarations: hidden, descriptions };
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
      else if (selected.length && active()) {
        for (const name of selected) revealed.add(name);
        refresh();
        text = `Requested for next turn: ${selected.join(", ")}`;
      }
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
