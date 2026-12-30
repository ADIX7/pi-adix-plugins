import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { breakdown, observeDelegation, type Observation } from "./delegation.ts";

export interface Metrics {
  output: boolean;
  throughput: boolean;
}

export function cacheUsage(usage?: { input: number; cacheRead: number; cacheWrite: number }) {
  if (!usage) return;
  const { input, cacheRead, cacheWrite } = usage;
  const total = input + cacheRead + cacheWrite;
  if (!Number.isFinite(total) || total <= 0 || Math.min(input, cacheRead, cacheWrite) < 0) return;
  return { input: total, read: cacheRead, share: `${Math.round((100 * cacheRead) / total)}%` };
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });
function tokens(n: number) {
  return n < 10000 ? String(n) : compact.format(n).replace("K", "k");
}

export function clock(date = new Date()) {
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

export function duration(ms: number) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 59950) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  return `${hours ? `${hours}h` : ""}${Math.floor(seconds / 60) % 60}m${seconds % 60}s`;
}

function budget(key: string) {
  const value = Number(process.env[key]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function context(ctx: ExtensionContext) {
  const usage = ctx.getContextUsage();
  if (usage?.tokens == null || !Number.isFinite(usage.tokens) || !(usage.contextWindow > 0)) return;
  return `ctx ~${tokens(usage.tokens)}/${tokens(usage.contextWindow)}`;
}

function startRun() {
  return {
    started: performance.now(),
    timeLimit: budget("PI_METER_SECONDS"),
    outputLimit: budget("PI_METER_OUTPUT_TOKENS"),
    requests: 0,
    tools: 0,
    output: 0,
    input: 0,
    cached: 0,
    requestMs: 0,
    completeOutput: true,
    completeCache: true,
    timed: true,
    local: true,
    models: new Set<string>(),
    children: [] as Observation[],
    substitutions: [] as string[],
    status: "Completed",
  };
}

type Run = ReturnType<typeof startRun>;
function resources(run: Run, metrics: Metrics) {
  const elapsed = duration(performance.now() - run.started);
  const time = run.timeLimit ? `${elapsed}/${duration(run.timeLimit * 1000)}` : elapsed;
  const fields: string[] = [];
  if (metrics.output && run.completeOutput && run.requests) {
    const limit = run.outputLimit ? `/${tokens(run.outputLimit)}` : "";
    fields.push(`out ${tokens(run.output)}${limit}`);
  }
  // Request wall time includes prefill and transport but excludes tool execution.
  if (metrics.throughput && run.local && run.timed && run.completeOutput && run.output && run.requestMs > 0)
    fields.push(`${((run.output * 1000) / run.requestMs).toFixed(1)} tok/s avg`);
  return { time, fields };
}

const summaryType = "context-run-summary";
export function registerMeter(pi: ExtensionAPI, metricsFor: (ctx: ExtensionContext) => Metrics) {
  let run: Run | undefined;
  let requestStart: number | undefined;
  pi.events.on("adix:delegation-clamp", (event) => {
    const { agent, requested, actual, reason } = event as Record<string, string>;
    if (
      ![agent, requested, actual, reason].every(
        (value) => typeof value === "string" && /^[\w./:@+ -]{1,160}$/.test(value),
      )
    )
      return;
    pi.appendEntry("delegation-clamp", { agent, requested, actual, reason });
    run?.substitutions.push(`  ↳ ${agent}: ${requested} → ${actual} (${reason})`);
  });
  observeDelegation(
    pi,
    (rows) => {
      if (!run) return false;
      run.children.push(...rows);
      return true;
    },
    duration,
  );
  pi.registerEntryRenderer<{ text: string }>(summaryType, ({ data }, _, theme) => {
    if (typeof data?.text !== "string") return;
    return new Text(theme.fg("dim", data.text), 1, 0);
  });

  pi.on("message_end", ({ message }, ctx) => {
    if (!run || message.role !== "assistant") return;
    run.requests++;
    const provider = message.provider;
    const model = message.responseModel || message.model || "unknown";
    const level =
      message.thinkingLevel ??
      (ctx.model?.provider === provider && ctx.model.id === message.model ? ctx.thinkingLevel : undefined);
    run.models.add(
      `${provider || "unknown"}/${model}${level ? ` · ${level}` : ""}`.replace(/[\x00-\x1f\x7f-\x9f]/g, ""),
    );
    run.local &&= ["grace", "grace_direct", "grace_direct_small"].includes(provider);
    run.status =
      message.stopReason === "error"
        ? "Failed"
        : message.stopReason === "aborted"
          ? "Aborted"
          : message.stopReason === "length"
            ? "Truncated"
            : "Completed";
    const cache = cacheUsage(message.usage);
    if (cache) {
      run.input += cache.input;
      run.cached += cache.read;
    } else run.completeCache = false;
    const output = message.usage?.output;
    if (Number.isFinite(output) && output >= 0 && (output || cache)) run.output += output;
    else run.completeOutput = false;
    if (requestStart !== undefined) run.requestMs += performance.now() - requestStart;
    else run.timed = false;
    requestStart = undefined;
  });
  pi.on("tool_execution_end", (event) => {
    if (run && !event.parentToolCallId) run.tools++;
  });
  pi.on("agent_settled", ({ aborted }, ctx) => {
    const finished = run;
    run = undefined;
    requestStart = undefined;
    if (!finished || ctx.mode !== "tui") return;
    const { time, fields } = resources(finished, metricsFor(ctx));
    const status = aborted ? "Aborted" : finished.requests ? finished.status : "Stopped";
    const heading = [`${status} in ${time}`, clock(), ...finished.models].join(" · ");
    const counts = [`${finished.requests} request${finished.requests === 1 ? "" : "s"}`];
    if (finished.tools) counts.push(`${finished.tools} tool${finished.tools === 1 ? "" : "s"}`);
    if (finished.completeCache && finished.input)
      fields.push(`cache ${Math.round((100 * finished.cached) / finished.input)}%`);
    const usage = context(ctx);
    if (usage) fields.push(usage);
    const children = breakdown(finished.children, duration, metricsFor(ctx).output);
    pi.appendEntry(summaryType, {
      text: [heading, [...counts, ...fields].join(" · "), children, ...finished.substitutions]
        .filter(Boolean)
        .join("\n"),
    });
  });
  return {
    begin() {
      run ??= startRun();
    },
    startRequest() {
      requestStart = performance.now();
    },
    reset() {
      run = undefined;
      requestStart = undefined;
    },
    stamp(ctx: ExtensionContext, share?: string, marks?: string) {
      const usage = context(ctx);
      if (!usage) return;
      const { time, fields } = resources(run ?? startRun(), metricsFor(ctx));
      const parts = [usage, `cache ${share ?? "unknown"}`, time, ...fields];
      if (marks) parts.push(marks);
      return `[${parts.join(" | ")}]`;
    },
  };
}
