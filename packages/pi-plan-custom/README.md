# Pi Plan Custom

```sh
pi install npm:@adix7/pi-plan-custom
```

- `/plan` toggles relaxed planning mode; `/plan-strict` toggles the planning tool allowlist.
- Start Pi in either mode with `--plan` or `--plan-strict`.
- Install `npm:@juanibiapina/pi-extension-settings` before this package to configure a shortcut via `/extension-settings` → Plan.
- Optional: install `npm:@juanibiapina/pi-powerbar` before this package and enable the `plan-mode` segment.

Pi 1.10: toggles persist immediately as branch-local `plan-tools` metadata. Legacy hidden messages are recognized on resume. A dedicated `plan_mode` system section treats imperative changes and approvals as plan inputs until you explicitly toggle out. Unavailable edit/write calls receive corrective feedback in model context, not a rewritten session log. Strict mode retains read, bash, grep, find, ls and questionnaire when available.

Plan mode is not a sandbox. Bash remains available; the read-only shell restriction is an instruction to the model, not an OS-level restriction.
