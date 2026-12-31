# Pi swarm policy

Optional tiered model policy for [pi-messenger-swarm](https://github.com/ADIX7/pi-messenger-swarm) spawns. This is a policy module, not a Pi extension: pi-messenger-swarm loads it through `~/.pi/agent/pi-swarm-policy.json` (under Pi's agent directory) and applies it to every spawn, including nested spawns, before `pi` is launched.

```json
{
  "policy": {
    "module": "/home/adam/Workshop/pi-adix-plugins/packages/pi-swarm-policy/index.ts",
    "export": "default",
    "options": {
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
  }
}
```

Use the absolute path of the installed package's `index.ts`, or a path relative to the agent directory such as `"./npm/node_modules/@adix7/pi-swarm-policy/index.ts"` after installing it under the agent npm directory. No `pi-swarm-policy.json` means no policy and no behavior change. An invalid policy (or one whose options fail validation) fails the spawn visibly instead of silently permitting it.

- Provider names are exact. Tier patterns are Node path globs matched against the provider-local model ID. List tiers from lowest to highest, use disjoint patterns, and name an existing tier in `fallbackTier`. An unranked parent uses that fallback; an unranked target is not eligible unless it is the parent itself. Providers omitted from the table inherit only. `allowAllModels` permits any model within that provider.
- The harness has no available-model catalog, so this policy checks provider/model strings only — it cannot verify that a model is physical or available, or rule out virtual models. Pi itself rejects unknown models at launch. A bare model with no provider, or a parent without a provider, cannot be proven to be the same provider and is clamped (or denied when the parent itself is unusable).
- On a violation, the spawn inherits the parent's exact model **and** the parent's `thinkingLevel` (falling back to the requested thinking level only when the parent has none recorded). An allowed model keeps the requested thinking level.
- CLI `--model`/`--provider`/`--thinking`, agent-file frontmatter, and parent inheritance are all checked after the harness resolves them. A clamp is visible on the spawned-agent record as `requestedModel` differing from `effectiveModel`; there is no clamp event (the harness has no event bus).

## Offline checks

Run `node --test test/swarm-policy.test.mjs` from the workspace root.
