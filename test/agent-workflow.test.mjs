import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import instructions from "../packages/pi-model-instructions/index.ts";
import management from "../packages/pi-context-management/index.ts";
import { duration } from "../packages/pi-context-management/meter.ts";
import { parse, scan } from "../packages/pi-session-analytics/history.ts";
import analytics, { filter, summarize, render } from "../packages/pi-session-analytics/index.ts";

const plan = await createJiti(import.meta.url).import("../packages/pi-plan-custom/index.ts", {
  default: true,
});
const text = (value) => [{ type: "text", text: value }];
function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-plugins-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  });
  const sm = SessionManager.inMemory();
  const hooks = {},
    listeners = {},
    commands = {},
    notices = [];
  const ctx = {
    sessionManager: sm,
    model: { provider: "grace", id: "nvidia/Qwen" },
    cwd: dir,
    isProjectTrusted: () => false,
    getContextUsage: () => ({ tokens: 2500, contextWindow: 10000 }),
    hasUI: true,
    ui: {
      notify: (msg) => notices.push(msg),
      confirm: async () => false,
      setStatus() {},
      theme: { fg: (_, s) => s },
    },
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
    registerEntryRenderer: (_, render) => {
      pi.renderEntry = render;
    },
    tools: {},
    registerTool: (d) => {
      pi.tools[d.name] = d;
      pi.tool ??= d;
    },
    registerFlag() {},
    registerShortcut() {},
    getActiveTools: () => ["bash", "edit", "write"],
    setActiveTools: (names) => {
      pi.tools = names;
    },
    getFlag: () => false,
    events: {
      emit(key, data) {
        listeners[key]?.(data);
      },
      on(key, fn) {
        listeners[key] = fn;
      },
    },
  };
  const run = (name, event = {}) => hooks[name](event, ctx);
  return { dir, sm, ctx, pi, commands, run, notices };
}

test("plan persists before the next prompt; corrects missing tools without restricting Bash", async (t) => {
  const { pi, commands, run, sm } = harness(t);
  plan(pi);
  run("session_start", { reason: "startup" });
  await commands.plan("");
  assert.equal(sm.getBranch().at(-1).data.mode, "plan");
  assert.deepEqual(pi.tools, ["bash"]);
  run("session_start", { reason: "reload" });
  assert.equal(run("tool_call", { toolName: "bash" }), undefined);
  assert.equal(run("tool_call", { toolName: "write" }).block, true);
  const options = { sections: { other: "preserved" } };
  for (let i = 0; i < 3; i++) run("before_agent_start", { systemPromptOptions: options });
  assert.match(options.sections.plan_mode, /“go”/);
  assert.equal(sm.getBranch().length, 1);
  const messages = [
    { role: "system", sections: options.sections },
    ...["edit", "write"].map((toolName) => ({
      role: "toolResult",
      toolName,
      isError: true,
      content: text(`Tool ${toolName} not found`),
    })),
  ];
  const result = run("context_with_system", { messages: structuredClone(messages) });
  assert.equal(result.messages.length, 3);
  for (const msg of result.messages.slice(1))
    assert.match(msg.content[0].text, /Record the requested change/);
  await commands.plan("");
  run("before_agent_start", { systemPromptOptions: options });
  assert.deepEqual(options.sections, { other: "preserved" });
  assert.deepEqual(pi.tools, ["bash", "edit", "write"]);
  assert.equal(run("context_with_system", { messages }), undefined);
});

