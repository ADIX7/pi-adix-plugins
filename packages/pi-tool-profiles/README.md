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

- Without a nonstandard launch setting or nonstandard rule, no extra discovery tool or `/tool-profile` command is registered. In a trial session, use `/tool-profile` to inspect, `/tool-profile standard` to return to the normal declarations, or `/tool-profile lean` and `/tool-profile shell-first` to switch while idle. Restart with `PI_TOOL_PROFILE=standard` to opt out entirely. Environment variables can be inherited by child processes.
- `lean`: initially hide eligible grep/find/ls, MCP gateway and proxies, subagent, intercom and marketplace declarations. `shell-first`: also hide other optional direct/model-only declarations. Both keep bash, read, edit/write when allowed, context_manage, tool_search, codemode, questionnaire, contact_supervisor, and tools with prompt guidelines. Pin additional required names with `PI_TOOL_PROFILE_KEEP=foo,bar`. The profiles can be identical on a small tool set. Neither is permission to use the shell instead of required file tools.
- `profile_search` is a model-only tool. An empty query lists names; an exact name or words in a description reveal up to five matches for the next request. Example: `{"query":"ls"}`. Use Pi's own `tool_search` for natively deferred capabilities. Profiles never register missing capabilities or activate disabled tools. If an allowlist or strict plan mode excludes `profile_search`, Pi uses its permitted standard surface. Do not widen a restricted tool list to run a trial.
- The extension uses `prepareLoadout.hiddenDeclarations`, **not an access control boundary**. Hidden declarations remain executable and in the stored transcript. Other extensions' restrictions still apply. Freshly revealed declarations remain visible across prompts until changing profile/model, navigating branches or resuming. Only the user's profile choice is saved on the branch. Resume with the launch opt-in to honor it. Changing declarations can invalidate prompt caches.
- With the companion session analytics checkout, `/analytics harness loadout=lean` shows the actual policy and hashes the declarations after this profile's filter. Other extensions' later projections or provider transformations can still differ. Without this extension, the analytics environment label remains available. Never load both installed and checkout copies of a package.

## Offline checks

Run `npm test` and `node test/workflow-smoke.mjs` with Pi 1.11 on PATH. The latter uses an isolated temporary agent directory, a loopback fixture provider and explicit tools. It compares serialized tool arrays, verifies discovery followed by a real directory listing, resumes via `--continue`, and checks plan restrictions. Character savings in this fixture do not predict billing or task success. If few tools qualify, the extra search declaration can cost more than it saves.
