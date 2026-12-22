import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import instructions from "../packages/pi-model-instructions/index.ts";
import management from "../packages/pi-context-management/index.ts";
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
      hooks[k] = v;
    },
    registerCommand: (k, v) => {
      commands[k] = (args) => v.handler(args, ctx);
    },
    appendEntry: (k, v) => sm.appendCustomEntry(k, v),
    registerTool: (d) => {
      pi.tool = d;
    },
    registerFlag() {},
    registerShortcut() {},
    getActiveTools: () => ["bash", "edit", "write"],
    setActiveTools: (names) => {
      pi.tools = names;
    },
    getFlag: () => false,
    events: { emit() {}, on() {} },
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
  const messages = [{ role: "toolResult", toolCallId: "call", content: text("receipt") }];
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
