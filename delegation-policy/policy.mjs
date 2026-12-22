import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, matchesGlob } from 'node:path';

function settings() {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  const policy = JSON.parse(readFileSync(join(dir, 'tool-profiles.json'), 'utf8')).delegation?.policy;
  if (policy?.sameProvider !== true || policy.onViolation !== 'inherit' || !policy.providers)
    throw Error('Missing or invalid delegation policy; cannot authorize child model');
  return policy.providers;
}

function rank(tiers, id) {
  const matches = tiers.flatMap(({ models }, index) =>
    models.some(pattern => matchesGlob(id, pattern)) ? [index] : []);
  if (matches.length > 1) throw Error(`Ambiguous delegation tiers for ${id}`);
  return matches[0];
}

// Compare canonical registry identities, not fuzzy selectors or response aliases.
export function decide(parent, candidate, providers) {
  if (!parent?.provider || !parent.id || parent.api === 'pi-virtual')
    throw Error('Delegation needs a verifiable physical parent model');
  if (!candidate) return 'unknown model';
  if (candidate.provider !== parent.provider) return 'provider isolation';
  if (candidate.api === 'pi-virtual') return 'virtual target';
  if (candidate.id === parent.id) return;
  const rule = Object.hasOwn(providers, parent.provider) && providers[parent.provider];
  if (!rule) return 'inherit only';
  if (rule.allowAllModels === true) return;
  const { tiers, fallbackTier } = rule;
  const ceiling = rank(tiers, parent.id) ?? tiers.findIndex(t => t.name === fallbackTier);
  const target = rank(tiers, candidate.id);
  if (target == null) return 'unranked target';
  if (target > ceiling) return 'capability ceiling';
}

export function clamp(request, parent, catalog, resolve, split, scope) {
  const current = catalog?.find(m => m.provider === parent?.provider && m.id === parent?.id);
  if (!current || !current.api || current.api === 'pi-virtual' || current.fullId !== `${current.provider}/${current.id}`)
    throw Error('Delegation needs an available physical parent model');
  const providers = settings();
  const raw = typeof request === 'string' ? request.trim() : '';
  if (!raw || raw === 'inherit') return current.fullId;
  const canonical = resolve(raw);
  const exact = catalog.find(m => m.fullId === canonical);
  const { baseModel, thinkingSuffix } = split(canonical ?? raw);
  const candidate = exact ?? (canonical && catalog.find(m => m.fullId === baseModel));
  const reason = decide(current, candidate, providers);
  if (!reason) return canonical;
  const safe = candidate?.fullId ?? 'unknown';
  scope?.notifyClamp?.({ requested: safe, actual: current.fullId, reason });
  return current.fullId + (exact ? '' : thinkingSuffix);
}
