import { createPolicy, validatePolicy } from "./swarm-policy.ts";

export { createPolicy, decide, validatePolicy } from "./swarm-policy.ts";
export type {
  ModelSource,
  ParentIdentity,
  PolicyConfig,
  RequestedModel,
  SwarmPolicy,
  SwarmPolicyDecision,
  SwarmPolicyRequest,
} from "./swarm-policy.ts";

// Factory for pi-messenger-swarm's pi-swarm-policy.json pointer: the harness
// calls this with `policy.options` and applies the returned function to
// every spawn. This is not a Pi extension; nothing registers it in a session.
export default function swarmPolicy(options: unknown) {
  return createPolicy(validatePolicy(options));
}
