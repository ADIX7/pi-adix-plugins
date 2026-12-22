import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "../delegation-policy/build.mjs";
import { decide } from "../delegation-policy/policy.mjs";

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

const npm = join(homedir(), ".pi/agent/npm");
const upstream = join(npm, "node_modules/pi-subagents");
test(
  "pinned upstream launch resolvers: explicit, configured, inherited, nested, suffix and strict scope",
  { skip: !existsSync(upstream) },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pi-policy-config-"));
    const root = mkdtempSync(join(npm, "policy-test-"));
    const old = process.env.PI_CODING_AGENT_DIR;
    t.after(() => {
      if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = old;
      for (const path of [root, dir]) rmSync(path, { recursive: true, force: true });
    });
    process.env.PI_CODING_AGENT_DIR = dir;
    writeFileSync(
      join(dir, "tool-profiles.json"),
      JSON.stringify({ delegation: { policy: { providers, sameProvider: true, onViolation: "inherit" } } }),
    );
    const dest = join(root, "copy");
    build(upstream, dest);
    for (const path of ["bundle/chunk-DSAIDTY3.js", "src/runs/shared/model-resolution.js"]) {
      const { resolveEffectiveSubagentModel: resolve } = await import(join(dest, path));
      const notices = [];
      const scope = [];
      scope.notifyClamp = (change) => notices.push(change);
      const launch = (p, requested, configured) =>
        resolve(requested, configured, get(p), catalog, get(p)?.provider, { scope });
      assert.equal(launch("sol", "host/astra-1:high"), "host/sol-1:high");
      assert.equal(notices[0].reason, "capability ceiling");
      assert.equal(launch("sol", undefined, "host/fable-1"), "host/sol-1");
      assert.equal(launch("sol", "grace/vendor/qwen"), "host/sol-1");
      assert.equal(launch("sol", "unavailable"), "host/sol-1");
      assert.equal(launch("sol", "inherit"), "host/sol-1");
      assert.equal(launch("new", "host/opus-1"), "host/new");
      assert.equal(launch("new", "sonnet-1"), "host/sonnet-1");
      assert.equal(launch("vendor/qwen", "host/luna-1"), "grace/vendor/qwen");
      assert.equal(launch("vendor/qwen", "grace/vendor/other"), "grace/vendor/other");
      assert.equal(launch("vendor/other", "grace/vendor/qwen:high"), "grace/vendor/qwen:high");
      assert.equal(launch("vendor/qwen", "grace/unknown"), "grace/vendor/qwen");
      const child = launch("astra", "terra-1").split("/")[1];
      assert.equal(launch(child, "host/sol-1"), "host/terra-1");
      assert.throws(() => launch("sol-virtual", "sol-1"), /physical parent/);
      assert.throws(() => launch("absent", "sol-1"), /physical parent/);
      assert.throws(
        () =>
          resolve("astra-1", undefined, get("sol"), catalog, "host", {
            scope: [{ allow: ["host/luna-1"], enforce: true, strict: true }],
          }),
        /outside/,
      );
    }
  },
);
