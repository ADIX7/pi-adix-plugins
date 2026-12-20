# Pi Adix Plugins

Eight independently installable Pi extensions:

| Package | Purpose |
| --- | --- |
| [`@adix7/jj-powerbar`](packages/jj-powerbar) | Jujutsu and Git status |
| [`@adix7/pi-session-continuity`](packages/pi-session-continuity) | Not-done / to-be-continued marker per session, for resuming them later |
| [`@adix7/pi-plan-custom`](packages/pi-plan-custom) | Relaxed and strict planning modes |
| [`@adix7/pi-model-instructions`](packages/pi-model-instructions) | Selected-model prompt profiles |
| [`@adix7/pi-context-management`](packages/pi-context-management) | Archiving and recall of tool results |
| [`@adix7/pi-session-analytics`](packages/pi-session-analytics) | Local session reports and ratings |
| [`@adix7/powerbar-context-extra`](packages/powerbar-context-extra) | Context usage in Powerbar |
| [`@adix7/pi-session-rename`](packages/pi-session-rename) | Session titles, choosing the model from what each configured provider reports at that moment (AGPL-3.0-only fork) |

Install with `pi install npm:<package-name>`. See each package for its setup and Powerbar segment ID. If using Powerbar, install `@juanibiapina/pi-extension-settings` first and `@juanibiapina/pi-powerbar` second, before the packages above.

## Development

Use Pi 1.10 and Node 24 for the workflow plugins. No build step: Pi loads the TypeScript entry points directly.

```sh
npm ci
npm test
node test/workflow-smoke.mjs  # installed Pi, temporary agent directory and loopback mock provider
npm pack --workspaces --dry-run
```

Use `pi install /absolute/path/to/pi-adix-plugins/packages/<directory>` to load a package from a checkout. Publish packages individually with `npm publish --workspace @adix7/<package> --access public` after testing and bumping their versions.

`node test/live-smoke.mjs` is a manual check that drives the session-rename entry point against a real
vLLM endpoint; it is not part of `npm test`, which never touches the network.
