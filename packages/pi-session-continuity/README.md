# @adix7/pi-session-continuity

Track whether a Pi session is finished, so unfinished ones can be resumed later.

## What it does

Every session records its own state inside its transcript as a custom entry
(`adix-session-continuity`), appended whenever the state changes:

| Moment | State |
| --- | --- |
| Session opened (`startup`, `resume`, `new`, `fork`) | `in_progress`, TBC cleared — resuming spends the marker |
| Pi exited cleanly (`quit`, Ctrl+C, Ctrl+D, SIGHUP, SIGTERM) | `done`, TBC kept |
| Crash, hard kill, power loss | stays `in_progress` |
| Extension reload, `/new`, `/resume`, `/fork` teardown | untouched — the work carries on |

Headless runs (`--print`, RPC) are one-shot calls and are not tracked. A session
already running when the extension arrives (installed or enabled mid-session) is
adopted on `/reload`, or on its first `/tbc`-`/done`-`/wip`, so it becomes listable
too.

## Commands

| Command | Effect |
| --- | --- |
| `/tbc` | Toggle "to be continued" |
| `/tbc-on` / `/tbc-off` | Set it explicitly |
| `/done` | Mark the session finished |
| `/wip` | Mark it as not done again |

## Powerbar

Segment id `session-continuity`, label `Session Continuity`: `⚠ open` while the
session is unfinished, `⏳ TBC` once marked to be continued, `✓ done` when closed.
Add it to the `powerbar` `left` list of your extension settings.

## Reading the state from outside

The newest `adix-session-continuity` entry in the session file wins; entries are
searched across all branches, so `/tree` jumps cannot resurrect a stale state. A
session without any such entry was never closed and counts as open. See
`pi-session-list` in the dotconfig elephant module for the launcher that lists them.

## Install

```sh
pi install /absolute/path/to/pi-adix-plugins/packages/pi-session-continuity
```
