# Pi context management

Install `pi install npm:@adix7/pi-context-management` (Pi 1.10, Node 24). No secondary model, transcript copy or compaction prompt override; compaction uses Pi's native summarizer. Avoid running multiple context editors together.

`/context-management` shows mode, preset, reduced entries and estimated active savings. Add `off`, `observe` (default, meter only), `review` (approve each batch, denied without UI), `autonomous`, or `auto` (resume configured modes). Select a reminder preset with `preset <name>`; `preset auto` clears the override and returns to the tier table. Changes take effect on the next prompt. Off stops new edits and reminders, not existing edits.

Optional `~/.pi/agent/context-management.json` (first matching selected provider/model; `*` includes `/`):

```json
{
  "default": { "mode": "observe", "meter": true },
  "rules": [{ "match": ["local/*"], "mode": "review" }],
  "compactionLimit": [
    { "context_limit": 128000, "reminders": { "notice": 60000, "warning": 80000, "force": 105000 } },
    { "context_limit": 262144, "reminders": { "notice": 0.5, "warning": 0.7, "force": 0.9 } }
  ],
  "presets": [
    { "name": "small_context", "reminders": { "notice": 60000, "warning": 80000, "force": 105000 } }
  ]
}
```

Reminder values are shares when `0 < value <= 1` and absolute tokens otherwise; each set must be ordered notice ≤ warning ≤ force. Tiers are keyed by context window: the smallest `context_limit` at or above the active window wins, falling back to the largest tier. A selected preset replaces the table until `preset auto`.

## Run statistics

Interactive Pi shows a dim, persistent summary after each settled run, including answers without tool calls, aborts and failures. It is a custom entry, never a model message. It remains visible even with context management off or `meter: false`. Print, JSON and RPC runs do not append it.

Elapsed time is wall time from `before_agent_start` to `agent_settled`, including tool calls, approvals and retries, not just inference. Requests count assistant messages, not transport retries. Tools count top-level finalized calls. Output sums reported assistant output (reasoning already included). The summary weights cache reads by total input and shows the actual response models/effort when reported; missing counters are omitted. Context is Pi's estimate for the active session.

The model sees a separate short meter after completed tool batches. The original text is replayed on the last result, not as a new prompt. Its cache share is for the latest response; elapsed time and output are cumulative. `/harness` in the companion tool-profiles package shows the policy.

- `meter: false` hides the model-facing meter. `output` (default true) and `throughput` (default true for Grace) are optional booleans on `default` or individual rules and control those fields on both displays. Rules match the selected model, not future virtual dispatch.
- `tok/s avg` is reported only for timed Grace requests. It divides output by cumulative request wall time from turn start to assistant completion, including prefill and transport but excluding tool execution. It is not server decode speed.
- Set positive integer `PI_METER_SECONDS` and/or `PI_METER_OUTPUT_TOKENS` before launching Pi to display elapsed/limit and output/limit. Neither limit is inferred or enforced. No price estimate is made.

## Self-compaction and thresholds

With reminder thresholds configured and mode not `off`, the model receives one custom-message reminder per crossed threshold, re-armed when usage drops back below it: `notice` suggests managing working context, `warning` asks for a natural stopping point, and `force` blocks every tool except `context_manage` and `self_compact` and starts compaction automatically. The resolved limits ride along in the meter stamp (`limits 60k/80k/105k`). Reminders and the force gate are opt-in: without `compactionLimit` or a preset nothing fires.

In any mode except `off` the model can call `self_compact` with a `note` (and optional `instructions` focus for the summary). The tool queues at the successful turn boundary: the note is appended as a custom message that survives the summary, then Pi's native compaction runs. Compaction does not edit tool results, so it stays available in observe mode; review/autonomous add `context_manage` on top:

`context_manage` actions: `inspect` lists largest results, `archive`/`restore` take `ids`, `shorten` takes `entries` of `{id,summary}`, `recall` takes an `id` and optional character `offset` and `limit`. Only completed plain text results in the retained active branch are eligible; user prompts, instructions, editing tools, management receipts and images aren't targets. Text in tool output, including file reads, can be compressed. Restore original evidence before relying on an uncertain summary. Edits apply at successful turn boundaries, not during execution. They affect future input only, not recorded history, past charges or files. Editing an early result can lose prefix-cache hits. Use `/tree` to return before an edit; native compaction can move evidence beyond this tool's restore boundary.

## Child results

With `pi-subagents`, the summary lists up to six observed child results, with role, model, status, output and duration when available. Combined durations are summed child work, not extra parent elapsed time. Incomplete totals are omitted. Background results arriving while idle get their own TUI entry. The observer uses structured tool results and session-matched async completions, deduplicated by reported run and child index. It does not launch, wait for or control agents. No child task, transcript, output body or file path is copied into the receipts. Missing or unstable IDs, detached jobs, nested work and providers without counters can limit coverage.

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
