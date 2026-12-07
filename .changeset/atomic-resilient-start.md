---
'@workflow-worlds/mongodb': patch
'@workflow-worlds/redis': patch
---

A resilient in-band `run_started` that synthesizes `run_created` now creates and starts the run in one atomic write, so a stale fence cannot leave `run_created` behind. MongoDB does both inside one transaction and refuses the fenced write before any mutation on a standalone server. Redis does both inside one Lua commit, and the synthesized creation does not advance the in-band count.
