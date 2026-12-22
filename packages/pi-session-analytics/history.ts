import { readdir, readFile, stat, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

// Persist only counts for known sections, never arbitrary extension keys or section bodies.
export const promptSections = [
  "preamble",
  "tools",
  "rules",
  "docs",
  "project_context",
  "skills",
  "model",
  "cwd",
  "model_instructions",
  "plan_mode",
  "plan_reminder",
] as const;

interface Harness {
  harness: string;
  selected: string;
  context: string;
  meter: string;
  loadout: string;
  schema: string;
  experiment: string;
  task: string;
}
const unknown: Harness = {
  harness: "untracked",
  selected: "unknown",
  context: "unknown",
  meter: "unknown",
  loadout: "unknown",
  schema: "unknown",
  experiment: "unknown",
  task: "unknown",
};

export interface Sample extends Harness {
  key: string;
  turn: string;
  date: string;
  model: string;
  profile: string;
  level: string;
  mode: string;
  session: string;
  project: string;
  agent: string;
  counts: Record<string, number>;
}
export interface Report {
  samples: Sample[];
  sessions: number;
  skipped: number;
}
interface State {
  turn: string;
  start: number;
  profile: string;
  level: string;
  mode: string;
  sample?: Sample;
  settings: Harness;
  initial?: Record<string, number>;
  failedTool?: string;
  model: string;
  lastCall?: string;
  repeat: number;
  afterEdit?: boolean;
  cacheEstimate?: { model: string; before: number; overlap: number };
}
const key = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 24);
const length = (content: any) =>
  typeof content === "string"
    ? content.length
    : Array.isArray(content)
      ? content.reduce((n, b) => n + (b?.text?.length || 0), 0)
      : 0;
const chars = (value: unknown) => JSON.stringify(value ?? "").length;
const clean = (s: unknown) =>
  String(s ?? "unknown")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    .slice(0, 240);

function providerError(error: string) {
  if (/timeout|timed out/i.test(error)) return "timeout";
  if (/oauth|401/i.test(error)) return "auth";
  if (/429|quota/i.test(error)) return "quota";
  if (/connect|terminated/i.test(error)) return "connection";
  return "other";
}

function toolError(error: string) {
  if (/^Tool .* not found/.test(error)) return "unavailable";
  if (/^Validation failed/.test(error)) return "invalid";
  if (/^Found \d+ occurrences/.test(error)) return "ambiguous";
  if (/^Could not find/.test(error)) return "missing";
  return "other";
}

