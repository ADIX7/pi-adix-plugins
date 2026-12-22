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

## Cache-aware inspection

`{"action":"inspect"}` lists retained results by size. Position is the estimated token offset from the start of the retained projection as a percentage. The suffix includes the target and all later messages, including protected content. The header reports savings already in effect and the latest assistant's input cache-read share, or `unknown` without usable counters.

Preview a candidate batch without queuing edits or requesting approval. Substitute result IDs from the listing:

```json
{"action":"inspect","preview":"archive","ids":["1234abcd","5678abcd"]}
{"action":"inspect","preview":"shorten","entries":[{"id":"1234abcd","summary":"Tests passed"}]}
{"action":"inspect","preview":"restore","ids":["1234abcd"]}
```

A preview validates the same targets and accounts for the replacement marker and summary. Savings are relative to current text (~4 characters/token); restoration adds tokens. Pi's message estimates split the projection at the earliest target **once**, regardless of order or overlapping suffixes. Assuming prefix caching, the estimated share of the previous input before that point is scaled to reported input tokens and subtracted from prior cache reads, floored at zero. The result is prior hits potentially at risk, not all future reuse or a bill. Tokenization, provider transformations, cache writes, expiry and block boundaries can change the result. If savings are small compared with the affected suffix, leaving context alone may be preferable. Nothing runs automatically.

Review prompts include the same estimate. At the successful turn boundary, applied batches share one non-prompt `context-cache-estimate` receipt when counters are available. Use the companion `/analytics context` to compare with subsequent measurements.
