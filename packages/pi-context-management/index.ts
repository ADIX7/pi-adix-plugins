import { existsSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";

const tool = "context_manage";
const modes = ["off", "observe", "review", "autonomous"] as const;
type Mode = (typeof modes)[number];
interface Config {
  default?: { mode?: Mode; meter?: boolean };
  rules?: { match: string[]; mode: Mode; meter?: boolean }[];
}
const parameters = Type.Object({
  action: StringEnum(["inspect", "recall", "archive", "shorten", "restore"] as const),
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
    if (msg.toolName === tool || msg.toolName === "edit" || msg.toolName === "write") continue;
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

export default function contextManagement(pi: ExtensionAPI) {
  let config: Config = {};
  let override: Mode | undefined;
  let start = Date.now();
  const pending = new Map<string, Change[]>();
  const meters = new Map<string, string>();
  function policy(ctx: ExtensionContext) {
    const model = `${ctx.model?.provider}/${ctx.model?.id}`.replaceAll("/", ":");
    const rule = config.rules?.find((r) =>
      r.match.some((pattern) => matchesGlob(model, pattern.replaceAll("/", ":"))),
    );
    const mode = override ?? rule?.mode ?? config.default?.mode ?? "observe";
    return {
      mode,
      editable: mode === "review" || mode === "autonomous",
      meter: mode !== "off" && (rule?.meter ?? config.default?.meter ?? true),
    };
  }
  function restore(ctx: ExtensionContext) {
    meters.clear();
    pending.clear();
    for (const e of ctx.sessionManager.getBranch()) {
      if (e.type !== "custom" || e.customType !== "context-meter") continue;
      const data = e.data as { call: string; text: string };
      meters.set(data.call, data.text);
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
        config = parsed;
      }
    } catch (e) {
      ctx.ui.notify(`Using observe mode: ${e}`, "error");
    }
    restore(ctx);
  });
  pi.on("session_tree", (_, ctx) => restore(ctx));
  pi.on("before_agent_start", (event, ctx) => {
    start = Date.now();
    const { mode, meter, editable } = policy(ctx);
    pi.events.emit("adix:context-policy", { mode, meter });
    if (!editable) {
      const tools = event.systemPromptOptions.selectedTools;
      event.systemPromptOptions.selectedTools = tools.filter((name) => name !== tool);
    }
  });
  pi.registerCommand("context-management", {
    description: "Inspect or select off | observe | review | autonomous | auto",
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg === "auto") override = undefined;
      else if (modes.includes(arg as Mode)) override = arg as Mode;
      else if (arg) return ctx.ui.notify("Expected off | observe | review | autonomous | auto", "warning");
      const rows = [...eligible(ctx.sessionManager.buildSessionProjection().entries).values()];
      const saved = rows.reduce((n, row) => n + row.original.length - row.text.length, 0);
      ctx.ui.notify(
        `${policy(ctx).mode} · ${rows.filter((r) => r.archived).length}/${rows.length} reduced · ~${Math.round(saved / 4)} tokens removed from active context`,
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
      "Manage completed text tool results. Call inspect first (largest results first). Copy result IDs from its first column; never invent IDs or use tool call IDs. Actions: recall id (offset/limit in characters); archive ids; shorten entries [{id,summary}]; restore ids. Batch large savings: editing old results invalidates cached prefixes. Changes apply after the tool round.",
    async execute(call, args, signal, _, ctx) {
      const { mode, editable } = policy(ctx);
      if (!editable) throw Error("Context management inactive");
      const rows = eligible(ctx.sessionManager.buildSessionProjection().entries);
      const offset = args.offset ?? 0;
      if (args.action === "inspect") {
        const page = [...rows]
          .sort((a, b) => b[1].text.length - a[1].text.length)
          .slice(offset, offset + Math.min(args.limit ?? 15, 40));
        return response(
          `${rows.size} results\nResult ID | Tool | Current/original characters | Preview\n` +
            page
              .map(
                ([id, r]) =>
                  `${id} | ${r.name} | ${r.text.length}/${r.original.length} | ${r.text.slice(0, 60).replace(/\s+/g, " ")}`,
              )
              .join("\n"),
        );
      }
      function getResult(id: string) {
        const row = rows.get(id);
        if (!row)
          throw Error(`Unknown or ineligible result ID: ${id}. Call context_manage with action "inspect" and copy a result ID from the first column.`);
        return row;
      }
      if (args.action === "recall") {
        const row = getResult(args.id ?? "");
        return response(
          `${row.original.length} characters, offset ${offset}\n${row.original.slice(offset, offset + Math.min(args.limit ?? 4000, 10000))}`,
        );
      }
      const action = args.action;
      if (action !== "shorten" && action !== "archive" && action !== "restore") throw Error("Unknown action");
      const targets = action === "shorten" ? args.entries : args.ids?.map((id) => ({ id, summary: "" }));
      if (!targets?.length) throw Error(action === "shorten" ? "Provide entries" : "Provide ids");
      const used = new Set([...pending.values()].flat().map((c) => c.id));
      const changes = targets.map(({ id, summary }) => {
        const row = getResult(id);
        if (used.has(id)) throw Error(`Duplicate result ID: ${id}. Target each result only once per tool round.`);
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
      if (mode === "review") {
        const preview = changes
          .map((c) => `${c.id}: ${c.before.length} → ${c.after.length} chars\n${c.after.slice(0, 250)}`)
          .join("\n");
        if (!ctx.hasUI || !(await ctx.ui.confirm(`Context: ${action}?`, preview, { signal })))
          return response("Not approved. Context unchanged.");
      }
      if (signal?.aborted) throw Error("Cancelled");
      pending.set(call, changes);
      return response(`Queued ${changes.length} changes for completed turn.`);
    },
  });
  pi.on("turn_start", () => pending.clear());
  pi.on("turn_end", (event, ctx) => {
    if (event.outcome !== "completed" || !event.toolResults.length) return;
    const entries = [...event.entries];
    const policyNow = policy(ctx);
    if (pending.size && policyNow.editable && !ctx.signal?.aborted) {
      const rows = eligible(event.context.contextEntries);
      for (const result of event.toolResults) {
        const batch = pending.get(result.toolCallId);
        if (!batch || result.isError || batch.some((c) => rows.get(c.id)?.text !== c.before)) continue;
        for (const c of batch) {
          entries.push({ type: "context_edit", targetId: c.id, replacement: { content: c.after } });
          entries.push({
            type: "custom",
            customType: "context-management",
            data: { action: c.action, id: c.id, charsSaved: c.before.length - c.after.length },
          });
        }
      }
    }
    pending.clear();
    const usage = ctx.getContextUsage();
    if (policyNow.meter && usage?.tokens != null && event.message.role === "assistant") {
      const call = event.toolResults.at(-1)!.toolCallId;
      const u = event.message.usage;
      const cache = Math.round((100 * u.cacheRead) / Math.max(1, u.input + u.cacheRead + u.cacheWrite));
      const text = `[ctx ~${usage.tokens}/${usage.contextWindow} | cache ${cache}% | ${Math.round((Date.now() - start) / 1000)}s]`;
      meters.set(call, text);
      entries.push({ type: "custom", customType: "context-meter", data: { call, text } });
    }
    if (entries.length !== event.entries.length) return { entries };
  });
  // Replay tiny meter metadata instead of copying full tool outputs into the log.
  pi.on("context_with_system", ({ messages }, ctx) => {
    if (!policy(ctx).meter || !meters.size) return;
    for (const msg of messages) {
      if (msg.role !== "toolResult") continue;
      const text = meters.get(msg.toolCallId);
      if (text && !msg.content.some((b) => b.type === "text" && b.text.startsWith("[context_manage ")))
        msg.content.push({ type: "text", text });
    }
    return { messages };
  });
}
