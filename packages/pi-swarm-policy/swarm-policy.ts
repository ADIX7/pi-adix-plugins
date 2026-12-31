import { matchesGlob } from "node:path";

type Tier = { name: string; models: string[] };
type ProviderRule = { allowAllModels: true } | { allowAllModels?: false; tiers: Tier[]; fallbackTier: string };
type Providers = Record<string, ProviderRule>;

export interface PolicyConfig {
  sameProvider: true;
  onViolation: "inherit";
  providers: Providers;
}

/** Parent identity as recorded by pi-messenger-swarm; provider is absent for legacy registrations. */
export interface ParentIdentity {
  provider?: string;
  id: string;
  api?: string;
  thinkingLevel?: string;
}

/** Model resolved by the harness before policy: CLI > agent-file frontmatter > parent. */
export interface RequestedModel {
  provider?: string;
  model: string;
  thinking?: string;
}

export type ModelSource = "cli" | "frontmatter" | "parent";

export interface SwarmPolicyRequest {
  agent: string;
  sessionId: string;
  cwd: string;
  requested: RequestedModel;
  source: ModelSource;
  parent?: ParentIdentity;
}

export type SwarmPolicyDecision =
  | { action: "allow" }
  | { action: "use"; provider: string; model: string; thinking?: string }
  | { action: "deny"; reason: string };

export type SwarmPolicy = (request: SwarmPolicyRequest) => SwarmPolicyDecision;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && !!value.trim() && !value.includes("\0");

export function validatePolicy(value: unknown): PolicyConfig {
  const invalid = () => Error("Missing or invalid swarm policy configuration");
  if (!isRecord(value) || value.sameProvider !== true || value.onViolation !== "inherit" || !isRecord(value.providers))
    throw invalid();
  for (const [provider, rule] of Object.entries(value.providers)) {
    if (!isText(provider) || !isRecord(rule)) throw invalid();
    if (rule.allowAllModels === true) continue;
    if ((rule.allowAllModels !== undefined && rule.allowAllModels !== false) || !Array.isArray(rule.tiers) || !isText(rule.fallbackTier)) throw invalid();
    const names = new Set<string>();
    for (const tier of rule.tiers) {
      if (!isRecord(tier) || !isText(tier.name) || names.has(tier.name)
        || !Array.isArray(tier.models) || !tier.models.length || !tier.models.every(isText)) throw invalid();
      names.add(tier.name);
    }
    if (!names.has(rule.fallbackTier)) throw invalid();
  }
  return value as unknown as PolicyConfig;
}

function rank(tiers: Tier[], id: string) {
  const matches = tiers.flatMap(({ models }, index) => models.some((pattern) => matchesGlob(id, pattern)) ? [index] : []);
  if (matches.length > 1) throw Error(`Ambiguous swarm policy tiers for ${id}`);
  return matches[0];
}

// String-only check: the harness has no available-model catalog, so physical,
// virtual, and availability checks from the pi-subagents policy do not apply.
// Pi itself rejects unknown or virtual models at launch.
export function decide(parent: ParentIdentity | undefined, candidate: RequestedModel | undefined, providers: Providers) {
  if (!parent?.provider || !parent.id) throw Error("Swarm policy needs a parent model with a provider and id");
  if (!candidate?.model) return "unknown model";
  if (candidate.provider !== parent.provider) return "provider isolation";
  if (candidate.model === parent.id) return;
  const rule = Object.hasOwn(providers, parent.provider) && providers[parent.provider];
  if (!rule) return "inherit only";
  if (rule.allowAllModels === true) return;
  const { tiers, fallbackTier } = rule;
  const ceiling = rank(tiers, parent.id) ?? tiers.findIndex((tier) => tier.name === fallbackTier);
  const target = rank(tiers, candidate.model);
  if (target == null) return "unranked target";
  if (target > ceiling) return "capability ceiling";
}

function withThinking(decision: { provider: string; model: string }, thinking: string | undefined) {
  return isText(thinking) ? { ...decision, thinking } : decision;
}

export function createPolicy(config: PolicyConfig): SwarmPolicy {
  return ({ requested, parent }) => {
    if (!parent?.provider || !parent.id)
      return { action: "deny", reason: "Swarm policy needs a parent model with a provider and id" };
    if (!requested?.model?.trim())
      return { action: "deny", reason: "unknown model" };
    // The parent's own model is allowed as-is; the harness keeps the
    // requested thinking level.
    if (requested.provider === parent.provider && requested.model === parent.id)
      return { action: "allow" };
    const reason = decide(parent, requested, config.providers);
    if (!reason)
      return { action: "use", ...withThinking({ provider: requested.provider!, model: requested.model }, requested.thinking ?? parent.thinkingLevel) };
    // On a clamp, inherit the parent's model and its thinking level; the
    // requested thinking level is only a fallback when the parent has none.
    return { action: "use", ...withThinking({ provider: parent.provider, model: parent.id }, parent.thinkingLevel ?? requested.thinking) };
  };
}
