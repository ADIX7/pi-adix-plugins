# Changelog

## 0.1.0 - 2026-12-07

Initial ADIX7 release, forked from `@saifymatteo/pi-session-rename` 0.4.0 (AGPL-3.0-only).

- Titles are generated from the conversation, not just a prompt: every request sees the user message and
  the assistant reply to it, so a terse "does this work?" titles meaningfully. Thinking blocks and tool
  output are never sent.
- The automatic request waits for the reply (`agent_end`) instead of firing at submit; a typed prompt only
  labels the tab meanwhile. `trigger: "first"` titles once after the first reply, `trigger: "latest"` asks
  after every reply.
- Manual retitle sources: `/session-rename now` (latest agent response, falling back to that reply),
  `/session-rename last` (last user prompt) and `/session-rename first` (first user message).
- A long reply is clipped to its head and its tail rather than its first 4,000 characters.
- A line spins `⠹ title · <provider>/<model>` above the editor while a title request is in flight — an
  idle session has no working indicator, so the request used to look like nothing was happening — and
  clears when the title lands, when the chain fails, or when a newer request takes the line over. It is a
  widget rather than a footer status so it survives a footer replacement such as powerbar.
- `titleModels` replaces `model`/`fallbackModels` and accepts a **bare provider** (`"grace"`,
  `{ "provider": "grace" }`, `"grace:*"`): the extension asks that provider which models it serves at
  that moment and selects one, instead of requiring a model id in the config.
- New `providerModelOrder` ranks what a provider reports — exact id, `prefix*`, then `*` — and can set
  `thinking` per rule. With no matching rule the provider's first reported model is used and one warning
  lists the reported models.
- Discovery order is Pi's registry, then a forced registry refresh (`refresh({ force: true,
  allowNetwork: true })`) so a swapped vLLM checkpoint is picked up, then `GET {baseUrl}/models`. Cached
  per provider and route (`modelDiscoveryTtlSeconds`, `discoveryTimeoutSeconds`); a model that is no
  longer served refreshes the list once. Discovery never guesses a model name, and a provider Pi holds no
  credentials for is retried over its own OpenAI-compatible API rather than dropped.
- New `/session-rename models` prints the chosen model, its discovery route, the matched rule and the
  provider's reported list per entry.
- A provider that cannot be asked is reported once per session instead of being silently ignored, and a
  model id in a diagnostic is no longer masked as if it were a secret.
- `off` gets a 1,024 token budget (upstream used 128) and a reply cut off mid-JSON still donates its
  title, so always-thinking checkpoints (Qwen3-style) that reason about a one-line title can finish.
- `/session-rename settings` gained `modelDiscoveryTtlSeconds` and `discoveryTimeoutSeconds`.
- Upstream behaviour kept: `trigger`, `timeoutSeconds`, per-entry fall-through, source-as-title
  fallback, manual-name precedence, fork prefixes, Herdr tab mirroring, and the legacy
  `model`/`fallbackModels`/`fallbacks`/`provider/model-id`/`providerModels`/top-level `thinking` shapes.
