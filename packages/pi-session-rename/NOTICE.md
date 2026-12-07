# Notice

Fork of [`@saifymatteo/pi-session-rename`](https://github.com/saifymatteo/pi-extensions/tree/main/packages/pi-session-rename) 0.4.0.

**License:** AGPL-3.0-only — see [LICENSE](./LICENSE); copyright © 2026 saifymatteo.

**Changes in this fork:** `titleModels` accepts a bare provider, the model is selected from the
models that provider reports at use time (Pi registry, forced registry refresh, then
`GET {baseUrl}/models`), and `providerModelOrder` ranks that live list. See [README](./README.md).
