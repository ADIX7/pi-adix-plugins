import { matchesGlob } from "node:path";

type ModelIdentity = { provider: string; id: string };
export type AvailableModel = ModelIdentity & { fullId: string; api?: string };
type Tier = { name: string; models: string[] };
type ProviderRule = { allowAllModels: true } | { allowAllModels?: false; tiers: Tier[]; fallbackTier: string };
type Providers = Record<string, ProviderRule>;

export interface PolicyConfig {
  sameProvider: true;
  onViolation: "inherit";
  providers: Providers;
  subagentsPackage?: string;
}

export interface PolicyContext {
  agent: string;
  parentModel?: Readonly<ModelIdentity>;
  candidate?: string | boolean;
  availableModels?: ReadonlyArray<Readonly<AvailableModel>>;
  resolveCandidate?: (model: string) => Readonly<AvailableModel> | undefined;
}

type Decision = { action: "inherit" } | { action: "replace"; provider: string; id: string }
  | { action: "deny"; reason: string };
export type Policy = (context: PolicyContext) => Decision;
type Clamp = { agent: string; requested: string; actual: string; reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && !!value.trim() && !value.includes("\0");

export function validatePolicy(value: unknown): PolicyConfig {
  const invalid = () => Error("Missing or invalid delegation policy configuration");
  if (!isRecord(value) || value.sameProvider !== true || value.onViolation !== "inherit" || !isRecord(value.providers)
    || (value.subagentsPackage !== undefined && !isText(value.subagentsPackage))) throw invalid();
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
  if (matches.length > 1) throw Error(`Ambiguous delegation tiers for ${id}`);
  return matches[0];
}

function physical(model: Readonly<AvailableModel> | undefined): model is Readonly<AvailableModel> {
  return !!(model?.provider && model.id && model.api && model.api !== "pi-virtual"
    && model.fullId === `${model.provider}/${model.id}`);
}

// Compare canonical registry identities, not fuzzy selectors or response aliases.
export function decide(parent: Readonly<AvailableModel> | undefined, candidate: Readonly<AvailableModel> | undefined, providers: Providers) {
  if (!physical(parent)) throw Error("Delegation needs an available physical parent model");
  if (!candidate) return "unknown model";
  if (candidate.provider !== parent.provider) return "provider isolation";
  if (candidate.api === "pi-virtual") return "virtual target";
  if (!physical(candidate)) return "unknown model";
  if (candidate.id === parent.id) return;
  const rule = Object.hasOwn(providers, parent.provider) && providers[parent.provider];
  if (!rule) return "inherit only";
  if (rule.allowAllModels === true) return;
  const { tiers, fallbackTier } = rule;
  const ceiling = rank(tiers, parent.id) ?? tiers.findIndex((tier) => tier.name === fallbackTier);
  const target = rank(tiers, candidate.id);
  if (target == null) return "unranked target";
  if (target > ceiling) return "capability ceiling";
}

// A catalog-only API can safely verify exact identities without guessing a provider
// preference or copying the launcher's fuzzy resolution rules.
function resolveExactModel(request: string, catalog: ReadonlyArray<Readonly<AvailableModel>>) {
  const exact = (value: string) => {
    const qualified = catalog.find((model) => model.fullId === value);
    if (qualified) return qualified;
    const bare = catalog.filter((model) => model.id === value);
    return bare.length === 1 ? bare[0] : undefined;
  };
  const whole = exact(request);
  if (whole) return whole;
  const base = request.replace(/:(?:off|minimal|low|medium|high|xhigh|max)$/u, "");
  return base !== request ? exact(base) : undefined;
}

export function createPolicy(config: PolicyConfig, notifyClamp: (event: Clamp) => void): Policy {
  return ({ agent, parentModel, candidate, availableModels, resolveCandidate }) => {
    const parent = availableModels?.find((model) => model.provider === parentModel?.provider && model.id === parentModel?.id);
    if (!availableModels) return { action: "deny", reason: "The installed subagent policy API cannot verify model selections" };
    if (!physical(parent)) return { action: "deny", reason: "Delegation needs an available physical parent model" };
    const raw = typeof candidate === "string" ? candidate.trim() : "";
    if (!raw || raw === "inherit") return { action: "inherit" };
    const target = resolveCandidate ? resolveCandidate(raw) : resolveExactModel(raw, availableModels);
    const reason = decide(parent, target, config.providers);
    if (!reason && target) {
      // A checked rewrite also asks the launcher to verify thinking suffixes and enforced native scopes.
      return { action: "replace", provider: target.provider, id: target.id };
    }
    notifyClamp({ agent, requested: target?.fullId ?? "unknown", actual: parent.fullId, reason: reason ?? "unknown model" });
    return { action: "inherit" };
  };
}
