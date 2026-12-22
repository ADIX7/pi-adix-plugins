// Build a private local package. Never rewrite npm-managed files. Review anchors on every upgrade.
import { createHash } from "node:crypto";
import { cpSync, existsSync, readFileSync, writeFileSync, renameSync, rmSync, mkdtempSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const files = {
  "src/runs/shared/model-resolution.js": "dbc03f5fba9d277da4b5a1955e06301b48d721e12557172116bfc6db7cae8a10",
  "src/runs/foreground/subagent-executor.js":
    "82fdcda2b5039e63f9f0e669f6a2904fdda0f9cb43072ebf095240fe26789791",
  "src/runs/background/async-execution.js":
    "a83f4124923ba2125b74ba916917464b5966940b8557b85bbd06838a1b444fec",
  "bundle/chunk-DSAIDTY3.js": "5be6c9aa24781b018721d6d45d4866e0e255683d28966e960c0c34a52e1d15cb",
  "bundle/chunk-KNIDEERV.js": "2d5403e000088c40841832a7489d51ef7424a441664cd5ca75f8dc44087ab0dd",
};

export function patch(name, original) {
  if (createHash("sha256").update(original).digest("hex") !== files[name])
    throw Error(`Unexpected upstream contents: ${name}`);
  let code = original;
  function replace(pattern, replacement, count = 1) {
    if ([...code.matchAll(pattern)].length !== count) throw Error(`Unexpected anchor in ${name}: ${pattern}`);
    code = code.replace(pattern, replacement);
  }
  const bundle = name.startsWith("bundle/");
  if (name.includes("model-resolution") || name.includes("DSAIDTY3")) {
    const split = bundle ? "splitKnownThinkingSuffix" : "splitThinkingSuffix";
    const relative = bundle ? "../" : "../../../";
    code = `import { clamp as adixClamp } from '${relative}policy.mjs';\n` + code;
    // All launch paths pass a scope array, even when empty. Don't change agent-list display.
    replace(
      /function resolveSubagentModelOverride\(requestedModel, parentModel, availableModels, preferredProvider, options\) \{/g,
      `$&\n  if (options?.scope) requestedModel = adixClamp(requestedModel, parentModel, availableModels, raw => resolveSubagentModelCandidate(raw, availableModels, preferredProvider, options.knownProviders), ${split}, options.scope);`,
    );
  } else {
    // Only launch sites report substitutions. Preflight and static summaries still resolve identically.
    const foreground = bundle || name.includes("subagent-executor");
    const background = bundle || name.includes("async-execution");
    function instrument(prefix, host) {
      replace(
        new RegExp(
          `const modelScopes = resolveModelScopesForAgent\\(${prefix}\\.modelScope, (a|agentConfig)\\.name, [^;]+;`,
          "g",
        ),
        (_, agent) =>
          `${_}\n    Object.defineProperty(modelScopes, 'notifyClamp', { value: change => ${host}.events.emit('adix:delegation-clamp', { ...change, agent: ${agent}.name }) });`,
        2,
      );
    }
    if (foreground) {
      instrument("data", "deps.pi");
      replace(
        /const externalAgent = selectedAgents\.find\([^;]+;/g,
        `$&\n    if (externalAgent) throw Error('Delegation policy cannot verify external runners');`,
      );
    }
    if (background) {
      instrument("ctx", "ctx.pi");
      // Recheck the retained model of a resumed run against today's parent, too.
      replace(
        /modelOrigin === "inherited"\s*\? params\.modelOverride \?\? \(ctx\.currentModel \? `[^`]+` : (?:undefined|void 0)\)\s*:\s*resolveSubagentModelOverride\(\s*params\.modelOverride \?\? agentConfig\.model,/g,
        'resolveSubagentModelOverride(params.modelOverride ?? (modelOrigin === "inherited" ? undefined : agentConfig.model),',
      );
      replace(
        /const externalRunner = (?:a|agentConfig)\.runner\?\.type === "external-cli" [^;]+;/g,
        `$&\n    if (externalRunner) throw Error('Delegation policy cannot verify external runners');`,
        2,
      );
    }
    replace(
      /const requestedMachine = [^;]+;/g,
      `$&\n    if (requestedMachine) throw Error('Delegation policy cannot verify a remote machine');`,
      bundle ? 3 : background ? 2 : 1,
    );
  }
  return code;
}

export function build(source, destination) {
  if (existsSync(destination)) throw Error(`Refusing to overwrite ${destination}`);
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  if (manifest.name !== "pi-subagents" || manifest.version !== "0.91.0")
    throw Error("Expected pi-subagents 0.91.0");
  const staged = mkdtempSync(destination + ".stage-");
  try {
    cpSync(source, staged, { recursive: true, filter: (path) => !path.endsWith("/.bin") });
    cpSync(new URL("./policy.mjs", import.meta.url), join(staged, "policy.mjs"));
    for (const name of Object.keys(files)) {
      const path = join(staged, name);
      writeFileSync(path, patch(name, readFileSync(path, "utf8")));
    }
    renameSync(staged, destination);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), "npm");
  build(join(root, "node_modules/pi-subagents"), join(root, "adix-subagents-0.91.0"));
}
