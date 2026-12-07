# Pi Session Rename (ADIX7 fork)

Titles the main interactive Pi session from the first submitted prompt, and mirrors the name to the
Herdr tab when present. The interesting difference from the upstream package is **how the title model
is picked**: you configure providers, and the extension asks each provider which models it serves
*right now* and selects from that list. A vLLM endpoint that swaps its checkpoint between runs needs no
config edit.

Based on [`@saifymatteo/pi-session-rename`](https://github.com/saifymatteo/pi-extensions/tree/main/packages/pi-session-rename)
0.4.0 (AGPL-3.0-only, see [NOTICE.md](./NOTICE.md) and [LICENSE](./LICENSE)).

```sh
pi install /home/adam/Workshop/pi-adix-plugins/packages/pi-session-rename   # from a checkout
pi install npm:@adix7/pi-session-rename                                     # once published
```

Load only one copy of this extension: remove any `@saifymatteo/pi-session-rename` install first, or
commands and hooks run twice.

## Commands and shortcuts

Submit a real prompt (including `/skill:name args`) in a main TUI session to trigger generation.

- `/session-rename now`: title the session from the latest prompt. Replaces a manual name and gives
  naming back to the extension.
- `/session-rename models`: re-run discovery for every configured entry and print, per entry, the
  chosen model, how it was discovered (`registry` or `http`), the matched rule, and the full list the
  provider reported. Also shows why an entry was skipped.
- `/session-rename settings`: edit `trigger`, `timeoutSeconds`, `modelDiscoveryTtlSeconds` and
  `discoveryTimeoutSeconds` in the global file.

With `trigger: "first"` (default), an existing title or a manual name stops further requests. With
`trigger: "latest"`, every prompt asks the model whether the topic changed and retitles if so (one
request per prompt); a manual name still stops it.

## Settings and storage

Reads `<agent-dir>/extensions/session-rename.json` on each request, where `<agent-dir>` is
`PI_CODING_AGENT_DIR` or `~/.pi/agent`. A missing file is created once with only the `$schema` line.

```jsonc
{
  "$schema": "https://raw.githubusercontent.com/ADIX7/pi-adix-plugins/main/packages/pi-session-rename/schemas/session-rename.schema.json",

  // Ordered try-list. One request per entry; a failed reply moves to the next entry.
  "titleModels": [
    "grace",                                                          // bare provider: model discovered live
    { "provider": "myrouter", "id": "some/model:free",
      "baseUrl": "https://router.example/v1", "thinking": "off" },    // direct OpenAI-compatible call
    { "provider": "github-copilot", "id": "gpt-5-mini", "thinking": "low" }
  ],

  // How to pick among the models a provider reports, per provider. First matching rule wins:
  // exact id, then a trailing-* prefix, then "*" for anything.
  "providerModelOrder": {
    "grace": [
      { "id": "Qwen/Qwen-4-35B-A3B", "thinking": "medium" },
      { "id": "Qwen/*", "thinking": "off" },
      { "id": "*", "thinking": "off" }
    ]
  },

  "trigger": "first",
  "timeoutSeconds": 20,
  "modelDiscoveryTtlSeconds": 300,
  "discoveryTimeoutSeconds": 5
}
```

### `titleModels`

Each entry produces at most one request, in order, until one returns a usable title.

| form | meaning |
| --- | --- |
| `"grace"` or `{ "provider": "grace" }` | provider-only: ask the provider what it serves, then select with `providerModelOrder` |
| `"grace:*"`, `{ "provider": "grace", "id": "*" }` | same |
| `"provider/model-id"`, `{ "provider": "p", "id": "model-id" }` | that exact model, through Pi's model registry (needs credentials) |
| `{ "provider": "p", "id": "m", "baseUrl": "https://…/v1" }` | call that OpenAI Chat Completions endpoint directly, keyless or with the provider's `auth.json` key (`key`, else `access`); the model list comes from `GET {baseUrl}/models` |

`thinking` is `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. On a direct `baseUrl` call it
is sent as `reasoning_effort` (capped at `high`). With thinking on, a request may use up to 4,096 output
tokens so reasoning models have room to finish; with `off` the cap is 1,024, because always-thinking
checkpoints (Qwen3-style) spend a couple of hundred tokens on a one-line title regardless of what was
asked. A reply cut off mid-JSON still donates its title when the session has no generated title yet,
otherwise the next entry is tried.

### Discovery and selection

For a provider-only entry, in order, cached per provider for `modelDiscoveryTtlSeconds` under a
`discoveryTimeoutSeconds` deadline:

1. `ctx.modelRegistry.getAll()` filtered to that provider — Pi's live catalog, which also covers
   providers another extension registered (for example `@adix7/pi-vllm-model-fetcher`).
2. `ctx.modelRegistry.refresh({ providers: [name], force: true, allowNetwork: true })`, then re-list —
   this is what notices a vLLM server loaded a new model.
3. `GET {baseUrl}/models`, using the entry's `baseUrl` or the registered provider's own.

If Pi considers the model unusable because the provider has no credentials (a keyless local vLLM endpoint
registered by another extension), the entry is retried over that provider's OpenAI-compatible API instead
of being dropped.

Selection is then `selectModel(served, providerModelOrder[provider])`: the first rule that matches any
reported model wins (exact, then `prefix*`, then `*`) and may set `thinking`. **If no rule matches, the
provider's first reported model is used and one warning lists what it reported**, so a checkpoint rename
surfaces in the UI instead of silently titling from the prompt. Discovery failures never guess: the
entry is skipped, the reason is reported once per session (and by `/session-rename models`), and the
next entry is asked. If the chosen model turns out to be gone (model-not-found), the cache is dropped,
the provider is asked again, and the next untried model is selected. Any other failure moves on to the
next `titleModels` entry.

When every entry fails, one warning appears and, if the session has no title yet, the prompt itself
becomes the title.

### Legacy keys

`model` + `fallbackModels`/`fallbacks`, `"provider/model-id"` strings, a flat `providerModels` array
(`[{ "provider", "id", "thinking"? }]`), and a top-level `thinking` default still load.

## Privacy and operations

Sends up to 4,000 prompt characters and the current generated title to the configured provider using Pi
credentials, plus `GET {baseUrl}/models` for discovery; never assistant/tool output. Each model request
has a `timeoutSeconds` deadline (default 60) and may incur cost. Writes session name/ownership entries,
watches the session file, and may invoke the external `herdr` executable to rename/restore tabs.
Recovery state (`~/.pi/herdr-tab-state.json`) contains original tab labels; the path is fixed even with
a custom agent directory, so unset `HERDR_ENV`/`HERDR_TAB_ID` when testing.

## Compatibility

Node.js >=24 for development checks; run extensions through Pi's TypeScript loader. Host packages are
wildcard peers, not bundled copies. Only main `tui` sessions run; `PI_ORCHESTRATOR_CHILD=1`,
`PI_SUBAGENT=1` and `PI_CHILD=1` disable the factory. Entries without a `baseUrl` need Pi's model
registry and credentials. Herdr support is optional and requires its CLI.

## Development

```sh
npm test                                  # from the pi-adix-plugins repo root
node test/live-smoke.mjs                    # manual: drives the entry point against a real vLLM endpoint
```

Tests load the TypeScript entry point through jiti and drive it with a fake Pi: no network, no writes
outside a temporary agent directory.
