# Pi subagent policy

Optional model policy for subagent delegation. With a compatible `@adix7/pi-subagents` fork loaded, set `~/.pi/agent/pi-subagent-policy.json` (under Pi's agent directory) and reload. The file contains the policy object directly. No config means no registration and no behavior change.

```json
{
  "sameProvider": true,
  "onViolation": "inherit",
  "providers": {
    "example-provider": {
      "fallbackTier": "standard",
      "tiers": [
        {"name": "small", "models": ["luna-*", "haiku-*"]},
        {"name": "standard", "models": ["sol-*", "sonnet-*"]},
        {"name": "large", "models": ["astra-*", "fable-*"]}
      ]
    },
    "grace": {"allowAllModels": true}
  }
}
```

- Provider names are exact. Tier patterns are Node path globs matched against the canonical provider-local model ID. List tiers from lowest to highest, use disjoint patterns, and name an existing tier in `fallbackTier`. An unranked parent uses that fallback; an unranked target is not eligible unless it is the parent itself. Providers omitted from the table inherit only. `allowAllModels` permits any available physical model within that provider, not a virtual model or another provider.
- Use canonical `provider/model` IDs (or unique exact bare model IDs). Unresolved selectors and requests outside the policy inherit the immediate parent's exact model. A parent without a verifiable available physical model cannot delegate. Explicit, configured, and retained selections are checked for new launches. Native thinking suffix and enforced model scope checks still apply; an incompatible scope or ambiguous model/suffix can refuse a launch instead of clamping it.
- The required policy-only extension repeats this check in local foreground and background children that can themselves delegate. External runners and remote machines are not supported with the policy registered. A clamp emits `adix:delegation-clamp` with `agent`, canonical `requested` (or `unknown`), canonical `actual`, and `reason`. Preflight can evaluate the policy as well, so the event is not proof of a launch.
- No subagents dependency is needed when the policy is omitted. By default the optional APIs resolve from the sibling npm installation, including Pi's agent npm directory when this package is loaded from source. For an independently loaded checkout, set `subagentsPackage` to the checkout/package directory (absolute or relative to the agent directory); it must export the same fork APIs. A configured policy that cannot register reports a startup error and blocks the native delegation tools rather than silently permitting them. After changing config or the fork, reload the parent and start new children.

## Offline checks

Run `node --test test/delegation-policy.test.mjs` from the workspace root. `test/delegation-smoke.mjs` additionally needs the real pi-subagents fork, a `pi` binary and the loopback fixture; set `PI_POLICY_PACKAGES` when the fork is not installed under the agent npm directory.
