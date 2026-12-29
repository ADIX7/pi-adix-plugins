import { existsSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  estimateTokens,
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";

import { cacheUsage, registerMeter, type Metrics } from "./meter.ts";
import {
  crossedLevel,
  levels,
  marks as reminderMarks,
  reminderText,
  resolveLimits,
  thresholdTokens,
  validPreset,
  validTier,
  type Preset,
  type Tier,
} from "./reminders.ts";

const tool = "context_manage";
const selfCompact = "self_compact";
// Some providers recycle call IDs. Preserve the original stamp on earlier results.
const meterKey = (call: string, timestamp?: number) => (timestamp == null ? call : `${timestamp}:${call}`);
const modes = ["off", "observe", "review", "autonomous"] as const;
type Mode = (typeof modes)[number];
type Options = { meter?: boolean } & Partial<Metrics>;
interface Config {
  default?: Options & { mode?: Mode };
  rules?: (Options & { match: string[]; mode: Mode })[];
  compactionLimit?: Tier[];
  presets?: Preset[];
}
const parameters = Type.Object({
  action: StringEnum(["inspect", "recall", "archive", "shorten", "restore"] as const),
  preview: Type.Optional(StringEnum(["archive", "shorten", "restore"] as const)),
  ids: Type.Optional(Type.Array(Type.String(), { minItems: 1, maxItems: 20 })),
  entries: Type.Optional(
    Type.Array(Type.Object({ id: Type.String(), summary: Type.String({ maxLength: 4000 }) }), {
      minItems: 1,
      maxItems: 20,
    }),
  ),
  id: Type.Optional(Type.String()),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
});

// Only retained, completed text results. Do not expose a result hidden or
// replaced by a different extension, even when its raw source is on this branch.
export function eligible(entries: ProjectedSessionEntry[]) {
  const rows = new Map<string, { name: string; original: string; text: string; archived: boolean }>();
  for (const { sourceEntry: source, messages } of entries) {
    const msg = messages[0];
    if (source.type !== "message" || source.message.role !== "toolResult" || msg?.role !== "toolResult")
      continue;
    if ([tool, selfCompact, "edit", "write"].includes(msg.toolName)) continue;
    if ([...source.message.content, ...msg.content].some((b) => b.type !== "text" || b.textSignature))
      continue;
    const original = source.message.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
    const text = msg.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
    const archived = text !== original;
    if (archived && !text.startsWith(`[context_manage ${source.id} `)) continue;
    rows.set(source.id, { name: msg.toolName, original, text, archived });
  }
  return rows;
}

type Change = { id: string; before: string; after: string; action: string };
const response = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });

// Estimate against the retained projection, including non-editable messages between targets.
// The latest assistant's usage covers its input, not that assistant or subsequent tool results.
function measure(entries: ProjectedSessionEntry[]) {
  let total = 0;
  const positions = new Map<string, number>();
  let cache: ReturnType<typeof cacheUsage>;
  let boundary = 0;
  for (const { sourceEntry, messages } of entries) {
    for (const message of messages) {
      if (message.role === "toolResult") positions.set(sourceEntry.id, total);
      if (message.role === "assistant") {
        boundary = total;
        cache = cacheUsage(message.usage);
      }
      total += estimateTokens(message);
    }
  }
  function impact(ids: string[]) {
    const prefix = Math.min(...ids.map((id) => positions.get(id)!));
    // Approximate where the first edit falls in the last reported input token range.
    const overlap =
      cache && boundary > 0
        ? Math.max(0, cache.read - Math.round((cache.input * prefix) / boundary))
        : undefined;
    return { prefix, suffix: total - prefix, overlap };
  }
  return { total, cache, impact };
}

function batchEstimate(measurement: ReturnType<typeof measure>, changes: Change[]) {
  const impact = measurement.impact(changes.map((c) => c.id));
  const saved = Math.round(changes.reduce((sum, c) => sum + c.before.length - c.after.length, 0) / 4);
  return (
    `${changes.length} ${changes.length === 1 ? "change" : "changes"}: ~${Math.abs(saved)} active tokens ${saved < 0 ? "added" : "saved"}; ` +
    `unchanged prefix ~${impact.prefix}, affected suffix ~${impact.suffix} before edits; ` +
    `prior cache reads at risk ${impact.overlap == null ? "unknown" : `~${impact.overlap}`} (provider-dependent).`
  );
}

