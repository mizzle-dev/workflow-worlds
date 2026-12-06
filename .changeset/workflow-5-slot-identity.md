---
"@workflow-worlds/turso": minor
"@workflow-worlds/mongodb": minor
"@workflow-worlds/redis": minor
"@workflow-worlds/starter": minor
"@workflow-worlds/testing": minor
---

Support Workflow 5 (`workflow@5`, `@workflow/world@5`): positional event IDs, spec version 8 via `mintedSpecVersion()`, the `streams` API, lazy step starts, and waits. Runs created by an earlier version cannot be replayed; drain them before upgrading.

Upgrade steps:

1. Drain in-flight runs on 0.2.x before you upgrade. The v5 runtime cannot replay runs that 0.2.x created, because their event IDs are ULIDs. Those runs can still be listed, read and cancelled after the upgrade.
2. Turso: run `pnpm exec workflow-turso-setup` to apply migration `0003`. The Turso World does not migrate on startup. Without `0003`, every event write fails with `no such column: spec_version`.
3. Redis: Redis Cluster and Dragonfly are not supported. The Redis World commits each event with a Lua script that uses keys it does not declare in `KEYS`. Dragonfly accepts the script only with `--default_lua_flags=allow-undeclared-keys`.