test("profiles match nested models, ignore untrusted project, respond to overrides, reload and switches", async (t) => {
  const { dir, ctx, pi, run, commands, sm } = harness(t);
  writeFileSync(join(dir, "guide.md"), "short guide");
  writeFileSync(
    join(dir, "model-instructions.json"),
    JSON.stringify({
      profiles: { guided: { file: "guide.md" } },
      rules: [{ match: ["grace/*"], profile: "guided" }],
    }),
  );
  mkdirSync(join(dir, ".pi"));
  writeFileSync(
    join(dir, ".pi/model-instructions.json"),
    JSON.stringify({ profiles: { guided: { instructions: ["local", "local"] } } }),
  );
  instructions(pi);
  run("session_start");
  const options = { sections: {} };
  const apply = () => {
    run("before_agent_start", { systemPromptOptions: options });
    return options.sections.model_instructions;
  };
  assert.equal(apply(), "short guide");
  assert.equal(apply(), "short guide");
  assert.equal(sm.getBranch().length, 1);
  await commands["model-instructions"]("use minimal");
  assert.equal(apply(), undefined);
  ctx.isProjectTrusted = () => true;
  await commands["model-instructions"]("reload");
  await commands["model-instructions"]("auto");
  assert.equal(apply(), "local");
  ctx.model.id = "other";
  ctx.model.provider = "cloud";
  run("model_select");
  assert.equal(apply(), undefined);
});

test("profile list describes every profile without changing prompt text or selection", async (t) => {
  const { dir, pi, run, commands, notices, sm } = harness(t);
  writeFileSync(
    join(dir, "model-instructions.json"),
    JSON.stringify({
      defaultProfile: "outcome",
      profiles: {
        outcome: {
          description: "Verify behavior.\nLeave the approach open.",
          instructions: ["Check results."],
        },
        custom: { instructions: ["First instruction.", "Another instruction."] },
      },
    }),
  );
  instructions(pi);
  run("session_start");
  const command = commands["model-instructions"];
  await command("list");
  assert.equal(
    notices.at(-1),
    [
      "minimal — No extra instructions.",
      "outcome (active) — Verify behavior. Leave the approach open.",
      "custom — First instruction.",
    ].join("\n"),
  );
  assert.equal(sm.getBranch().length, 0);
  const sections = {};
  run("before_agent_start", { systemPromptOptions: { sections } });
  assert.equal(sections.model_instructions, "Check results.");
  await command("use custom");
  await command("list");
  assert.match(notices.at(-1), /custom \(active\)/);
  await command("toggle");
  await command("list");
  assert.match(notices.at(-1), /instructions are off/);
  assert.doesNotMatch(notices.at(-1), /\(active\)/);
});

function meterHarness(t, config = {}) {
  const h = harness(t);
  const { pi, ctx, sm, run, dir } = h;
  let now = 0;
  t.mock.method(performance, "now", () => now);
  ctx.mode = "tui";
  writeFileSync(join(dir, "context-management.json"), JSON.stringify(config));
  management(pi);
  run("session_start");
  const begin = () => run("before_agent_start", { systemPromptOptions: { selectedTools: [] } });
  const reply = (ms, usage, stopReason = "stop", model = "physical") => {
    run("turn_start");
    now += ms;
    const message = { role: "assistant", provider: "grace", model, thinkingLevel: "high", usage, stopReason };
    run("message_end", { message });
    return message;
  };
  const summaries = () => sm.getBranch().filter((e) => e.customType === "context-run-summary");
  return {
    ...h,
    begin,
    reply,
    summaries,
    advance(ms) {
      now += ms;
    },
  };
}

