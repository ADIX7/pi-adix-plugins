import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

// Structural subset of pi-subagents receipts. Never copy tasks, paths, messages or result bodies.
interface Child {
  index?: number;
  runId?: string;
  agent?: string;
  model?: string;
  usage?: { turns?: number; output?: number; input?: number };
  progressSummary?: { durationMs?: number };
  progress?: { durationMs?: number };
  durationMs?: number;
  stopped?: boolean;
  timedOut?: boolean;
  detached?: boolean;
  interrupted?: boolean;
  skipped?: boolean;
  success?: boolean;
  exitCode?: number;
}
interface Receipt {
  runId?: string;
  id?: string;
  sessionId?: string;
  results?: Child[];
  completions?: Receipt[];
  durationMs?: number;
}
const kind = "context-delegation";
const count = (n?: number) => (n != null && Number.isSafeInteger(n) && n >= 0 ? n : undefined);
const label = (s?: string) => (typeof s === "string" && /^[\w.-][\w./:@+-]{0,119}$/.test(s) ? s : "unknown");

function status(child: Child) {
  if (child.timedOut) return "timeout";
  if (child.stopped || child.interrupted) return "stopped";
  if (child.success === false || child.exitCode) return "failed";
  if (child.success || child.exitCode === 0) return "completed";
  return "unknown";
}

function observation(child: Child, key: string, fallbackMs?: number) {
  return {
    key,
    agent: label(child.agent),
    model: label(child.model),
    status: status(child),
    requests: count(child.usage?.turns),
    output: count(child.usage?.output),
    input: count(child.usage?.input),
    ms: count(
      child.progressSummary?.durationMs ?? child.progress?.durationMs ?? child.durationMs ?? fallbackMs,
    ),
  };
}
export type Observation = ReturnType<typeof observation>;

export function breakdown(children: Observation[], duration: (ms: number) => string, output: boolean) {
  if (!children.length) return "";
  const totals = [`${children.length} subagent result${children.length === 1 ? "" : "s"}`];
  if (children.every((c) => c.requests != null))
    totals.push(`${children.reduce((n, c) => n + c.requests!, 0)} requests`);
  if (output && children.every((c) => c.output != null))
    totals.push(`out ${children.reduce((n, c) => n + c.output!, 0)}`);
  if (children.every((c) => c.ms != null))
    totals.push(`${duration(children.reduce((n, c) => n + c.ms!, 0))} combined`);
  const rows = children.slice(0, 6).map((c) => {
    const fields = [c.agent, c.model, c.status];
    if (c.ms != null) fields.push(duration(c.ms));
    if (output && c.output != null) fields.push(`out ${c.output}`);
    return `  ${fields.join(" · ")}`;
  });
  if (children.length > rows.length) rows.push(`  +${children.length - rows.length} more`);
  return [totals.join(" · "), ...rows].join("\n");
}

export function observeDelegation(
  pi: ExtensionAPI,
  collect: (rows: Observation[]) => boolean,
  duration: (ms: number) => string,
) {
  const seen = new Set<string>();
  let session: string | undefined;
  pi.on("session_start", (_, ctx) => {
    session = ctx.sessionManager.getSessionId();
    seen.clear();
    for (const e of ctx.sessionManager.getEntries()) {
      if (e.type !== "custom" || e.customType !== kind) continue;
      const rows = (e.data as { rows?: Observation[] })?.rows;
      if (Array.isArray(rows)) for (const row of rows) if (row?.key) seen.add(row.key);
    }
  });
  pi.registerEntryRenderer<{ rows: Observation[]; standalone: boolean }>(kind, ({ data }, _, theme) => {
    if (data?.standalone && Array.isArray(data.rows))
      return new Text(theme.fg("dim", breakdown(data.rows, duration, true)), 1, 0);
  });
  function record(receipt: Receipt, fallbackId?: string) {
    const id = receipt.runId ?? receipt.id ?? fallbackId;
    if (!id || !Array.isArray(receipt.results)) return;
    const rows: Observation[] = [];
    for (const [i, child] of receipt.results.entries()) {
      if (!child || child.detached || child.skipped) continue;
      const identity = [child.runId ?? id, child.index ?? i];
      const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push(observation(child, key, receipt.results.length === 1 ? receipt.durationMs : undefined));
    }
    if (rows.length) pi.appendEntry(kind, { rows, standalone: !collect(rows) });
  }
  pi.on("tool_result", (event) => {
    if (!event.toolName.match(/^subagent(?:_workflow|_wait|_resume)?$/) || event.parentToolCallId) return;
    const details = event.details as Receipt | undefined;
    if (!details) return;
    if (Array.isArray(details.completions) && details.completions.length) {
      for (const completion of details.completions) record(completion);
    } else record(details, event.toolCallId);
  });
  pi.events.on("subagent:async-complete", (event) => {
    const receipt = event as Receipt;
    if (session && receipt?.sessionId === session) record(receipt);
  });
}