export function parse(lines: string[], path: string): Report {
  const report: Report = { samples: [], sessions: 0, skipped: 0 };
  const states = new Map<string, State>();
  const responses = new Map<string, Sample>();
  const root: State = {
    settings: unknown,
    turn: "",
    start: 0,
    mode: "off",
    profile: "untracked",
    level: "unknown",
    model: "unknown",
    repeat: 0,
  };
  let session = "",
    project = "",
    agent = "main",
    previous = root;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      report.skipped++;
      continue;
    }
    if (!session) {
      if (e?.type !== "session" || !e.id) return report;
      session = clean(e.id);
      project = clean(e.cwd);
      if (/\/(subagents|teams)\//.test(path)) agent = "child";
      report.sessions = 1;
      continue;
    }
    if (!e?.type || typeof e.timestamp !== "string") {
      report.skipped++;
      continue;
    }
    const state: State = { ...(e.parentId === null ? root : (states.get(e.parentId) ?? previous)) };
    previous = state;
    states.set(e.id, state);
    const timestamp = Date.parse(e.timestamp);
    const id = `${e.id ?? `${session}:${i}`}:${e.timestamp}`;
    const msg = e.message;
    const create = (owner?: Sample): Sample => {
      const sample: Sample = owner
        ? { ...owner, key: id, date: e.timestamp.slice(0, 10), counts: {} }
        : {
            ...state.settings,
            session,
            project,
            agent,
            key: id,
            date: e.timestamp.slice(0, 10),
            turn: state.turn || id,
            model: state.model,
            profile: state.profile,
            level: state.level,
            mode: state.mode,
            counts: {},
          };
      report.samples.push(sample);
      return sample;
    };
    if (e.type === "custom" && e.customType === "analytics-harness" && e.data?.version === 1) {
      const d = e.data;
      state.settings = {
        harness: `v1/pi-${clean(d.pi)}`,
        selected: clean(d.selected),
        context: clean(d.context),
        meter: clean(d.meter),
        loadout: clean(d.loadout),
        schema: clean(d.schema),
        experiment: clean(d.experiment),
        task: clean(d.task),
      };
      state.level = clean(d.level);
      if (d.initial) {
        state.initial = {
          snapshots: 1,
          initialPrompt: Number(d.promptChars) || 0,
          initialSchema: Number(d.schemaChars) || 0,
          initialTools: Number(d.tools) || 0,
        };
        // Older v1 snapshots have totals but no breakdown. Don't average them as zeroes.
        if (d.sections && Number.isSafeInteger(d.descriptionChars)) {
          state.initial.breakdowns = 1;
          state.initial.descriptionChars = d.descriptionChars;
          let other = state.initial.initialPrompt;
          for (const name of promptSections) {
            const count = Number(d.sections[name]) || 0;
            state.initial[`section:${name}`] = count;
            other -= count;
          }
          state.initial["section:other"] = Math.max(0, other);
        }
      }
      continue;
    }
    if (e.type === "model_change") state.model = clean(`${e.provider}/${e.modelId}`);
    if (e.type === "thinking_level_change") state.level = clean(e.thinkingLevel);
    if (e.customType === "model-instructions") state.profile = clean(`${e.data?.profile}@${e.data?.version}`);
    if (e.customType === "plan-tools" && e.data?.mode) state.mode = clean(e.data.mode);
    if (e.customType === "plan-mode-enter") state.mode = "plan";
    if (e.customType === "plan-strict-mode-enter") state.mode = "plan-strict";
    if (e.customType === "plan-mode-exit") state.mode = "off";
    if (msg?.role === "user") {
      if (!state.initial) state.settings = unknown;
      state.turn = id;
      state.start = timestamp;
      state.sample = undefined;
      state.lastCall = undefined;
      state.failedTool = undefined;
      state.repeat = 0;
      continue;
    }
    if (msg?.role === "assistant") {
      state.model = msg.provider && msg.model ? clean(`${msg.provider}/${msg.model}`) : "unknown";
      state.sample = create();
      state.sample.level = clean(msg.thinkingLevel ?? state.level);
      responses.set(e.id, state.sample);
      const c = state.sample.counts;
      c.responses = 1;
      Object.assign(c, state.initial);
      state.initial = undefined;
      if (!msg.usage) c.missingUsage = 1;
      if (state.start && timestamp >= state.start) c.elapsedMs = timestamp - state.start;
      if (msg.stopReason === "error") {
        c.providerErrors = 1;
        c[`provider:${providerError(String(msg.errorMessage))}`] = 1;
      } else if (msg.stopReason === "aborted" || msg.stopReason === "length") c[msg.stopReason] = 1;
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        if (block?.type !== "toolCall") continue;
        if (state.failedTool === block.name) c.retryCandidates = 1;
        const command = String(block.arguments?.command ?? "");
        if (
          block.name === "bash" &&
          /\b(test|build|check|lint|vitest|pytest|tsc|jest|qmllint)\b/.test(command)
        )
          c.checks = 1;
        if (block.name === "context_manage" && block.arguments?.action === "recall") c.recalls = 1;
        if (block.name === "subagent") {
          const tasks = Array.isArray(block.arguments?.tasks) ? block.arguments.tasks : [block.arguments];
          if (tasks.length > 1) c.parallelBatches = (c.parallelBatches ?? 0) + 1;
          for (const task of tasks) {
            if (task?.context === "fork") c.forkRequests = (c.forkRequests ?? 0) + 1;
            if (typeof task?.task === "string") c.handoffChars = (c.handoffChars ?? 0) + task.task.length;
          }
        }
        const hash = key(`${block.name}:${JSON.stringify(block.arguments)}`);
        if (state.lastCall === hash) c.repeated = (c.repeated ?? 0) + 1;
        state.lastCall = hash;
      }
    }
    if (msg?.role === "toolResult") {
      // Pi persists each batch after its assistant. Call IDs can repeat on sibling branches.
      const result = create(state.sample);
      const c = result.counts;
      const name = clean(msg.toolName);
      state.failedTool = msg.isError ? name : undefined;
      c.tools = 1;
      c[`tool:${name}`] = 1;
      c.outputChars = length(msg.content);
      if (name === "edit") c.edits = 1;
      if (name === "edit" || name === "write") {
        if (result.mode !== "off") c.planAttempts = 1;
        if (!msg.isError) c.changes = 1;
      }
      if (msg.isError) {
        c.failures = 1;
        c[`failed:${name}`] = 1;
        if (name === "edit") c.editErrors = 1;
        const error = String(msg.content?.[0]?.text ?? "");
        c[`reason:${toolError(error)}`] = 1;
        if (++state.repeat >= 3) c.failureStreak = 1;
      } else state.repeat = 0;
      if (/^subagent(?:_workflow|_wait|_resume)?$/.test(name)) {
        c.childResultChars = c.outputChars;
        if (msg.usage) addUsage(c, msg.usage, true);
      } else if (msg.usage) addUsage(c, msg.usage);
      continue;
    }
    if (msg?.role === "system") {
      const c = create().counts;
      c.systemChars = chars(msg.sections ?? msg.content);
      c.profileChars = length(msg.sections?.model_instructions);
      c.toolSchemaChars = msg.toolsAdded ? chars(msg.toolsAdded) : 0;
      c.declaredTools = msg.toolsAdded?.length ?? 0;
    }
    if (e.type === "custom_message" && /^plan-/.test(e.customType)) {
      const c = create().counts;
      c.reminders = 1;
      c.reminderChars = length(e.content);
    }
    if (e.type === "compaction") {
      create().counts.compactions = 1;
      state.cacheEstimate = undefined;
      state.afterEdit = false;
    }
    if (e.type === "custom" && e.customType === "context-cache-estimate" && state.sample) {
      const { model, counts } = state.sample;
      const overlap = e.data?.overlap;
      if (Number.isSafeInteger(overlap) && overlap >= 0 && overlap <= counts.cacheRead)
        state.cacheEstimate = { model, before: counts.cacheRead, overlap };
    }
    if (e.type === "custom" && e.customType === "delegation-clamp") {
      const c = create(state.sample).counts;
      c.substitutions = 1;
      c[`clamp:${clean(e.data?.requested)} → ${clean(e.data?.actual)} (${clean(e.data?.reason)})`] = 1;
    }
    if (e.type === "custom" && e.customType === "context-delegation" && Array.isArray(e.data?.rows)) {
      // Parent-side observations only. Never roll these into billed usage or child-log totals.
      const c = create(state.sample).counts;
      for (const row of e.data.rows) {
        if (!row?.key) continue;
        c.children = (c.children ?? 0) + 1;
        if (["failed", "timeout", "stopped", "completed"].includes(row.status))
          c[`child:${row.status}`] = (c[`child:${row.status}`] ?? 0) + 1;
        for (const field of ["requests", "input", "output", "ms"]) {
          if (!Number.isSafeInteger(row[field]) || row[field] < 0) continue;
          c[`child:${field}`] = (c[`child:${field}`] ?? 0) + row[field];
          c[`known:${field}`] = (c[`known:${field}`] ?? 0) + 1;
        }
      }
    }
    if (e.type === "context_edit") create(state.sample).counts.contextEdits = 1;
    if (e.customType === "context-meter") create(state.sample).counts.meterChars = length(e.data?.text);
    if (e.customType === "context-management") {
      const c = create(state.sample).counts;
      if (!state.afterEdit && state.sample) {
        const before = state.sample.counts;
        c.beforeTokens = (before.input || 0) + (before.cacheRead || 0) + (before.cacheWrite || 0);
        c.beforeCached = before.cacheRead || 0;
      }
      state.afterEdit = true;
      c[`context:${clean(e.data?.action)}`] = 1;
      c.charsSaved = Number(e.data?.charsSaved) || 0;
    }
    if (e.type === "custom" && ["analytics-rating", "analytics-outcome"].includes(e.customType)) {
      const owner = e.data?.targetId ? responses.get(e.data.targetId) : state.sample;
      if (!owner) continue;
      if (e.customType === "analytics-rating" && ["good", "partial", "failed"].includes(e.data?.rating))
        create(owner).counts[`rating:${e.data.rating}`] = 1;
      if (e.customType === "analytics-outcome" && ["pass", "fail", "correction"].includes(e.data?.result))
        create(owner).counts[`outcome:${e.data.result}`] = 1;
    }
    if (msg?.role === "assistant") {
      const estimate = state.cacheEstimate;
      state.cacheEstimate = undefined;
      const afterEdit = state.afterEdit;
      state.afterEdit = false;
      if (!msg.usage) continue;
      const c = state.sample!.counts;
      addUsage(c, msg.usage);
      if (
        estimate &&
        estimate.model === state.model &&
        state.model !== "unknown" &&
        Number.isFinite(msg.usage.cacheRead) &&
        c.input + c.cacheRead + c.cacheWrite > 0 &&
        !c.providerErrors &&
        !c.aborted
      ) {
        c.cachePairs = 1;
        c.cacheAtRisk = estimate.overlap;
        c.cacheReadDelta = c.cacheRead - estimate.before;
      }
      if (afterEdit && c.peak) {
        c.afterTokens = c.input + c.cacheRead + c.cacheWrite;
        c.afterCached = c.cacheRead;
      }
    }
    if (e.usage) {
      const row = create();
      if (e.type === "usage") row.model = clean(`${e.provider}/${e.model}`);
      addUsage(row.counts, e.usage, e.kind === "subagent");
    }
  }
  return report;
}

