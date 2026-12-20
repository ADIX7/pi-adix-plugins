# Pi session analytics

`pi install npm:@adix7/pi-session-analytics` · Pi 1.10 and Node 24. Local only. No scan on startup.

- `/analytics` opens a view picker. `/analytics current` uses the active branch (including unsaved messages).
- `/analytics models`, `profiles`, `projects`, `trends`, `tools`, `errors`, `usage`, `context`, `overhead`, `behavior`, `ratings`, `overview` show reports directly.
- Filter with space-separated `model=`, `project=`, `profile=`, `level=`, `agent=main|child`, `mode=`, `since=YYYY-MM-DD`, `until=YYYY-MM-DD`. Text filters are case-insensitive substrings; dates inclusive UTC. Example: `/analytics profiles model=sol project=dotconfig since=2026-12-01`.
- `/rate good|partial|failed [reason]` records a private label on the latest response. Reasons remain in the session, not the cache. Counts represent votes, not automatic quality scores.
- `/analytics export` writes aggregate JSON (overall and by model) under the agent's `analytics/`. `/analytics rebuild` resets the SQLite cache.

Scans agent sessions, teams and current session directory, including all branches. The first scan reads each log; later scans reuse unchanged files. `cache/session-analytics/` contains paths, IDs, model/project metadata and numeric observations, not prompt or tool bodies. Delete the cache or rebuild after removing sensitive sessions. Logs without a session header are ignored. Malformed lines are skipped. Shared fork entries are counted once; session totals in views count sessions contributing observations. Child classification is path-based. A prompt includes subsequent model/tool turns; it may count in multiple groups. Elapsed time is from prompt to last recorded assistant timestamp, not compute time.

Overhead measures recorded section/schema updates (characters), not full repeated inputs. Usage uses provider-reported fields; missing prices may be zero. Checks are shell keyword matches, not proof of successful verification. Plan attempts only track edit/write tools, not shell behavior. Native edits include recovery; context-management savings estimate characters/4 and aren't billing discounts. Untagged sessions show `untracked`. Compare matched workloads, not raw model rankings.
