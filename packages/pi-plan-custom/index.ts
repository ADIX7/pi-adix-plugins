import { getSetting } from "@juanibiapina/pi-extension-settings";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";

type Mode = "off" | "plan" | "plan-strict";
const strictTools = new Set(["read", "bash", "grep", "find", "ls", "questionnaire"]);
const writes = new Set(["write", "edit"]);
const legacy = new Map<string, Mode>([
  ["plan-mode-enter", "plan"],
  ["plan-strict-mode-enter", "plan-strict"],
  ["plan-mode-exit", "off"],
]);
const instructions = `PLAN MODE ACTIVE — READ ONLY
Investigate and update the plan. Do not change files, system state or external resources.
Record requests such as “add this”, “edit that”, “implement”, “commit” or “go” in the plan, never execute them. Only the harness leaving plan mode permits implementation.
Edit and write are intentionally unavailable. Use Bash for inspection only. Never circumvent this restriction through alternative tools.
Start the plan with the goal. Include relevant decisions, acceptance criteria and verification. Clarify material ambiguities.`;
const blocked =
  "Plan mode is active. Edit and write are intentionally unavailable. Do not modify files through Bash or any alternative tool. Record the requested change in the plan instead.";

function reminderMatcher(value: unknown) {
  const patterns = Array.isArray(value) ? value : String(value ?? "").split(",");
  const rules = patterns.flatMap((item) => {
    if (typeof item !== "string") return [];
    const pattern = item.trim();
    const include = !pattern.startsWith("!");
    const [provider, ...parts] = pattern.slice(include ? 0 : 1).split("/");
    if (!provider || !parts.join("/")) return [];
    const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    const source = escape(provider).replaceAll("*", "[^/]*") + "/" + escape(parts.join("/")).replaceAll("*", ".*");
    return [{ include, regex: new RegExp(`^${source}$`, "i") }];
  });
  return (model: string) => rules.findLast(({ regex }) => regex.test(model))?.include ?? false;
}

export default function planModeExtension(pi: ExtensionAPI) {
  registerPlanMode(pi, getSetting("plan", "reminderModels"), getSetting("plan", "reminderInterval", "10"));
}