test("TUI summary counts the final answer once, weights cache and excludes tool time from throughput", (t) => {
  const { run, pi, begin, reply, advance, summaries, sm } = meterHarness(t);
  begin();
  const message = reply(
    1000,
    { input: 10, cacheRead: 90, cacheWrite: 0, output: 50, reasoning: 20 },
    "toolUse",
  );
  advance(5000);
  const toolResults = ["one", "two"].map((toolCallId) => ({
    role: "toolResult",
    toolCallId,
    content: text("result"),
  }));
  for (const result of toolResults) run("tool_execution_end", result);
  run("tool_execution_end", { parentToolCallId: "two" });
  const { entries } = run("turn_end", { message, outcome: "completed", toolResults, entries: [] });
  assert.equal(entries.length, 1);
  const meter = entries[0];
  assert.equal(meter.data.call, "two");
  assert.match(meter.data.text, /cache 90% .*6.0s .*out 50 .*50.0 tok\/s/);
  sm.appendCustomEntry(meter.customType, meter.data);
  assert.equal(summaries().length, 0);
  reply(2000, { input: 200, cacheRead: 0, cacheWrite: 0, output: 100 });
  run("agent_settled", { aborted: false });
  run("agent_settled", { aborted: false });
  assert.equal(summaries().length, 1);
  const [summary] = summaries();
  assert.match(summary.data.text, /Completed in 8.0s · \d{2}:\d{2} · grace\/physical · high/);
  assert.match(summary.data.text, /2 requests · 2 tools · out 150 · 50.0 tok\/s avg · cache 30%/);
  assert.equal(sm.buildSessionProjection().entries.flatMap((e) => e.messages).length, 0);
  run("session_tree");
  run("session_start", { reason: "resume" });
  const theme = { fg: (_, s) => s };
  const rendered = pi.renderEntry(summaries()[0], {}, theme).render(40).join("\n");
  assert.match(rendered, /Completed in 8.0s/);
  const replay = run("context_with_system", { messages: toolResults }).messages;
  assert.equal(replay[0].content.length, 1);
  assert.equal(replay[1].content.at(-1).text, meter.data.text);
});

