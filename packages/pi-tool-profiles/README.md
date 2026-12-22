# Pi tool profiles

Opt-in experiment for Pi 1.11 and Node 24. From the workspace root, with this extension not already installed:

```sh
PI_TOOL_PROFILE=lean pi -e ./packages/pi-tool-profiles
```

`/harness` is always available when this package is loaded. It shows the selected model (not a virtual router's eventual dispatch), effective thinking level against Pi's native defaults, instructions, tool profile, context policy, meter and automatic compaction. Missing companion extensions show `unknown`. Pi may clamp explicit thinking levels or restore a prior level on resume; matching a default does not prove how that level was chosen.

Optional `~/.pi/agent/tool-profiles.json` (reload after editing):

```json
{"rules":[{"match":["example-provider/vendor/*"],"profile":"lean"}]}
```

First matching provider/model pattern wins, including nested IDs. Unmatched models use standard. Priority: branch manual choice > launch environment > model rule > standard. `/tool-profile auto` clears a manual choice. A nonempty `PI_TOOL_PROFILE` bypasses the rules file. Explicit `standard` or invalid environment settings disable the trial entirely.

- Without a nonstandard launch setting or nonstandard rule, no extra discovery tool or `/tool-profile` command is registered. In a trial session, use `/tool-profile` to inspect, `/tool-profile standard` to return to the normal declarations, or `/tool-profile lean` and `/tool-profile shell-first` to switch while idle. Restart with `PI_TOOL_PROFILE=standard` to disable general tool filtering; delegation settings are independent. Environment variables can be inherited by child processes.
- `lean`: initially hide eligible grep/find/ls, MCP gateway and proxies, subagent, intercom and marketplace declarations. `shell-first`: also hide other optional direct/model-only declarations. Both keep bash, read, edit/write when allowed, context_manage, tool_search, codemode, questionnaire, contact_supervisor, and tools with prompt guidelines. Pin additional required names with `PI_TOOL_PROFILE_KEEP=foo,bar`. The profiles can be identical on a small tool set. Neither is permission to use the shell instead of required file tools.
- `profile_search` is a model-only tool. An empty query lists names; an exact name or words in a description reveal up to five matches for the next request. Example: `{"query":"ls"}`. Use Pi's own `tool_search` for natively deferred capabilities. Profiles never register missing capabilities or activate disabled tools. If an allowlist or strict plan mode excludes `profile_search`, Pi uses its permitted standard surface. Do not widen a restricted tool list to run a trial.
- The extension uses `prepareLoadout.hiddenDeclarations`, **not an access control boundary**. Hidden declarations remain executable and in the stored transcript. Other extensions' restrictions still apply. Freshly revealed declarations remain visible across prompts until changing profile/model, navigating branches or resuming. Only the user's profile choice is saved on the branch. Resume with the launch opt-in to honor it. Changing declarations can invalidate prompt caches.
- With the companion session analytics checkout, `/analytics harness loadout=lean` shows the actual policy and hashes the declarations after this profile's filter. Other extensions' later projections or provider transformations can still differ. Without this extension, the analytics environment label remains available. Never load both installed and checkout copies of a package.

## Optional delegation experiment

Add either or both settings to `~/.pi/agent/tool-profiles.json`. Start a fresh session for the initial visibility trial. Omit the block to keep existing behavior.

```json
{"delegation":{"visibility":"progressive","guidance":"aware"}}
```

- `guidance: "aware"` prepends one capability sentence to the upstream `subagent` description. `original` leaves it alone. No added system instructions or automatic launches.
- `visibility: "progressive"` keeps launch and agent discovery available; defers six management tools until the first launch attempt, child lifecycle signal or supervisor request. They stay revealed. Use `profile_search` for `subagent_workflow` or earlier access. Resumes, forks and reloads conservatively expose controls. With codemode or no launch tool, defer to the host. `standard` explicitly exempts subagent tools from lean filtering; omitting the setting leaves the base policy unchanged.
- These options are independent of `PI_TOOL_PROFILE`. If the host excludes `profile_search`, the projection is inactive. `/harness` shows the policy. Existing permissions, pinned tools, native deferred tools, agent definitions and intercom behavior are not modified.

For matched trials, keep the other settings fixed. Compare original/standard, original/progressive and aware/progressive under distinct `PI_ANALYTICS_EXPERIMENT` tags. Avoid mentioning delegation in spontaneous-use tasks. Compare verified outcomes and elapsed time, not just launch counts.

## Optional child model policy

With a compatible `@adix7/pi-subagents` fork loaded, set `delegation.policy` in `tool-profiles.json` (under Pi's agent directory) and reload. The policy works independently of profile visibility and guidance; it does not change prompts or tool declarations.

```json
{
  "delegation": {
    "policy": {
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

- Provider names are exact. Tier patterns are Node path globs matched against the canonical provider-local model ID. List tiers from lowest to highest, use disjoint patterns, and name an existing tier in `fallbackTier`. An unranked parent uses that fallback; an unranked target is not eligible unless it is the parent itself. Providers omitted from the table inherit only. `allowAllModels` permits any available physical model within that provider, not a virtual model or another provider.
- Use canonical `provider/model` IDs (or unique exact bare model IDs). Unresolved selectors and requests outside the policy inherit the immediate parent's exact model. A parent without a verifiable available physical model cannot delegate. Explicit, configured, and retained selections are checked for new launches. Native thinking suffix and enforced model scope checks still apply; an incompatible scope or ambiguous model/suffix can refuse a launch instead of clamping it.
- The required policy-only extension repeats this check in local foreground and background children that can themselves delegate. External runners and remote machines are not supported with the policy registered. A clamp emits `adix:delegation-clamp` with `agent`, canonical `requested` (or `unknown`), canonical `actual`, and `reason`. Preflight can evaluate the policy as well, so the event is not proof of a launch. `/harness` shows registration status.
- No subagents dependency is needed when the policy is omitted. By default the optional APIs resolve from the sibling npm installation, including Pi's agent npm directory when profiles is loaded from source. For an independently loaded checkout, set `delegation.policy.subagentsPackage` to the checkout/package directory (absolute or relative to the agent directory); it must export the same fork APIs. A configured policy that cannot register reports a startup error and blocks the native delegation tools rather than silently permitting them. After changing config or the fork, reload the parent and start new children.

## Offline checks

Run `npm test` and `node test/workflow-smoke.mjs` with Pi 1.11 on PATH. The latter uses an isolated temporary agent directory, a loopback fixture provider and explicit tools. It compares serialized tool arrays, verifies discovery followed by a real directory listing, resumes via `--continue`, and checks plan restrictions. Character savings in this fixture do not predict billing or task success. If few tools qualify, the extra search declaration can cost more than it saves.
