import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import profiles from "../packages/pi-tool-profiles/index.ts";

const base = ["bash", "read", "edit", "write", "tool_search", "context_manage", "contact_supervisor"];
const optional = ["grep", "find", "ls", "mcp__docs", "intercom", "pi_claude_marketplace_list"];
// Profiles must never hide subagent tools.
const protectedTools = ["subagent"];
const extras = ["policy", "pinned", "custom", "mcp__native"];

function fixture(t, profile, branch = [], rules = [], delegation) {
  const dir = mkdtempSync(join(tmpdir(), "pi-loadout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "tool-profiles.json"), JSON.stringify({ rules, delegation }));
  for (const [key, value] of Object.entries({
    PI_CODING_AGENT_DIR: dir,
    PI_TOOL_PROFILE: profile,
    PI_TOOL_PROFILE_KEEP: "pinned",
  })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const hooks = {},
    commands = {},
    listeners = {};
  let notice;
  const ctx = {
    sessionManager: { getBranch: () => branch },
    isIdle: () => true,
    ui: {
      notify(text) {
        notice = text;
      },
    },
  };
  let tool,
    hidden = [];
  let active = [...base, ...optional, ...protectedTools, ...extras];
  let descriptions;
  function apply() {
    const projection =
      !tool || !active.includes(tool.name)
        ? { hiddenDeclarations: [] }
        : tool.prepareLoadout({
            declared: active.map((name) => ({ name, description: name === "grep" ? "search text" : name })),
            getPromptGuidelines: (name) => (name === "policy" ? ["mandatory"] : []),
            getExposure: (name) => (name === "mcp__native" ? "deferred" : "direct"),
          });
    hidden = projection.hiddenDeclarations;
    descriptions = projection.descriptions;
  }
  profiles({
    on: (key, fn) => {
      hooks[key] = fn;
    },
    getSettings: () => ({ modelThinkingLevels: { "grace/vendor/model": "high" } }),
    getThinkingLevel: () => "off",
    events: {
      emit: (key, data) => listeners[key]?.(data),
      on: (key, fn) => {
        listeners[key] = fn;
      },
    },
    registerTool: (definition) => {
      tool = definition;
      active.push(tool.name);
    },
    registerCommand: (key, definition) => {
      commands[key] = definition.handler;
    },
    appendEntry: (customType, data) => branch.push({ type: "custom", customType, data }),
    getActiveTools: () => [...active],
    setActiveTools: (names) => {
      assert.deepEqual(names, active);
      apply();
    },
  });
  hooks.session_start?.({ reason: "startup" }, ctx);
  return {
    branch,
    description: () => descriptions?.subagent,
    launch: () => hooks.tool_execution_start({ toolName: "subagent" }),
    question: () =>
      hooks.message_start({ message: { role: "custom", customType: "subagent_supervisor_request" } }),
    resume: () => hooks.session_start({ reason: "resume" }, ctx),
    signal: (key) => listeners[key](),
    visible: () => active.filter((name) => !hidden.includes(name)),
    restrict: (names) => {
      active = names;
      apply();
    },
    select: (name) => commands["tool-profile"](name, ctx),
    search: async (query) => (await tool.execute("id", { query })).content[0].text,
    model: (provider, id) => {
      ctx.model = { provider, id };
      hooks.model_select?.({ model: ctx.model }, ctx);
    },
    report: async () => {
      await commands.harness("", ctx);
      return notice;
    },
    tree: () => hooks.session_tree({}, ctx),
    analytics() {
      const data = { hidden: [] };
      listeners["adix:query-loadout"](data);
      assert.deepEqual(
        active.filter((name) => !data.hidden.includes(name)),
        this.visible(),
      );
      return data.loadout;
    },
  };
}

test("model rules follow selection, allow manual overrides and report fallback without guessing", async (t) => {
  const rules = [
    { match: ["grace/*"], profile: "lean" },
    { match: ["grace/vendor/*"], profile: "shell-first" },
  ];
  const h = fixture(t, "", [], rules);
  h.model("grace", "vendor/model");
  assert.equal(h.analytics(), "lean");
  const report = await h.report();
  assert.match(report, /off .*override or clamped; model default: high/);
  assert.match(report, /Instructions +unknown/);
  assert.match(report, /lean \(model rule\)/);
  await h.select("shell-first");
  h.model("other", "unmatched");
  assert.equal(h.analytics(), "shell-first");
  assert.match(await h.report(), /shell-first \(manual\)/);
  await h.select("auto");
  assert.equal(h.analytics(), "standard");
  h.model("grace", "nested/id");
  assert.equal(h.analytics(), "lean");
  h.restrict(["read", "bash"]);
  assert.match(await h.report(), /standard \(discovery unavailable/);
  assert.equal(h.analytics(), "standard");
  const env = fixture(t, "standard", [], rules);
  env.model("grace", "nested/id");
  assert.equal(env.analytics(), "standard");
});

test("progressive delegation retains supervision, exposes controls once, and never adds permissions", async (t) => {
  const controls = [
    "subagent_status",
    "subagent_wait",
    "subagent_steer",
    "subagent_stop",
    "subagent_resume",
    "subagent_reply",
  ];
  const tools = [
    ...base,
    "intercom",
    "profile_search",
    "subagent",
    "subagent_agents",
    ...controls,
    "subagent_workflow",
  ];
  const h = fixture(t, "standard", [], [], { visibility: "progressive" });
  h.restrict(tools);
  assert.equal(h.description(), undefined);
  assert.deepEqual(
    h.visible(),
    tools.filter((name) => !controls.includes(name) && name !== "subagent_workflow"),
  );
  assert.equal(h.analytics(), "standard");
  h.launch();
  assert.deepEqual(h.visible(), tools.slice(0, -1));
  h.model("grace", "local");
  assert.deepEqual(h.visible(), tools.slice(0, -1));
  await h.search("subagent_workflow");
  assert(h.visible().includes("subagent_workflow"));
  h.restrict(["read", "bash"]);
  assert.deepEqual(h.visible(), ["read", "bash"]);
  for (const trigger of [
    (h) => h.resume(),
    (h) => h.question(),
    (h) => h.signal("subagent:async-started"),
    (h) => h.signal("subagent:control-event"),
  ]) {
    const other = fixture(t, "", [], [], { visibility: "progressive" });
    other.restrict(tools);
    trigger(other);
    assert(other.visible().includes("subagent_reply"));
    assert(other.visible().includes("subagent_stop"));
  }
});

test("awareness preserves the upstream description, adds one short sentence and no visible tool", (t) => {
  const h = fixture(t, "", [], [], { guidance: "aware" });
  assert.deepEqual(h.visible(), [...base, ...optional, ...protectedTools, ...extras]);
  assert.match(
    h.description(),
    /^Useful for parallel research, independent reviews, or isolating context-heavy work\. subagent$/,
  );
  assert(h.description().length - "subagent".length < 90);
  assert.equal(h.analytics(), "standard");
});

test("standard and invalid settings add no tool", (t) => {
  for (const value of ["standard", "typo", ""]) {
    const h = fixture(t, value);
    assert.deepEqual(h.visible(), [...base, ...optional, ...protectedTools, ...extras]);
    assert.equal(h.analytics(), "standard");
  }
});

test("lean discovery is additive until a model switch; standard never re-enables restricted tools", async (t) => {
  const h = fixture(t, "lean");
  assert.deepEqual(h.visible(), [...base, ...protectedTools, ...extras, "profile_search"]);
  const listed = await h.search("");
  assert.match(listed, /intercom/);
  assert(!listed.includes("subagent"), "subagent must not be a profile_search candidate");
  assert.equal(h.analytics(), "lean");
  await h.search("search text");
  assert(h.visible().includes("grep"));
  assert(!h.visible().includes("find"));
  h.model();
  assert(!h.visible().includes("grep"));
  h.restrict(["read", "bash", "ls", "profile_search"]);
  await h.select("standard");
  assert.deepEqual(h.visible(), ["read", "bash", "ls"]);
  assert.equal(h.analytics(), "standard");
  await h.select("shell-first");
  h.restrict(["read", "bash", "ls"]);
  assert.equal(h.analytics(), "standard");
  assert.deepEqual(h.visible(), ["read", "bash", "ls"]);
});

test("resume and tree restore the selected policy, not an executable tool snapshot", async (t) => {
  const h = fixture(t, "lean");
  await h.select("shell-first");
  await h.search("custom");
  assert(h.visible().includes("custom"));
  const resumed = fixture(t, "lean", h.branch);
  assert.equal(resumed.analytics(), "shell-first");
  assert.deepEqual(resumed.visible(), [...base, ...protectedTools, "policy", "pinned", "mcp__native", "profile_search"]);
  resumed.branch.length = 0;
  resumed.tree();
  assert.equal(resumed.analytics(), "lean");
  assert(resumed.visible().includes("custom"));
});
