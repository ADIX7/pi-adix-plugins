import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import management from "../packages/pi-context-management/index.ts";

const TIERS = {
  compactionLimit: [
    { context_limit: 128000, reminders: { notice: 60000, warning: 80000, force: 105000 } },
    { context_limit: 262144, reminders: { notice: 0.5, warning: 0.7, force: 0.9 } },
    { context_limit: 1000000, reminders: { notice: 180000, warning: 210000, force: 250000 } },
  ],
  presets: [
    { name: "small_context", reminders: { notice: 0.4, warning: 0.6, force: 0.8 } },
    { name: "tight", reminders: { notice: 0.9, warning: 0.95, force: 0.99 } },
  ],
};
// Share-based tier matched exactly by the default 10k test window.
const SHARES = { compactionLimit: [{ context_limit: 10000, reminders: { notice: 0.6, warning: 0.7, force: 0.9 } }] };

function harness(t, config = {}, usage = { tokens: 5000, contextWindow: 10000 }) {
  const dir = mkdtempSync(join(tmpdir(), "pi-plugins-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  if (Object.keys(config).length) writeFileSync(join(dir, "context-management.json"), JSON.stringify(config));
  const sm = SessionManager.inMemory();
  const hooks = {},
    commands = {},
    notices = [],
    compactions = [];
  const state = { usage };
  const ctx = {
    sessionManager: sm,
    model: { provider: "grace", id: "nvidia/Qwen" },
    cwd: dir,
    isProjectTrusted: () => false,
    getContextUsage: () => state.usage,
    hasUI: true,
    ui: {
      notify: (msg, level) => notices.push(level ? `${level}: ${msg}` : msg),
      confirm: async () => false,
      setStatus() {},
      theme: { fg: (_, s) => s },
    },
    compact: (options) => compactions.push(options),
  };
  const pi = {
    on: (k, v) => {
      const prior = hooks[k];
      hooks[k] = prior
        ? (...args) => {
            prior(...args);
            return v(...args);
          }
        : v;
    },
    registerCommand: (k, v) => {
      commands[k] = (args) => v.handler(args, ctx);
    },
    appendEntry: (k, v) => sm.appendCustomEntry(k, v),
    registerEntryRenderer() {},
    tools: {},
    registerTool: (d) => {
      pi.tools[d.name] = d;
      pi.tool ??= d;
    },
    registerFlag() {},
    registerShortcut() {},
    getActiveTools: () => ["bash", "edit", "write"],
    setActiveTools: (names) => {
      pi.toolsSelected = names;
    },
    getFlag: () => false,
    events: { emit() {}, on() {} },
  };
  const run = (name, event = {}) => hooks[name](event, ctx);
  management(pi);
  run("session_start");
  const setTokens = (tokens) => {
    state.usage = { ...state.usage, tokens };
  };
  const turn = () =>
    (run("turn_end", {
      outcome: "completed",
      toolResults: [{ toolCallId: "c", content: [{ type: "text", text: "x" }] }],
      message: { role: "assistant", usage: { input: 1, cacheRead: 0, cacheWrite: 0 } },
      entries: [],
      context: { contextEntries: sm.buildSessionProjection().entries },
    })?.entries ?? []);
  return { dir, sm, ctx, pi, commands, run, notices, compactions, state, setTokens, turn };
}

const remindersOf = (entries) => entries.filter((e) => e.customType === "context-reminder");
const metersOf = (entries) => entries.filter((e) => e.customType === "context-meter");

test("tiers resolve by context window with largest fallback; presets override", async (t) => {
  const { ctx, commands, notices } = harness(t, TIERS);
  ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 60000 });
  await commands["context-management"]("");
  assert.match(notices.at(-1), /limits 60k\/80k\/105k \(tier 128000\)/);
  ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 140000 });
  await commands["context-management"]("");
  assert.match(notices.at(-1), /limits 70k\/98k\/126k \(tier 262144\)/);
  ctx.getContextUsage = () => ({ tokens: 10, contextWindow: 2000000 });
  await commands["context-management"]("");
  assert.match(notices.at(-1), /limits 180k\/210k\/250k \(tier 1000000\)/);
  await commands["context-management"]("preset small_context");
  assert.match(notices.at(-1), /preset small_context · .*limits 800k\/1\.2M\/1\.6M \(preset small_context\)/);
  await commands["context-management"]("preset unknown");
  assert.match(notices.at(-1), /^warning: Unknown preset: unknown\. Known: small_context, tight$/);
  await commands["context-management"]("preset auto");
  assert.match(notices.at(-1), /preset auto · .*tier 1000000/);
});

test("invalid threshold config falls back to observe", (t) => {
  const { notices } = harness(t, {
    default: { mode: "autonomous" },
    compactionLimit: [{ context_limit: 1000, reminders: { notice: 0.9, warning: 0.8, force: 0.95 } }],
  });
  assert.match(notices.at(-1), /^error: Using observe mode: Error: Invalid compactionLimit tiers/);
  const bad = harness(t, { presets: [{ name: "", reminders: { notice: 0.5, warning: 0.7, force: 0.9 } }] });
  assert.match(bad.notices.at(-1), /^error: Using observe mode: Error: Invalid presets/);
});

