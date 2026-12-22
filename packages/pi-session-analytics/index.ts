import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { getCurrentSystemMessage, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import { getAgentDir, VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parse, promptSections, scan, type Sample } from "./history.ts";

const views = [
  "overview",
  "models",
  "profiles",
  "harness",
  "projects",
  "errors",
  "tools",
  "usage",
  "trends",
  "context",
  "overhead",
  "behavior",
  "delegation",
  "ratings",
];
const dimensions = ["selected", "harness", "context", "meter", "loadout", "schema", "experiment", "task"];
const filters = ["model", "project", "profile", "level", "agent", "mode", "since", "until", ...dimensions];
const price = (c: Record<string, number>) =>
  (c.cost ? `$${c.cost.toFixed(2)}` : "unknown") + (c.unpriced || c.missingUsage ? " (incomplete)" : "");

function arm(s: Sample) {
  const route = s.selected === s.model ? s.model : `${s.selected} → ${s.model}`;
  return [
    s.experiment,
    s.task,
    s.harness,
    s.agent,
    route,
    s.level,
    s.profile,
    s.mode,
    `${s.loadout}@${s.schema}`,
    `${s.context}/meter:${s.meter}`,
  ].join(" · ");
}
const pct = (a = 0, b = 0) => (b ? `${((100 * a) / b).toFixed(1)}%` : "–");
const fmt = (n = 0) => Math.round(n).toLocaleString("en-US");
const quantile = (list: number[], p: number) =>
  list.sort((a, b) => a - b)[Math.ceil(list.length * p) - 1] ?? 0;

export function summarize(samples: Sample[]) {
  const counts: Record<string, number> = Object.create(null);
  const turns = new Map<string, { tools: number; changed: boolean; checked: boolean; elapsed: number }>();
  const sessions = new Set<string>();
  for (const s of samples) {
    sessions.add(s.session);
    const c = s.counts;
    for (const [k, v] of Object.entries(c)) {
      if (k === "peak") counts[k] = Math.max(counts[k] || 0, v);
      else counts[k] = (counts[k] || 0) + v;
    }
    if (!c.responses && !c.tools) continue;
    const turn = turns.get(s.turn) ?? { tools: 0, changed: false, checked: false, elapsed: 0 };
    turn.tools += c.tools || 0;
    turn.changed ||= !!c.changes;
    turn.checked ||= !!c.checks;
    turn.elapsed = Math.max(turn.elapsed, c.elapsedMs || 0);
    turns.set(s.turn, turn);
  }
  const all = [...turns.values()];
  const calls = all.map((t) => t.tools);
  return {
    ...counts,
    sessions: sessions.size,
    turns: turns.size,
    median: quantile(calls, 0.5),
    p90: quantile(calls, 0.9),
    medianSeconds: quantile(all.map((t) => t.elapsed).filter(Boolean), 0.5) / 1000,
    changed: all.filter((t) => t.changed).length,
    unchecked: all.filter((t) => t.changed && !t.checked).length,
  } as Record<string, number>;
}

export function render(samples: Sample[], view: string) {
  const c = summarize(samples);
  const lines = [
    `${fmt(c.sessions)} sessions · ${fmt(c.turns)} prompts · ${fmt(c.responses)} responses · ${fmt(c.tools)} tools`,
  ];
  if (view === "harness") {
    for (const [name, rows] of Map.groupBy(samples, arm)) {
      const d = summarize(rows);
      if (!d.responses && !d.tools && !Object.keys(d).some((k) => /^(outcome|rating):/.test(k))) continue;
      lines.push(
        `${name} · ${d.turns} prompts · ${fmt(d.responses)} responses · ${fmt(d.medianSeconds)}s p50 · ${fmt(d.input)} in / ${fmt(d.output)} out · verified ${fmt(d["outcome:pass"])} pass / ${fmt(d["outcome:fail"])} fail · ${fmt(d["outcome:correction"])} corrections`,
      );
    }
  } else if (["models", "projects", "trends", "profiles", "usage"].includes(view)) {
    const groups = Map.groupBy(samples, (s) => {
      if (view === "projects") return s.project;
      if (view === "trends") return s.date.slice(0, 7);
      if (view === "profiles") return `${s.model} · ${s.profile}`;
      return s.model;
    });
    const rows = [...groups].map(([name, entries]) => ({ name, data: summarize(entries) }));
    if (view === "trends") rows.sort((a, b) => b.name.localeCompare(a.name));
    else rows.sort((a, b) => b.data.turns - a.data.turns);
    for (const { name, data: d } of rows) {
      if (view === "usage")
        lines.push(
          `${name} · input ${fmt(d.input)} · cached ${fmt(d.cacheRead)} · cache writes ${fmt(d.cacheWrite)} · output ${fmt(d.output)} · ${price(d)}`,
        );
      else
        lines.push(
          `${name} · ${d.turns} prompts · tools p50/p90 ${d.median}/${d.p90} · tool errors ${pct(d.failures, d.tools)} · edit errors ${pct(d.editErrors, d.edits)} · ${fmt(d["rating:good"])} good / ${fmt(d["rating:partial"])} partial / ${fmt(d["rating:failed"])} failed`,
        );
    }
  } else if (view === "errors" || view === "tools") {
    lines.push(
      `Provider ${fmt(c.providerErrors)} · aborted ${fmt(c.aborted)} · length ${fmt(c.length)} · failed tools ${fmt(c.failures)}`,
    );
    for (const [k, n] of Object.entries(c).sort((a, b) => b[1] - a[1])) {
      if (view === "errors" && /^(provider|failed|reason):/.test(k)) lines.push(`${k}: ${fmt(n)}`);
      if (view === "tools" && k.startsWith("tool:"))
        lines.push(`${k.slice(5)} · ${fmt(n)} calls · ${pct(c[`failed:${k.slice(5)}`], n)} failed`);
    }
  } else if (view === "context") {
    lines.push(
      `Peak response footprint ${fmt(c.peak)} tokens · ${fmt(c.compactions)} compactions · ${fmt(c.contextEdits)} native edits`,
      `${fmt(c["context:shorten"])} shortened · ${fmt(c["context:archive"])} archived · ${fmt(c["context:restore"])} restored · ${fmt(c.recalls)} recall rounds`,
      `~${fmt(c.charsSaved / 4 || 0)} net tokens removed (not billing savings)`,
      `Cache read share before/after management batches: ${pct(c.beforeCached, c.beforeTokens)} / ${pct(c.afterCached, c.afterTokens)}`,
      c.cachePairs
        ? `${fmt(c.cachePairs)} matched next responses: ~${fmt(c.cacheAtRisk)} prior cached tokens at risk · observed cache-read change ${fmt(c.cacheReadDelta)} tokens (not causal)`
        : "No matched cache estimates yet",
    );
  } else if (view === "overhead") {
    lines.push(
      `Initial per prompt (${fmt(c.snapshots)} snapshots): ${c.snapshots ? `${fmt(c.initialPrompt / c.snapshots)} prompt chars · ${fmt(c.initialTools / c.snapshots)} tools · ${fmt(c.initialSchema / c.snapshots)} schema chars` : "unknown"}`,
    );
    if (c.breakdowns) {
      const sections = [...promptSections, "other"].map(
        (name) => `${name} ${fmt(c[`section:${name}`] / c.breakdowns)}`,
      );
      lines.push(
        `Mean initial section chars (${fmt(c.breakdowns)} detailed snapshots): ${sections.join(" · ")}`,
        `Mean tool description chars (within schema): ${fmt(c.descriptionChars / c.breakdowns)}`,
      );
    } else lines.push("Initial section and description breakdown unavailable");
    lines.push(
      `System section updates ${fmt(c.systemChars)} chars (profile ${fmt(c.profileChars)})`,
      `${fmt(c.declaredTools)} tool declarations · ${fmt(c.toolSchemaChars)} schema chars`,
      `${fmt(c.reminders)} legacy reminders · ${fmt(c.reminderChars)} chars · ${fmt(c.meterChars)} meter chars`,
    );
  } else if (view === "behavior") {
    lines.push(
      `Possible retry rounds ${fmt(c.retryCandidates)} · recorded corrections ${fmt(c["outcome:correction"])}`,
      `Consecutive identical calls ${fmt(c.repeated)} · failures in position 3+ ${fmt(c.failureStreak)}`,
      `Plan edit/write attempts ${fmt(c.planAttempts)} · tool output ${fmt(c.outputChars)} characters`,
      `Changed prompts ${fmt(c.changed)} · no detected check ${fmt(c.unchecked)} (heuristic)`,
      `Tool calls per prompt p50/p90 ${c.median}/${c.p90} · median elapsed ${fmt(c.medianSeconds)}s`,
    );
  } else if (view === "delegation") {
    const launches = samples.filter((s) => s.counts["tool:subagent"] || s.counts["tool:subagent_workflow"]);
    const delegated = new Set(launches.map((s) => s.turn)).size;
    const metric = (field: string) =>
      c[`known:${field}`]
        ? `${fmt(c[`child:${field}`])} (${c[`known:${field}`]}/${c.children} reported)`
        : "unknown";
    lines.push(
      `Prompts with launch attempts ${delegated}/${c.turns} (${pct(delegated, c.turns)}) · ${launches.length} calls · ${fmt(c["tool:subagent_wait"])} waits`,
      `${fmt(c.children)} observed child results · ${fmt(c["child:completed"])} completed · ${fmt(c["child:failed"])} failed · ${fmt(c["child:timeout"])} timed out · ${fmt(c["child:stopped"])} stopped`,
      `Child requests ${metric("requests")} · input ${metric("input")} · output ${metric("output")}`,
      `Requested parallel batches ${fmt(c.parallelBatches)} · explicit forks ${fmt(c.forkRequests)} · task/result chars ${fmt(c.handoffChars)}/${fmt(c.childResultChars)}`,
      `Combined child ms ${metric("ms")} · median prompt elapsed ${fmt(c.medianSeconds)}s (not additive)`,
    );
    lines.push(`Model substitutions: ${fmt(c.substitutions)}`);
    for (const [key, n] of Object.entries(c))
      if (key.startsWith("clamp:")) lines.push(`${key.slice(6)} · ${fmt(n)}`);
  } else if (view === "ratings") {
    lines.push(...["good", "partial", "failed"].map((r) => `${r}: ${fmt(c[`rating:${r}`])}`));
  } else {
    lines.push(
      `Tools per prompt p50/p90 ${c.median}/${c.p90} · median elapsed ${fmt(c.medianSeconds)}s`,
      `Tool errors ${pct(c.failures, c.tools)} · edit errors ${pct(c.editErrors, c.edits)} · provider errors ${fmt(c.providerErrors)}`,
      `Input ${fmt(c.input)} · output ${fmt(c.output)} · cached ${fmt(c.cacheRead)} · reported ${price(c)}`,
      `Child receipts (excluded from totals): ${fmt(c.forwardedTokens)} tokens`,
      `Plan edit/write attempts ${fmt(c.planAttempts)} · native context edits ${fmt(c.contextEdits)}`,
    );
  }
  return lines;
}

export function filter(samples: Sample[], args: string[]) {
  for (const token of args) {
    const [field, value] = token.split("=");
    if (!filters.includes(field) || !value) throw Error(`Filters: ${filters.join(", ")} (key=value)`);
    if (field === "since") samples = samples.filter((s) => s.date >= value);
    else if (field === "until") samples = samples.filter((s) => s.date <= value);
    else if (dimensions.includes(field)) samples = samples.filter((s) => s[field as keyof Sample] === value);
    else
      samples = samples.filter((s) =>
        String(s[field as keyof Sample])
          .toLowerCase()
          .includes(value.toLowerCase()),
      );
  }
  return samples;
}

function recordHarness(pi: ExtensionAPI) {
  let previous = "";
  let lastUser: number | undefined;
  let context = "unknown",
    meter = "unknown";
  const tag = (value?: string) => (value && /^[\w.-]{1,48}$/.test(value) ? value : "unknown");
  pi.events.on("adix:context-policy", (event) => {
    const policy = event as { mode?: string; meter?: boolean };
    context = tag(policy?.mode);
    meter = typeof policy?.meter === "boolean" ? String(policy.meter) : "unknown";
  });
  pi.on("context_with_system", ({ messages }, ctx) => {
    // Observe Pi's replayed declarations, including deferred tools loaded between turns.
    // Queued follow-ups can start without another before_agent_start hook.
    const user = messages.findLast((m) => m.role === "user")?.timestamp;
    if (user !== lastUser) previous = "";
    lastUser = user;
    const projection = { loadout: tag(process.env.PI_ANALYTICS_LOADOUT), hidden: [] as string[] };
    pi.events.emit("adix:query-loadout", projection);
    const hidden = new Set(projection.hidden);
    const tools = getCurrentTools(messages).filter((tool) => !hidden.has(tool.name));
    const schema = JSON.stringify(tools);
    const data = {
      version: 1,
      pi: VERSION,
      selected: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown",
      level: ctx.thinkingLevel ?? pi.getThinkingLevel(),
      context,
      meter,
      schema: createHash("sha256").update(schema).digest("hex").slice(0, 12),
      loadout: tag(projection.loadout),
      experiment: tag(process.env.PI_ANALYTICS_EXPERIMENT),
      task: tag(process.env.PI_ANALYTICS_TASK),
    };
    const fingerprint = JSON.stringify(data);
    if (previous === fingerprint) return;
    const system = getCurrentSystemMessage(messages);
    pi.appendEntry("analytics-harness", {
      ...data,
      initial: !previous,
      tools: tools.length,
      schemaChars: schema.length,
      promptChars: system ? getSystemMessageText(system).length : 0,
      sections: previous
        ? undefined
        : Object.fromEntries(promptSections.map((name) => [name, system?.sections?.[name]?.length ?? 0])),
      descriptionChars: previous
        ? undefined
        : tools.reduce((n, tool) => n + (tool.description?.length ?? 0), 0),
    });
    previous = fingerprint;
  });
  const reset = () => {
    previous = "";
  };
  pi.on("session_tree", reset);
  return reset;
}

export default function analytics(pi: ExtensionAPI) {
  const resetHarness = recordHarness(pi);
  pi.events.emit("powerbar:register-segment", { id: "session-analytics", label: "Run tools / failures" });
  let calls = 0,
    failures = 0;
  pi.on("before_agent_start", () => {
    resetHarness();
    calls = failures = 0;
    pi.events.emit("powerbar:update", { id: "session-analytics", text: undefined });
  });
  pi.on("tool_execution_end", (e) => {
    if (e.parentToolCallId) return;
    calls++;
    if (e.isError) failures++;
    pi.events.emit("powerbar:update", {
      id: "session-analytics",
      text: `${calls} tools · ${failures} errors`,
      color: failures ? "warning" : "dim",
    });
  });
  pi.registerCommand("outcome", {
    description: "Record a verified pass, fail or requested correction for the last response",
    handler: async (args, ctx) => {
      const result = args.trim();
      if (!ctx.isIdle() || !["pass", "fail", "correction"].includes(result))
        return ctx.ui.notify("Use /outcome pass | fail | correction after completion", "warning");
      const last = ctx.sessionManager
        .getBranch()
        .findLast((e) => e.type === "message" && e.message.role === "assistant");
      if (!last) return ctx.ui.notify("No response to label", "warning");
      pi.appendEntry("analytics-outcome", { result, targetId: last.id });
      ctx.ui.notify(`Recorded ${result}`);
    },
  });
  pi.registerCommand("rate", {
    description: "Rate the last response: good | partial | failed [reason]",
    handler: async (args, ctx) => {
      const [rating, ...reason] = args.trim().split(/\s+/);
      if (!["good", "partial", "failed"].includes(rating) || !ctx.isIdle())
        return ctx.ui.notify("Use /rate good | partial | failed after completion", "warning");
      const last = ctx.sessionManager
        .getBranch()
        .findLast((e) => e.type === "message" && e.message.role === "assistant");
      if (!last) return ctx.ui.notify("No response to rate", "warning");
      pi.appendEntry("analytics-rating", { rating, reason: reason.join(" "), targetId: last.id });
      ctx.ui.notify(`Rated ${rating}`);
    },
  });
  pi.registerCommand("analytics", {
    description: `Local dashboard: ${views.join(" | ")} | current | rebuild | export [model=… since=YYYY-MM-DD]`,
    handler: async (args, ctx) => {
      try {
        const tokens = args.trim().split(/\s+/).filter(Boolean);
        const command = tokens[0]?.includes("=") ? "" : (tokens.shift() ?? "");
        if (command && !views.includes(command) && !["current", "rebuild", "export"].includes(command))
          throw Error("Unknown analytics view");
        const dir = getAgentDir();
        const sm = ctx.sessionManager;
        const current = command === "current";
        if (!current) ctx.ui.notify("Indexing changed Pi sessions locally…");
        const report = current
          ? parse(
              [
                sm.getHeader() ?? { type: "session", id: sm.getSessionId(), cwd: ctx.cwd },
                ...sm.getBranch(),
              ].map((e) => JSON.stringify(e)),
              sm.getSessionFile() ?? "",
            )
          : await scan(dir, command === "rebuild", sm.getSessionDir());
        const data = filter(report.samples, tokens);
        if (command === "export") {
          const root = join(dir, "analytics");
          await mkdir(root, { recursive: true, mode: 0o700 });
          const file = join(root, `report-${Date.now()}.json`);
          const models = Object.fromEntries(
            [...Map.groupBy(data, (s) => s.model)].map(([m, rows]) => [m, summarize(rows)]),
          );
          const harness = Object.fromEntries(
            [...Map.groupBy(data, arm)].map(([id, rows]) => [id, summarize(rows)]),
          );
          await writeFile(file, JSON.stringify({ total: summarize(data), models, harness }, null, 2), {
            flag: "wx",
            mode: 0o600,
          });
          return ctx.ui.notify(file);
        }
        const title = `Pi analytics · ${current ? "active branch" : `${report.sessions} logs`} · ${report.skipped} skipped`;
        if ((command && views.includes(command)) || !ctx.hasUI) {
          const text = [title, ...render(data, command || "overview")].join("\n");
          if (ctx.hasUI) ctx.ui.notify(text);
          else process.stderr.write(text + "\n");
          return;
        }
        const header = [title, ...render(data, "overview")].join("\n");
        while (true) {
          const view = await ctx.ui.select(header, views);
          if (!view) break;
          const lines = render(data, view);
          while (true) {
            const selection = await ctx.ui.select(view, lines);
            if (!selection) break;
            await ctx.ui.select(selection.split(" · ").join("\n"), ["Back"]);
          }
        }
      } catch (err) {
        ctx.ui.notify(`Analytics: ${err}`, "error");
      }
    },
  });
}
