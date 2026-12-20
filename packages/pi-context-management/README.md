# Pi context management

Install `pi install npm:@adix7/pi-context-management` (Pi 1.10, Node 24). No secondary model, transcript copy or compaction override. Avoid running multiple context editors together.

`/context-management` shows mode, reduced entries and estimated active savings. Add `off`, `observe` (default, meter only), `review` (approve each batch, denied without UI), `autonomous`, or `auto` (resume configured modes). Changes take effect on the next prompt. Off stops new edits, not existing edits.

Optional `~/.pi/agent/context-management.json` (first matching selected provider/model; `*` includes `/`):

```json
{
  "default": { "mode": "observe", "meter": true },
  "rules": [{ "match": ["local/*"], "mode": "review" }]
}
```

The model sees a small usage estimate, cache-read share and elapsed time after completed tool batches. Meter metadata is replayed on the last result, not sent as a separate prompt. `meter: false` hides it. Model rules match the virtual selection for routers, not an unknown future dispatch.

In review/autonomous mode the model can call `context_manage`: `inspect` lists largest results, `archive`/`restore` take `ids`, `shorten` takes `entries` of `{id,summary}`, `recall` takes an `id` and optional character `offset` and `limit`. Only completed plain text results in the retained active branch are eligible; user prompts, instructions, editing tools, management receipts and images aren't targets. Text in tool output, including file reads, can be compressed. Restore original evidence before relying on an uncertain summary. Edits apply at successful turn boundaries, not during execution. They affect future input only, not recorded history, past charges or files. Editing an early result can lose prefix-cache hits. Use `/tree` to return before an edit; native compaction can move evidence beyond this tool's restore boundary.