test("reminders fire once per threshold, re-arm after usage drops, and never in off mode", async (t) => {
  const { commands, setTokens, turn, notices } = harness(t, SHARES);
  setTokens(3000);
  assert.equal(remindersOf(turn()).length, 0); // below notice 6000
  setTokens(6500);
  const notice = remindersOf(turn());
  assert.equal(notice.length, 1);
  assert.match(notice[0].content, /Context 65% \(6500\/10000 tokens\).*context_manage .*self_compact/s);
  assert.equal(remindersOf(turn()).length, 0); // no re-fire at the same level
  setTokens(7500);
  const warning = remindersOf(turn());
  assert.equal(warning.length, 1);
  assert.match(warning[0].content, /approaching the limit/);
  setTokens(3000);
  assert.equal(remindersOf(turn()).length, 0); // level re-arms downward without a message
  setTokens(6500);
  assert.equal(remindersOf(turn()).length, 1); // re-crossing notice fires again
  await commands["context-management"]("off");
  setTokens(9999);
  assert.equal(remindersOf(turn()).length, 0); // off suppresses reminders
  assert.equal(notices.filter((n) => /Using observe mode/.test(n)).length, 0);
});

test("force blocks other tools, auto-compacts once, and allows the management tools", async (t) => {
  const { commands, run, setTokens, turn, compactions } = harness(t, SHARES);
  setTokens(8000); // warning but below force
  assert.equal(remindersOf(turn()).length, 1); // warning reminder fires
  assert.equal(compactions.length, 0);
  assert.deepEqual(run("tool_call", { toolName: "bash" }), undefined);
  setTokens(9500); // crosses force
  const entries = turn();
  const force = remindersOf(entries);
  assert.equal(force.length, 1); // force level still reports itself ...
  assert.match(force[0].content, /limit reached.*blocked/s);
  assert.equal(compactions.length, 1); // ... and auto-compacts
  assert.equal(compactions[0].customInstructions, undefined);
  assert.equal(remindersOf(turn()).length, 0); // no repeat at the same level
  assert.equal(compactions.length, 1);
  const blocked = run("tool_call", { toolName: "bash" });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /Context limit reached \(9500\/10000 tokens\).*self_compact/);
  assert.equal(run("tool_call", { toolName: "self_compact" }), undefined);
  assert.equal(run("tool_call", { toolName: "context_manage" }), undefined);
  await commands["context-management"]("off");
  assert.equal(run("tool_call", { toolName: "bash" }), undefined); // off disables the gate
});

test("self_compact queues a surviving note and focuses the summary", async (t) => {
  const { pi, ctx, commands, turn, compactions } = harness(t, SHARES);
  await commands["context-management"]("autonomous");
  const call = (args) => pi.tools.self_compact.execute("call", args, undefined, undefined, ctx);
  const queued = await call({ note: " Goal: ship. Next: tests. ", instructions: " focus on tests " });
  assert.match(queued.content[0].text, /Queued compaction/);
  await assert.rejects(call({ note: "second" }), /already queued/);
  const entries = turn();
  const note = entries.find((e) => e.customType === "self-compact-note");
  assert.equal(note.content, "Goal: ship. Next: tests.");
  assert.deepEqual(note.details, { instructions: "focus on tests" });
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0].customInstructions, "focus on tests");
  // The note applies once; later turns behave normally.
  turn();
  assert.equal(compactions.length, 1);
  // Observe mode still allows compaction (it edits nothing).
  await commands["context-management"]("observe");
  await call({ note: "plain" });
  assert.equal(turn().filter((e) => e.customType === "self-compact-note").length, 1);
  assert.equal(compactions.length, 2);
  await commands["context-management"]("off");
  await assert.rejects(call({ note: "no" }), /inactive/);
});

test("meter stamp carries the resolved limits and mode policy gates tool exposure", async (t) => {
  const { commands, pi, run, setTokens, turn } = harness(t, SHARES);
  setTokens(6500);
  const meter = metersOf(turn())[0];
  assert.match(meter.data.text, /limits 6000\/7000\/9000/);
  const gate = (tools) => {
    const options = { sections: {}, selectedTools: [...tools] };
    run("before_agent_start", { systemPromptOptions: options });
    return options.selectedTools;
  };
  const all = ["bash", "context_manage", "self_compact", "read"];
  assert.deepEqual(gate(all), ["bash", "self_compact", "read"]); // observe drops context_manage
  await commands["context-management"]("review");
  assert.deepEqual(gate(all), ["bash", "context_manage", "self_compact", "read"]);
  await commands["context-management"]("observe");
  assert.deepEqual(gate(all), ["bash", "self_compact", "read"]);
  await commands["context-management"]("off");
  assert.deepEqual(gate(all), ["bash", "read"]);
  assert.equal(pi.tools.self_compact.label, "Compact context");
});
