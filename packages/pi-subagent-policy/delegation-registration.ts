import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createPolicy, validatePolicy, type Policy } from "./delegation-policy.ts";

const source = "adix-subagent-policy";
const fork = "@adix7/pi-subagents";
const childPath = fileURLToPath(new URL("./delegation-child.ts", import.meta.url));
const launchTools = new Set(["subagent", "subagent_workflow", "subagent_resume"]);

type Handle = { dispose(): void };
type ModelRegistryAPI = {
  registerSubagentModelPolicy(options: { sessionId: string; source: string; policy: Policy }): Handle;
};
type RequiredExtensionsAPI = {
  registerRequiredChildExtensions(options: {
    sessionId: string;
    extensions: { id: string; path: string }[];
    requireForAllRunners: boolean;
  }): Handle;
};

export function readPolicyConfig(): unknown {
  const path = join(getAgentDir(), "pi-subagent-policy.json");
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    // Fail loud at session start instead of silently permitting unpoliced launches.
    console.warn("Invalid pi-subagent-policy.json; treating the configured policy as unusable");
    return {};
  }
}

/** Resolve both APIs from one package, not two potentially different copies. */
async function loadApis(packagePath?: string) {
  const find = (specifier: string, from: string) => {
    const require = createRequire(from);
    return [require.resolve(`${specifier}/model-policy`), require.resolve(`${specifier}/required-child-extensions`)] as const;
  };
  let paths: ReturnType<typeof find> | undefined;
  if (packagePath) {
    // The source checkout can still use the upstream package name; respect its own exports.
    const manifest = resolve(getAgentDir(), packagePath, "package.json");
    const { name } = JSON.parse(readFileSync(manifest, "utf8"));
    if (name !== fork && name !== "pi-subagents") throw Error("Not a pi-subagents package");
    paths = find(name, manifest);
  } else {
    for (const from of [import.meta.url, join(getAgentDir(), "npm", "package.json")]) {
      try {
        paths = find(fork, from);
        break;
      } catch {
        // Optional peer: also look where Pi keeps user npm packages when this extension is run from source.
      }
    }
  }
  if (!paths) throw Error("Compatible @adix7/pi-subagents policy exports are not available");
  const [models, children] = await Promise.all(paths.map((path) => import(pathToFileURL(path).href)));
  if (typeof models?.registerSubagentModelPolicy !== "function" || typeof children?.registerRequiredChildExtensions !== "function") {
    throw Error("Compatible @adix7/pi-subagents policy exports are not available");
  }
  return { models: models as ModelRegistryAPI, children: children as RequiredExtensionsAPI };
}

export function registerDelegationPolicy(pi: ExtensionAPI, rawPolicy: unknown, child = false) {
  // An async worker can load the full profiles package as an ambient extension as well as
  // the required policy-only extension. Only the required entry owns child policy registration.
  if (!child && (rawPolicy === undefined || process.env.PI_SUBAGENT_CHILD === "1")) return () => "inactive";
  let model: Handle | undefined;
  let required: Handle | undefined;
  let active = false;
  const dispose = () => {
    active = false;
    required?.dispose();
    model?.dispose();
    required = model = undefined;
  };
  pi.on("session_shutdown", dispose);
  pi.on("session_start", async (_, ctx) => {
    dispose();
    try {
      const config = validatePolicy(rawPolicy);
      const { models, children } = await loadApis(config.subagentsPackage);
      const sessionId = ctx.sessionManager.getSessionId();
      const check = createPolicy(config, (event) => pi.events.emit("adix:delegation-clamp", event));
      model = models.registerSubagentModelPolicy({
        sessionId,
        source,
        policy: (context) => active ? check(context) : { action: "deny", reason: "Required delegation policy is unavailable" },
      });
      // A required child already carries the launcher snapshot, which is propagated to its descendants.
      if (!child) required = children.registerRequiredChildExtensions({
        sessionId, extensions: [{ id: source, path: childPath }], requireForAllRunners: true,
      });
      active = true;
    } catch {
      const message = "Delegation policy unavailable: check tool-profiles.json and the compatible @adix7/pi-subagents policy APIs, then reload.";
      if (child) throw Error(message); // A required extension startup failure must stop the child launch.
      ctx.ui.notify(message, "error");
    }
  });
  pi.on("tool_call", (event) => !active && launchTools.has(event.toolName)
    ? { block: true, reason: "Configured delegation policy is unavailable" }
    : undefined);
  return () => active ? "registered" : "unavailable";
}
