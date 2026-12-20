import { readdir, readFile, stat, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

export interface Sample {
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
  model: string;
  lastCall?: string;
  repeat: number;
  afterEdit?: boolean;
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
  const calls = new Map<string, Sample>();
  const root: State = {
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
    const create = (): Sample => {
      const sample = {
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
    if (e.type === "model_change") state.model = clean(`${e.provider}/${e.modelId}`);
    if (e.type === "thinking_level_change") state.level = clean(e.thinkingLevel);
    if (e.customType === "model-instructions") state.profile = clean(`${e.data?.profile}@${e.data?.version}`);
    if (e.customType === "plan-tools" && e.data?.mode) state.mode = clean(e.data.mode);
    if (e.customType === "plan-mode-enter") state.mode = "plan";
    if (e.customType === "plan-strict-mode-enter") state.mode = "plan-strict";
    if (e.customType === "plan-mode-exit") state.mode = "off";
    if (msg?.role === "user") {
      state.turn = id;
      state.start = timestamp;
      state.sample = undefined;
      state.lastCall = undefined;
      state.repeat = 0;
      continue;
    }
    if (msg?.role === "assistant") {
      state.model = clean(`${msg.provider}/${msg.model}`);
      state.level = clean(msg.thinkingLevel ?? state.level);
      state.sample = create();
      const c = state.sample.counts;
      c.responses = 1;
      if (state.start && timestamp >= state.start) c.elapsedMs = timestamp - state.start;
      if (msg.stopReason === "error") {
        c.providerErrors = 1;
        c[`provider:${providerError(String(msg.errorMessage))}`] = 1;
      } else if (msg.stopReason === "aborted" || msg.stopReason === "length") c[msg.stopReason] = 1;
      for (const block of Array.isArray(msg.content) ? msg.content : []) {
        if (block?.type !== "toolCall") continue;
        calls.set(block.id, state.sample);
        const command = String(block.arguments?.command ?? "");
        if (
          block.name === "bash" &&
          /\b(test|build|check|lint|vitest|pytest|tsc|jest|qmllint)\b/.test(command)
        )
          c.checks = 1;
        if (block.name === "context_manage" && block.arguments?.action === "recall") c.recalls = 1;
        const hash = key(`${block.name}:${JSON.stringify(block.arguments)}`);
        if (state.lastCall === hash) c.repeated = (c.repeated ?? 0) + 1;
        state.lastCall = hash;
      }
    }
    if (msg?.role === "toolResult") {
      const owner = calls.get(msg.toolCallId) ?? state.sample;
      if (owner) state.model = owner.model;
      // Separate keys let a fork share a call while contributing a new result.
      const result = create();
      if (owner) {
        result.turn = owner.turn;
        result.profile = owner.profile;
        result.mode = owner.mode;
      }
      const c = result.counts;
      const name = clean(msg.toolName);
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
      if (msg.usage) addUsage(c, msg.usage);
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
    if (e.type === "compaction") create().counts.compactions = 1;
    if (e.type === "context_edit") create().counts.contextEdits = 1;
    if (e.customType === "context-meter") create().counts.meterChars = length(e.data?.text);
    if (e.customType === "context-management") {
      const c = create().counts;
      if (!state.afterEdit && state.sample) {
        const before = state.sample.counts;
        c.beforeTokens = (before.input || 0) + (before.cacheRead || 0) + (before.cacheWrite || 0);
        c.beforeCached = before.cacheRead || 0;
      }
      state.afterEdit = true;
      c[`context:${clean(e.data?.action)}`] = 1;
      c.charsSaved = Number(e.data?.charsSaved) || 0;
    }
    if (
      e.customType === "analytics-rating" &&
      state.sample &&
      ["good", "partial", "failed"].includes(e.data?.rating)
    ) {
      const rating = create();
      rating.turn = state.sample.turn;
      rating.model = state.sample.model;
      rating.profile = state.sample.profile;
      rating.counts[`rating:${e.data.rating}`] = 1;
    }
    if (msg?.role === "assistant" && msg.usage) {
      const c = state.sample!.counts;
      addUsage(c, msg.usage);
      if (state.afterEdit && c.peak) {
        c.afterTokens = c.input + c.cacheRead + c.cacheWrite;
        c.afterCached = c.cacheRead;
        state.afterEdit = false;
      }
    }
    if (e.usage) {
      const row = create();
      if (e.type === "usage") row.model = clean(`${e.provider}/${e.model}`);
      addUsage(row.counts, e.usage);
    }
  }
  return report;
}

function addUsage(c: Record<string, number>, usage: any) {
  for (const k of ["input", "output", "cacheRead", "cacheWrite"]) c[k] = Number(usage[k]) || 0;
  c.cost = Number(usage.cost?.total) || 0;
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
      const stamp = `${info.size}:${info.mtimeMs}`;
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
