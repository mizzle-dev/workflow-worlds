---
"@workflow-worlds/starter": minor
"@workflow-worlds/turso": minor
"@workflow-worlds/mongodb": minor
"@workflow-worlds/redis": minor
"@workflow-worlds/testing": minor
---

Support `start({ experimental_retention: 0 })`. When a run that carries `$retention: '0'` finishes, the World deletes its user data: the run's input, output and error, its steps' payloads, every event payload, hook metadata, and its stream chunks. Each payload reads back as the expired stub `{ expiredAt }`, which the CLI and web UI show as `<data expired>`. The run keeps its status, timestamps, error code, attributes and event log, and its `expiredAt` moves to the time of the purge, so `run.returnValue` throws `RunExpiredError`. A step that settles after its run ended is purged too. Runs without the attribute, or with a value other than `'0'`, keep their data. The preference is read with `readRunRetention` from `@workflow/world`.

`@workflow-worlds/testing` adds `retentionTests`, a contract suite for this behavior.

Turso: run `pnpm exec workflow-turso-setup` to apply migration `0004`, which adds the runs' `expired_at` column. The Turso World does not migrate on startup. Without `0004`, a zero-retention run fails its purge with `no such column: expired_at`.
