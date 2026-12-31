import assert from "node:assert/strict";
import { test } from "node:test";
import { createPolicy, decide, validatePolicy } from "../packages/pi-swarm-policy/swarm-policy.ts";
import swarmPolicy from "../packages/pi-swarm-policy/index.ts";

const groups = [["luna", "haiku"], ["terra"], ["sol", "sonnet"], ["opus"], ["astra", "fable"]];
const providers = {
  grace: { allowAllModels: true },
  host: {
    fallbackTier: "sol",
    tiers: groups.map((names) => ({ name: names[0], models: names.map((name) => `${name}-*`) })),
  },
};
const config = { sameProvider: true, onViolation: "inherit", providers };

const parent = (id, provider = "host", thinkingLevel) => ({
  provider, id, ...(thinkingLevel ? { thinkingLevel } : {}),
});
const requested = (model, provider = "host", thinking) => ({
  ...(provider ? { provider } : {}), model, ...(thinking ? { thinking } : {}),
});
const call = (policy, { parent: p, requested: r, source = "cli" }) =>
  policy({ agent: "checker", sessionId: "test", cwd: "/tmp", requested: r, source, parent: p });

test("ranked parents may delegate within and below their tier; fallback applies only to parents", () => {
  for (const [i, parents] of groups.entries())
    for (const p of parents)
      for (const [j, targets] of groups.entries())
        for (const c of targets)
          assert.equal(decide(parent(`${p}-1`), requested(`${c}-1`), providers), j <= i ? undefined : "capability ceiling");
  for (const [i, names] of groups.entries())
    for (const n of names)
      assert.equal(decide(parent("new"), requested(`${n}-1`), providers), i <= 2 ? undefined : "capability ceiling");
  assert.equal(decide(parent("new"), requested("new"), providers), undefined);
  assert.equal(decide(parent("new"), requested("other"), providers), "unranked target");
  assert.equal(decide(parent("astra-1"), requested("new"), providers), "unranked target");
  assert.equal(decide(parent("vendor/qwen", "grace"), requested("vendor/other", "grace"), providers), undefined);
  assert.equal(decide(parent("astra-1"), requested("vendor/qwen", "grace"), providers), "provider isolation");
});

test("grace exemption is exact and never crosses providers", () => {
  const p = parent("vendor/qwen", "grace");
  assert.equal(decide(p, requested("new/model", "grace"), providers), undefined);
  assert.equal(decide(p, undefined, providers), "unknown model");
  for (const provider of ["grace_direct", "grace_direct_small", "unconfigured"]) {
    const other = parent("vendor/qwen", provider);
    assert.equal(decide(p, requested("vendor/qwen", provider), providers), "provider isolation");
    assert.equal(decide(other, requested("vendor/qwen", "grace"), providers), "provider isolation");
    assert.equal(decide(other, requested("new/model", provider), providers), "inherit only");
  }
  assert.throws(() => decide({ id: "sol-1" }, requested("sol-1"), providers), /provider and id/);
  assert.throws(() => decide(undefined, requested("sol-1"), providers), /provider and id/);
  assert.throws(() => decide(parent("sol-1"), requested("astra-1"), {
    host: { fallbackTier: "all", tiers: [{ name: "all", models: ["*"] }, { name: "sol", models: ["sol-*"] }] },
  }), /Ambiguous/);
});

test("allowed models keep requested thinking; clamps inherit the parent's thinking level", () => {
  const policy = createPolicy(validatePolicy(config));
  const sol = parent("sol-1", "host", "medium");
  assert.deepEqual(call(policy, { parent: sol, requested: requested("sonnet-1", "host", "high") }),
    { action: "use", provider: "host", model: "sonnet-1", thinking: "high" });
  assert.deepEqual(call(policy, { parent: sol, requested: requested("terra-1") }),
    { action: "use", provider: "host", model: "terra-1", thinking: "medium" });
  assert.deepEqual(call(policy, { parent: sol, requested: requested("sol-1", "host", "high") }), { action: "allow" });
  // Capability ceiling: demoted model, parent's thinking, not the requested one.
  assert.deepEqual(call(policy, { parent: sol, requested: requested("astra-1", "host", "high") }),
    { action: "use", provider: "host", model: "sol-1", thinking: "medium" });
  // Bare model (no provider) cannot be proven same-provider, even for the parent's own id.
  assert.deepEqual(call(policy, { parent: sol, requested: { model: "sol-1", thinking: "high" } }),
    { action: "use", provider: "host", model: "sol-1", thinking: "medium" });
  // Frontmatter requests are checked the same way as CLI ones.
  assert.deepEqual(call(policy, { parent: sol, requested: requested("opus-1"), source: "frontmatter" }),
    { action: "use", provider: "host", model: "sol-1", thinking: "medium" });
  // Parent with no recorded thinking level: clamp falls back to requested thinking.
  assert.deepEqual(call(policy, { parent: parent("sol-1"), requested: requested("astra-1", "host", "high") }),
    { action: "use", provider: "host", model: "sol-1", thinking: "high" });
  // grace allowAllModels, with slashes in the provider-local id.
  assert.deepEqual(call(policy, {
    parent: parent("vendor/qwen", "grace", "high"), requested: requested("vendor/other", "grace"),
  }), { action: "use", provider: "grace", model: "vendor/other", thinking: "high" });
  // Unconfigured provider inherits only.
  assert.deepEqual(call(policy, {
    parent: parent("sol-1", "unconfigured", "low"), requested: requested("terra-1", "unconfigured"),
  }), { action: "use", provider: "unconfigured", model: "sol-1", thinking: "low" });
  // A demoted child is itself capped when it spawns.
  const terra = parent("terra-1", "host", "medium");
  assert.deepEqual(call(policy, { parent: terra, requested: requested("sol-1") }),
    { action: "use", provider: "host", model: "terra-1", thinking: "medium" });
});

test("unusable parents and requests are denied, and invalid options are rejected", () => {
  const policy = createPolicy(validatePolicy(config));
  assert.equal(call(policy, { parent: undefined, requested: requested("sol-1") }).action, "deny");
  assert.equal(call(policy, { parent: { id: "sol-1" }, requested: requested("sol-1") }).action, "deny");
  assert.equal(call(policy, { parent: parent("sol-1"), requested: { provider: "host", model: "" } }).action, "deny");
  assert.throws(() => swarmPolicy({ ...config, onViolation: "allow" }), /invalid/);
  assert.throws(() => swarmPolicy({ ...config, providers: { host: { tiers: [], fallbackTier: "absent" } } }), /invalid/);
  assert.throws(() => swarmPolicy({ ...config, providers: { host: { fallbackTier: "sol", tiers: [{ name: "sol", models: [] }] } } }), /invalid/);
  assert.throws(() => validatePolicy({ sameProvider: true, onViolation: "inherit" }), /invalid/);
});

test("the default factory is what the harness pointer loads", () => {
  const policy = swarmPolicy(config);
  assert.equal(typeof policy, "function");
  assert.deepEqual(call(policy, {
    parent: parent("sol-1", "host", "medium"), requested: requested("astra-1", "host", "high"),
  }), { action: "use", provider: "host", model: "sol-1", thinking: "medium" });
});
