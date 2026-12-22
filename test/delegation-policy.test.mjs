import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createPolicy, decide, validatePolicy } from "../packages/pi-tool-profiles/delegation-policy.ts";
import profiles from "../packages/pi-tool-profiles/index.ts";
import child from "../packages/pi-tool-profiles/delegation-child.ts";

const groups = [["luna", "haiku"], ["terra"], ["sol", "sonnet"], ["opus"], ["astra", "fable"]];
const providers = {
  grace: { allowAllModels: true },
  host: {
    fallbackTier: "sol",
    tiers: groups.map((names) => ({ name: names[0], models: names.map((name) => `${name}-*`) })),
  },
};
const model = (id, provider = "host", api = "openai-responses") => ({
  id,
  provider,
  fullId: `${provider}/${id}`,
  api,
});
const catalog = [
  ...groups.flat().map((n) => model(`${n}-1`)),
  model("new"),
  model("other"),
  model("vendor/qwen", "grace"),
  model("vendor/other", "grace"),
  model("sol-virtual", "host", "pi-virtual"),
];
const get = (name) => catalog.find((m) => m.id === name || m.id === `${name}-1`);

test("ranked parents may delegate within and below their tier; fallback applies only to parents", () => {
  for (const [i, parents] of groups.entries())
    for (const p of parents) {
      for (const [j, targets] of groups.entries())
        for (const c of targets)
          assert.equal(decide(get(p), get(c), providers), j <= i ? undefined : "capability ceiling");
    }
  for (const [i, names] of groups.entries())
    for (const n of names)
      assert.equal(decide(get("new"), get(n), providers), i <= 2 ? undefined : "capability ceiling");
  assert.equal(decide(get("new"), get("new"), providers), undefined);
  assert.equal(decide(get("new"), get("other"), providers), "unranked target");
  assert.equal(decide(get("astra"), get("new"), providers), "unranked target");
  assert.equal(decide(get("vendor/qwen"), get("vendor/other"), providers), undefined);
  assert.equal(decide(get("astra"), get("vendor/qwen"), providers), "provider isolation");
  assert.equal(decide(get("astra"), get("sol-virtual"), providers), "virtual target");
});

test("Grace exemption is exact, physical-only and never crosses providers", () => {
  const parent = get("vendor/qwen");
  assert.equal(decide(parent, model("new/model", "grace"), providers), undefined);
  assert.equal(decide(parent, model("router", "grace", "pi-virtual"), providers), "virtual target");
  assert.equal(decide(parent, undefined, providers), "unknown model");
  for (const provider of ["grace_direct", "grace_direct_small", "unconfigured"]) {
    const other = model("vendor/qwen", provider);
    assert.equal(decide(parent, other, providers), "provider isolation");
    assert.equal(decide(other, parent, providers), "provider isolation");
    assert.equal(decide(other, model("new/model", provider), providers), "inherit only");
  }
});

const config = { sameProvider: true, onViolation: "inherit", providers };

test("launch decisions use canonical catalog identities and emit only safe clamp records", () => {
  const notices = [];
  const policy = createPolicy(validatePolicy(config), (event) => notices.push(event));
  const launch = (parent, candidate) => policy({
    agent: "checker", candidate, parentModel: get(parent), availableModels: catalog,
  });
  for (const [parent, request, reason] of [
    ["sol", "host/astra-1:high", "capability ceiling"],
    ["sol", "grace/vendor/qwen", "provider isolation"],
    ["sol", "host/sol-virtual", "virtual target"],
    ["sol", "secret-that-is-not-a-model", "unknown model"],
    ["new", "host/opus-1", "capability ceiling"],
  ]) {
    assert.deepEqual(launch(parent, request), { action: "inherit" });
    const notice = notices.at(-1);
    assert.equal(notice.agent, "checker");
    assert.equal(notice.actual, get(parent).fullId);
    assert.equal(notice.requested, reason === "unknown model" ? "unknown" : request.replace(/:high$/, ""));
    assert.equal(notice.reason, reason);
  }
  assert.deepEqual(launch("sol", "inherit"), { action: "inherit" });
  assert.deepEqual(launch("new", "sonnet-1"), { action: "replace", provider: "host", id: "sonnet-1" });
  assert.deepEqual(launch("vendor/other", "grace/vendor/qwen:high"), {
    action: "replace", provider: "grace", id: "vendor/qwen",
  });
  const first = launch("astra", "terra-1");
  assert.equal(first.id, "terra-1");
  assert.deepEqual(launch(first.id, "host/sol-1"), { action: "inherit" });
  for (const parent of ["sol-virtual", "absent"]) assert.equal(launch(parent, "sol-1").action, "deny");
  assert.throws(() => validatePolicy({ ...config, onViolation: "allow" }), /invalid/);
  assert.throws(() => validatePolicy({ ...config, providers: { host: { tiers: [], fallbackTier: "absent" } } }), /invalid/);
  assert.throws(() => decide(get("sol"), get("astra"), {
    host: { fallbackTier: "all", tiers: [{ name: "all", models: ["*"] }, { name: "sol", models: ["sol-*"] }] },
  }), /Ambiguous/);
});

