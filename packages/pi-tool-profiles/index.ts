import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const discovery = "profile_search";
const entry = "adix-tool-profile";
const profiles = ["standard", "lean", "shell-first"] as const;
type Profile = (typeof profiles)[number];
function isProfile(value: unknown): value is Profile {
  return profiles.some((p) => p === value);
}

const optional = /^(?:grep$|find$|ls$|mcp(?:__|$)|subagent(?:_|$)|intercom$|pi_claude_marketplace_)/;

export default function toolProfiles(pi: ExtensionAPI) {
  const initial = process.env.PI_TOOL_PROFILE;
  // Without explicit opt-in, don't even register the extra tool.
  if (!isProfile(initial) || initial === "standard") {
    pi.events.on("adix:query-loadout", (event) => {
      (event as { loadout: string }).loadout = "standard";
    });
    return;
  }
  const startup: Profile = initial;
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
  let profile: Profile = initial;
  const revealed = new Set<string>();
  let candidates = new Map<string, string>();
  const active = () => pi.getActiveTools().includes(discovery);
  // Recompute the projection only. Never restore an earlier list of executable tools.
  const refresh = () => pi.setActiveTools(pi.getActiveTools());
  function reset(next: Profile) {
    profile = next;
    revealed.clear();
    refresh();
  }
  function restore(ctx: ExtensionContext) {
    const saved = ctx.sessionManager
      .getBranch()
      .findLast((e) => e.type === "custom" && e.customType === entry);
    const value = saved?.type === "custom" ? saved.data : undefined;
    reset(isProfile(value) ? value : startup);
  }
  pi.on("session_start", (_, ctx) => restore(ctx));
  pi.on("session_tree", (_, ctx) => restore(ctx));
  pi.on("model_select", () => reset(profile));
  pi.registerCommand("tool-profile", {
    description: "Inspect or select standard, lean or shell-first declarations",
    handler: async (args, ctx) => {
      const next = args.trim();
      if (next) {
        if (!isProfile(next) || !ctx.isIdle())
          return ctx.ui.notify("Select standard | lean | shell-first while idle", "warning");
        reset(next);
        pi.appendEntry(entry, next);
      }
      ctx.ui.notify(active() ? profile : `standard (discovery unavailable; requested ${profile})`);
    },
  });

  // Pi applies hiddenDeclarations after context_with_system. Let analytics measure the projection.
  pi.events.on("adix:query-loadout", (event) => {
    const query = event as { loadout: string; hidden: string[] };
    query.loadout = active() ? profile : "standard";
    query.hidden = query.loadout === "standard" ? [discovery] : [...candidates.keys()];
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
