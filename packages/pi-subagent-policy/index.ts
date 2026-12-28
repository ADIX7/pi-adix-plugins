import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readPolicyConfig, registerDelegationPolicy } from "./delegation-registration.ts";

export default function subagentPolicy(pi: ExtensionAPI) {
  registerDelegationPolicy(pi, readPolicyConfig());
}