test("tool-free requests, failed retries, aborts and model switches stay visible without a model meter", (t) => {
  const { run, ctx, begin, reply, summaries } = meterHarness(t, { default: { meter: false } });
  ctx.getContextUsage = () => undefined;
  begin();
  reply(250, undefined, "error");
  run("agent_settled", {});
  assert.match(summaries()[0].data.text, /Failed in 250ms/);
  begin();
  reply(500, undefined, "error", "first");
  begin();
  reply(1000, { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, "stop", "second");
  run("agent_settled", {});
  const summary = summaries()[1].data.text;
  assert.match(summary, /Completed in 1.5s .*first .*second .*\n2 requests/);
  assert.doesNotMatch(summary, /NaN|Infinity|cache|out |tok\/s/);
  begin();
  run("agent_settled", { aborted: true });
  assert.match(summaries()[2].data.text, /Aborted in/);
  for (const mode of ["rpc", "print", "json"]) {
    ctx.mode = mode;
    begin();
    reply(1000, undefined);
    run("agent_settled", {});
  }
  assert.equal(summaries().length, 3);
});

test("explicit budgets are informational; per-model fields and time units", (t) => {
  const { run, begin, reply, summaries, ctx } = meterHarness(t, {
    rules: [{ match: ["grace/*"], mode: "review", output: false, throughput: false }],
  });
  for (const [key, value] of Object.entries({ PI_METER_SECONDS: "300", PI_METER_OUTPUT_TOKENS: "32000" })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const usage = { input: 10, cacheRead: 0, cacheWrite: 0, output: 8200 };
  begin();
  reply(134000, usage);
  run("agent_settled", {});
  assert.match(summaries()[0].data.text, /2m14s\/5m0s/);
  assert.doesNotMatch(summaries()[0].data.text, /out |tok\/s/);
  ctx.model = { provider: "other", id: "other" };
  begin();
  reply(301000, usage);
  run("agent_settled", {});
  assert.match(summaries()[1].data.text, /out 8200\/32k/);
  assert.equal(duration(3600100), "1h0m0s");
});

test("delegation receipts count parallel results once, independently of parent usage", (t) => {
  const { pi, sm, begin, run, reply, summaries } = meterHarness(t);
  const results = [0, 1].map((index) => ({
    index,
    agent: "scout",
    model: "grace/demo",
    exitCode: index,
    task: "private task",
    usage: { turns: 2, input: 90, output: 20 },
    progressSummary: { durationMs: 2000 },
  }));
  const receipt = { runId: "r1", results, sessionId: sm.getSessionId(), summary: "private output" };
  begin();
  pi.events.emit("adix:delegation-clamp", {
    agent: "scout",
    requested: "host/astra",
    actual: "host/sol",
    reason: "capability ceiling",
  });
  const assistant = reply(500, { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, "toolUse");
  sm.appendMessage({
    ...assistant,
    content: [
      {
        type: "toolCall",
        name: "subagent",
        id: "launch",
        arguments: { tasks: [{ task: "first", context: "fork" }, { task: "second" }] },
      },
    ],
  });
  run("tool_result", { toolName: "subagent", details: receipt });
  pi.events.emit("subagent:async-complete", receipt);
  run("tool_result", { toolName: "subagent_wait", details: { completions: [receipt] } });
  sm.appendMessage({
    role: "toolResult",
    toolName: "subagent_wait",
    content: [],
    usage: { totalTokens: 220, output: 40 },
  });
  run("agent_settled", {});
  const text = summaries()[0].data.text;
  assert.match(text, /out 10/);
  assert.match(text, /scout: host\/astra → host\/sol \(capability ceiling\)/);
  assert.match(text, /2 subagent results · 4 requests · out 40 · 4.0s combined/);
  assert.match(text, /scout · grace\/demo · failed/);
  run("session_start", { reason: "resume" });
  pi.events.emit("subagent:async-complete", receipt);
  pi.events.emit("subagent:async-complete", { ...receipt, sessionId: "another", runId: "other" });
  const rows = sm.getBranch();
  assert.equal(rows.filter((r) => r.customType === "context-delegation").length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /private task|private output/);
  const samples = parse(
    [sm.getHeader(), ...rows].map((x) => JSON.stringify(x)),
    "",
  ).samples;
  const c = summarize(samples);
  assert.equal(c.output, 10);
  assert.equal(c["child:output"], 40);
  assert.equal(c["child:failed"], 1);
  assert.equal(c.substitutions, 1);
  assert.match(render(samples, "delegation").join(" "), /host\/astra → host\/sol/);
  assert.equal(c.parallelBatches, 1);
  assert.equal(c.forkRequests, 1);
  assert.equal(c.handoffChars, 11);
  assert.match(render(samples, "delegation").join(" "), /4000|4,000/);
  pi.events.emit("subagent:async-complete", { ...receipt, runId: "later" });
  assert.equal(sm.getBranch().at(-1).data.standalone, true);
});

function contextHarness(t) {
  const h = harness(t);
  const { pi, run, ctx, sm } = h;
  management(pi);
  run("session_start");
  const call = (args, id = "call") => pi.tool.execute(id, args, undefined, undefined, ctx);
  const result = {
    role: "toolResult",
    toolName: "bash",
    toolCallId: "prior",
    content: text("log".repeat(500)),
    isError: false,
    timestamp: 1,
  };
  const user = sm.appendMessage({ role: "user", content: text("instructions"), timestamp: 0 });
  const id = sm.appendMessage(result);
  const finish = (outcome = "completed") => {
    const event = {
      outcome,
      toolResults: [{ ...result, toolName: "context_manage", toolCallId: "call" }],
      message: { role: "assistant", usage: { input: 10, cacheRead: 5, cacheWrite: 0 } },
      entries: [],
      context: { contextEntries: sm.buildSessionProjection().entries },
    };
    const edits = run("turn_end", event)?.entries ?? [];
    for (const e of edits) if (e.type === "context_edit") sm.appendContextEdit(e.targetId, e.replacement);
    run("turn_start");
    return edits;
  };
  const read = () =>
    sm.buildSessionProjection().entries.find((e) => e.sourceEntry.id === id).messages[0].content[0].text;
  return { ...h, call, id, user, read, finish };
}

test("meter replay preserves old stamps across reused call IDs and repeated projection", (t) => {
  const { sm, run } = contextHarness(t);
  for (const timestamp of [1, 2])
    sm.appendCustomEntry("context-meter", { call: "same", timestamp, text: `meter ${timestamp}` });
  sm.appendCustomEntry("context-meter", { call: "legacy", text: "old" });
  run("session_tree");
  const messages = [1, 2, 3].map((timestamp) => ({
    role: "toolResult",
    toolCallId: timestamp === 3 ? "legacy" : "same",
    timestamp,
    content: text("result"),
  }));
  run("context_with_system", { messages });
  run("context_with_system", { messages });
  assert.deepEqual(
    messages.map((m) => m.content.map((b) => b.text)),
    [
      ["result", "meter 1"],
      ["result", "meter 2"],
      ["result", "old"],
    ],
  );
});

test("context management guides invalid IDs back to inspect and rejects duplicate targets", async (t) => {
  const { call, commands, id, read, finish } = contextHarness(t);
  await commands["context-management"]("autonomous");
  await assert.rejects(
    call({ action: "shorten", entries: [{ id: "toolu_bdrk_fake", summary: "summary" }] }),
    /ineligible result ID: toolu_bdrk_fake.*inspect/,
  );
  await assert.rejects(call({ action: "recall", id: "prior" }), /ineligible result ID: prior.*inspect/);
  await assert.rejects(call({ action: "archive", ids: [id, id] }), /Duplicate result ID.*only once/);
  const listing = (await call({ action: "inspect" })).content[0].text;
  const [, header, first] = listing.split("\n");
  assert.match(header, /^Result ID/);
  const resultId = first.split(" | ")[0];
  assert.equal(resultId, id);
  await call({ action: "shorten", entries: [{ id: resultId, summary: "summary" }] });
  await assert.rejects(call({ action: "archive", ids: [id] }, "other"), /Duplicate result ID/);
  finish();
  assert.match(read(), /summary/);
});

test("native context projection shortens, recalls, restores, protects users and ignores aborted edits", async (t) => {
  const { call, id, user, read, finish, commands, sm, run } = contextHarness(t);
  await assert.rejects(call({ action: "inspect" }), /inactive/);
  await commands["context-management"]("autonomous");
  await assert.rejects(call({ action: "archive", ids: [id, user] }), /ineligible.*inspect/);
  const original = read();
  await call({ action: "shorten", entries: [{ id, summary: "important" }] });
  assert.equal(read(), original);
  finish();
  assert.match(read(), /important/);
  assert.equal(sm.getEntry(id).message.content[0].text, original);
  assert.match((await call({ action: "recall", id, limit: 6 })).content[0].text, /loglog$/);
  await call({ action: "restore", ids: [id] });
  finish();
  assert.equal(read(), original);
  await call({ action: "archive", ids: [id] });
  finish("aborted");
  assert.equal(read(), original);
  await call({ action: "archive", ids: [id] });
  finish();
  assert.match(read(), /archive/);
  sm.appendContextEdit(id, { content: "other extension" });
  await assert.rejects(call({ action: "recall", id }), /ineligible/);
  const messages = [{ role: "toolResult", toolCallId: "call", timestamp: 1, content: text("receipt") }];
  assert.match(run("context_with_system", { messages }).messages[0].content.at(-1).text, /ctx ~2500/);
});

test("cache previews charge the earliest changed suffix once and leave review and history untouched", async (t) => {
  const { ctx, commands, call, id, sm, finish, read } = contextHarness(t);
  await commands["context-management"]("review");
  ctx.ui.confirm = async () => assert.fail("Inspection must not request a mutation");
  const preview = async (...ids) =>
    (await call({ action: "inspect", preview: "archive", ids })).content[0].text;
  assert.match(await preview(id), /risk unknown/);
  const recent = sm.appendMessage({ ...sm.getEntry(id).message, toolCallId: "recent" });
  sm.appendMessage({
    role: "assistant",
    content: text("done"),
    provider: "p",
    model: "m",
    usage: { input: 3, cacheRead: 750, cacheWrite: 0 },
  });
  const before = sm.getBranch().length;
  const listing = (await call({ action: "inspect" })).content[0].text;
  assert.match(listing, /cache read share 100%/);
  assert.match(listing, /1500\/1500 \| 375 \| 50%/);
  assert.match(await preview(id), /prefix ~3, affected suffix ~751 .*risk ~747/);
  assert.match(await preview(recent), /prefix ~378, affected suffix ~376 .*risk ~372/);
  assert.match(await preview(recent, id), /2 changes: .*prefix ~3, affected suffix ~751 .*risk ~747/);
  await assert.rejects(preview(id, id), /Duplicate/);
  await assert.rejects(call({ action: "archive", preview: "restore", ids: [id] }), /only with inspect/);
  const entries = [{ id, summary: "summary" }];
  assert.match(
    (await call({ action: "inspect", preview: "shorten", entries })).content[0].text,
    /tokens saved/,
  );
  assert.equal(sm.getBranch().length, before);
  assert(!finish().some((e) => e.type === "context_edit"));
  ctx.ui.confirm = async (_, message) => message.includes("risk ~747");
  await call({ action: "shorten", entries });
  const edits = finish();
  const receipt = edits.find((e) => e.customType === "context-cache-estimate");
  assert.deepEqual(receipt.data, { overlap: 747 });
  assert.match(read(), /summary/);
  assert.match(
    (await call({ action: "inspect", preview: "restore", ids: [id] })).content[0].text,
    /tokens added/,
  );
  assert.match(read(), /summary/);
});

test("inspect follows the retained branch and excludes compacted evidence", async (t) => {
  const { commands, call, id, sm, run, user } = contextHarness(t);
  await commands["context-management"]("autonomous");
  const preview = () => call({ action: "inspect", preview: "archive", ids: [id] });
  const original = sm.getEntry(id).message;
  sm.branch(user);
  run("session_tree");
  await assert.rejects(preview(), /ineligible/);
  sm.branch(id);
  run("session_tree");
  await preview();
  const keep = sm.appendMessage({ role: "user", content: text("new prompt"), timestamp: 2 });
  sm.appendCompaction("summary", keep, 400);
  await assert.rejects(preview(), /ineligible/);
  await assert.rejects(call({ action: "recall", id }), /ineligible/);
  const latest = sm.appendMessage({ ...original, toolCallId: "latest" });
  const listing = (await call({ action: "inspect" })).content[0].text;
  assert(listing.includes(latest) && !listing.includes(id));
  assert.match(listing, /cache read share unknown/);
});

test("analytics pairs estimates with only the next comparable response", () => {
  const response = (cacheRead, model = "m") => ({
    type: "message",
    message: {
      role: "assistant",
      provider: "p",
      model,
      content: [],
      usage: { input: 10, cacheRead, cacheWrite: 0 },
    },
  });
  const receipt = { type: "custom", customType: "context-cache-estimate", data: { overlap: 60 } };
  function sample(...next) {
    const rows = [{ type: "session", id: "session" }, response(90), receipt, ...next];
    return parse(
      rows.map((r, i) => JSON.stringify({ id: String(i), timestamp: new Date(i).toISOString(), ...r })),
      "",
    ).samples;
  }
  const paired = sample(response(40), response(110));
  assert.equal(summarize(paired).cachePairs, 1);
  assert.match(render(paired, "context").join(" "), /~60 prior cached tokens at risk .*change -50 tokens/);
  for (const gap of [response(undefined), response(50, "other"), { type: "compaction" }]) {
    assert.equal(summarize(sample(gap, response(10))).cachePairs, undefined);
  }
});

test("review denial and headless mode leave history unchanged", async (t) => {
  const { ctx, commands, id, call, read, finish } = contextHarness(t);
  await commands["context-management"]("review");
  for (const ui of [true, false]) {
    ctx.hasUI = ui;
    assert.match((await call({ action: "archive", ids: [id] })).content[0].text, /Not approved/);
    finish();
    assert.equal(read().length, 1500);
  }
});

test("analytics snapshots are private, stable per prompt and follow loadout changes", async (t) => {
  const { ctx, pi, sm, commands, run } = harness(t);
  ctx.thinkingLevel = "medium";
  ctx.isIdle = () => true;
  pi.events.on = (name, fn) => {
    assert.equal(name, "adix:context-policy");
    fn({ mode: "review", meter: false });
  };
  analytics(pi);
  const messages = [
    {
      role: "system",
      content: "private prompt",
      timestamp: 1,
      sections: { skills: "private skill", plan_mode: "active", private_extension: "private note" },
      toolsAdded: [{ name: "read", description: "private schema", parameters: {} }],
    },
  ];
  const before = structuredClone(messages);
  const snapshot = () => run("context_with_system", { messages });
  run("before_agent_start");
  sm.appendMessage({ role: "user", content: text("private request") });
  assert.equal(snapshot(), undefined);
  snapshot();
  assert.deepEqual(messages, before);
  sm.appendMessage({
    role: "assistant",
    provider: "physical",
    model: "one",
    thinkingLevel: "high",
    content: [],
  });
  messages.push({
    role: "system",
    timestamp: 2,
    content: "",
    sections: { skills: "new", plan_mode: null },
    toolsRemoved: [{ name: "read" }],
  });
  snapshot();
  sm.appendMessage({ role: "assistant", provider: "physical", model: "two", content: [] });
  await commands.outcome("pass");
  await commands.rate("partial private reason");
  run("before_agent_start");
  sm.appendMessage({ role: "user", content: text("again") });
  snapshot();
  sm.appendMessage({ role: "assistant", content: [] });
  const rows = sm.getBranch();
  const stamps = rows.filter((e) => e.customType === "analytics-harness");
  assert.deepEqual(
    stamps.map((e) => e.data.initial),
    [true, false, true],
  );
  assert.doesNotMatch(JSON.stringify(stamps), /private/);
  const samples = parse(
    [sm.getHeader(), ...rows].map((x) => JSON.stringify(x)),
    "",
  ).samples;
  assert.doesNotMatch(JSON.stringify(samples), /private/);
  const replies = filter(samples, ["selected=grace/nvidia/Qwen", "context=review", "meter=false"]).filter(
    (s) => s.counts.responses,
  );
  assert.deepEqual(
    replies.map((s) => s.model),
    ["physical/one", "physical/two", "unknown"],
  );
  assert.notEqual(replies[0].schema, replies[1].schema);
  assert.equal(replies[0].level, "high");
  assert.equal(replies[1].level, "medium");
  const totals = summarize(samples);
  assert.equal(totals.snapshots, 2);
  assert.equal(totals.breakdowns, 2);
  assert.equal(totals["section:skills"], "private skill".length + 3);
  assert.equal(totals["section:plan_mode"], 6);
  assert.equal(totals.descriptionChars, "private schema".length);
  assert.equal(
    Object.entries(totals)
      .filter(([k]) => k.startsWith("section:"))
      .reduce((n, [, v]) => n + v, 0),
    totals.initialPrompt,
  );
  const legacy = { ...replies[0], counts: { snapshots: 1, initialPrompt: 20 } };
  assert.match(render([...samples, legacy], "overhead").join(" "), /2 detailed snapshots.*skills 8/);
  assert.match(render([legacy], "overhead").join(" "), /breakdown unavailable/);
  assert.equal(summarize(filter(samples, ["model=two"]))["outcome:pass"], 1);
  assert.equal(summarize(samples)["rating:partial"], 1);
  assert.match(render(samples, "usage").join(" "), /unknown \(incomplete\)/);
});

test("resumed branches retain the right experiment, dispatch, tool owner and explicit outcome target", () => {
  const stamp = (experiment) => ({
    type: "custom",
    customType: "analytics-harness",
    data: { version: 1, experiment, task: "T1", selected: "auto/auto" },
  });
  const answer = (model) => ({
    type: "message",
    message: {
      role: "assistant",
      provider: "p",
      model,
      content: [{ type: "toolCall", id: "same", name: "read" }],
    },
  });
  const rows = [
    { type: "session", id: "s" },
    { type: "message", message: { role: "user" } },
    stamp("A"),
    answer("first"),
    { type: "custom", customType: "model-instructions", data: { profile: "guided", version: "abc" } },
    stamp("AB"),
    answer("second"),
    { type: "message", parentId: "3", message: { role: "toolResult", toolName: "read", toolCallId: "same" } },
    {
      type: "custom",
      parentId: "6",
      customType: "analytics-outcome",
      data: { targetId: "3", result: "correction" },
    },
  ];
  const { samples } = parse(
    rows.map((r, i) => JSON.stringify({ id: String(i), timestamp: new Date(i).toISOString(), ...r })),
    "",
  );
  const a = filter(samples, ["experiment=A", "task=T1"]);
  assert.equal(summarize(a).responses, 1);
  assert.equal(summarize(a).tools, 1);
  assert.equal(summarize(a)["outcome:correction"], 1);
  assert.equal(filter(samples, ["profile=guided", "experiment=AB"]).length, 1);
  assert.match(render(a, "harness").join(" "), /auto\/auto → p\/first/);
});

test("child logs and forwarded usage do not double count inherited turns or tokens", async (t) => {
  const { dir } = harness(t);
  const folder = join(dir, "sessions");
  mkdirSync(join(folder, "subagents"), { recursive: true });
  const usage = { input: 5, output: 1, totalTokens: 6 };
  const assistant = { type: "message", message: { role: "assistant", provider: "p", model: "m", usage } };
  for (const [id, file, last] of [
    ["parent", "p", { type: "usage", kind: "subagent", usage }],
    ["child", "subagents/c", { ...assistant, id: "child-reply" }],
  ]) {
    const rows = [{ type: "session", id }, assistant, last];
    writeFileSync(
      join(folder, `${file}.jsonl`),
      rows
        .map((r, i) => JSON.stringify({ id: String(i), timestamp: new Date(i).toISOString(), ...r }))
        .join("\n"),
    );
  }
  const { samples } = await scan(dir);
  assert.equal(summarize(samples).input, 10);
  assert.equal(summarize(samples).forwardedTokens, 6);
  assert.equal(summarize(filter(samples, ["agent=child"])).responses, 1);
  assert.equal(summarize(filter(samples, ["agent=main"])).responses, 1);
});

test("analytics separates profiles, ignores malformed lines, deduplicates forks and refreshes changed files", async (t) => {
  const { dir } = harness(t);
  const folder = join(dir, "sessions");
  mkdirSync(folder);
  const rows = [
    { type: "session", id: "a", cwd: "/example" },
    { type: "custom", customType: "model-instructions", data: { profile: "guided", version: "v1" } },
    { type: "message", message: { role: "user", content: "private prompt" } },
    {
      type: "message",
      message: {
        role: "assistant",
        model: "flash",
        provider: "grace",
        content: [{ type: "toolCall", name: "edit", id: "c" }],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "c",
        toolName: "edit",
        isError: true,
        content: text("Found 2 occurrences of private text"),
      },
    },
  ];
  const lines = rows.map((row, i) =>
    JSON.stringify({ id: String(i), timestamp: new Date(i).toISOString(), ...row }),
  );
  const file = join(folder, "a.jsonl");
  writeFileSync(file, lines.join("\n") + "\nbad\n");
  writeFileSync(
    join(folder, "b.jsonl"),
    [JSON.stringify({ type: "session", id: "b" }), ...lines.slice(1)].join("\n"),
  );
  assert.doesNotMatch(JSON.stringify(parse(lines, file)), /private/);
  const report = await scan(dir);
  assert.equal(report.skipped, 1);
  assert.equal(report.sessions, 2);
  const data = filter(report.samples, ["model=flash", "profile=guided"]);
  assert.equal(summarize(data).editErrors, 1);
  assert.match(render(data, "errors").join(" "), /ambiguous/);
  assert.deepEqual(await scan(dir), report);
  appendFileSync(
    file,
    JSON.stringify({
      id: "6",
      timestamp: new Date(6).toISOString(),
      type: "custom",
      customType: "analytics-rating",
      data: { rating: "good" },
    }),
  );
  assert.equal(summarize((await scan(dir)).samples)["rating:good"], 1);
});