function addUsage(c: Record<string, number>, usage: any, forwarded = false) {
  // Parent-side child receipts overlap child logs; report separately, never add twice.
  if (forwarded) {
    c.forwardedTokens = Number(usage.totalTokens) || 0;
    return;
  }
  for (const k of ["input", "output", "cacheRead", "cacheWrite"]) c[k] = Number(usage[k]) || 0;
  if (Number.isFinite(usage.cost?.total) && usage.cost.total > 0) c.cost = usage.cost.total;
  else c.unpriced = 1;
  if (c.responses) c.peak = c.input + c.cacheRead + c.cacheWrite + c.output;
}

export async function scan(dir: string, rebuild = false, extra?: string): Promise<Report> {
  const { DatabaseSync } = await import("node:sqlite");
  const cache = join(dir, "cache", "session-analytics");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(cache, "v1.sqlite"));
  try {
    db.exec(
      "PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, stamp TEXT, data TEXT)",
    );
    if (rebuild) db.exec("DELETE FROM files");
    const get = db.prepare("SELECT data FROM files WHERE path=? AND stamp=?");
    const save = db.prepare("INSERT OR REPLACE INTO files VALUES (?,?,?)");
    const files = new Set<string>();
    for (const root of new Set([join(dir, "sessions"), join(dir, "teams"), ...(extra ? [extra] : [])])) {
      const paths = await readdir(root, { recursive: true, withFileTypes: true }).catch((e) => {
        if (e.code === "ENOENT") return [];
        throw e;
      });
      for (const p of paths)
        if (p.isFile() && p.name.endsWith(".jsonl")) files.add(join(p.parentPath, p.name));
    }
    const seen = new Set<string>();
    const out: Report = { samples: [], sessions: 0, skipped: 0 };
    // Prefer the source session over inherited entries in child/worker logs.
    const ordered = [...files].sort(
      (a, b) =>
        Number(/\/(teams|subagents)\//.test(a)) - Number(/\/(teams|subagents)\//.test(b)) ||
        a.localeCompare(b),
    );
    for (const path of ordered) {
      const info = await stat(path).catch(() => undefined);
      if (!info) {
        out.skipped++;
        continue;
      }
      const stamp = `harness-v1-delegation:${info.size}:${info.mtimeMs}`;
      const cached = get.get(path, stamp);
      let report: Report;
      if (cached) report = JSON.parse(String(cached.data));
      else {
        const data = await readFile(path, "utf8").catch(() => undefined);
        if (data === undefined) {
          out.skipped++;
          continue;
        }
        report = parse(data.split("\n"), path);
        save.run(path, stamp, JSON.stringify(report));
      }
      out.sessions += report.sessions;
      out.skipped += report.skipped;
      for (const s of report.samples) {
        const id = `${s.key}:${Object.keys(s.counts)[0]}`;
        if (!seen.has(id)) {
          seen.add(id);
          out.samples.push(s);
        }
      }
    }
    return out;
  } finally {
    db.close();
  }
}
