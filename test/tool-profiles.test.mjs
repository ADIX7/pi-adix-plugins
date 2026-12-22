import assert from "node:assert/strict";
import { test } from "node:test";
import profiles from "../packages/pi-tool-profiles/index.ts";

const base = ["bash", "read", "edit", "write", "tool_search", "context_manage", "contact_supervisor"];
const optional = ["grep", "find", "ls", "mcp__docs", "subagent", "intercom", "pi_claude_marketplace_list"];
const extras = ["policy", "pinned", "custom", "mcp__native"];

function fixture(t, profile, branch = []) {
  for (const [key, value] of Object.entries({ PI_TOOL_PROFILE: profile, PI_TOOL_PROFILE_KEEP: "pinned" })) {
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
  const ctx = { sessionManager: { getBranch: () => branch }, isIdle: () => true, ui: { notify() {} } };
  let tool,
    hidden = [];
  let active = [...base, ...optional, ...extras];
  function apply() {
    hidden =
      !tool || !active.includes(tool.name)
        ? []
        : tool.prepareLoadout({
            declared: active.map((name) => ({ name, description: name === "grep" ? "search text" : name })),
            getPromptGuidelines: (name) => (name === "policy" ? ["mandatory"] : []),
            getExposure: (name) => (name === "mcp__native" ? "deferred" : "direct"),
          }).hiddenDeclarations;
  }
  profiles({
    on: (key, fn) => {
      hooks[key] = fn;
    },
    events: {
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
  hooks.session_start?.({ reason: "resume" }, ctx);
  return {
    branch,
    visible: () => active.filter((name) => !hidden.includes(name)),
    restrict: (names) => {
      active = names;
      apply();
    },
    select: (name) => commands["tool-profile"](name, ctx),
    search: async (query) => (await tool.execute("id", { query })).content[0].text,
    model: () => hooks.model_select({}, ctx),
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

test("standard and invalid settings add no tool", (t) => {
  for (const value of ["standard", "typo", ""]) {
    const h = fixture(t, value);
    assert.deepEqual(h.visible(), [...base, ...optional, ...extras]);
    assert.equal(h.analytics(), "standard");
  }
});

test("lean discovery is additive until a model switch; standard never re-enables restricted tools", async (t) => {
  const h = fixture(t, "lean");
  assert.deepEqual(h.visible(), [...base, ...extras, "profile_search"]);
  assert.match(await h.search(""), /intercom/);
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
  assert.deepEqual(resumed.visible(), [...base, "policy", "pinned", "mcp__native", "profile_search"]);
  resumed.branch.length = 0;
  resumed.tree();
  assert.equal(resumed.analytics(), "lean");
  assert(resumed.visible().includes("custom"));
});