function runtime(sessionId) {
  const hooks = {};
  const notices = [];
  const ctx = { sessionManager: { getSessionId: () => sessionId }, ui: { notify: (...args) => notices.push(args) } };
  const pi = {
    on(name, fn) { hooks[name] = fn; },
    registerCommand() {},
    events: { on() {}, emit: (...args) => notices.push(args) },
  };
  return { pi, hooks, ctx, notices, start: () => hooks.session_start?.({}, ctx), stop: () => hooks.session_shutdown?.({}, ctx) };
}

for (const source of [false, true]) test(`register, restart and dispose via ${source ? "source checkout" : "Pi npm sibling"}`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-policy-config-"));
  const packageDir = join(dir, source ? "source" : "npm/node_modules/@adix7/pi-subagents");
  mkdirSync(packageDir, { recursive: true });
  const keys = ["PI_CODING_AGENT_DIR", "PI_SUBAGENT_CHILD", "PI_TOOL_PROFILE"];
  const old = Object.fromEntries(keys.map((name) => [name, process.env[name]]));
  const state = { policies: new Map(), required: new Map() };
  globalThis.__adixPolicyFixture = state;
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.PI_SUBAGENT_CHILD;
  delete process.env.PI_TOOL_PROFILE;
  t.after(() => {
    for (const name of keys) {
      if (old[name] === undefined) delete process.env[name];
      else process.env[name] = old[name];
    }
    delete globalThis.__adixPolicyFixture;
    rmSync(dir, { recursive: true, force: true });
  });
  const write = (file, content) => writeFileSync(join(packageDir, file), content);
  write("package.json", JSON.stringify({
    name: source ? "pi-subagents" : "@adix7/pi-subagents",
    type: "module",
    exports: { "./model-policy": "./model-policy.js", "./required-child-extensions": "./required.js" },
  }));
  for (const [file, name, key] of [
    ["model-policy.js", "registerSubagentModelPolicy", "policies"],
    ["required.js", "registerRequiredChildExtensions", "required"],
  ]) write(file, `export function ${name}(entry) {
    const registry = globalThis.__adixPolicyFixture.${key};
    if (registry.has(entry.sessionId)) throw Error("already registered");
    registry.set(entry.sessionId, entry);
    return { dispose() { registry.delete(entry.sessionId); } };
  }`);
  writeFileSync(join(dir, "tool-profiles.json"), JSON.stringify({
    delegation: { policy: { ...config, ...(source ? { subagentsPackage: "source" } : {}) } },
  }));
  const parent = runtime("parent");
  profiles(parent.pi);
  assert.equal(parent.hooks.tool_call({ toolName: "subagent" }).block, true);
  await parent.start();
  assert.equal(parent.hooks.tool_call({ toolName: "subagent" }), undefined);
  const required = state.required.get("parent");
  assert.equal(required.requireForAllRunners, true);
  assert.deepEqual(required.extensions, [{
    id: "adix-tool-profiles", path: fileURLToPath(new URL("../packages/pi-tool-profiles/delegation-child.ts", import.meta.url)),
  }]);
  const call = (sessionId, parent, candidate) => state.policies.get(sessionId).policy({
    agent: "checker", candidate, parentModel: get(parent), availableModels: catalog,
  });
  assert.deepEqual(call("parent", "sol", "host/astra-1"), { action: "inherit" });
  assert.deepEqual(parent.notices, [["adix:delegation-clamp", {
    agent: "checker", requested: "host/astra-1", actual: "host/sol-1", reason: "capability ceiling",
  }]]);
  await parent.start();
  assert.equal(state.policies.size, 1);
  assert.equal(state.required.size, 1);

  process.env.PI_SUBAGENT_CHILD = "1";
  const ambient = runtime("child");
  profiles(ambient.pi);
  await ambient.start();
  assert.equal(state.policies.has("child"), false);
  const nested = runtime("child");
  child(nested.pi);
  await nested.start();
  assert.deepEqual(call("child", "terra", "host/sol-1"), { action: "inherit" });
  assert.equal(state.required.size, 1, "child uses the root launcher snapshot");
  nested.stop();
  parent.stop();
  assert.equal(state.policies.size, 0);
  assert.equal(state.required.size, 0);
});

test("an explicitly configured but unavailable fork blocks launches, not unrelated tools", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-policy-unavailable-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  const childEnv = process.env.PI_SUBAGENT_CHILD;
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.PI_SUBAGENT_CHILD;
  t.after(() => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    if (childEnv !== undefined) process.env.PI_SUBAGENT_CHILD = childEnv;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, "tool-profiles.json"), JSON.stringify({
    delegation: { policy: { ...config, subagentsPackage: "missing" } },
  }));
  const parent = runtime("parent");
  profiles(parent.pi);
  await parent.start();
  assert.match(parent.notices[0][0], /policy unavailable/);
  for (const toolName of ["subagent", "subagent_workflow", "subagent_resume"]) {
    assert.equal(parent.hooks.tool_call({ toolName }).block, true);
  }
  assert.equal(parent.hooks.tool_call({ toolName: "read" }), undefined);
  const nested = runtime("child");
  child(nested.pi);
  await assert.rejects(nested.start(), /policy unavailable/);
});