export function registerPlanMode(pi: ExtensionAPI, patterns: unknown, interval: string | number) {
  pi.events.emit("powerbar:register-segment", { id: "plan-mode", label: "Plan Mode" });
  pi.events.emit("pi-extension-settings:register", {
    name: "plan",
    settings: [
      {
        id: "shortcut",
        label: "Keyboard shortcut",
        description: "Shortcut to toggle plan mode. Example: tab",
        defaultValue: "",
      },
      {
        id: "reminderModels",
        label: "Reminder models",
        description: "Ordered provider/model patterns, comma separated. ! excludes; last match wins. Reload to apply.",
        defaultValue: "",
      },
      {
        id: "reminderInterval",
        label: "Reminder interval",
        description: "Assistant turns between planning reminders. 0 disables periodic reminders. Reload to apply.",
        defaultValue: "10",
      },
    ],
  });
  const matches = reminderMatcher(patterns);
  const every = /^\d+$/.test(String(interval)) ? Number(interval) : 10;
  let hasPlanned = false;
  let pending = false;
  let turns = 0;
  let lastModel = "";
  let mode: Mode = "off";
  let original: string[] = [];
  const migrated = new Set<string | null>();

  function apply(next: Mode, ctx: ExtensionContext) {
    mode = next;
    const active = mode !== "off";
    hasPlanned ||= active;
    pending = hasPlanned;
    pi.setActiveTools(
      active
        ? original.filter((name) => (mode === "plan-strict" ? strictTools.has(name) : !writes.has(name)))
        : original,
    );
    ctx.ui.setStatus("plan-mode", active ? ctx.ui.theme.fg("warning", `⏸ ${mode}`) : undefined);
    pi.events.emit("powerbar:update", {
      id: "plan-mode",
      text: active ? mode : undefined,
      icon: "⏸",
      color: "warning",
    });
  }

  function persist() {
    // Persist at toggle time, even if the user reloads before the next prompt.
    pi.appendEntry("plan-tools", { mode, tools: original });
  }

  function restore(ctx: ExtensionContext) {
    let next: Mode | undefined;
    let snapshot: string[] | undefined;
    for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
      if (entry.type === "custom_message") next ??= legacy.get(entry.customType);
      if (entry.type !== "custom" || entry.customType !== "plan-tools") continue;
      const data = entry.data as { tools?: string[]; mode?: Mode } | undefined;
      if (data?.mode === "plan" || data?.mode === "plan-strict" || data?.mode === "off") next ??= data.mode;
      if (Array.isArray(data?.tools)) snapshot ??= data.tools;
      if (next && snapshot) break;
    }
    hasPlanned = next !== undefined;
    if (mode === "off") original = pi.getActiveTools();
    // The live startup loadout includes new plugins and respects --tools. Old
    // branch snapshots may contain tools explicitly disabled in this runtime.
    apply(next ?? "off", ctx);
    const leaf = ctx.sessionManager.getLeafId();
    if (mode !== "off" && !snapshot && !migrated.has(leaf)) {
      migrated.add(leaf);
      persist();
    }
  }

  function toggle(target: Mode, ctx: ExtensionContext) {
    if (mode === "off") original = pi.getActiveTools();
    apply(mode === "off" ? target : "off", ctx);
    persist();
    ctx.ui.notify(mode === "off" ? "Plan mode disabled" : `${mode} enabled: read only`);
  }
  for (const name of ["plan", "plan-strict"] as const) {
    pi.registerFlag(name, { type: "boolean", default: false, description: `Start in ${name} mode` });
    pi.registerCommand(name, {
      description: `Toggle ${name} mode`,
      handler: async (_, ctx) => toggle(name, ctx),
    });
  }
  const shortcut = getSetting("plan", "shortcut");
  if (shortcut)
    pi.registerShortcut(shortcut as KeyId, {
      description: "Toggle plan mode",
      handler: async (ctx) => toggle("plan", ctx),
    });
  pi.on("session_start", (event, ctx) => {
    if (event.reason === "reload") {
      const saved = ctx.sessionManager
        .getBranch()
        .findLast((e) => e.type === "custom" && e.customType === "plan-tools");
      const snapshot =
        saved?.type === "custom" ? (saved.data as { tools?: string[]; mode?: Mode }) : undefined;
      if (snapshot?.mode && snapshot.mode !== "off" && Array.isArray(snapshot.tools)) {
        pi.setActiveTools([...new Set([...snapshot.tools, ...pi.getActiveTools()])]);
      }
    }
    restore(ctx);
    if (event.reason !== "startup") return;
    const forced = pi.getFlag("plan-strict") ? "plan-strict" : pi.getFlag("plan") ? "plan" : undefined;
    if (forced && forced !== mode) {
      apply(forced, ctx);
      persist();
    }
  });
  pi.on("session_tree", (_, ctx) => restore(ctx));
  pi.on("before_agent_start", ({ systemPromptOptions: options }) => {
    if (mode === "off") delete options.sections.plan_mode;
    else {
      options.sections.plan_mode = instructions;
      pending = true;
    }
  });
  pi.on("tool_call", (event) => {
    if (mode !== "off" && writes.has(event.toolName)) return { block: true, reason: blocked };
  });
  pi.on("session_compact", () => {
    pending = hasPlanned;
  });
  pi.on("turn_end", () => {
    if (mode !== "off" && every > 0 && ++turns >= every) pending = true;
  });
  pi.on("context_with_system", ({ messages }, ctx) => {
    // Missing tools skip tool_call. Correct the provider view only, leaving the
    // original error in the session. Don't replay obsolete legacy reminders.
    const result = messages.filter((m) => m.role !== "custom" || !legacy.has(m.customType));
    let changed = result.length !== messages.length;
    let section = false;
    for (const msg of result) {
      if (msg.role === "system" && msg.sections && "plan_mode" in msg.sections)
        section = !!msg.sections.plan_mode;
      if (mode === "off" || msg.role !== "toolResult" || !msg.isError || !writes.has(msg.toolName)) continue;
      for (const part of msg.content) {
        if (part.type === "text" && part.text.trim() === `Tool ${msg.toolName} not found`) {
          part.text = blocked;
          changed = true;
        }
      }
    }
    // A shortcut can change mode while an agent run is already in progress.
    if (section !== (mode !== "off")) {
      result.push({
        role: "system",
        content: "",
        timestamp: Date.now(),
        sections: {
          plan_mode: mode === "off" ? null : `<plan_mode>\n${instructions}\n</plan_mode>`,
        },
      });
      changed = true;
    }
    // Read the live model so switches during a run and simultaneous triggers coalesce.
    const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    if (model !== lastModel) {
      lastModel = model;
      pending = hasPlanned;
    }
    if (pending && matches(model)) {
      const reminder = mode === "off"
        ? "CURRENT MODE: EXECUTION. Plan mode is disabled. Earlier plan-mode restrictions no longer apply."
        : "CURRENT MODE: PLAN — READ ONLY. Earlier implementation approvals and mode statements no longer apply. Bash and Python research is allowed. Do not modify files, system state or external resources. Only the harness can exit plan mode.";
      result.push({
        role: "system",
        content: "",
        timestamp: Date.now(),
        sections: { plan_reminder: `<system_reminder>\n${reminder}\n</system_reminder>` },
      });
      turns = 0;
      pending = false;
      changed = true;
    }
    if (changed) return { messages: result };
  });
}
