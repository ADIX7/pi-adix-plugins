import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, matchesGlob, resolve } from "node:path";
import {
  CONFIG_DIR_NAME,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

interface Profile {
  description?: string;
  text: string;
  source: string;
}
interface Rule {
  match: string[];
  profile: string;
}
const filename = "model-instructions.json";

export function load(paths: string[]) {
  const profiles = new Map<string, Profile>([["minimal", { text: "", source: "builtin" }]]);
  const rules: Rule[] = [];
  let fallback = "minimal";
  let enabled = true;
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const config = JSON.parse(readFileSync(path, "utf8"));
    enabled = config.enabled ?? enabled;
    fallback = config.defaultProfile ?? fallback;
    if (typeof enabled !== "boolean" || !Array.isArray(config.rules ?? []))
      throw Error(`Invalid config: ${path}`);
    for (const [name, value] of Object.entries<any>(config.profiles ?? {})) {
      if (!Array.isArray(value.instructions ?? [])) throw Error(`Invalid instructions: ${name}`);
      const lines = [...(value.instructions ?? [])];
      if (value.file) lines.push(readFileSync(resolve(dirname(path), value.file), "utf8"));
      const text = [...new Set(lines.map((line) => line.trim()).filter(Boolean))].join("\n");
      const description = typeof value.description === "string" ? value.description.trim() : undefined;
      profiles.set(name, { text, source: path, description });
    }
    rules.unshift(...(config.rules ?? []));
  }
  if (!profiles.has(fallback)) throw Error(`Unknown default profile: ${fallback}`);
  for (const rule of rules) {
    if (
      !profiles.has(rule.profile) ||
      !Array.isArray(rule.match) ||
      !rule.match.every((s) => typeof s === "string")
    )
      throw Error(`Invalid profile rule: ${rule.profile}`);
  }
  return { profiles, rules, enabled, fallback };
}

export default function modelInstructions(pi: ExtensionAPI) {
  let config = load([]);
  let override: string | undefined;
  let last = "";
  function reload(ctx: ExtensionContext) {
    const paths = [join(getAgentDir(), filename)];
    if (ctx.isProjectTrusted()) paths.push(join(ctx.cwd, CONFIG_DIR_NAME, filename));
    try {
      config = load(paths);
      if (override && !config.profiles.has(override)) override = undefined;
    } catch (e) {
      ctx.ui.notify(`Keeping previous model instructions: ${e}`, "error");
    }
  }
  function current(ctx: ExtensionContext) {
    return resolveProfile(`${ctx.model?.provider}/${ctx.model?.id}`);
  }
  function resolveProfile(model: string) {
    // Provider and model ID form one key; '*' must also match nested model names.
    const rule = config.rules.find((r) =>
      r.match.some((pattern) => matchesGlob(model.replaceAll("/", ":"), pattern.replaceAll("/", ":"))),
    );
    const profile = override ?? rule?.profile ?? config.fallback;
    const { source, text } = config.profiles.get(profile)!;
    const id = config.enabled ? profile : "off";
    const content = config.enabled ? text : "";
    const version = createHash("sha256").update(content).digest("hex").slice(0, 10);
    return {
      model,
      profile: id,
      version,
      source,
      origin: override ? "manual" : rule ? "model rule" : "default",
      reason: override ? "manual" : (rule?.match.join(", ") ?? "default"),
      content,
    };
  }
  pi.events.on("adix:query-harness", (event) => {
    const query = event as { model: string; instructions: string };
    const { profile, origin } = resolveProfile(query.model);
    query.instructions = config.enabled ? `${profile} (${origin})` : "off";
  });
  const status = (ctx: ExtensionContext) =>
    pi.events.emit("powerbar:update", { id: "model-instructions", text: current(ctx).profile });
  pi.events.emit("powerbar:register-segment", { id: "model-instructions", label: "Instruction profile" });
  pi.on("session_start", (_, ctx) => {
    reload(ctx);
    status(ctx);
  });
  pi.on("session_tree", (_, ctx) => {
    last = "";
    status(ctx);
  });
  pi.on("model_select", (_, ctx) => status(ctx));
  pi.on("before_agent_start", (event, ctx) => {
    const { model, profile, version, content } = current(ctx);
    const sections = event.systemPromptOptions.sections;
    if (content) sections.model_instructions = content;
    else delete sections.model_instructions;
    const key = JSON.stringify([model, profile, version]);
    if (key !== last) {
      pi.appendEntry("model-instructions", { model, profile, version, chars: content.length });
      last = key;
    }
  });
  pi.registerCommand("model-instructions", {
    description: "Show profile or list | use <name> | auto | toggle | reload | stats",
    handler: async (args, ctx) => {
      const [action, name] = args.trim().split(/\s+/);
      if (action === "list") {
        const active = current(ctx).profile;
        const lines = [...config.profiles].map(([id, profile]) => {
          const summary = profile.description || profile.text.split("\n", 1)[0] || "No extra instructions.";
          const line = summary.replace(/\s+/g, " ");
          const label = config.enabled && id === active ? `${id} (active)` : id;
          return `${label} — ${line.length > 96 ? line.slice(0, 95) + "…" : line}`;
        });
        if (!config.enabled) lines.unshift("Model instructions are off.");
        return ctx.ui.notify(lines.join("\n"));
      }
      if (action === "reload") reload(ctx);
      else if (action === "toggle") config.enabled = !config.enabled;
      else if (action === "auto") {
        override = undefined;
        config.enabled = true;
      } else if (action === "use" && config.profiles.has(name)) {
        override = name;
        config.enabled = true;
      } else if (action && action !== "stats")
        return ctx.ui.notify("Expected: list | use <profile> | auto | toggle | reload | stats", "warning");
      status(ctx);
      const p = current(ctx);
      ctx.ui.notify(
        `${p.model} → ${p.profile} (${p.reason}) · ${p.version} · ~${Math.ceil(p.content.length / 4)} tokens\n${p.source}\n${p.content}`,
      );
    },
  });
}