export default function contextManagement(pi: ExtensionAPI) {
  let config: Config = {};
  let override: Mode | undefined;
  let preset: Preset | undefined;
  let level = 0;
  let compacting: { note: string; instructions?: string } | undefined;
  const resourceMeter = registerMeter(pi, policy);
  const pending = new Map<string, Change[]>();
  const meters = new Map<string, string>();
  function policy(ctx: ExtensionContext) {
    return resolvePolicy(`${ctx.model?.provider}/${ctx.model?.id}`);
  }
  function resolvePolicy(key: string) {
    const model = key.replaceAll("/", ":");
    const rule = config.rules?.find((r) =>
      r.match.some((pattern) => matchesGlob(model, pattern.replaceAll("/", ":"))),
    );
    const mode = override ?? rule?.mode ?? config.default?.mode ?? "observe";
    return {
      mode,
      source: override ? "manual" : rule ? "model rule" : "default",
      editable: mode === "review" || mode === "autonomous",
      meter: mode !== "off" && (rule?.meter ?? config.default?.meter ?? true),
      output: rule?.output ?? config.default?.output ?? true,
      throughput:
        rule?.throughput ??
        config.default?.throughput ??
        /^(grace|grace_direct|grace_direct_small)\//.test(key),
    };
  }
  pi.events.on("adix:query-harness", (event) => {
    const query = event as { model: string; context: string; meter: string };
    const { mode, meter, source, output, throughput } = resolvePolicy(query.model);
    query.context = `${mode} (${source})`;
    const fields = [output && "output", throughput && "local rate"].filter(Boolean);
    query.meter = `${meter ? "enabled" : "disabled"} · TUI summary on${fields.length ? ` · ${fields.join(", ")}` : ""}`;
  });
  function limitsFor(ctx: ExtensionContext) {
    return policy(ctx).mode === "off" ? undefined : resolveLimits(ctx, preset, config.compactionLimit);
  }
  function syncLevel(ctx: ExtensionContext) {
    const usage = ctx.getContextUsage();
    const limits = limitsFor(ctx);
    level = limits && usage?.tokens != null && usage.contextWindow > 0
      ? crossedLevel(limits.reminders, usage.tokens, usage.contextWindow)
      : 0;
  }
  function compact(ctx: ExtensionContext, instructions?: string) {
    if (typeof ctx.compact !== "function") return;
    ctx.compact({
      customInstructions: instructions,
      onComplete: () => ctx.hasUI && ctx.ui.notify("Context compacted.", "info"),
      onError: (error) => ctx.hasUI && ctx.ui.notify(`Context compaction failed: ${error.message}`, "error"),
    });
  }
  function restore(ctx: ExtensionContext) {
    resourceMeter.reset();
    meters.clear();
    pending.clear();
    compacting = undefined;
    syncLevel(ctx);
    for (const e of ctx.sessionManager.getBranch()) {
      if (e.type !== "custom" || e.customType !== "context-meter") continue;
      const data = e.data as { call: string; timestamp?: number; text: string };
      meters.set(meterKey(data.call, data.timestamp), data.text);
    }
  }
  pi.on("session_start", (_, ctx) => {
    const path = join(getAgentDir(), "context-management.json");
    try {
      if (existsSync(path)) {
        const parsed: Config = JSON.parse(readFileSync(path, "utf8"));
        if (
          !modes.includes(parsed.default?.mode ?? "observe") ||
          !Array.isArray(parsed.rules ?? []) ||
          parsed.rules?.some(
            (r) =>
              !modes.includes(r.mode) ||
              !Array.isArray(r.match) ||
              r.match.some((p) => typeof p !== "string"),
          )
        )
          throw Error("Invalid context-management profile");
        if (
          parsed.compactionLimit != null &&
          (!Array.isArray(parsed.compactionLimit) ||
            !parsed.compactionLimit.every(validTier) ||
            new Set(parsed.compactionLimit.map((t) => t.context_limit)).size !== parsed.compactionLimit.length)
        )
          throw Error("Invalid compactionLimit tiers");
        if (
          parsed.presets != null &&
          (!Array.isArray(parsed.presets) ||
            !parsed.presets.every(validPreset) ||
            new Set(parsed.presets.map((p) => p.name)).size !== parsed.presets.length)
        )
          throw Error("Invalid presets");
        config = parsed;
      }
    } catch (e) {
      ctx.ui.notify(`Using observe mode: ${e}`, "error");
    }
    restore(ctx);
  });
  pi.on("session_tree", (_, ctx) => restore(ctx));
  pi.on("before_agent_start", (event, ctx) => {
    resourceMeter.begin();
    const { mode, meter, editable } = policy(ctx);
    pi.events.emit("adix:context-policy", { mode, meter });
    const tools = event.systemPromptOptions.selectedTools;
    if (mode === "off")
      event.systemPromptOptions.selectedTools = tools.filter((name) => name !== tool && name !== selfCompact);
    else if (!editable) event.systemPromptOptions.selectedTools = tools.filter((name) => name !== tool);
  });
  pi.registerCommand("context-management", {
    description:
      "Inspect or select off | observe | review | autonomous | auto | preset <name> | preset auto",
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg === "preset" || arg.startsWith("preset ")) {
        const name = arg.slice("preset".length).trim();
        if (!name || name === "auto") preset = undefined;
        else {
          const found = config.presets?.find((p) => p.name === name);
          if (!found)
            return ctx.ui.notify(
              `Unknown preset: ${name || "(none)"}. Known: ${config.presets?.map((p) => p.name).join(", ") || "none"}`,
              "warning",
            );
          preset = found;
        }
      } else if (arg === "auto") override = undefined;
      else if (modes.includes(arg as Mode)) override = arg as Mode;
      else if (arg)
        return ctx.ui.notify(
          "Expected off | observe | review | autonomous | auto | preset <name> | preset auto",
          "warning",
        );
      const rows = [...eligible(ctx.sessionManager.buildSessionProjection().entries).values()];
      const saved = rows.reduce((n, row) => n + row.original.length - row.text.length, 0);
      const usage = ctx.getContextUsage();
      const limits = usage?.contextWindow ? resolveLimits(ctx, preset, config.compactionLimit) : undefined;
      ctx.ui.notify(
        `${policy(ctx).mode} · preset ${preset?.name ?? "auto"} · ${rows.filter((r) => r.archived).length}/${rows.length} reduced · ~${Math.round(saved / 4)} tokens removed from active context` +
          (limits ? ` · ${reminderMarks(limits.reminders, usage.contextWindow)} (${limits.source})` : ""),
      );
    },
  });
  pi.registerTool({
    name: tool,
    label: "Working context",
    exposure: "model-only",
    executionMode: "sequential",
    parameters,
    description:
      "Manage completed text tool results. Inspect first; copy result IDs from column one, not tool call IDs. Actions: recall id (offset/limit in characters); archive ids; shorten entries [{id,summary}]; restore ids. For a dry run use inspect with preview set to the action and its arguments. Early changes can lose cache hits. Edits apply after the tool round.",
    async execute(call, args, signal, _, ctx) {
      const { mode, editable } = policy(ctx);
      if (!editable) throw Error("Context management inactive");
      const projection = ctx.sessionManager.buildSessionProjection().entries;
      const rows = eligible(projection);
      const offset = args.offset ?? 0;
      if (args.preview && args.action !== "inspect") throw Error("Use preview only with inspect");
      if (args.action === "inspect" && !args.preview) {
        const { total, cache, impact } = measure(projection);
        const share = cache?.share ?? "unknown";
        const saved = [...rows.values()].reduce((n, r) => n + r.original.length - r.text.length, 0);
        const page = [...rows]
          .sort((a, b) => b[1].text.length - a[1].text.length)
          .slice(offset, offset + Math.min(args.limit ?? 15, 40));
        return response(
          `${rows.size} results; ~${Math.round(saved / 4)} active tokens saved; last cache read share ${share}. Estimates only; cache reuse depends on provider.\n` +
            `Result ID | Tool | Current/original chars | ~tokens | position from start | ~suffix tokens | Preview\n` +
            page
              .map(([id, r]) => {
                const { prefix, suffix } = impact([id]);
                return `${id} | ${r.name} | ${r.text.length}/${r.original.length} | ${Math.ceil(r.text.length / 4)} | ${Math.round((100 * prefix) / Math.max(1, total))}% | ${suffix} | ${r.text.slice(0, 60).replace(/\s+/g, " ")}`;
              })
              .join("\n"),
        );
      }
      function getResult(id: string) {
        const row = rows.get(id);
        if (!row)
          throw Error(
            `Unknown or ineligible result ID: ${id}. Call context_manage with action "inspect" and copy a result ID from the first column.`,
          );
        return row;
      }
      if (args.action === "recall") {
        const row = getResult(args.id ?? "");
        return response(
          `${row.original.length} characters, offset ${offset}\n${row.original.slice(offset, offset + Math.min(args.limit ?? 4000, 10000))}`,
        );
      }
      const action = args.preview ?? args.action;
      if (action !== "shorten" && action !== "archive" && action !== "restore") throw Error("Unknown action");
      const targets = action === "shorten" ? args.entries : args.ids?.map((id) => ({ id, summary: "" }));
      if (!targets?.length) throw Error(action === "shorten" ? "Provide entries" : "Provide ids");
      const used = new Set([...pending.values()].flat().map((c) => c.id));
      const changes = targets.map(({ id, summary }) => {
        const row = getResult(id);
        if (used.has(id))
          throw Error(`Duplicate result ID: ${id}. Target each result only once per tool round.`);
        used.add(id);
        if (action === "restore" && !row.archived) throw Error("Already original");
        if (action === "shorten" && !summary.trim()) throw Error("Missing summary");
        const after =
          action === "restore"
            ? row.original
            : `[context_manage ${id} ${action}; recall for original] ${summary.trim()}`;
        if (action !== "restore" && after.length >= row.text.length)
          throw Error("Replacement would not save space");
        return { id, before: row.text, after, action };
      });
      if (args.action === "inspect")
        return response(`Preview only. ${batchEstimate(measure(projection), changes)}`);
      if (mode === "review") {
        const preview = changes
          .map((c) => `${c.id}: ${c.before.length} → ${c.after.length} chars\n${c.after.slice(0, 250)}`)
          .join("\n");
        if (
          !ctx.hasUI ||
          !(await ctx.ui.confirm(
            `Context: ${action}?`,
            `${batchEstimate(measure(projection), changes)}\n${preview}`,
            { signal },
          ))
        )
          return response("Not approved. Context unchanged.");
      }
      if (signal?.aborted) throw Error("Cancelled");
      pending.set(call, changes);
      return response(`Queued ${changes.length} changes for completed turn.`);
    },
  });
  pi.registerTool({
    name: selfCompact,
    label: "Compact context",
    exposure: "model-only",
    executionMode: "sequential",
    parameters: Type.Object({
      note: Type.String({ minLength: 1, maxLength: 4000 }),
      instructions: Type.Optional(Type.String({ maxLength: 2000 })),
    }),
    description:
      "Compact your own conversation context: older messages are replaced by a summary, and the note you provide survives it. Call at a natural stopping point. note: what future-you must remember (goal, current state, next steps). instructions: optional focus for the summary. Edits apply after the tool round.",
    async execute(call, args, signal, _, ctx) {
      const { mode } = policy(ctx);
      if (mode === "off") throw Error("Context management inactive");
      if (compacting) throw Error("A compaction is already queued for this turn.");
      compacting = { note: args.note.trim(), instructions: args.instructions?.trim() || undefined };
      return response("Queued compaction for the end of this turn. Your note survives the summary.");
    },
  });
  pi.on("tool_call", (event, ctx) => {
    if (policy(ctx).mode === "off") return;
    const usage = ctx.getContextUsage();
    const limits = limitsFor(ctx);
    if (!limits || usage?.tokens == null || !usage.contextWindow) return;
    if (usage.tokens < thresholdTokens(limits.reminders.force, usage.contextWindow)) return;
    const name = (event as { toolName?: string }).toolName;
    if (name === tool || name === selfCompact) return;
    return {
      block: true,
      reason: `Context limit reached (${usage.tokens}/${usage.contextWindow} tokens). Call self_compact with a note that must survive the summary, or trim results with context_manage.`,
    };
  });
  pi.on("turn_start", () => {
    pending.clear();
    compacting = undefined;
    resourceMeter.startRequest();
  });
  pi.on("turn_end", (event, ctx) => {
    const entries = [...(event.entries ?? [])];
    const base = event.entries?.length ?? 0;
    const policyNow = policy(ctx);
    if (event.outcome === "completed" && event.toolResults.length) {
      if (pending.size && policyNow.editable && !ctx.signal?.aborted) {
        const rows = eligible(event.context.contextEntries);
        const applied: Change[] = [];
        for (const result of event.toolResults) {
          const batch = pending.get(result.toolCallId);
          if (!batch || result.isError || batch.some((c) => rows.get(c.id)?.text !== c.before)) continue;
          applied.push(...batch);
          for (const c of batch) {
            entries.push({ type: "context_edit", targetId: c.id, replacement: { content: c.after } });
            entries.push({
              type: "custom",
              customType: "context-management",
              data: { action: c.action, id: c.id, charsSaved: c.before.length - c.after.length },
            });
          }
        }
        if (applied.length) {
          const { overlap } = measure(event.context.contextEntries).impact(applied.map((c) => c.id));
          if (overlap != null)
            entries.push({ type: "custom", customType: "context-cache-estimate", data: { overlap } });
        }
      }
      pending.clear();
      const limits = limitsFor(ctx);
      const usage = ctx.getContextUsage();
      const stampLimits =
        limits && usage?.contextWindow ? reminderMarks(limits.reminders, usage.contextWindow) : undefined;
      const text =
        policyNow.meter && event.message.role === "assistant"
          ? resourceMeter.stamp(ctx, cacheUsage(event.message.usage)?.share, stampLimits)
          : undefined;
      if (text) {
        const { toolCallId: call, timestamp } = event.toolResults.at(-1)!;
        meters.set(meterKey(call, timestamp), text);
        entries.push({ type: "custom", customType: "context-meter", data: { call, timestamp, text } });
      }
    }
    if (event.outcome === "completed" && policyNow.mode !== "off") {
      const usage = ctx.getContextUsage();
      const limits = limitsFor(ctx);
      if (limits && usage?.tokens != null && usage.contextWindow > 0) {
        const crossed = crossedLevel(limits.reminders, usage.tokens, usage.contextWindow);
        if (compacting) {
          entries.push({
            type: "custom_message",
            customType: "self-compact-note",
            content: compacting.note,
            display: true,
            details: { instructions: compacting.instructions },
          });
          compact(ctx, compacting.instructions);
          compacting = undefined;
        } else if (crossed > level) {
          entries.push({
            type: "custom_message",
            customType: "context-reminder",
            content: reminderText(levels[crossed - 1], usage.tokens, usage.contextWindow),
            display: true,
          });
          if (crossed >= levels.length) compact(ctx);
        }
        level = crossed;
      }
    }
    if (entries.length !== base) return { entries };
  });
  // Replay tiny meter metadata instead of copying full tool outputs into the log.
  pi.on("context_with_system", ({ messages }, ctx) => {
    if (!policy(ctx).meter || !meters.size) return;
    for (const msg of messages) {
      if (msg.role !== "toolResult") continue;
      const text = meters.get(meterKey(msg.toolCallId, msg.timestamp)) ?? meters.get(msg.toolCallId);
      if (
        text &&
        !msg.content.some(
          (b) => b.type === "text" && (b.text === text || b.text.startsWith("[context_manage ")),
        )
      )
        msg.content.push({ type: "text", text });
    }
    return { messages };
  });
}
