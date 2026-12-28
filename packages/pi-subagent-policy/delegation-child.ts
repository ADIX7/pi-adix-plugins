import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readPolicyConfig, registerDelegationPolicy } from "./delegation-registration.ts";

// Required by the launcher; never load the parent's tool declarations or commands here.
export default function delegationChild(pi: ExtensionAPI) {
  registerDelegationPolicy(pi, readPolicyConfig(), true);
}
