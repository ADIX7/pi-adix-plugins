# Pi Plan Custom

```sh
pi install npm:@adix7/pi-plan-custom
```

- `/plan` toggles relaxed planning mode; `/plan-strict` toggles the planning tool allowlist.
- Start Pi in either mode with `--plan` or `--plan-strict`.
- Install `npm:@juanibiapina/pi-extension-settings` before this package to configure a shortcut via `/extension-settings` → Plan.
- Optional: install `npm:@juanibiapina/pi-powerbar` before this package and enable the `plan-mode` segment.

Pi 1.10: toggles persist immediately as branch-local `plan-tools` metadata. Legacy hidden messages are recognized on resume. A dedicated `plan_mode` system section treats imperative changes and approvals as plan inputs until you explicitly toggle out. Unavailable edit/write calls receive corrective feedback in model context, not a rewritten session log. Strict mode retains read, bash, grep, find, ls and questionnaire when available.

## Optional model reminders

In `/extension-settings` → Plan or `~/.pi/agent/settings-extensions.json` (project override: `.pi/settings-extensions.json`), configure and then `/reload`:

```json
{
  "plan": {
    "reminderModels": "grace/*, !grace/*opus*, */*qwen*",
    "reminderInterval": "10"
  }
}
```

Patterns match the full `provider/modelId` case-insensitively. `*` matches any text within the provider or model, including slashes inside model IDs. `!` excludes; the last matching rule wins. Empty (default) or unmatched means no reminders. The UI uses strings; a JSON array of patterns and numeric interval also work in the file.

Matching models get a request-only system reminder when planning begins, on new planning prompts and every 10 completed assistant turns while planning (not per tool call). Set `0` for events only. Leaving planning sends one execution reminder. Switching models, restoring a branch or compacting context refreshes the current mode only on branches with plan history. Simultaneous triggers produce one reminder on the next request.

Plan mode is not a sandbox. Bash remains available; the read-only shell restriction is an instruction to the model, not an OS-level restriction.
