---
"@workflow-worlds/turso": patch
"@workflow-worlds/redis": patch
---

Runs written before positional event IDs (spec versions 2 to 5, created by 0.2.x) now accept only `run_cancelled`, as on MongoDB. Turso refused nothing and appended ULID-numbered events to them. Redis now decides from the run's stored spec version, so `events.create` no longer makes an extra round trip to check for the run's event counter.
