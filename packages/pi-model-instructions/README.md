# Pi model instructions

Install `pi install npm:@adix7/pi-model-instructions` (Pi 1.10, Node 24). Defaults to no additional instructions. Configure `~/.pi/agent/model-instructions.json` and optionally a trusted project's `.pi/model-instructions.json`:

```json
{
  "enabled": true, "defaultProfile": "minimal",
  "profiles": {
    "minimal": { "instructions": [] },
    "balanced": { "description": "Check that the change works.", "instructions": ["Verify observable behavior."] },
    "guided": { "file": "guided.md" }
  },
  "rules": [
    { "match": ["local/*"], "profile": "guided" },
    { "match": ["*/*sol*"], "profile": "balanced" }
  ]
}
```

Files resolve relative to their JSON. Project profiles replace same-name global profiles; project rules come first. First matching provider/model glob wins (`*` includes nested slashes). Matching uses Pi's selected model at run start; for a virtual router configure its virtual ID. Actual dispatched models are reported by analytics. The `model_instructions` section leaves other prompt sections untouched. Profile changes append non-prompt metadata with a short content hash. Optional Powerbar segment: `model-instructions`.

`/model-instructions list` marks the active profile and shows one short description per profile. The optional `description` is for display only: it does not enter the prompt or change the instruction hash. Without one, the list previews the first instruction line or indicates that no instructions are added.

`/model-instructions` or `stats` shows the profile, selection reason, source, version, text and approximate token count. `list`, `use <name>`, `auto`, `toggle` and `reload` control the current runtime without rewriting configuration. `/reload` resets overrides.
